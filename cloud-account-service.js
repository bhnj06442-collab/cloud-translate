'use strict';

/**
 * CloudAccountService
 *
 * 主进程集成边界：
 *   new CloudAccountService({
 *     net, safeStorage, readRecord, writeRecord, quotaLedger,
 *     getBaseUrl, onAuthChanged, onQuotaChanged
 *   })
 *
 * 该模块不依赖 Electron，可由父 main 注入 Electron 的 net/safeStorage。
 * 除迁移请求中的不可逆 legacySalt/legacyHash 外，不会上送本地旧密码；
 * 任何 public 返回值、异常和回调都不会包含 token、密码或 credential hash。
 */

const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 10000;
const AUTH_TIMEOUT_MS = 15000;
const MAX_BACKOFF_MS = 30000;
const API = Object.freeze({
  register: '/api/client/register',
  login: '/api/client/login',
  migrate: '/api/client/migrate',
  me: '/api/client/me',
  logout: '/api/client/logout',
  reserve: '/api/client/quota/reserve',
  commit: '/api/client/quota/commit',
  cancel: '/api/client/quota/cancel',
  charge: '/api/client/quota/charge',
  records: '/api/client/quota/records',
  adjustments: '/api/client/quota/adjustments'
});
const MAX_CHARGE_BATCH = 100;
const MAX_PENDING_CHARGES = 2000;

const SENSITIVE_KEYS = new Set([
  'password', 'pass', 'passwd', 'secret', 'token', 'accessToken', 'refreshToken',
  'authorization', 'salt', 'hash', 'legacySalt', 'legacyHash', 'passwordHash',
  'credentialHash', 'apiKey', 'privateKey'
]);
const CLOUD_STATES = new Set([
  'connected', 'degraded', 'disabled', 'revoked', 'signed-out',
  'unconfigured', 'legacy-local', 'ready', 'conflict'
]);

function isSensitiveKey(key) {
  const text = String(key || '');
  const normalized = text.toLowerCase();
  return SENSITIVE_KEYS.has(text) || SENSITIVE_KEYS.has(normalized) ||
    /(?:password|credential|legacy|access|refresh|auth)[_-]?(?:hash|salt|token|secret)/i.test(text) ||
    /^(?:authorization|private[_-]?key|api[_-]?key)$/i.test(text);
}

class CloudServiceError extends Error {
  constructor(code, message, status = 0, body = null) {
    super(message);
    this.name = 'CloudServiceError';
    this.code = code;
    this.status = Number(status) || 0;
    this.body = body && typeof body === 'object' ? body : null;
  }
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function nowIso() {
  return new Date().toISOString();
}

function randomUUID() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return [crypto.randomBytes(4).toString('hex'), crypto.randomBytes(2).toString('hex'), '4', crypto.randomBytes(2).toString('hex'), crypto.randomBytes(6).toString('hex')].join('-');
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function cleanText(value, max = 200) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function safeErrorText(value, fallback) {
  const text = cleanText(value, 240);
  if (!text || /(bearer|authorization|access.?token|refresh.?token|password|secret|legacy.?hash|salt)/i.test(text)) return fallback;
  return text;
}

function errorCodeFromBody(body, status = 0) {
  const value = asObject(body);
  const nested = asObject(value.error);
  const raw = value.code || nested.code || (typeof value.error === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{1,64}$/.test(value.error) ? value.error : '') || '';
  const text = String(raw || '').toUpperCase().replace(/[. -]+/g, '_');
  if (text === 'INVALID_CREDENTIALS') return 'INVALID_CREDENTIALS';
  if (text === 'QUOTA_EXCEEDED' || text === 'RATE_LIMITED' || text === 'INVALID_PAYLOAD') return text;
  if (text.includes('ACCOUNT_CONFLICT') || text === 'CONFLICT' || (!text && Number(status) === 409)) return 'ACCOUNT_CONFLICT';
  if (text.includes('DISABLED') || text.includes('SUSPENDED')) return 'DISABLED';
  if (text.includes('REVOKED') || text.includes('SESSION_INVALID') || text.includes('TOKEN_INVALID')) return 'REVOKED';
  if (text === 'UNAUTHORIZED' || text === 'UNAUTHENTICATED' || text === 'AUTH_REQUIRED' || (!text && Number(status) === 401)) return 'UNAUTHORIZED';
  // 没有业务错误码的 403 可能来自网关/代理，不能据此判定账号停用。
  if (!text && Number(status) === 403) return 'FORBIDDEN';
  return text || '';
}

function isAuthFailure(error) {
  return Boolean(error && ['UNAUTHORIZED', 'DISABLED', 'REVOKED'].includes(error.code));
}

function isRetryable(error) {
  if (!error) return false;
  if (['NETWORK_ERROR', 'TIMEOUT', 'CLOUD_UNAVAILABLE', 'BACKOFF', 'RATE_LIMITED', 'FORBIDDEN', 'INTERNAL_ERROR'].includes(error.code)) return true;
  const status = Number(error.status) || 0;
  return status === 429 || status >= 500;
}

function stripSensitive(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => stripSensitive(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) continue;
    result[key] = stripSensitive(item, depth + 1);
  }
  return result;
}

function sanitizeAccount(value) {
  const account = stripSensitive(value);
  return account && typeof account === 'object' ? account : null;
}

function normalizeSummary(value, fallback = null) {
  const source = asObject(value);
  const fallbackObject = asObject(fallback);
  const keys = ['balance', 'consumed', 'granted', 'available', 'reserved', 'usedRatio', 'recordCount', 'pendingRequests', 'owner', 'today', 'todayStats', 'byKind', 'kindLabels'];
  const result = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) result[key] = stripSensitive(source[key]);
    else if (Object.prototype.hasOwnProperty.call(fallbackObject, key)) result[key] = stripSensitive(fallbackObject[key]);
  }
  result.unlimited = Boolean(Object.prototype.hasOwnProperty.call(source, 'unlimited') ? source.unlimited : fallbackObject.unlimited);
  for (const key of ['balance', 'consumed', 'granted', 'available', 'reserved', 'usedRatio', 'recordCount', 'pendingRequests']) {
    if (Object.prototype.hasOwnProperty.call(result, key) && typeof result[key] !== 'number') result[key] = finiteNumber(result[key]);
  }
  return Object.keys(result).length ? result : null;
}

function extractAccount(body) {
  const value = asObject(body);
  return value.account || value.user || value.me || asObject(value.data).account || null;
}

function extractSummary(body, account = null) {
  const value = asObject(body);
  const nestedData = asObject(value.data);
  const nestedAccount = asObject(account);
  return normalizeSummary(value.summary || value.quota || nestedData.summary || nestedData.quota || nestedAccount.summary || nestedAccount.quota || (Object.prototype.hasOwnProperty.call(nestedAccount, 'balance') ? nestedAccount : null));
}

function extractToken(body) {
  const value = asObject(body);
  const nestedData = asObject(value.data);
  const candidate = value.token || value.accessToken || nestedData.token || nestedData.accessToken;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : '';
}

function safeMeta(meta) {
  const source = asObject(meta);
  const result = {};
  for (const key of ['kind', 'app', 'tab', 'source', 'target']) {
    if (source[key] != null) result[key] = cleanText(source[key], key === 'tab' ? 80 : 120);
  }
  // 故意不复制 preview、text、content、message 等字段，避免把聊天正文送到额度 API。
  return result;
}

function queryParams(query = {}, type = 'records') {
  const source = asObject(query);
  const params = new URLSearchParams();
  for (const key of ['page', 'pageSize', 'from', 'to', 'kind', 'keyword']) {
    if (source[key] != null && String(source[key]) !== '') params.set(key, String(source[key]));
  }
  if (type === 'adjustments') {
    for (const key of ['reason', 'sort']) {
      if (source[key] != null && String(source[key]) !== '') params.set(key, cleanText(source[key], 120));
    }
  }
  return params.toString();
}

function responseRows(body) {
  const value = stripSensitive(body) || {};
  return {
    ok: true,
    rows: Array.isArray(value.rows) ? value.rows : [],
    page: finiteNumber(value.page, 1),
    pages: Math.max(1, finiteNumber(value.pages, 1)),
    total: Math.max(0, finiteNumber(value.total, 0)),
    ...(Object.prototype.hasOwnProperty.call(value, 'sum') ? { sum: finiteNumber(value.sum) } : {}),
    ...(value.kindLabels ? { kindLabels: value.kindLabels } : {})
  };
}

class CloudAccountService {
  constructor({
    net,
    safeStorage,
    readRecord,
    writeRecord,
    quotaLedger,
    getBaseUrl,
    onAuthChanged,
    onQuotaChanged
  } = {}) {
    if (!net || typeof net.fetch !== 'function') throw new TypeError('CloudAccountService 需要注入 net.fetch');
    if (typeof readRecord !== 'function') throw new TypeError('CloudAccountService 需要注入 readRecord');
    if (typeof writeRecord !== 'function') throw new TypeError('CloudAccountService 需要注入 writeRecord');
    this.net = net;
    this.safeStorage = safeStorage || null;
    this.readRecord = readRecord;
    this.writeRecord = writeRecord;
    this.quotaLedger = quotaLedger || null;
    this.getBaseUrl = typeof getBaseUrl === 'function' ? getBaseUrl : () => '';
    this.onAuthChanged = typeof onAuthChanged === 'function' ? onAuthChanged : () => {};
    this.onQuotaChanged = typeof onQuotaChanged === 'function' ? onQuotaChanged : () => {};
    this.refreshPromise = null;
    this.cloudState = '';
    this.retryAt = 0;
    this.backoffMs = 1000;
  }

  /** 同步读取、不触网、不泄露 token 的主进程 auth 状态。 */
  status() {
    return this.publicState();
  }

  /** 只返回安全字段：username/hasAccount/authenticated/cloudStatus。 */
  publicState() {
    const record = this._readRecord();
    return {
      username: record ? cleanText(record.username, 128) : '',
      hasAccount: Boolean(record),
      authenticated: Boolean(record && record.loggedIn),
      cloudStatus: this._cloudStatus(record)
    };
  }

  /**
   * 异步云状态查询。默认遵守重连 backoff；需要用户主动重连时传 {force:true}。
   * 返回值只含安全 account/summary 快照，不返回 session token。
   */
  async cloudStatus(options = {}) {
    const record = this._readRecord();
    const token = this._readToken(record);
    const base = this._getBaseUrl();
    if (!token) {
      return {
        ok: true,
        status: this._cloudStatus(record),
        configured: Boolean(base),
        authenticated: Boolean(record && record.loggedIn),
        migrated: Boolean(record && record.cloudMigrated),
        tokenStorage: this._tokenStorage(record),
        ...(record && record.cloudAccount ? { account: sanitizeAccount(record.cloudAccount) } : {}),
        ...(record && record.cloudSummary ? { summary: normalizeSummary(record.cloudSummary) } : {})
      };
    }
    const result = await this.refreshMe({ force: options.force !== false });
    return {
      ...result,
      status: this._cloudStatus(this._readRecord()),
      configured: Boolean(this._getBaseUrl()),
      authenticated: Boolean(this._readRecord()?.loggedIn),
      tokenStorage: this._tokenStorage(this._readRecord())
    };
  }

  async register(username, password) {
    if (username && typeof username === 'object') {
      password = username.password;
      username = username.username;
    }
    const name = cleanText(username, 128);
    const secret = String(password == null ? '' : password);
    const existing = this._readRecord();
    // 已退出的云端账号可以在本机注册新的云端账号；未迁移的旧本机账号仍需先登录完成迁移。
    if (existing && !this._isSignedOutCloudRecord(existing)) return this._failure('LOCAL_ACCOUNT_EXISTS', '本机已经存在账户，请直接登录。');
    if (!name) return this._failure('INVALID_USERNAME', '用户名不能为空。');
    if (secret.length < 8) return this._failure('INVALID_PASSWORD', '密码至少需要 8 个字符。');
    try {
      const result = await this._request(API.register, { method: 'POST', body: { username: name, password: secret }, timeoutMs: AUTH_TIMEOUT_MS, auth: false });
      const token = extractToken(result.body);
      if (!token) return this._failure('INVALID_RESPONSE', '云服务未返回有效会话。');
      const at = nowIso();
      const record = { version: 1, username: name, loggedIn: true, cloudMigrated: true, createdAt: at, updatedAt: at };
      await this._storeServerSession(record, token, result.body);
      return {
        ok: true,
        state: this.publicState(),
        ...(sanitizeAccount(extractAccount(result.body)) ? { account: sanitizeAccount(extractAccount(result.body)) } : {}),
        ...(extractSummary(result.body) ? { summary: extractSummary(result.body) } : {})
      };
    } catch (error) {
      return this._failureFromError(error);
    }
  }

  async login(username, password) {
    if (username && typeof username === 'object') {
      password = username.password;
      username = username.username;
    }
    const name = cleanText(username, 128);
    const secret = String(password == null ? '' : password);
    let record = this._readRecord();
    const configured = Boolean(this._getBaseUrl());
    if (!record && !configured) return this._failure('NO_USER_RECORD', '尚未注册本机账户，请先注册。');
    if (record && name !== cleanText(record.username, 128)) {
      // 云端账号可在任意电脑登录：本机当前为已退出的云端账号时允许切换为另一个云端账号。
      if (!configured || !this._isSignedOutCloudRecord(record)) return this._failure('INVALID_CREDENTIALS', '用户名或密码不正确。');
      record = null;
    }
    if (!record) record = { version: 1, username: name, loggedIn: false, cloudMigrated: true, createdAt: nowIso() };

    const migrated = Boolean(record.cloudMigrated || record.cloudAccount || this._readToken(record));
    if (migrated) {
      try {
        const result = await this._request(API.login, { method: 'POST', body: { username: name, password: secret }, timeoutMs: AUTH_TIMEOUT_MS, auth: false });
        const token = extractToken(result.body);
        if (!token) return this._failure('INVALID_RESPONSE', '云服务未返回有效会话。');
        const switched = cleanText(record.username, 128) !== cleanText(this._readRecord()?.username, 128);
        const base = switched ? { version: 1, username: name, createdAt: nowIso() } : { ...record, username: name };
        if (switched) { delete base.pendingOutbox; delete base.pendingCharges; }
        delete base.cloudAccount;
        delete base.cloudSummary;
        await this._storeServerSession(base, token, result.body);
        return {
          ok: true,
          state: this.publicState(),
          ...(sanitizeAccount(extractAccount(result.body)) ? { account: sanitizeAccount(extractAccount(result.body)) } : {}),
          ...(extractSummary(result.body) ? { summary: extractSummary(result.body) } : {})
        };
      } catch (error) {
        return this._failureFromError(error);
      }
    }

    if (!this._verifyLegacyPassword(record, secret)) return this._failure('INVALID_CREDENTIALS', '用户名或密码不正确。');
    // 只在迁移成功后写入 loggedIn；若原来已有本地会话，失败时仍保留原会话。
    const migration = await this._migrateLegacy({ ...record, loggedIn: true });
    if (migration.ok || migration.code !== 'ACCOUNT_CONFLICT') return migration;
    // 同名云端账号可能是本人在另一台电脑上已迁移的账号：用本次输入的密码直接尝试登录云端。
    try {
      const result = await this._request(API.login, { method: 'POST', body: { username: name, password: secret }, timeoutMs: AUTH_TIMEOUT_MS, auth: false });
      const token = extractToken(result.body);
      if (!token) return migration;
      const base = { ...record, username: name };
      delete base.cloudAccount; delete base.cloudSummary; delete base.pendingOutbox; delete base.pendingCharges;
      await this._storeServerSession(base, token, result.body);
      return {
        ok: true,
        joinedExisting: true,
        state: this.publicState(),
        ...(sanitizeAccount(extractAccount(result.body)) ? { account: sanitizeAccount(extractAccount(result.body)) } : {}),
        ...(extractSummary(result.body) ? { summary: extractSummary(result.body) } : {})
      };
    } catch {
      this.cloudState = 'conflict';
      return migration;
    }
  }

  async logout() {
    const before = this._readRecord();
    if (!before) return { ok: true, state: this.publicState() };
    const token = this._readToken(before);
    let cloudOk = true;
    if (token && this._getBaseUrl()) {
      try {
        await this._request(API.logout, { method: 'POST', body: {}, timeoutMs: DEFAULT_TIMEOUT_MS });
      } catch (error) {
        // 本地退出不能被网络阻塞；远端 logout 失败时仍清除本地 token。
        cloudOk = false;
        if (isAuthFailure(error)) cloudOk = true;
      }
    }
    const record = this._readRecord() || before;
    const next = { ...record, loggedIn: false, updatedAt: nowIso(), cloudStatus: 'signed-out' };
    this._clearTokenFields(next);
    if (record.cloudMigrated || record.cloudAccount) next.cloudMigrated = true;
    await this._writeRecord(next);
    this.cloudState = 'signed-out';
    this._notifyAuth();
    return { ok: true, cloudOk, state: this.publicState() };
  }

  /**
   * 把旧本地账户升级为云账户。只发送不可逆 salt/hash 与本地 balance/consumed，
   * 不接受 password，也不发送 unlimited；成功后删除本地 salt/hash，避免绕过撤销。
   */
  async ensureMigration() {
    const record = this._readRecord();
    if (!record) return this._failure('NO_USER_RECORD', '本机没有账号记录。');
    if (record.cloudMigrationBlocked) return this._failure('MIGRATION_BLOCKED', '该本地账户的云端迁移已停止。');
    if (record.cloudMigrated || this._readToken(record)) {
      return { ok: true, migrated: true, state: this.publicState(), ...(record.cloudSummary ? { summary: normalizeSummary(record.cloudSummary) } : {}) };
    }
    if (!record.loggedIn) return this._failure('NOT_AUTHENTICATED', '本机账户尚未登录。');
    if (!record.username || !record.salt || !record.hash) return this._failure('NOT_MIGRATABLE', '本机账户缺少可迁移的旧凭据。');
    return this._migrateLegacy(record);
  }

  _isSignedOutCloudRecord(record) {
    return Boolean(record && !record.loggedIn && record.cloudMigrated && !record.salt && !record.hash);
  }

  async refreshMe(options = {}) {
    if (this.refreshPromise) return this.refreshPromise;
    const force = options.force !== false;
    if (!force && this.retryAt > Date.now()) {
      return this._failure('BACKOFF', '云服务正在重连，请稍后再试。', { retryAt: this.retryAt });
    }
    this.refreshPromise = this._refreshMe().finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  async reserve(chars, meta = {}) {
    const amount = Math.max(0, Math.round(Number(chars) || 0));
    if (amount <= 0) return this._failure('INVALID_CHARS', '预占字符数必须大于 0。');
    const session = await this._ensureCloudSession();
    if (!session.ok) return session;
    const requestId = randomUUID();
    const draftId = cleanText(meta && meta.draftId, 120);
    const body = { chars: amount, requestId, meta: safeMeta(meta) };
    if (draftId) body.draftId = draftId;
    try {
      const result = await this._request(API.reserve, { method: 'POST', body, timeoutMs: DEFAULT_TIMEOUT_MS });
      const reservationId = this._reservationId(result.body);
      if (!reservationId) return this._failure('INVALID_RESPONSE', '云服务未返回有效额度预占号。');
      await this._persistServerSnapshot(result.body);
      return this._makeReservation(reservationId, result.body);
    } catch (error) {
      return this._failureFromError(error);
    }
  }

  async records(query = {}) {
    return this._list(API.records, query, 'records');
  }

  async adjustments(query = {}) {
    return this._list(API.adjustments, query, 'adjustments');
  }

  /** 同步读取最近一次服务端额度快照，不触网。 */
  cachedSummary() {
    const record = this._readRecord();
    return record && record.cloudSummary ? normalizeSummary(record.cloudSummary) : null;
  }

  /** 是否存在可用的云端会话 token（不返回 token 本身）。 */
  hasCloudSession() {
    return Boolean(this._readToken(this._readRecord()));
  }

  /** 尚未送达云端的离线扣费字符数。 */
  pendingChargeChars() {
    const record = this._readRecord();
    const rows = record && Array.isArray(record.pendingCharges) ? record.pendingCharges : [];
    return rows.reduce((sum, item) => sum + Math.max(0, Math.round(Number(item && item.chars) || 0)), 0);
  }

  /**
   * 批量提交“已确认发送/已显示译文”的实际消耗。requestId 由客户端生成，服务端按 requestId 幂等；
   * 网络失败时持久化到 pendingCharges，在下次 refreshMe 成功后重放，不会重复扣费。
   */
  async chargeBatch(items = []) {
    const rows = (Array.isArray(items) ? items : [])
      .map((item) => ({
        requestId: cleanText(item && item.requestId, 120) || randomUUID(),
        chars: Math.max(0, Math.round(Number(item && item.chars) || 0)),
        meta: safeMeta(item && item.meta)
      }))
      .filter((item) => item.chars > 0);
    if (!rows.length) return { ok: true, charged: 0, pending: this.pendingChargeChars() };
    const session = await this._ensureCloudSession();
    if (!session.ok) {
      if (['CLOUD_UNAVAILABLE', 'NETWORK_ERROR', 'TIMEOUT', 'BACKOFF'].includes(session.code)) {
        await this._enqueuePendingCharges(rows);
        return { ...session, pending: true };
      }
      return session;
    }
    let charged = 0;
    try {
      for (let index = 0; index < rows.length; index += MAX_CHARGE_BATCH) {
        const chunk = rows.slice(index, index + MAX_CHARGE_BATCH);
        const result = await this._request(API.charge, { method: 'POST', body: { items: chunk }, timeoutMs: DEFAULT_TIMEOUT_MS });
        await this._persistServerSnapshot(result.body);
        await this._removePendingCharges(chunk.map((item) => item.requestId));
        charged += chunk.length;
      }
      return { ok: true, charged, ...(this.cachedSummary() ? { summary: this.cachedSummary() } : {}) };
    } catch (error) {
      const rest = rows.slice(charged);
      if (isRetryable(error) || error.code === 'REQUEST_FAILED') {
        await this._enqueuePendingCharges(rest);
        return { ok: false, pending: true, charged, code: error.code, error: '额度结算将在恢复连接后自动重试。', cloudStatus: this._cloudStatus() };
      }
      return { ok: false, pending: false, charged, ...this._failureFromError(error) };
    }
  }

  _readRecord() {
    try {
      const value = this.readRecord();
      // main 的 readRecord 是同步函数；异步注入不能安全地用于同步 status，视为无记录。
      return value && typeof value === 'object' && typeof value.then !== 'function' ? value : null;
    } catch {
      return null;
    }
  }

  async _writeRecord(record) {
    try {
      await Promise.resolve(this.writeRecord(record));
    } catch {
      throw new CloudServiceError('LOCAL_SAVE_FAILED', '本机账户状态保存失败。');
    }
  }

  _safeStorageAvailable() {
    try {
      if (!this.safeStorage || typeof this.safeStorage.encryptString !== 'function' || typeof this.safeStorage.decryptString !== 'function') return false;
      if (typeof this.safeStorage.isEncryptionAvailable === 'function') return Boolean(this.safeStorage.isEncryptionAvailable());
      return true;
    } catch {
      return false;
    }
  }

  _tokenStorage(record) {
    if (!record) return 'none';
    if (record.cloudTokenEncrypted) return 'safeStorage';
    if (record.cloudTokenFallback) return 'file0600-fallback';
    return 'none';
  }

  _readToken(record) {
    if (!record) return '';
    if (record.cloudTokenEncrypted && this.safeStorage && typeof this.safeStorage.decryptString === 'function') {
      try {
        const plain = this.safeStorage.decryptString(Buffer.from(String(record.cloudTokenEncrypted), 'base64'));
        if (typeof plain === 'string' && plain.trim()) return plain.trim();
      } catch {
        // 加密材料不可用时不退回旧 hash，也不猜测 token。
      }
    }
    if (typeof record.cloudTokenFallback === 'string' && record.cloudTokenFallback) return record.cloudTokenFallback;
    return '';
  }

  _clearTokenFields(record) {
    delete record.cloudTokenEncrypted;
    delete record.cloudTokenFallback;
    delete record.cloudTokenStorage;
  }

  _encryptToken(record, token) {
    this._clearTokenFields(record);
    if (this._safeStorageAvailable()) {
      try {
        const encrypted = this.safeStorage.encryptString(token);
        const buffer = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
        record.cloudTokenEncrypted = buffer.toString('base64');
        record.cloudTokenStorage = 'safeStorage';
        return;
      } catch {
        // safeStorage 暂不可用时走明确标记的本机 0600 fallback。
      }
    }
    record.cloudTokenFallback = token;
    record.cloudTokenStorage = 'file0600-fallback';
  }

  _getBaseUrl() {
    let raw = '';
    try { raw = this.getBaseUrl(); } catch { raw = ''; }
    if (!raw || typeof raw.then === 'function') return '';
    try {
      const url = new URL(String(raw).trim());
      const localHttp = url.protocol === 'http:' && /^(localhost|127\.0\.0\.1|::1)$/i.test(url.hostname);
      if (url.protocol !== 'https:' && !localHttp) return '';
      url.hash = '';
      url.search = '';
      return url.toString().replace(/\/$/, '');
    } catch {
      return '';
    }
  }

  _cloudStatus(record = this._readRecord()) {
    const configured = Boolean(this._getBaseUrl());
    if (!configured) return 'unconfigured';
    if (this.cloudState && CLOUD_STATES.has(this.cloudState)) return this.cloudState;
    if (record && record.cloudStatus && CLOUD_STATES.has(record.cloudStatus)) return record.cloudStatus;
    if (record && record.cloudMigrated && record.loggedIn) return this._readToken(record) ? 'ready' : 'signed-out';
    if (record && record.loggedIn) return 'legacy-local';
    return 'signed-out';
  }

  _failure(code, error, extra = {}) {
    const result = { ok: false, code, error: safeErrorText(error, '云服务无法连接。'), cloudStatus: this._cloudStatus() };
    return Object.assign(result, extra);
  }

  _failureFromError(error) {
    const code = error && error.code ? error.code : 'NETWORK_ERROR';
    const messages = {
      ACCOUNT_CONFLICT: '用户名已存在，未覆盖本地账号。',
      DISABLED: '云账号已停用。',
      REVOKED: '云账号会话已撤销，请重新登录。',
      UNAUTHORIZED: '云账号会话已失效，请重新登录。',
      CLOUD_UNAVAILABLE: '云服务无法连接。',
      NETWORK_ERROR: '云服务无法连接。',
      TIMEOUT: '云服务请求超时。',
      LOCAL_SAVE_FAILED: '本机账户状态保存失败。'
      , INVALID_CREDENTIALS: '用户名或密码不正确。',
      RATE_LIMITED: '操作过于频繁，请稍后再试。',
      FORBIDDEN: '云服务暂时拒绝了请求，请稍后重试。',
      INTERNAL_ERROR: '云服务暂时不可用，请稍后重试。',
      INVALID_PAYLOAD: '提交的信息格式不正确。'
    };
    return this._failure(code, messages[code] || (error && error.message), { ...(error && error.retryAt ? { retryAt: error.retryAt } : {}) });
  }

  async _request(endpoint, { method = 'GET', body, timeoutMs = DEFAULT_TIMEOUT_MS, auth = true } = {}) {
    const base = this._getBaseUrl();
    if (!base) {
      const error = new CloudServiceError('CLOUD_UNAVAILABLE', '云服务无法连接。');
      this._markNetworkFailure();
      throw error;
    }
    const url = `${base}${endpoint}`;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    try {
      let timeoutReject;
      const timeoutPromise = new Promise((_, reject) => { timeoutReject = reject; });
      timer = setTimeout(() => {
        try { if (controller) controller.abort(); } catch { /* 忽略 abort 兼容性差异 */ }
        timeoutReject(new CloudServiceError('TIMEOUT', '云服务请求超时。'));
      }, timeoutMs);
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const token = auth ? this._readToken(this._readRecord()) : '';
      if (token) headers.Authorization = `Bearer ${token}`;
      const init = { method, headers };
      if (controller) init.signal = controller.signal;
      if (body !== undefined) init.body = JSON.stringify(body);
      const response = await Promise.race([Promise.resolve().then(() => this.net.fetch(url, init)), timeoutPromise]);
      let payload = {};
      let parsed = false;
      try {
        if (response && typeof response.json === 'function') {
          payload = await response.json();
          parsed = Boolean(payload) && typeof payload === 'object';
        }
      } catch {
        payload = {};
      }
      if (!parsed) payload = {};
      const status = Number(response && response.status) || 200;
      if (!parsed) {
        // 网关登录页、代理错误页等非 JSON 响应：按“云服务暂不可用”处理，
        // 既不能当成成功，也不能因为 401/403 页面把本机会话误判为失效。
        throw new CloudServiceError('CLOUD_UNAVAILABLE', '云服务暂不可用。', status, null);
      }
      const responseCode = errorCodeFromBody(payload, status);
      if (status < 200 || status >= 300 || asObject(payload).ok === false) {
        const errorMessage = safeErrorText(asObject(payload).message || (typeof payload.error === 'string' ? payload.error : ''), '云服务请求失败。');
        throw new CloudServiceError(responseCode || 'REQUEST_FAILED', errorMessage, status, payload);
      }
      this._markNetworkSuccess();
      return { status, body: asObject(payload) };
    } catch (error) {
      let normalized = error;
      if (error instanceof CloudServiceError) {
        normalized = error;
      } else if (error && error.name === 'AbortError') {
        normalized = new CloudServiceError('TIMEOUT', '云服务请求超时。');
      } else {
        normalized = new CloudServiceError('NETWORK_ERROR', '云服务无法连接。');
      }
      // 只有携带会话 token 的请求被服务端拒绝时才使本机会话失效；登录/注册失败不影响现有状态。
      if (isAuthFailure(normalized) && auth && this._readToken(this._readRecord())) await this._invalidateSession(normalized.code);
      else if (isRetryable(normalized) || normalized.code === 'REQUEST_FAILED') this._markNetworkFailure();
      throw normalized;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  _markNetworkFailure() {
    this.cloudState = 'degraded';
    this.retryAt = Date.now() + this.backoffMs;
    this.backoffMs = Math.min(MAX_BACKOFF_MS, this.backoffMs * 2);
  }

  _markNetworkSuccess() {
    this.cloudState = 'connected';
    this.retryAt = 0;
    this.backoffMs = 1000;
  }

  async _invalidateSession(reason = 'UNAUTHORIZED') {
    const record = this._readRecord();
    if (!record) return;
    const next = { ...record, loggedIn: false, cloudMigrated: true, cloudStatus: reason === 'DISABLED' ? 'disabled' : reason === 'REVOKED' ? 'revoked' : 'signed-out', updatedAt: nowIso() };
    this._clearTokenFields(next);
    // 绝不恢复旧 salt/hash：撤销/停用后不能用本地 hash 自动重新迁移绕过服务端。
    delete next.salt;
    delete next.hash;
    next.cloudMigrationBlocked = true;
    try { await this._writeRecord(next); } catch { /* 认证失效优先于本地写入异常 */ }
    this.cloudState = next.cloudStatus;
    this._notifyAuth();
  }

  _notifyAuth() {
    try { this.onAuthChanged(this.publicState()); } catch { /* 父 main 回调异常不影响账户状态 */ }
  }

  _notifyQuota(summary) {
    const safe = normalizeSummary(summary);
    if (!safe) return;
    try { this.onQuotaChanged(safe); } catch { /* 父 main 回调异常不影响云端结算 */ }
  }

  async _storeServerSession(record, token, body) {
    const next = { ...record, loggedIn: true, cloudMigrated: true, cloudMigrationBlocked: false, cloudStatus: 'connected', updatedAt: nowIso() };
    this._encryptToken(next, token);
    delete next.salt;
    delete next.hash;
    const account = sanitizeAccount(extractAccount(body));
    const summary = extractSummary(body, account);
    if (account) next.cloudAccount = account;
    if (summary) next.cloudSummary = summary;
    await this._writeRecord(next);
    this.cloudState = 'connected';
    this._notifyAuth();
    if (summary) this._notifyQuota(summary);
  }

  async _persistServerSnapshot(body) {
    const record = this._readRecord();
    if (!record) return;
    const next = { ...record, cloudStatus: 'connected', updatedAt: nowIso() };
    const account = sanitizeAccount(extractAccount(body));
    const summary = extractSummary(body, account);
    if (account) next.cloudAccount = account;
    if (summary) next.cloudSummary = summary;
    await this._writeRecord(next);
    this.cloudState = 'connected';
    if (summary) this._notifyQuota(summary);
  }

  _verifyLegacyPassword(record, password) {
    try {
      if (!record || typeof record.salt !== 'string' || typeof record.hash !== 'string') return false;
      const candidate = crypto.scryptSync(password, record.salt, 64).toString('hex');
      const left = Buffer.from(candidate, 'hex');
      const right = Buffer.from(record.hash, 'hex');
      return left.length === right.length && crypto.timingSafeEqual(left, right);
    } catch {
      return false;
    }
  }

  async _migrateLegacy(record) {
    const base = this._getBaseUrl();
    if (!base) return this._failure('CLOUD_UNAVAILABLE', '云服务无法连接。');
    const localSummary = this.quotaLedger && typeof this.quotaLedger.summary === 'function' ? asObject(this.quotaLedger.summary()) : {};
    // 这里刻意只建立四个固定字段；不会把 unlimited、preview 或 raw password 混入迁移请求。
    const body = {
      username: cleanText(record.username, 128),
      legacySalt: String(record.salt || ''),
      legacyHash: String(record.hash || ''),
      balance: Math.min(100000, Math.max(0, Math.round(finiteNumber(localSummary.balance)))),
      consumed: Math.max(0, Math.round(finiteNumber(localSummary.consumed)))
    };
    try {
      const result = await this._request(API.migrate, { method: 'POST', body, timeoutMs: AUTH_TIMEOUT_MS });
      const token = extractToken(result.body);
      if (!token) return this._failure('INVALID_RESPONSE', '云服务未返回有效迁移会话。');
      await this._storeServerSession({ ...record, username: body.username, loggedIn: true }, token, result.body);
      return {
        ok: true,
        migrated: true,
        state: this.publicState(),
        ...(sanitizeAccount(extractAccount(result.body)) ? { account: sanitizeAccount(extractAccount(result.body)) } : {}),
        ...(extractSummary(result.body) ? { summary: extractSummary(result.body) } : {})
      };
    } catch (error) {
      if (error && error.code === 'ACCOUNT_CONFLICT') this.cloudState = 'conflict';
      return this._failureFromError(error);
    }
  }

  async _refreshMe() {
    let record = this._readRecord();
    let token = this._readToken(record);
    if (!token && record && record.loggedIn && !record.cloudMigrated && record.salt && record.hash) {
      const migration = await this.ensureMigration();
      if (!migration.ok) return migration;
      record = this._readRecord();
      token = this._readToken(record);
    }
    if (!token) return this._failure(record && record.cloudMigrated ? 'NOT_AUTHENTICATED' : 'CLOUD_UNAVAILABLE', record && record.cloudMigrated ? '尚未登录云账号。' : '云服务无法连接。');
    try {
      const result = await this._request(API.me, { method: 'GET', timeoutMs: DEFAULT_TIMEOUT_MS });
      await this._persistServerSnapshot(result.body);
      const replay = await this._replayPendingOutbox();
      const latest = this._readRecord();
      return {
        ok: true,
        state: this.publicState(),
        ...(latest && latest.cloudAccount ? { account: sanitizeAccount(latest.cloudAccount) } : {}),
        ...(latest && latest.cloudSummary ? { summary: normalizeSummary(latest.cloudSummary) } : {}),
        replayed: replay.replayed,
        pending: replay.pending
      };
    } catch (error) {
      return this._failureFromError(error);
    }
  }

  async _ensureCloudSession() {
    let record = this._readRecord();
    let token = this._readToken(record);
    if (token) return { ok: true };
    if (record && record.loggedIn && !record.cloudMigrated && record.salt && record.hash) {
      const migration = await this.ensureMigration();
      if (migration.ok) {
        record = this._readRecord();
        token = this._readToken(record);
        if (token) return { ok: true };
      }
      return migration;
    }
    if (!record) return this._failure('NO_USER_RECORD', '本机没有账号记录。');
    if (!record.loggedIn || record.cloudMigrated) return this._failure('NOT_AUTHENTICATED', '尚未登录云账号。');
    return this._failure('CLOUD_UNAVAILABLE', '云服务无法连接。');
  }

  _reservationId(body) {
    const value = asObject(body);
    const nested = asObject(value.data);
    const id = value.reservationId || value.id || value.reservationToken || nested.reservationId || nested.id || nested.token;
    return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
  }

  _makeReservation(reservationId, responseBody) {
    let action = '';
    let terminalResult = null;
    const service = this;
    const reservation = {
      ok: true,
      token: reservationId,
      reservationId,
      ...(extractSummary(responseBody) ? { summary: extractSummary(responseBody) } : {}),
      async commit() {
        if (action === 'cancel') return terminalResult;
        if (action === 'commit' && terminalResult) return terminalResult;
        action = 'commit';
        terminalResult = await service._settleReservation(reservationId, 'commit');
        return terminalResult;
      },
      async release() {
        if (action === 'cancel' && terminalResult) return terminalResult;
        if (action === 'commit' && terminalResult && !terminalResult.pending) return terminalResult;
        if (action === 'commit' && terminalResult && terminalResult.pending) {
          // 未送达的 commit 不能压过用户取消；删除 commit outbox 后优先排入 cancel。
          await service._removePendingOutbox(reservationId, 'commit');
        }
        action = 'cancel';
        terminalResult = await service._settleReservation(reservationId, 'cancel');
        return terminalResult;
      }
    };
    return reservation;
  }

  async _settleReservation(reservationId, action) {
    const endpoint = action === 'cancel' ? API.cancel : API.commit;
    try {
      const result = await this._request(endpoint, { method: 'POST', body: { reservationId }, timeoutMs: DEFAULT_TIMEOUT_MS });
      await this._persistServerSnapshot(result.body);
      await this._removePendingOutbox(reservationId);
      return { ok: true, action, reservationId, ...(extractSummary(result.body) ? { summary: extractSummary(result.body) } : {}) };
    } catch (error) {
      if (isRetryable(error)) {
        await this._enqueuePendingOutbox(reservationId, action);
        return { ok: false, pending: true, action, reservationId, code: error.code, error: action === 'cancel' ? '取消将在恢复连接后重试。' : '结算将在恢复连接后重试。', cloudStatus: this._cloudStatus() };
      }
      return { ok: false, pending: false, action, reservationId, ...this._failureFromError(error) };
    }
  }

  async _enqueuePendingOutbox(id, action) {
    const record = this._readRecord();
    if (!record) return;
    const current = Array.isArray(record.pendingOutbox) ? record.pendingOutbox : [];
    let rows = current.filter((item) => item && item.id !== id);
    if (action === 'commit' && current.some((item) => item && item.id === id && item.action === 'cancel')) rows = current.filter((item) => item && item.id === id ? item.action === 'cancel' : true);
    else rows.push({ id, action, reservationId: id, createdAt: nowIso() });
    await this._writeRecord({ ...record, pendingOutbox: rows.slice(-200), updatedAt: nowIso() });
  }

  async _removePendingOutbox(id, action = '') {
    const record = this._readRecord();
    if (!record || !Array.isArray(record.pendingOutbox)) return;
    const rows = record.pendingOutbox.filter((item) => item && (item.id !== id || (action && item.action !== action)));
    if (rows.length !== record.pendingOutbox.length) await this._writeRecord({ ...record, pendingOutbox: rows, updatedAt: nowIso() });
  }

  async _replayPendingOutbox() {
    const record = this._readRecord();
    const current = record && Array.isArray(record.pendingOutbox) ? record.pendingOutbox.slice() : [];
    if (!current.length) {
      const charges = await this._replayPendingCharges();
      return { replayed: charges, pending: 0 };
    }
    const ordered = current.slice().sort((a, b) => (a.action === 'cancel' ? -1 : 1) - (b.action === 'cancel' ? -1 : 1));
    let replayed = 0;
    for (const item of ordered) {
      if (!item || !item.id || !['commit', 'cancel'].includes(item.action)) {
        await this._removePendingOutbox(item && item.id, item && item.action);
        continue;
      }
      try {
        const result = await this._request(item.action === 'cancel' ? API.cancel : API.commit, { method: 'POST', body: { reservationId: item.reservationId || item.id }, timeoutMs: DEFAULT_TIMEOUT_MS });
        await this._persistServerSnapshot(result.body);
        await this._removePendingOutbox(item.id);
        replayed += 1;
      } catch (error) {
        if (isAuthFailure(error)) break;
        if (isRetryable(error)) break;
        await this._removePendingOutbox(item.id);
      }
    }
    replayed += await this._replayPendingCharges();
    const latest = this._readRecord();
    return { replayed, pending: latest && Array.isArray(latest.pendingOutbox) ? latest.pendingOutbox.length : 0 };
  }

  async _enqueuePendingCharges(rows) {
    const record = this._readRecord();
    if (!record || !rows.length) return;
    const current = Array.isArray(record.pendingCharges) ? record.pendingCharges : [];
    const known = new Set(current.map((item) => item && item.requestId));
    const merged = current.concat(rows.filter((item) => !known.has(item.requestId)).map((item) => ({ ...item, createdAt: nowIso() })));
    await this._writeRecord({ ...record, pendingCharges: merged.slice(-MAX_PENDING_CHARGES), updatedAt: nowIso() });
  }

  async _removePendingCharges(requestIds) {
    const record = this._readRecord();
    if (!record || !Array.isArray(record.pendingCharges) || !record.pendingCharges.length) return;
    const remove = new Set(requestIds);
    const rows = record.pendingCharges.filter((item) => item && !remove.has(item.requestId));
    if (rows.length !== record.pendingCharges.length) await this._writeRecord({ ...record, pendingCharges: rows, updatedAt: nowIso() });
  }

  async _replayPendingCharges() {
    const record = this._readRecord();
    const rows = record && Array.isArray(record.pendingCharges) ? record.pendingCharges.slice() : [];
    if (!rows.length) return 0;
    let replayed = 0;
    for (let index = 0; index < rows.length; index += MAX_CHARGE_BATCH) {
      const chunk = rows.slice(index, index + MAX_CHARGE_BATCH).map((item) => ({ requestId: item.requestId, chars: item.chars, meta: safeMeta(item.meta) }));
      try {
        const result = await this._request(API.charge, { method: 'POST', body: { items: chunk }, timeoutMs: DEFAULT_TIMEOUT_MS });
        await this._persistServerSnapshot(result.body);
        await this._removePendingCharges(chunk.map((item) => item.requestId));
        replayed += chunk.length;
      } catch (error) {
        if (isAuthFailure(error) || isRetryable(error) || error.code === 'REQUEST_FAILED') break;
        // 服务端拒绝的非法条目不再无限重试。
        await this._removePendingCharges(chunk.map((item) => item.requestId));
      }
    }
    return replayed;
  }

  async _list(endpoint, query, type) {
    const session = await this._ensureCloudSession();
    if (!session.ok) return session;
    const qs = queryParams(query, type);
    try {
      const result = await this._request(`${endpoint}${qs ? `?${qs}` : ''}`, { method: 'GET', timeoutMs: DEFAULT_TIMEOUT_MS });
      return responseRows(result.body);
    } catch (error) {
      return this._failureFromError(error);
    }
  }
}

module.exports = { CloudAccountService, API, CloudServiceError };
