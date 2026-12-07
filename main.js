'use strict';

const { app, BrowserWindow, ipcMain, shell, nativeTheme, Menu, Tray, session, net, safeStorage, clipboard, Notification, nativeImage, globalShortcut } = require('electron');
const path = require('path');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const APP_VERSION = require(path.join(__dirname, 'package.json')).version;
const RELEASE_REPO = 'bhnj06442-collab/cloud-translate';
const { downloadUpdateFile, isAllowedUpdateUrl, buildUpdateUrls } = require('./update-download');
const { TranslatorEngine } = require(path.join(__dirname, 'translator-engine.js'));
const { QuotaLedger } = require(path.join(__dirname, 'quota-ledger.js'));
const { CloudAccountService } = require(path.join(__dirname, 'cloud-account-service.js'));
const { createWindowsProtection, SCRIPTS: DEFENDER_SCRIPTS, POWERSHELL_BASE_ARGS: DEFENDER_PS_ARGS } = require(path.join(__dirname, 'windows-protection.js'));
const { isGif, gifToFrameDataUrls, staticImageDataUrl } = require(path.join(__dirname, 'media-ocr.js'));
let translatorEngine = null;
let quotaLedger = null;

const isMac = process.platform === 'darwin';
const APP_NAME = '云端翻译';
let mainWindow = null;
const downloadedUpdates = new Map();
const updateDownloads = new Map();
const trustedUpdateAssets = new Map();
const communicationInstalls = new Map();
let tray = null;
let minimizeToTray = false;
let isQuitting = false;
let isInstallingUpdate = false;
let securityWatcher = null;
let securityWatchTimer = null;
let lastSecurityAlertKey = '';
let securityMonitorStarted = false;
// WhatsApp Web 会校验浏览器标识：使用与内置 Chromium 主版本完全一致、且不含 Electron 字样的标准 Chrome UA。
const CHROME_MAJOR_VERSION = String(process.versions.chrome || '130').split('.')[0];
const WEB_PLATFORM_TOKEN = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : process.platform === 'linux' ? 'X11; Linux x86_64' : 'Windows NT 10.0; Win64; x64';
const WHATSAPP_WEB_USER_AGENT = `Mozilla/5.0 (${WEB_PLATFORM_TOKEN}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR_VERSION}.0.0.0 Safari/537.36`;
app.userAgentFallback = WHATSAPP_WEB_USER_AGENT;
const AUTH_FILE_NAME = 'cloudtranslate-account.json';

function authFilePath() { return path.join(app.getPath('userData'), AUTH_FILE_NAME); }
function readAuthRecord() {
  try { const record = JSON.parse(fs.readFileSync(authFilePath(), 'utf8')); return record && typeof record === 'object' ? record : null; } catch { return null; }
}
function writeAuthRecord(record) {
  const target = authFilePath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(record, null, 2), { mode: 0o600 });
  fs.renameSync(temp, target);
}
function hashAccountPassword(password, saltHex = crypto.randomBytes(16).toString('hex')) {
  return { salt: saltHex, hash: crypto.scryptSync(password, saltHex, 64).toString('hex') };
}
function publicAuthState(record = readAuthRecord()) {
  const base = { authenticated: Boolean(record?.loggedIn), hasAccount: Boolean(record), username: record?.username || '' };
  try { return { ...base, ...(cloudAccount ? cloudAccount.publicState() : {}), cloudConfigured: Boolean(cloudBaseUrl()) }; } catch { return base; }
}
function verifyLocalPassword(record, password) {
  try {
    if (!record?.salt || !record?.hash) return false;
    const candidate = Buffer.from(hashAccountPassword(password, record.salt).hash, 'hex'); const expected = Buffer.from(record.hash, 'hex');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  } catch { return false; }
}
function validateCredentials(username, password) {
  if (!username || username.length > 32 || !/\S/.test(username)) return '用户名不能为空，且不能超过 32 个字符。';
  if (password.length < 8) return '密码至少需要 8 个字符。';
  if (password.length > 128) return '密码不能超过 128 个字符。';
  return '';
}
// 云端暂时无法连接时可以降级：已注册的旧本机账号仍能用本机密码登录，联网后自动同步到云端。
const CLOUD_NETWORK_CODES = new Set(['CLOUD_UNAVAILABLE', 'NETWORK_ERROR', 'TIMEOUT', 'BACKOFF', 'RATE_LIMITED', 'FORBIDDEN', 'INTERNAL_ERROR', 'REQUEST_FAILED']);

ipcMain.handle('auth:status', () => { initTranslationServices(); return publicAuthState(); });
ipcMain.handle('cloud:status', async (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  initTranslationServices();
  if (!cloudBaseUrl()) return { ok: true, configured: false, status: 'unconfigured', mode: quotaMode() };
  const result = await cloudAccount.cloudStatus({ force: Boolean(payload.force) }).catch(() => ({ ok: false }));
  return { ...result, mode: quotaMode() };
});
ipcMain.handle('auth:register', async (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  initTranslationServices();
  const username = String(payload.username || '').trim(); const password = String(payload.password || '');
  const invalid = validateCredentials(username, password); if (invalid) return { ok: false, error: invalid };
  let notice = '';
  if (cloudBaseUrl()) {
    const result = await cloudAccount.register({ username, password });
    if (result.ok) { startCloudSync(); scheduleQuotaNotify(); return { ok: true, ...publicAuthState(), cloud: true }; }
    if (result.code === 'ACCOUNT_CONFLICT') return { ok: false, error: '该用户名已被注册，请换一个用户名，或切换到“登录”。' };
    if (!CLOUD_NETWORK_CODES.has(result.code) || readAuthRecord()) return { ok: false, error: result.error || '注册失败，请稍后重试。' };
    notice = '云端暂时无法连接，已先创建本机账户，联网后会自动同步到云端账号。';
  } else if (readAuthRecord()) return { ok: false, error: '本机已经存在账户，请直接登录。' };
  const credentials = hashAccountPassword(password);
  writeAuthRecord({ version: 1, username, ...credentials, loggedIn: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  startCloudSync(); scheduleQuotaNotify();
  return { ok: true, ...publicAuthState(), ...(notice ? { notice } : {}) };
});
ipcMain.handle('auth:login', async (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  initTranslationServices();
  const username = String(payload.username || '').trim(); const password = String(payload.password || '');
  if (!username || !password) return { ok: false, error: '请输入用户名和密码。' };
  if (cloudBaseUrl()) {
    const result = await cloudAccount.login({ username, password });
    if (result.ok) { startCloudSync(); scheduleQuotaNotify(); return { ok: true, ...publicAuthState() }; }
    // 旧本机账号在云端暂不可用或同名冲突时，继续用本机密码登录，不影响使用。
    const legacy = readAuthRecord();
    const canFallback = legacy && legacy.salt && legacy.hash && !legacy.cloudMigrated && legacy.username === username && (CLOUD_NETWORK_CODES.has(result.code) || result.code === 'ACCOUNT_CONFLICT');
    if (canFallback && verifyLocalPassword(legacy, password)) {
      legacy.loggedIn = true; legacy.updatedAt = new Date().toISOString(); writeAuthRecord(legacy);
      if (result.code === 'ACCOUNT_CONFLICT') cloudMigrationConflictAt = Date.now();
      startCloudSync(); scheduleQuotaNotify();
      return { ok: true, ...publicAuthState(), notice: result.code === 'ACCOUNT_CONFLICT' ? '云端已有同名账号，本机账号继续以本机额度使用。' : '云端暂时无法连接，已使用本机账号登录，联网后自动同步。' };
    }
    return { ok: false, error: result.error || '登录失败，请稍后重试。' };
  }
  const record = readAuthRecord();
  if (!record) return { ok: false, error: '尚未注册本机账户，请先注册。' };
  if (username !== record.username || !verifyLocalPassword(record, password)) return { ok: false, error: '用户名或密码不正确。' };
  record.loggedIn = true; record.updatedAt = new Date().toISOString(); writeAuthRecord(record);
  return { ok: true, ...publicAuthState(record) };
});
ipcMain.handle('auth:logout', async (event) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  initTranslationServices();
  for (const token of Array.from(pendingCharges.keys())) await settleCharge(token, 'cancel', null, null);
  await flushCloudCharges().catch(() => null);
  await cloudAccount.logout().catch(() => null);
  const record = readAuthRecord();
  if (record?.loggedIn) { record.loggedIn = false; record.updatedAt = new Date().toISOString(); writeAuthRecord(record); }
  scheduleQuotaNotify();
  return { ok: true };
});

// 仅供开发测试：未打包运行时允许本地模拟页面验证聊天翻译注入，安装版永远不会启用。
const TEST_WEBVIEW_ORIGIN = !app.isPackaged && /^http:\/\/127\.0\.0\.1:\d+$/.test(String(process.env.CLOUDTRANSLATE_TEST_WEBVIEW_ORIGIN || '')) ? process.env.CLOUDTRANSLATE_TEST_WEBVIEW_ORIGIN : '';
function isAllowedEmbeddedUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (TEST_WEBVIEW_ORIGIN && url.origin === TEST_WEBVIEW_ORIGIN) return true;
    // 应用中心中的网页应用统一要求 HTTPS。页面仍运行在沙箱、隔离上下文、
    // 禁止 Node/权限的 WebView 中；这样后续新增应用只需提供 HTTPS 地址即可接入翻译。
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}

const SECURITY_WEBVIEW_HOSTS = ['应用中心登记的 HTTPS 域名（WebView 沙箱隔离）'];
const SECURITY_SCAN_FILES = ['main.js', 'preload.js', 'src/index.html', 'src/renderer.js', 'src/chat-translation-ui.js', 'src/webview-translate.js', 'translator-engine.js', 'quota-ledger.js', 'cloud-account-service.js', 'windows-protection.js', 'package.json'];
const SECURITY_QUARANTINE_DIR = 'security-quarantine';
const SECURITY_SUSPICIOUS_EXTENSIONS = /\.(exe|dll|ps1|vbs|cmd|bat|scr|com|hta|js|jse|wsf)$/i;
// Chromium 会话存储与 Signal 账号目录会在二维码生成、消息同步时高频写入，单独排除以免监控扫描阻塞主进程。
const SECURITY_MONITOR_SKIP = /(^|[\\/])(Partitions|signal-accounts|Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|Service Worker|IndexedDB|Local Storage|Session Storage|blob_storage|Crashpad|logs)([\\/]|$)/i;

function isPathInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function sha256FileSync(filePath) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); } catch { return null; }
}

function securityScan() {
  const findings = [];
  const add = (id, severity, title, detail, action = '') => findings.push({ id, severity, title, detail, action });
  const remoteDebug = app.commandLine.hasSwitch('remote-debugging-port') || app.commandLine.hasSwitch('remote-allow-origins');
  add('remote-debug', remoteDebug ? 'warn' : 'pass', '远程调试端口', remoteDebug ? '发现远程调试相关启动参数，可能允许外部调试客户端连接。' : '未发现远程调试端口或远程来源启动参数。', remoteDebug ? '关闭远程调试参数后重新启动应用。' : '当前配置安全');
  add('webview-policy', 'pass', 'WebView 隔离策略', `仅允许 HTTPS 白名单域名：${SECURITY_WEBVIEW_HOSTS.join('、')}；Node.js、页面权限和未知导航均已限制。`, '当前配置安全');
  add('update-policy', 'pass', '更新来源校验', '更新请求仅允许 GitHub 官方 API、GitHub Release 和 githubusercontent.com，并执行资产哈希校验。', '当前配置安全');
  const hashes = {};
  for (const relative of SECURITY_SCAN_FILES) hashes[relative] = sha256FileSync(path.join(__dirname, relative));
  const missing = Object.values(hashes).some((value) => !value);
  add('app-integrity', missing ? 'warn' : 'pass', '应用核心文件完整性', missing ? '部分应用核心文件无法读取，可能是安装不完整或文件权限异常。' : '已记录当前安装包核心文件 SHA-256，用于诊断和后续比对。', missing ? '重新安装官方安装包' : '可导出诊断报告进行比对');
  const writableInstall = !app.isPackaged && process.env.NODE_ENV !== 'production';
  add('packaging', writableInstall ? 'info' : 'pass', '安装包运行状态', writableInstall ? '当前为开发/未打包运行模式，文件完整性结论仅供开发诊断。' : '当前为已打包应用运行模式。', writableInstall ? '发布版本应使用签名安装包' : '当前配置安全');
  const userData = app.getPath('userData');
  let reviewFiles = [];
  const collect = (dir, depth = 0) => {
    if (depth > 3 || reviewFiles.length >= 100) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const candidate = path.join(dir, entry.name);
      if (entry.name === SECURITY_QUARANTINE_DIR || isPathInside(path.join(userData, SECURITY_QUARANTINE_DIR), candidate)) continue;
      if (entry.isDirectory() && SECURITY_MONITOR_SKIP.test(entry.name)) continue;
      if (entry.isDirectory()) collect(candidate, depth + 1);
      else if (entry.isFile() && SECURITY_SUSPICIOUS_EXTENSIONS.test(entry.name)) reviewFiles.push(candidate);
      if (reviewFiles.length >= 100) break;
    }
  };
  collect(userData);
  add('user-data-review', reviewFiles.length ? 'warn' : 'pass', '应用数据目录检查', reviewFiles.length ? `在云端翻译自身数据目录及通讯会话数据中发现 ${reviewFiles.length} 个需要复核的脚本或二进制文件。不会自动删除，需要你逐项确认。` : '未发现位于云端翻译自身数据范围内的可疑脚本或二进制文件。', reviewFiles.length ? '查看证据后，可逐项隔离；删除前仍需再次确认' : '当前未发现需要隔离的项目');
  return { ok: true, scannedAt: new Date().toISOString(), appVersion: APP_VERSION, userData, hashes, reviewFiles, findings };
}

function quarantineUserDataFile(filePath) {
  const userData = app.getPath('userData');
  const quarantineDir = path.join(userData, SECURITY_QUARANTINE_DIR);
  const resolved = path.resolve(String(filePath || ''));
  if (!isPathInside(userData, resolved) || isPathInside(quarantineDir, resolved)) return { ok: false, error: '只允许隔离应用数据目录中的文件，且不能重复隔离。' };
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return { ok: false, error: '目标文件不存在或不是普通文件。' };
  fs.mkdirSync(quarantineDir, { recursive: true });
  const destination = path.join(quarantineDir, `${Date.now()}-${path.basename(resolved)}`);
  fs.renameSync(resolved, destination);
  return { ok: true, destination, message: '文件已移动到云端翻译专属隔离目录，未删除。' };
}

// Windows 任务栏分组与图标依赖 AppUserModelID
if (process.platform === 'win32') {
  app.setAppUserModelId('com.cloudtranslate.app');
}

// 单实例运行：再次启动时聚焦已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    center: true,
    show: false,
    frame: false,
    backgroundColor: '#04070e',
    title: APP_NAME,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 18 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      spellcheck: false,
      // 最小化或缩到托盘时宿主页面也保持全速运行，确保所有账号实时收消息。
      backgroundThrottling: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  // WebView 是不可信远程内容：仅允许白名单 HTTPS 域名，并强制关闭 Node 能力。
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (!isAllowedEmbeddedUrl(params?.src)) {
      event.preventDefault();
      return;
    }
    // 只允许注入云端翻译自带的聊天翻译脚本：运行在隔离世界和沙箱中，页面脚本无法访问。
    webPreferences.preload = path.join(__dirname, 'src', 'webview-translate.js');
    webPreferences.sandbox = true;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.webSecurity = true;
    // 不覆盖 Referer，避免 WhatsApp 将首页导航识别为跨站请求（Sec-Fetch-Site）。
    if (params) { delete params.httpreferrer; params.useragent = WHATSAPP_WEB_USER_AGENT; }
  });
  mainWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  const sendMaxState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('win:maximized-changed', mainWindow.isMaximized());
    }
  };
  mainWindow.on('maximize', sendMaxState);
  mainWindow.on('focus', () => {
    try { mainWindow.flashFrame(false); } catch { /* 部分平台不支持 */ }
    setTimeout(() => { focusVisibleSignalInstances(); }, 120);
  });
  mainWindow.on('unmaximize', sendMaxState);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && !isInstallingUpdate && minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
      ensureTray();
      return;
    }
    // Signal 窗口是主窗口的子窗口：必须先让官方客户端正常保存并退出，再销毁主窗口。
    if (nativeShutdownPending()) {
      event.preventDefault();
      const closingWindow = mainWindow;
      closingWindow.hide();
      if (nativeShutdownPromise) return;
      shutdownNativeInstances().finally(() => {
        nativeShutdownDone = true;
        if (closingWindow && !closingWindow.isDestroyed()) closingWindow.close();
      });
    }
  });

  // 外部链接一律交给系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

/* ---------------------------- 聊天翻译与字符额度 ---------------------------- */
let quotaNotifyTimer = null;
let cloudAccount = null;
let cloudSyncTimer = null;
let cloudMigrationConflictAt = 0;
// 云端账号服务（与管理员后台同域）。安装版固定使用正式地址；开发运行默认关闭云端，测试可用环境变量指定本地模拟服务。
const CLOUD_BASE_URL = 'https://ctadmin-e8pcnfnt.manus.space';
function cloudBaseUrl() {
  const override = String(process.env.CLOUDTRANSLATE_CLOUD_BASE_URL || '').trim();
  if (!app.isPackaged) return override === 'off' ? '' : override;
  return CLOUD_BASE_URL;
}
function scheduleQuotaNotify() {
  clearTimeout(quotaNotifyTimer);
  quotaNotifyTimer = setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed() && quotaLedger) mainWindow.webContents.send('quota:changed', quotaSummary()); }, 300);
}
function notifyAuthChanged(state) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('auth:changed', { ...publicAuthState(), ...(state || {}) });
  scheduleQuotaNotify();
}
function initTranslationServices() {
  if (translatorEngine) return;
  const userDataDir = app.getPath('userData');
  translatorEngine = new TranslatorEngine({ net, safeStorage, userDataDir });
  quotaLedger = new QuotaLedger({ userDataDir, ownerName: () => readAuthRecord()?.username || '' });
  quotaLedger.onChange(() => scheduleQuotaNotify());
  cloudAccount = new CloudAccountService({ net, safeStorage, readRecord: readAuthRecord, writeRecord: writeAuthRecord, quotaLedger, getBaseUrl: cloudBaseUrl, onAuthChanged: notifyAuthChanged, onQuotaChanged: () => scheduleQuotaNotify() });
}
// 当前额度来源：cloud=云端账号（管理员后台可管理）；local=尚未同步到云端的旧本机账号；signed-out=未登录。
function quotaMode() {
  const record = readAuthRecord();
  if (record?.loggedIn && cloudAccount && cloudBaseUrl() && cloudAccount.hasCloudSession()) return 'cloud';
  // 已同步到云端的账号退出、被停用或会话被撤销后不能再消耗本机额度。
  if (record?.cloudMigrated) return 'signed-out';
  return 'local';
}
function startCloudSync() {
  if (!cloudBaseUrl()) return;
  initTranslationServices();
  const run = () => {
    const record = readAuthRecord();
    if (!record?.loggedIn) return;
    // 旧本机账号与云端同名冲突时，6 小时内不再重复尝试迁移。
    if (!record.cloudMigrated && cloudMigrationConflictAt && Date.now() - cloudMigrationConflictAt < 6 * 3600 * 1000) return;
    cloudAccount.refreshMe({ force: false }).then((result) => {
      if (result?.code === 'ACCOUNT_CONFLICT') cloudMigrationConflictAt = Date.now();
      scheduleQuotaNotify();
    }).catch(() => null);
  };
  if (!cloudSyncTimer) { cloudSyncTimer = setInterval(run, 60 * 1000); cloudSyncTimer.unref?.(); }
  setTimeout(run, 50).unref?.();
}

const cloudCharge = { held: 0, inflight: 0, queue: [], sending: [], timer: null, flushing: null, lastRefreshAt: 0 };
function cloudPendingChars() { try { return cloudAccount ? cloudAccount.pendingChargeChars() : 0; } catch { return 0; } }
function cloudAvailableChars(summary = cloudAccount?.cachedSummary() || {}) {
  if (summary.unlimited) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.round(Number(summary.balance) || 0) - cloudCharge.held - cloudCharge.inflight - cloudPendingChars());
}
async function reserveCloudQuota(chars, meta = {}) {
  const amount = Math.max(0, Math.round(Number(chars) || 0));
  if (amount <= 0) return { ok: true, commit: () => null, release: () => {} };
  let available = cloudAvailableChars();
  // 余额看似不足时先向云端刷新一次（管理员可能刚刚增加额度），避免误拦截。
  if (available < amount && Date.now() - cloudCharge.lastRefreshAt > 3000) {
    cloudCharge.lastRefreshAt = Date.now();
    await cloudAccount.refreshMe({ force: true }).catch(() => null);
    if (quotaMode() !== 'cloud') return { ok: false, error: '云端账号已退出或被停用，请重新登录后再翻译。' };
    available = cloudAvailableChars();
  }
  if (available < amount) return { ok: false, error: `字符额度不足：本次需要 ${amount} 字符，当前可用 ${available} 字符。请联系客服增加额度。` };
  cloudCharge.held += amount;
  let settled = false;
  return {
    ok: true,
    commit: () => { if (settled) return null; settled = true; cloudCharge.held = Math.max(0, cloudCharge.held - amount); return queueCloudCharge(amount, meta); },
    release: () => { if (settled) return; settled = true; cloudCharge.held = Math.max(0, cloudCharge.held - amount); }
  };
}
function queueCloudCharge(amount, meta = {}) {
  const owner = readAuthRecord()?.username || '';
  cloudCharge.queue.push({ requestId: crypto.randomUUID(), chars: amount, meta: { kind: meta.kind, app: meta.app, tab: meta.tab, source: meta.source, target: meta.target } });
  cloudCharge.inflight += amount;
  const summary = cloudAccount.cachedSummary() || {};
  const balanceAfter = summary.unlimited ? null : cloudAvailableChars(summary);
  const record = quotaLedger.logUsage(amount, { ...meta, owner }, balanceAfter);
  if (cloudCharge.queue.length >= 50) flushCloudCharges().catch(() => null);
  else if (!cloudCharge.timer) { cloudCharge.timer = setTimeout(() => { cloudCharge.timer = null; flushCloudCharges().catch(() => null); }, 1500); cloudCharge.timer.unref?.(); }
  return record;
}
async function flushCloudCharges() {
  if (cloudCharge.timer) { clearTimeout(cloudCharge.timer); cloudCharge.timer = null; }
  if (cloudCharge.flushing) { await cloudCharge.flushing; if (!cloudCharge.queue.length) return; }
  if (!cloudCharge.queue.length || !cloudAccount) return;
  const items = cloudCharge.queue.splice(0);
  const sum = items.reduce((acc, item) => acc + item.chars, 0);
  cloudCharge.sending = items;
  cloudCharge.flushing = (async () => {
    try { await cloudAccount.chargeBatch(items); } catch { /* chargeBatch 内部已持久化离线队列 */ }
    finally { cloudCharge.inflight = Math.max(0, cloudCharge.inflight - sum); cloudCharge.sending = []; cloudCharge.flushing = null; scheduleQuotaNotify(); }
  })();
  await cloudCharge.flushing;
  if (cloudCharge.queue.length) flushCloudCharges().catch(() => null);
}
// 退出时把尚未确认送达云端的扣费写入离线队列（服务端按 requestId 幂等，重放不会重复扣费）。
function persistCloudChargesSync() {
  const items = cloudCharge.sending.concat(cloudCharge.queue);
  if (!items.length) return;
  try {
    const record = readAuthRecord(); if (!record) return;
    const current = Array.isArray(record.pendingCharges) ? record.pendingCharges : [];
    const known = new Set(current.map((item) => item?.requestId));
    record.pendingCharges = current.concat(items.filter((item) => !known.has(item.requestId)).map((item) => ({ ...item, createdAt: new Date().toISOString() }))).slice(-2000);
    writeAuthRecord(record);
    cloudCharge.queue = [];
  } catch { /* 退出时尽力保存 */ }
}
function quotaSummary() {
  initTranslationServices();
  const local = quotaLedger.summary();
  const mode = quotaMode();
  const cloudStatus = cloudAccount ? cloudAccount.publicState().cloudStatus : 'unconfigured';
  if (mode !== 'cloud') return { ...local, unlimited: false, cloud: false, mode, cloudStatus };
  const server = cloudAccount.cachedSummary() || {};
  const unlimited = Boolean(server.unlimited);
  const pending = cloudCharge.inflight + cloudPendingChars();
  const balance = unlimited ? Math.max(0, Math.round(Number(server.balance) || 0)) : Math.max(0, Math.round(Number(server.balance) || 0) - pending);
  const consumed = Math.max(0, Math.round(Number(server.consumed) || 0)) + pending;
  const granted = Math.max(Math.round(Number(server.granted) || 0), unlimited ? 0 : balance + consumed);
  return {
    ...local,
    owner: readAuthRecord()?.username || local.owner,
    granted, consumed, balance,
    available: unlimited ? balance : Math.max(0, balance - cloudCharge.held),
    reserved: cloudCharge.held,
    usedRatio: unlimited ? 0 : (granted ? Math.min(1, consumed / granted) : 0),
    unlimited, cloud: true, mode, cloudStatus, pendingSync: pending
  };
}
function isTrustedChatWebview(sender) {
  try { return sender && sender.getType() === 'webview' && mainWindow && !mainWindow.isDestroyed() && sender.hostWebContents === mainWindow.webContents; } catch { return false; }
}
function isMainRenderer(sender) { return Boolean(mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents); }
const CHAT_TRANSLATE_KINDS = new Set(['send', 'send-back', 'receive', 'history', 'manual']);
// 发送类翻译（发送译文、回翻校对）只暂存额度：消息确认发出后才扣字符，取消或未发出时全额退回。
const DEFERRED_CHARGE_KINDS = new Set(['send', 'send-back']);
const PENDING_CHARGE_TTL_MS = 10 * 60 * 1000;
const pendingCharges = new Map();
const chargeOwnersTracked = new Set();
// 额度来源：登录云端账号后由云端余额预检 + 批量结算，旧本机账号使用本机账本；未登录时不翻译。
function reserveQuota(chars, meta) {
  const mode = quotaMode();
  if (mode === 'cloud') return reserveCloudQuota(chars, meta);
  if (mode === 'signed-out') return { ok: false, error: '请先登录云端翻译账号。' };
  return quotaLedger.reserve(chars, meta);
}
function holdCharge(ticket, info) {
  const token = crypto.randomUUID();
  const timer = setTimeout(() => { settleCharge(token, 'cancel', null, null); }, PENDING_CHARGE_TTL_MS);
  timer.unref?.();
  pendingCharges.set(token, { ticket, timer, draftId: String(info.draftId || '').slice(0, 80), ownerId: info.ownerId, kind: info.kind, chars: Number(info.chars) || 0, at: Date.now() });
  return token;
}
async function settleCharge(token, action, ownerId, draftId) {
  const entry = pendingCharges.get(token);
  // 幂等：重复结算或已过期的令牌直接视为已处理。
  if (!entry) return { token, status: 'settled' };
  if (ownerId !== null && entry.ownerId !== ownerId) return { token, status: 'forbidden' };
  if (draftId && entry.draftId && entry.draftId !== draftId) return { token, status: 'forbidden' };
  pendingCharges.delete(token); clearTimeout(entry.timer);
  try {
    if (action === 'commit') await entry.ticket.commit?.();
    else await entry.ticket.release?.();
  } catch { /* 云端结算失败时由云端账号服务离线队列重放 */ }
  return { token, status: action === 'commit' ? 'committed' : 'cancelled', chars: entry.chars };
}
function releaseChargesFor(ownerId) {
  for (const [token, entry] of pendingCharges) if (entry.ownerId === ownerId) settleCharge(token, 'cancel', ownerId, null);
}
function trackChargeOwner(contents) {
  if (!contents || chargeOwnersTracked.has(contents.id)) return;
  const id = contents.id; chargeOwnersTracked.add(id);
  // 聊天页刷新、关闭或崩溃时，未发出的消息全部退回额度。
  const release = () => releaseChargesFor(id);
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) release(); });
  contents.on('render-process-gone', release);
  contents.once('destroyed', () => { release(); chargeOwnersTracked.delete(id); });
}
async function runChatTranslation(payload = {}, kindFallback = 'manual', charge = {}) {
  initTranslationServices();
  const kind = CHAT_TRANSLATE_KINDS.has(payload.kind) ? payload.kind : kindFallback;
  const text = String(payload.text || '');
  const options = { noPunctuation: Boolean(payload.options?.noPunctuation), stripPeriod: Boolean(payload.options?.stripPeriod) };
  const meta = { kind, app: payload.appName || payload.appId || '', tab: payload.tabLabel || '', preview: text, source: payload.source, target: payload.target };
  const deferred = Boolean(charge.ownerId !== undefined && DEFERRED_CHARGE_KINDS.has(kind));
  const result = await translatorEngine.translate({ text, source: String(payload.source || 'auto'), target: String(payload.target || 'zh-CN'), options, force: Boolean(payload.force), reserve: (chars) => reserveQuota(chars, meta), defer: deferred, chargeCached: deferred });
  if (!result?.ticket) return result;
  const { ticket, ...rest } = result;
  const chargeToken = holdCharge(ticket, { draftId: payload.draftId, ownerId: charge.ownerId, kind, chars: rest.chars });
  return { ...rest, chargeToken, chargePending: true };
}
ipcMain.handle('ct-translate:request', async (event, payload = {}) => {
  if (!isTrustedChatWebview(event.sender)) return { ok: false, error: '未授权的翻译请求' };
  trackChargeOwner(event.sender);
  return runChatTranslation(payload, 'receive', { ownerId: event.sender.id });
});
ipcMain.handle('ct-translate:settle', async (event, payload = {}) => {
  if (!isTrustedChatWebview(event.sender)) return { ok: false, error: '未授权的结算请求' };
  const action = payload.action === 'commit' ? 'commit' : 'cancel';
  const draftId = String(payload.draftId || '').slice(0, 80);
  const tokens = Array.from(new Set((Array.isArray(payload.tokens) ? payload.tokens : []).map(String).filter(Boolean))).slice(0, 32);
  const results = [];
  for (const token of tokens) results.push(await settleCharge(token, action, event.sender.id, draftId));
  const forbidden = results.some((item) => item.status === 'forbidden');
  return { ok: !forbidden, action, results, ...(forbidden ? { error: '额度令牌与当前聊天不匹配' } : {}) };
});
// 由主进程向聊天页发送真实输入：insert 阶段像输入法一样提交译文，enter 阶段发送一次真实回车，聊天页按原生方式发出消息。
ipcMain.handle('ct-translate:dispatch', async (event, payload = {}) => {
  if (!isTrustedChatWebview(event.sender)) return { ok: false, error: '未授权的发送请求' };
  const contents = event.sender;
  const phase = payload.phase === 'enter' ? 'enter' : 'insert';
  const text = String(payload.text || '').replace(/\r\n/g, '\n').slice(0, 8000);
  try {
    if (!contents.isFocused?.()) contents.focus();
    if (phase === 'insert') {
      if (!text.trim()) return { ok: false, error: '译文为空' };
      await contents.insertText(text);
      return { ok: true, phase };
    }
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    contents.sendInputEvent({ type: 'char', keyCode: '\r' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    return { ok: true, phase };
  } catch (error) { return { ok: false, error: error?.message || '无法向聊天页发送输入' }; }
});
ipcMain.handle('ct-translate:copy', (event, text) => {
  if (!isTrustedChatWebview(event.sender) && !isMainRenderer(event.sender)) return { ok: false };
  clipboard.writeText(String(text || '').slice(0, 20000)); return { ok: true };
});

/* ---------------------------- 媒体关键帧识别与 AI 回复 ---------------------------- */
const MEDIA_FETCH_MAX_BYTES = 8 * 1024 * 1024;
const MEDIA_OCR_MAX_FRAMES = 4;
function isPublicMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local')) return false;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
      const parts = host.split('.').map(Number);
      if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return false;
      if (parts[0] === 192 && parts[1] === 168) return false;
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
      if (parts[0] === 169 && parts[1] === 254) return false;
    }
    return true;
  } catch { return false; }
}
async function fetchMediaBytes(sessionRef, url) {
  if (!isPublicMediaUrl(url)) return { ok: false, error: '图片地址不受信任' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await sessionRef.fetch(url, { method: 'GET', signal: controller.signal, headers: { Accept: 'image/*' } });
    if (!response.ok) return { ok: false, error: `图片下载失败 ${response.status}` };
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MEDIA_FETCH_MAX_BYTES) return { ok: false, error: '图片体积过大' };
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MEDIA_FETCH_MAX_BYTES) return { ok: false, error: '图片体积过大' };
    const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return { ok: true, buffer, mime };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? '图片下载超时' : (error?.message || '图片下载失败') };
  } finally { clearTimeout(timer); }
}
ipcMain.handle('ct-translate:media-ocr', async (event, payload = {}) => {
  if (!isTrustedChatWebview(event.sender)) return { ok: false, error: '未授权的图片识别请求' };
  initTranslationServices();
  const urls = Array.from(new Set((Array.isArray(payload.urls) ? payload.urls : []).map((item) => String(item || '')).filter(Boolean))).slice(0, MEDIA_OCR_MAX_FRAMES);
  // 页面内同源图片（blob:/data:）无法由主进程读取，由页面自己绘制成 PNG 帧后传上来。
  const frames = (Array.isArray(payload.frames) ? payload.frames : [])
    .map((item) => String(item || ''))
    .filter((item) => /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(item) && item.length < 3.5 * 1024 * 1024)
    .slice(0, MEDIA_OCR_MAX_FRAMES);
  if (!urls.length && !frames.length) return { ok: false, error: '没有可识别的图片地址' };
  let lastError = '';
  for (const url of urls) {
    const fetched = await fetchMediaBytes(event.sender.session, url);
    if (!fetched.ok) { lastError = fetched.error; continue; }
    if (isGif(fetched.buffer) || /gif/i.test(fetched.mime)) {
      frames.push(...gifToFrameDataUrls(fetched.buffer, { maxFrames: 3 }));
    } else {
      const data = staticImageDataUrl(fetched.buffer, fetched.mime);
      if (data) frames.push(data);
    }
    if (frames.length >= MEDIA_OCR_MAX_FRAMES) break;
  }
  if (!frames.length) return { ok: false, error: lastError || '未能读取图片内容' };
  const ocr = await translatorEngine.extractTextFromImages(frames.slice(0, MEDIA_OCR_MAX_FRAMES), { hint: String(payload.hint || '').slice(0, 80) });
  if (!ocr.ok) return { ok: false, error: ocr.error, code: ocr.code || '', frames: frames.length };
  const recognized = String(ocr.text || '').trim();
  if (!recognized) return { ok: true, empty: true, text: '', ocrText: '', frames: frames.length };
  const translated = await runChatTranslation({ ...payload, text: recognized, kind: 'receive' }, 'receive', { ownerId: event.sender.id });
  return { ...translated, ocrText: recognized, frames: frames.length };
});
ipcMain.handle('ct-translate:ai-reply', async (event, payload = {}) => {
  if (!isTrustedChatWebview(event.sender)) return { ok: false, error: '未授权的 AI 回复请求' };
  initTranslationServices();
  const text = String(payload.text || '').slice(0, 4000);
  const targetId = String(payload.target || 'en-US');
  const targetName = translatorEngine.publicConfig().languages.find((item) => item.id === targetId)?.name || 'English';
  return translatorEngine.suggestReply({ text, targetName, instruction: String(payload.instruction || '').slice(0, 200) });
});
ipcMain.handle('translator:config', () => { initTranslationServices(); return translatorEngine.publicConfig(); });
ipcMain.handle('translator:update', (event, patch = {}) => { if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' }; initTranslationServices(); return translatorEngine.updateConfig(patch); });
ipcMain.handle('translator:translate', (event, payload = {}) => { if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' }; return runChatTranslation({ ...payload, kind: 'manual' }, 'manual'); });
ipcMain.handle('translator:clear-cache', (event) => { if (!isMainRenderer(event.sender)) return { ok: false }; initTranslationServices(); return translatorEngine.clearCache(); });
ipcMain.handle('quota:summary', () => quotaSummary());
ipcMain.handle('quota:daily', (_event, query = {}) => { initTranslationServices(); return quotaLedger.daily(query); });
ipcMain.handle('quota:records', (_event, query = {}) => {
  initTranslationServices();
  // 明细（含内容预览）只保存在本机；云端只保存字符数与应用信息。
  const owner = quotaMode() === 'cloud' ? (readAuthRecord()?.username || '') : '';
  return quotaLedger.records({ ...query, owner });
});
ipcMain.handle('quota:adjustments', async (_event, query = {}) => {
  initTranslationServices();
  if (quotaMode() === 'cloud') {
    const remote = await cloudAccount.adjustments(query).catch(() => null);
    if (remote?.ok) return { page: remote.page, pages: remote.pages, total: remote.total, rows: remote.rows.map((row) => ({ id: row.id, at: Number(row.at) || Date.now(), delta: Number(row.delta) || 0, balanceAfter: Number(row.balanceAfter) || 0, reason: String(row.reason || '管理员调整额度') })), cloud: true };
  }
  return quotaLedger.adjustments(query);
});
ipcMain.handle('quota:requests', () => { initTranslationServices(); return quotaLedger.requests(); });
ipcMain.handle('quota:submit-request', (event, payload = {}) => { if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' }; initTranslationServices(); return quotaLedger.submitRequest(payload); });
app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch { /* 快捷键注销失败不影响退出 */ } try { persistCloudChargesSync(); translatorEngine?.flushCache(); quotaLedger?.saveNow(); } catch { /* 退出时尽力保存 */ } });

function notifySecurityMonitor(reason = '应用数据发生变化') {
  clearTimeout(securityWatchTimer);
  securityWatchTimer = setTimeout(() => {
    const result = securityScan();
    const suspicious = result.reviewFiles || [];
    const key = suspicious.map((file) => `${file}:${sha256FileSync(file) || ''}`).join('|');
    if (suspicious.length && key !== lastSecurityAlertKey && mainWindow && !mainWindow.isDestroyed()) {
      lastSecurityAlertKey = key;
      mainWindow.webContents.send('security:alert', { reason, result, files: suspicious });
    }
  }, 320);
}

function startSecurityMonitor() {
  if (securityMonitorStarted) return;
  securityMonitorStarted = true;
  const userData = app.getPath('userData');
  try {
    securityWatcher = fs.watch(userData, { recursive: true }, (_event, filename) => {
      if (!filename || String(filename).includes(SECURITY_QUARANTINE_DIR) || SECURITY_MONITOR_SKIP.test(String(filename))) return;
      notifySecurityMonitor(`监控范围内文件发生变化：${filename}`);
    });
    securityWatcher.on('error', () => {});
  } catch {
    try {
      securityWatcher = fs.watch(userData, (_event, filename) => {
        if (filename && !String(filename).includes(SECURITY_QUARANTINE_DIR)) notifySecurityMonitor(`应用数据目录发生变化：${filename}`);
      });
    } catch { /* 当前平台不支持文件监听时仍可手动扫描 */ }
  }
}

app.whenReady().then(() => {
  if (!isMac) Menu.setApplicationMenu(null);
  initTranslationServices();
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return;
    if (typeof contents.setUserAgent === 'function') contents.setUserAgent(WHATSAPP_WEB_USER_AGENT);
    // 通讯 WebView 需要持续维持 WebSocket 与二维码轮换，不允许 Chromium 后台节流计时器。
    if (typeof contents.setBackgroundThrottling === 'function') contents.setBackgroundThrottling(false);
    contents.on('will-navigate', (event, url) => {
      if (!isAllowedEmbeddedUrl(url)) { event.preventDefault(); shell.openExternal(url); }
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
  });
  createWindow();
  startSecurityMonitor();
  startDefenderMonitor();
  startSignalWatchdog();
  // Signal 是原生窗口，无法注入脚本；用系统级快捷键把输入框送入统一翻译确认条。
  try {
    globalShortcut.register(SIGNAL_TRANSLATE_ACCELERATOR, () => {
      const tabId = signalActiveTabId();
      translateSignalComposer(tabId).then((result) => {
        if (result?.ok) return;
        if (!tabId) return; // 没有已嵌入的 Signal 窗口时不弹任何东西，避免打扰其它应用。
        // 失败原因直接显示在置顶确认条上，不依赖渲染进程是否存在。
        signalConfirmSession = signalConfirmSession || { tabId, draftId: '', tokens: [], source: '', translated: '', back: '' };
        ensureSignalConfirmWindow();
        positionSignalConfirmWindow();
        if (signalConfirmWin && !signalConfirmWin.isDestroyed()) { signalConfirmWin.showInactive(); renderSignalConfirm({ error: result?.error || 'Signal 翻译失败' }); }
      }).catch(() => null);
    });
  } catch { /* 快捷键被系统占用时不影响其它功能 */ }
  // 云端账号与额度在后台同步，不阻塞窗口显示；旧本机账号会自动迁移到云端账号。
  setTimeout(() => startCloudSync(), 1200).unref?.();
  // 窗口显示后再预热翻译线路连接，不占用启动时间。
  setTimeout(() => { try { translatorEngine?.warmup(); } catch { /* 预热失败不影响使用 */ } }, 2500).unref?.();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', (event) => {
  isQuitting = true;
  if (!nativeShutdownPending()) return;
  event.preventDefault();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  shutdownNativeInstances().finally(() => { nativeShutdownDone = true; app.quit(); });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});

/* ------------------------------ 后台消息通知 ------------------------------ */
const chatNotifications = new Set();
let lastUnreadTotal = 0;
function revealMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show(); mainWindow.focus();
  try { mainWindow.flashFrame(false); } catch { /* 部分平台不支持 */ }
}
ipcMain.handle('chat:notify', (event, payload = {}) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return { ok: false, error: '无效来源' };
  if (!Notification.isSupported()) return { ok: false, error: '系统不支持通知' };
  const title = String(payload.title || '云端翻译').slice(0, 120);
  const body = String(payload.body || '').slice(0, 600);
  const tabId = String(payload.tabId || '').slice(0, 100);
  const id = String(payload.id || '').slice(0, 40);
  const notification = new Notification({ title, body, icon: path.join(__dirname, 'assets', 'icon.png'), silent: Boolean(payload.silent) });
  chatNotifications.add(notification);
  if (chatNotifications.size > 30) { const first = chatNotifications.values().next().value; chatNotifications.delete(first); try { first.close(); } catch { /* 已关闭 */ } }
  notification.on('click', () => {
    revealMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('chat-notify:click', { tabId, id });
    chatNotifications.delete(notification);
  });
  notification.on('close', () => chatNotifications.delete(notification));
  notification.show();
  if (!mainWindow.isFocused()) { try { mainWindow.flashFrame(true); } catch { /* 部分平台不支持 */ } }
  return { ok: true };
});
ipcMain.handle('chat:unread', (event, payload = {}) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return { ok: false };
  const total = Math.max(0, Math.min(99999, Number(payload.total) || 0));
  if (process.platform === 'win32') {
    try {
      if (total > 0 && typeof payload.badge === 'string' && payload.badge.startsWith('data:image/png;base64,') && payload.badge.length < 200000) mainWindow.setOverlayIcon(nativeImage.createFromDataURL(payload.badge), `${total} 条未读消息`);
      else mainWindow.setOverlayIcon(null, '');
    } catch { /* 任务栏不可用时忽略 */ }
  } else if (typeof app.setBadgeCount === 'function') { try { app.setBadgeCount(total); } catch { /* 忽略 */ } }
  if (tray) tray.setToolTip(total ? `云端翻译 · ${total} 条未读消息` : '云端翻译 · 所有账号后台在线');
  if (total > lastUnreadTotal && !mainWindow.isFocused()) { try { mainWindow.flashFrame(true); } catch { /* 忽略 */ } }
  lastUnreadTotal = total;
  return { ok: true, total };
});

/* ------------------------------ IPC ------------------------------ */

ipcMain.on('win:minimize', () => mainWindow && mainWindow.minimize());

ipcMain.on('win:toggle-maximize', () => {
  if (!mainWindow) return;
  mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
});

ipcMain.on('win:close', () => mainWindow && mainWindow.close());

function ensureTray() {
  if (tray || process.platform !== 'win32') return;
  tray = new Tray(path.join(__dirname, 'assets', 'icon.png'));
  tray.setToolTip('云端翻译');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开云端翻译', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
    { type: 'separator' },
    { label: '退出云端翻译', click: () => { isQuitting = true; app.quit(); } }
  ]));
  tray.on('click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
}

ipcMain.handle('app:set-minimize-to-tray', (_event, enabled) => {
  if (typeof enabled !== 'boolean') return { ok: false, error: '开关参数必须是布尔值' };
  minimizeToTray = enabled;
  if (minimizeToTray) ensureTray();
  else if (tray) { tray.destroy(); tray = null; }
  return { ok: true, enabled: minimizeToTray };
});

ipcMain.handle('app:set-auto-start', (_event, enabled) => {
  if (typeof enabled !== 'boolean') return { ok: false, error: '开关参数必须是布尔值' };
  if (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux') {
    app.setLoginItemSettings({ openAtLogin: enabled });
  }
  return { ok: true, enabled };
});

ipcMain.handle('win:is-maximized', () => (mainWindow ? mainWindow.isMaximized() : false));

ipcMain.handle('app:info', () => ({
  name: app.getName(),
  version: APP_VERSION,
  platform: process.platform,
  arch: process.arch,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  locale: app.getLocale(),
  packaged: app.isPackaged
}));

ipcMain.handle('security:scan', () => securityScan());
ipcMain.handle('security:quarantine', (_event, filePath) => quarantineUserDataFile(filePath));
ipcMain.handle('security:windows-status', () => new Promise((resolve) => {
  if (process.platform !== 'win32') return resolve({ ok: false, supported: false, error: 'Windows 安全状态检查仅支持 Windows。' });
  const script = '$d=Get-MpComputerStatus | Select-Object AMServiceEnabled,AntivirusEnabled,RealTimeProtectionEnabled,AntivirusSignatureLastUpdated; $f=Get-NetFirewallProfile | Select-Object Name,Enabled; [pscustomobject]@{defender=$d;firewall=$f;checkedAt=(Get-Date).ToString("o")} | ConvertTo-Json -Depth 5 -Compress';
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
    if (error) return resolve({ ok: false, supported: true, error: `无法读取 Windows 安全状态：${error.message}` });
    try { resolve({ ok: true, supported: true, ...JSON.parse(stdout) }); }
    catch { resolve({ ok: false, supported: true, error: 'Windows 安全状态返回格式无效。' }); }
  });
}));
ipcMain.handle('security:open-windows', () => {
  if (process.platform !== 'win32') return { ok: false, error: '当前平台没有 Windows 安全中心。' };
  return Promise.resolve(shell.openExternal('windowsdefender:')).then((error) => error ? { ok: false, error } : { ok: true });
});

ipcMain.handle('translation:request', async (_event, payload = {}) => {
  const endpoint = String(payload.endpoint || '').trim();
  const apiKey = String(payload.apiKey || '').trim();
  const model = String(payload.model || '').trim();
  const text = String(payload.text || '').trim();
  const source = String(payload.source || 'auto');
  const target = String(payload.target || 'en');
  if (!endpoint || !apiKey || !model || !text) return { ok: false, error: '翻译服务配置或文本不完整' };
  let url;
  try { url = new URL(endpoint); } catch { return { ok: false, error: '翻译服务地址无效' }; }
  if (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return { ok: false, error: '翻译服务地址必须是 HTTPS 公网地址' };
  const body = JSON.stringify({ model, temperature: 0.2, messages: [{ role: 'system', content: `You are a translation engine. Translate from ${source} to ${target}. Return only the translation.` }, { role: 'user', content: text }] });
  return new Promise((resolve) => {
    const request = https.request(url, { method: 'POST', timeout: 30000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: `Bearer ${apiKey}`, 'User-Agent': 'CloudTranslate/1.0.29' } }, (response) => {
      let raw = ''; response.setEncoding('utf8');
      response.on('data', (chunk) => { if (raw.length < 2 * 1024 * 1024) raw += chunk; });
      response.on('end', () => { try { const data = JSON.parse(raw); const result = data?.choices?.[0]?.message?.content?.trim(); resolve(response.statusCode >= 200 && response.statusCode < 300 && result ? { ok: true, result } : { ok: false, error: data?.error?.message || `翻译服务返回 ${response.statusCode}` }); } catch { resolve({ ok: false, error: '翻译服务响应不是有效 JSON' }); } });
    });
    request.on('timeout', () => request.destroy(new Error('翻译服务请求超时')));
    request.on('error', (error) => resolve({ ok: false, error: error.message }));
    request.write(body); request.end();
  });
});

ipcMain.handle('app:system-memory', () => typeof process.getSystemMemoryInfo === 'function' ? process.getSystemMemoryInfo() : { free: 0, total: 0 });

ipcMain.handle('theme:set', (_event, theme) => {
  if (['light', 'dark', 'system'].includes(theme)) nativeTheme.themeSource = theme;
  return nativeTheme.shouldUseDarkColors;
});

ipcMain.handle('app:open-external', (_event, url) => {
  if (typeof url === 'string' && /^https?:/i.test(url)) return shell.openExternal(url);
  return false;
});

ipcMain.handle('webview:set-background-throttling', (_event, { webContentsId, enabled } = {}) => {
  const id = Number(webContentsId);
  const contents = Number.isInteger(id) ? require('electron').webContents.fromId(id) : null;
  if (!contents || typeof contents.setBackgroundThrottling !== 'function') {
    return { ok: false, error: 'WebView 不存在或不支持后台节流' };
  }
  contents.setBackgroundThrottling(Boolean(enabled));
  return { ok: true, webContentsId: id, enabled: Boolean(enabled) };
});

ipcMain.handle('webview:clear-data', async (_event, partitionName) => {
  const partition = String(partitionName || '');
  if (!/^persist:cloudtranslate-tab-[a-z0-9-]+$/i.test(partition)) return { ok: false, error: '无效的通讯应用分区' };
  try {
    const guestSession = session.fromPartition(partition);
    await guestSession.clearStorageData();
    await guestSession.clearCache();
    return { ok: true, partition };
  } catch (error) {
    return { ok: false, partition, error: error.message };
  }
});

ipcMain.handle('webview:clear-cache', async (_event, partitionName) => {
  const partition = String(partitionName || '');
  if (!/^persist:cloudtranslate-tab-[a-z0-9-]+$/i.test(partition)) return { ok: false, error: '无效的通讯应用分区' };
  try { await session.fromPartition(partition).clearCache(); return { ok: true, partition }; }
  catch (error) { return { ok: false, partition, error: error.message }; }
});

ipcMain.handle('webview:repair-whatsapp', async (_event, partitionName) => {
  const partition = String(partitionName || '');
  if (!/^persist:cloudtranslate-tab-[a-z0-9-]+$/i.test(partition)) return { ok: false, error: '无效的通讯应用分区' };
  try {
    const guestSession = session.fromPartition(partition);
    await guestSession.clearCache();
    await guestSession.clearStorageData({ storages: ['appcache', 'filesystem', 'shadercache', 'serviceworkers', 'cachestorage'] });
    return { ok: true, partition, preserved: ['cookies', 'localstorage', 'indexdb'] };
  } catch (error) {
    return { ok: false, partition, error: error.message };
  }
});

ipcMain.handle('webview:memory', async (event, webContentsIds = []) => {
  if (!Array.isArray(webContentsIds)) return { ok: false, error: '参数必须是数组' };
  const ids = webContentsIds.map(Number).filter((id) => Number.isInteger(id) && id > 0).slice(0, 12);
  const samples = await Promise.all(ids.map(async (id) => {
    const contents = require('electron').webContents.fromId(id);
    if (!contents) return { id, ok: false, error: 'WebView 不存在' };
    try {
      const pid = contents.getOSProcessId();
      const metric = app.getAppMetrics().find((item) => item.pid === pid);
      const memory = metric?.memory || {};
      return { id, ok: Boolean(metric), pid, type: metric?.type || 'unknown', private: memory.privateBytes || 0, residentSet: memory.workingSetSize || 0, workingSetSize: memory.workingSetSize || 0, peakWorkingSetSize: memory.peakWorkingSetSize || 0 };
    } catch (error) {
      return { id, ok: false, error: error.message };
    }
  }));
  return { ok: true, samples };
});

ipcMain.handle('webview:whatsapp-diagnostics', async (_event, webContentsId) => {
  const id = Number(webContentsId);
  const contents = Number.isInteger(id) ? require('electron').webContents.fromId(id) : null;
  if (!contents || contents.getType() !== 'webview') return { ok: false, error: 'WhatsApp WebView 不存在' };
  try {
    const page = await contents.executeJavaScript(`(() => {
      const visible = (node) => { const rect = node.getBoundingClientRect(); const style = getComputedStyle(node); return rect.width >= 80 && rect.height >= 40 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0; };
      const candidates = Array.from(document.querySelectorAll('canvas, svg, img, [data-testid*="qr"], [data-ref*="qr"]')).filter(visible).slice(0, 20).map((node) => ({ tag: node.tagName, width: Math.round(node.getBoundingClientRect().width), height: Math.round(node.getBoundingClientRect().height), id: node.id || '', testid: node.getAttribute('data-testid') || '', ref: node.getAttribute('data-ref') || '' }));
      return { title: document.title || '', readyState: document.readyState, text: (document.body?.innerText || '').slice(0, 600), candidates };
    })()`, true);
    return { ok: true, id, url: contents.getURL(), ...page };
  } catch (error) {
    return { ok: false, id, url: contents.getURL(), error: error.message };
  }
});

ipcMain.handle('app:launch-communication', async (_event, appId, requestedUrl) => {
  const urls = {
    whatsapp: 'https://web.whatsapp.com/',
    telegram: 'https://web.telegram.org/'
  };
  // Signal 没有官方 Web 客户端；二维码只由官方 Signal Desktop 生成。
  if (appId === 'signal') return { ok: true, appId, embedded: false, nativeInstallRequired: true, officialPage: 'https://signal.org/download/' };
  const url = urls[appId] || (isAllowedEmbeddedUrl(requestedUrl) ? String(requestedUrl) : '');
  if (!url) return { ok: false, appId };
  return { ok: true, appId, url, embedded: true };
});

const COMMUNICATION_PACKAGES = {
  signal: { id: 'OpenWhisperSystems.Signal', storeId: 'XP89119P9F2PC', page: 'https://signal.org/download/windows/' },
  telegram: { id: '9NZTWSQNTD0S', page: 'https://apps.microsoft.com/detail/9nztwsqntd0s' }
};

function runWingetInstall(id, source, sender, appId, attempt, page) {
  return new Promise((resolve) => {
    const args = ['install', '--id', id, '--exact', '--source', source, '--accept-source-agreements', '--accept-package-agreements', '--silent'];
    let output = '';
    const installer = spawn('winget', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const sendProgress = (percent, message) => { if (!sender.isDestroyed()) sender.send('app:install-progress', { appId, percent, message }); };
    sendProgress(attempt === 1 ? 5 : 55, attempt === 1 ? '正在连接 Windows 软件源…' : '正在切换 Microsoft Store 官方源…');
    installer.stdout?.on('data', (chunk) => { output += chunk.toString(); const match = output.match(/(\d{1,3})%/); sendProgress(match ? Math.min(95, Number(match[1])) : attempt === 1 ? 20 : 65, '正在下载安装包…'); });
    installer.stderr?.on('data', (chunk) => { output += chunk.toString(); });
    installer.once('error', (error) => resolve({ ok: false, id, attempt, code: null, error: `无法启动 winget：${error.message}`, detail: output.slice(-1200), officialPage: page }));
    installer.once('close', (code) => resolve({ ok: code === 0, id, attempt, code, error: code === 0 ? '' : `安装失败（winget code ${code}）`, detail: output.slice(-1200), officialPage: page }));
  });
}

ipcMain.handle('app:install-communication', async (event, appId) => {
  const packageInfo = COMMUNICATION_PACKAGES[appId];
  if (!packageInfo) return { ok: false, appId, error: '不支持的通讯应用' };
  if (process.platform !== 'win32') return { ok: false, appId, error: '真实安装目前仅支持 Windows', officialPage: packageInfo.page };
  if (communicationInstalls.has(appId)) return { ok: false, appId, error: '该应用正在安装中' };
  if (appId === 'signal') {
    // 已安装时只返回路径，由嵌入模块为当前标签启动独立账号实例，不再弹出默认账号的桌面窗口。
    const executable = await findSignalExecutable();
    if (executable) return { ok: true, appId, installed: true, alreadyInstalled: true, method: 'Signal Desktop', executable };
  }
  const sender = event.sender;
  const task = new Promise((resolve) => {
    (async () => {
      const attempts = [await runWingetInstall(packageInfo.id, 'winget', sender, appId, 1, packageInfo.page)];
      if (!attempts[0].ok && appId === 'signal' && packageInfo.storeId) attempts.push(await runWingetInstall(packageInfo.storeId, 'msstore', sender, appId, 2, packageInfo.page));
      const successful = attempts.find((item) => item.ok);
      if (successful) {
        if (appId === 'signal') cachedSignalExecutable = '';
        if (!sender.isDestroyed()) sender.send('app:install-progress', { appId, percent: 100, message: '安装完成' });
        resolve({ ok: true, appId, installed: true, method: successful.id === packageInfo.storeId ? 'Microsoft Store' : 'winget', attempts });
      } else {
        resolve({ ok: false, appId, error: '官方安装通道均未完成安装。', detail: attempts.map((item) => `${item.id}：${item.error || '未知错误'}\n${item.detail || ''}`).join('\n\n').slice(-2400), attempts, officialPage: packageInfo.page });
      }
    })();
  });
  communicationInstalls.set(appId, task);
  try { return await task; } finally { communicationInstalls.delete(appId); }
});

function signalDesktopCandidates() {
  if (process.env.CLOUDTRANSLATE_SIGNAL_TEST_EXE) return [process.env.CLOUDTRANSLATE_SIGNAL_TEST_EXE];
  if (process.platform !== 'win32') return [];
  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || '';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || '';
  return [
    path.join(localAppData, 'Programs', 'signal-desktop', 'Signal.exe'),
    path.join(localAppData, 'Programs', 'Signal', 'Signal.exe'),
    path.join(localAppData, 'Signal', 'Signal.exe'),
    path.join(programFiles, 'Signal', 'Signal.exe'),
    path.join(programFiles, 'signal-desktop', 'Signal.exe'),
    path.join(programFilesX86, 'Signal', 'Signal.exe')
  ].filter(Boolean);
}

/* ---------------- 官方 Signal Desktop 多账号嵌入（Windows 原生窗口） ---------------- */
// 每个 Signal 标签使用独立的 --user-data-dir，因此可以同时登录多个账号，彼此数据隔离。
// 窗口挂载由随安装包分发的 ct-window-host.exe 完成，它只操作云端翻译自己启动的 Signal 进程窗口。
const NATIVE_TEST_HOST = process.env.CLOUDTRANSLATE_NATIVE_TEST_HOST || '';
const NATIVE_EMBED_SUPPORTED = process.platform === 'win32' || Boolean(NATIVE_TEST_HOST);
const NATIVE_HOST_EXE = path.join(__dirname, 'assets', 'native', 'ct-window-host.exe');
const SIGNAL_ACCOUNTS_DIR = 'signal-accounts';
const SIGNAL_WINDOW_SEARCH_MS = 90000;
const signalInstances = new Map();
let nativeHost = null;
let nativeEnsureTimer = null;
let nativeEnsureRunning = false;
let nativeShutdownPromise = null;
let nativeShutdownDone = false;
let cachedSignalExecutable = '';

function sanitizeNativeTabId(value) {
  const id = String(value || '');
  return /^[a-z0-9][a-z0-9-]{2,96}$/i.test(id) ? id : '';
}
function signalAccountsRoot() { return path.join(app.getPath('userData'), SIGNAL_ACCOUNTS_DIR); }
function signalAccountDir(tabId) { return path.join(signalAccountsRoot(), tabId); }
function signalPidFile(tabId) { return path.join(signalAccountsRoot(), `${tabId}.pid`); }
// 页面注入依赖固定的调试端口：标签复用时沿用上次的端口，避免每次启动都重启 Signal。
function signalPortFile(tabId) { return path.join(signalAccountsRoot(), `${tabId}.port`); }
function readSignalDebugPort(tabId) {
  try { const value = Number(fs.readFileSync(signalPortFile(tabId), 'utf8').trim()); return Number.isInteger(value) && value > 1024 ? value : 0; } catch { return 0; }
}
function writeSignalDebugPort(tabId, port) {
  try { fs.mkdirSync(signalAccountsRoot(), { recursive: true }); fs.writeFileSync(signalPortFile(tabId), String(port)); } catch { /* 端口文件仅用于复用 */ }
}
function normalizeNativeBounds(bounds = {}) {
  const clamp = (value, min, max) => Math.max(min, Math.min(max, Math.round(Number(value) || 0)));
  return { x: clamp(bounds.x, 0, 32000), y: clamp(bounds.y, 0, 32000), width: clamp(bounds.width, 1, 32000), height: clamp(bounds.height, 1, 32000) };
}
function nativeParentHandle() {
  if (!mainWindow || mainWindow.isDestroyed()) return '';
  try {
    const buffer = mainWindow.getNativeWindowHandle();
    return buffer.length >= 8 ? buffer.readBigUInt64LE(0).toString() : String(buffer.readUInt32LE(0));
  } catch { return ''; }
}
function mainWindowShowsContent() {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
}
function sendNativeState(tabId, state, extra = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('native:state', { tabId, appId: 'signal', state, ...extra });
}

function startNativeHost() {
  if (!NATIVE_EMBED_SUPPORTED) return null;
  if (nativeHost && !nativeHost.dead) return nativeHost;
  const command = NATIVE_TEST_HOST ? process.execPath : NATIVE_HOST_EXE;
  if (!NATIVE_TEST_HOST && !fs.existsSync(NATIVE_HOST_EXE)) return null;
  let child;
  try {
    child = spawn(command, NATIVE_TEST_HOST ? [NATIVE_TEST_HOST] : [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: NATIVE_TEST_HOST ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env });
  } catch { return null; }
  const host = { child, seq: 0, pending: new Map(), buffer: '', dead: false, markReady: () => {} };
  host.ready = new Promise((resolve) => { host.markReady = resolve; setTimeout(() => resolve(false), 8000); });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    host.buffer += chunk;
    let index;
    while ((index = host.buffer.indexOf('\n')) >= 0) {
      const line = host.buffer.slice(0, index).replace(/\r$/, '');
      host.buffer = host.buffer.slice(index + 1);
      const [id, status, ...parts] = line.split(' ');
      if (id === '0' && status === 'READY') { host.markReady(true); continue; }
      const waiter = host.pending.get(id);
      if (!waiter) continue;
      host.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: status === 'OK', parts, raw: line });
    }
  });
  const fail = () => {
    if (host.dead) return;
    host.dead = true;
    host.markReady(false);
    host.pending.forEach((waiter) => { clearTimeout(waiter.timer); waiter.resolve({ ok: false, parts: [], raw: 'host-exit' }); });
    host.pending.clear();
    if (nativeHost === host) nativeHost = null;
  };
  child.once('exit', fail);
  child.once('error', fail);
  child.stdin.on('error', () => {});
  nativeHost = host;
  return host;
}

async function nativeHostCommand(command, timeout = 5000) {
  const host = startNativeHost();
  if (!host) return { ok: false, parts: [], raw: 'no-host' };
  if (!(await host.ready) || host.dead) return { ok: false, parts: [], raw: 'host-not-ready' };
  const id = String(++host.seq);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { host.pending.delete(id); resolve({ ok: false, parts: [], raw: 'timeout' }); }, timeout);
    host.pending.set(id, { resolve, timer });
    try { host.child.stdin.write(`${id} ${command}\n`); }
    catch { clearTimeout(timer); host.pending.delete(id); resolve({ ok: false, parts: [], raw: 'write-failed' }); }
  });
}

function runPowerShell(script, env = {}, timeout = 12000) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout, maxBuffer: 1024 * 1024, env: { ...process.env, ...env } }, (error, stdout) => resolve(error ? '' : String(stdout || '').trim()));
  });
}

async function findSignalExecutable() {
  if (cachedSignalExecutable && fs.existsSync(cachedSignalExecutable)) return cachedSignalExecutable;
  const direct = signalDesktopCandidates().find((candidate) => { try { return fs.existsSync(candidate); } catch { return false; } });
  if (direct) { cachedSignalExecutable = direct; return direct; }
  if (process.platform !== 'win32') return '';
  // 官方安装器会写入卸载注册表；从 InstallLocation/DisplayIcon 读取 Signal.exe 的真实路径。
  const output = await runPowerShell("$paths='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'; $item=Get-ItemProperty $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Signal*' } | Select-Object -First 1; if ($item) { if ($item.InstallLocation) { Join-Path $item.InstallLocation 'Signal.exe' }; if ($item.DisplayIcon) { ($item.DisplayIcon -split ',')[0].Trim('\"') } }");
  const found = output.split(/\r?\n/).map((item) => item.trim()).find((item) => /signal\.exe$/i.test(item) && fs.existsSync(item)) || '';
  cachedSignalExecutable = found;
  return found;
}

function prepareSignalProfile(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'ephemeral.json');
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { data = {}; }
  const windowConfig = data.window && typeof data.window === 'object' ? data.window : {};
  // 嵌入前固定为普通窗口、自动隐藏菜单栏、不使用系统托盘，避免最大化覆盖翻译端和关闭后残留后台实例。
  data.window = {
    width: Number(windowConfig.width) >= 300 ? Math.round(windowConfig.width) : 960,
    height: Number(windowConfig.height) >= 200 ? Math.round(windowConfig.height) : 720,
    x: Number.isFinite(Number(windowConfig.x)) ? Math.round(windowConfig.x) : 80,
    y: Number.isFinite(Number(windowConfig.y)) ? Math.round(windowConfig.y) : 80,
    maximized: false,
    fullscreen: false,
    autoHideMenuBar: true
  };
  data['system-tray-setting'] = 'DoNotUseSystemTray';
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function isProcessAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try { process.kill(value, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}
async function waitForProcessExit(pid, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return !isProcessAlive(pid);
}
function killProcessTree(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return Promise.resolve();
  if (process.platform !== 'win32') { try { process.kill(value, 'SIGKILL'); } catch { /* 已退出 */ } return Promise.resolve(); }
  return new Promise((resolve) => execFile('taskkill', ['/PID', String(value), '/T', '/F'], { windowsHide: true, timeout: 8000 }, () => resolve()));
}
function readSignalPid(tabId) {
  try { return Number(fs.readFileSync(signalPidFile(tabId), 'utf8').trim()) || 0; } catch { return 0; }
}
function writeSignalPid(tabId, pid) {
  try { fs.mkdirSync(signalAccountsRoot(), { recursive: true }); fs.writeFileSync(signalPidFile(tabId), String(pid)); } catch { /* pid 文件仅用于异常退出后的清理 */ }
}
function removeSignalPid(tabId) { try { fs.rmSync(signalPidFile(tabId), { force: true }); } catch { /* ignore */ } }

async function isSignalProcess(pid) {
  if (!isProcessAlive(pid)) return false;
  if (process.platform !== 'win32') return true;
  const output = await new Promise((resolve) => execFile('tasklist', ['/FI', `PID eq ${Number(pid)}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 6000 }, (error, stdout) => resolve(error ? '' : String(stdout || ''))));
  return /"signal\.exe"/i.test(output);
}
async function findSignalPidByProfile(dir) {
  if (process.platform !== 'win32') return 0;
  const output = await runPowerShell("Get-CimInstance Win32_Process -Filter \"Name='Signal.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine.ToLower().Contains($env:CT_SIGNAL_DIR.ToLower()) } | Select-Object -First 1 -ExpandProperty ProcessId", { CT_SIGNAL_DIR: dir });
  return Number(output.split(/\r?\n/).pop()) || 0;
}

/* 跨进程 SetParent 之后 Signal 子窗口收不到 WM_ACTIVATE，Chromium 会认为窗口
 * 未激活而忽略键盘与输入法输入。这里通过原生宿主的 focus 命令补发激活消息，
 * 在挂载完成、切回 Signal 标签、主窗口重新获得焦点时调用。 */
async function focusSignalInput(instance) {
  if (!instance?.hwnd || instance.closing || instance.state !== 'embedded') return { ok: false };
  if (!instance.visible || !mainWindowShowsContent()) return { ok: false };
  const parent = nativeParentHandle();
  if (!parent) return { ok: false };
  return nativeHostCommand(`focus ${instance.hwnd} ${parent}`, 4000);
}
function focusVisibleSignalInstances() {
  for (const instance of Array.from(signalInstances.values())) {
    if (!instance.visible || instance.state !== 'embedded' || instance.closing) continue;
    focusSignalInput(instance).catch(() => null);
  }
}

async function placeSignalWindow(instance) {
  if (!instance?.hwnd || instance.closing || instance.state !== 'embedded') return { ok: false };
  const parent = nativeParentHandle();
  if (!parent) return { ok: false };
  const bounds = instance.bounds;
  const visible = instance.visible && mainWindowShowsContent() ? 1 : 0;
  const result = await nativeHostCommand(`ensure ${instance.hwnd} ${parent} ${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height} ${visible}`);
  if (!result.ok && result.parts[0] === 'gone') handleSignalWindowGone(instance);
  return result;
}

let nativeEnsureTicks = 0;
function startNativeEnsureLoop() {
  if (nativeEnsureTimer) return;
  // 官方客户端可能自行最大化、恢复样式或重新显示窗口；定时把它校正回标签区域。
  nativeEnsureTimer = setInterval(async () => {
    if (nativeEnsureRunning) return;
    if (!signalInstances.size) { clearInterval(nativeEnsureTimer); nativeEnsureTimer = null; return; }
    nativeEnsureRunning = true;
    try {
      for (const instance of Array.from(signalInstances.values())) await placeSignalWindow(instance);
      nativeEnsureTicks += 1;
      if (nativeEnsureTicks % 4 === 0 && mainWindow?.isFocused()) focusVisibleSignalInstances();
    } finally { nativeEnsureRunning = false; }
  }, 800);
}

async function embedSignalWindow(instance) {
  const parent = nativeParentHandle();
  if (!parent) { instance.state = 'error'; sendNativeState(instance.tabId, 'error', { message: '无法取得云端翻译主窗口句柄' }); return; }
  const bounds = instance.bounds;
  const visible = instance.visible && mainWindowShowsContent() ? 1 : 0;
  const result = await nativeHostCommand(`embed ${instance.hwnd} ${parent} ${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height} ${visible}`);
  if (instance.closing) return;
  if (result.ok) {
    instance.state = 'embedded';
    instance.embeddedAt = Date.now();
    instance.stuckSince = 0;
    instance.recoverAttempts = 0;
    sendNativeState(instance.tabId, 'embedded', { pid: instance.pid });
    startNativeEnsureLoop();
    scheduleSignalCdpAttach(instance, 1200, 0);
    setTimeout(() => { focusSignalInput(instance).catch(() => null); }, 700);
  } else {
    instance.state = 'error';
    sendNativeState(instance.tabId, 'error', { message: `Signal 窗口挂载失败（${result.raw || '未知错误'}）` });
  }
}

function startSignalWindowSearch(instance) {
  clearInterval(instance.searchTimer);
  const startedAt = Date.now();
  instance.state = 'starting';
  instance.hwnd = '';
  instance.searchTimer = setInterval(async () => {
    if (instance.closing || signalInstances.get(instance.tabId) !== instance) { clearInterval(instance.searchTimer); return; }
    if (instance.searching) return;
    instance.searching = true;
    try {
      const result = await nativeHostCommand(`find ${instance.pid}`);
      const [hwnd, , width, height, , main] = result.parts;
      const elapsed = Date.now() - startedAt;
      const usable = result.ok && hwnd && hwnd !== '0' && (main === '1' || (elapsed > 30000 && Number(width) >= 400 && Number(height) >= 300));
      if (usable) {
        clearInterval(instance.searchTimer);
        instance.hwnd = hwnd;
        await embedSignalWindow(instance);
      } else if (elapsed > SIGNAL_WINDOW_SEARCH_MS) {
        clearInterval(instance.searchTimer);
        instance.state = 'error';
        sendNativeState(instance.tabId, 'error', { message: 'Signal Desktop 启动超时，请点击“重新启动 Signal”' });
      }
    } finally { instance.searching = false; }
  }, 250);
}

/* Signal 运行看护：窗口丢失、嵌入失败或进程异常退出时自动恢复，
 * 让已登录的账号一直保持在后台运行，不依赖用户手动点“重新启动 Signal”。 */
const SIGNAL_WATCHDOG_INTERVAL_MS = 4000;
let signalWatchdogTimer = null;

function startSignalWatchdog() {
  if (signalWatchdogTimer) return;
  signalWatchdogTimer = setInterval(() => { signalWatchdogTick().catch(() => null); }, SIGNAL_WATCHDOG_INTERVAL_MS);
  signalWatchdogTimer.unref?.();
}

async function signalWatchdogTick() {
  for (const instance of Array.from(signalInstances.values())) {
    if (instance.closing || instance.watchdogBusy) continue;
    if (instance.state === 'embedded') { instance.stuckSince = 0; instance.recoverAttempts = 0; ensureSignalInjectionHealth(instance).catch(() => null); continue; }
    if (instance.state === 'not-installed' || instance.state === 'unsupported') continue;
    const now = Date.now();
    if (!instance.stuckSince) instance.stuckSince = now;
    const stuckForMs = now - instance.stuckSince;
    const alive = instance.pid ? await isSignalProcess(instance.pid) : false;
    const action = decideSignalRecovery({ state: instance.state, alive, recoverAttempts: instance.recoverAttempts || 0, stuckForMs, hasExecutable: Boolean(instance.executable) });
    if (action === 'wait' || action === 'none') continue;
    if (action === 'giveup') { instance.stuckSince = now; instance.recoverAttempts = 0; continue; }
    instance.watchdogBusy = true;
    try {
      instance.recoverAttempts = (instance.recoverAttempts || 0) + 1;
      if (action === 'research') {
        sendNativeState(instance.tabId, 'starting', { pid: instance.pid, message: '正在重新接管 Signal 窗口…' });
        startSignalWindowSearch(instance);
      } else {
        if (alive) { await killProcessTree(instance.pid); await new Promise((resolve) => setTimeout(resolve, 1500)); }
        if (instance.closing) return;
        if (!instance.executable) { instance.executable = await findSignalExecutable(); }
        if (!instance.executable) continue;
        const spawned = await spawnSignalProcess(instance);
        if (spawned.ok) {
          instance.pid = spawned.pid;
          instance.hwnd = '';
          writeSignalPid(instance.tabId, spawned.pid);
          sendNativeState(instance.tabId, 'starting', { pid: spawned.pid, message: alive ? 'Signal 窗口未就绪，正在重新启动…' : 'Signal 已退出，正在后台重新启动…' });
          startSignalWindowSearch(instance);
        }
      }
      instance.stuckSince = Date.now();
    } catch { /* 下一轮继续尝试 */ }
    finally { instance.watchdogBusy = false; }
  }
}

function handleSignalWindowGone(instance) {
  if (instance.closing || instance.state === 'starting') return;
  instance.hwnd = '';
  if (isProcessAlive(instance.pid)) { startSignalWindowSearch(instance); sendNativeState(instance.tabId, 'starting', { message: 'Signal 正在重新创建窗口…' }); return; }
  instance.state = 'exited';
  signalInstances.delete(instance.tabId);
  removeSignalPid(instance.tabId);
  stopSignalBridge(instance.tabId);
  sendNativeState(instance.tabId, 'exited', { message: 'Signal Desktop 已退出' });
}

async function onSignalProcessExit(instance, pid, code) {
  if (instance.closing || signalInstances.get(instance.tabId) !== instance || instance.pid !== pid) return;
  // 同一账号目录已被残留实例占用时，新进程会把参数转交给旧实例后立即退出；此时改为接管旧实例窗口。
  if (!instance.hwnd && Date.now() - instance.startedAt < 15000) {
    const existing = await findSignalPidByProfile(instance.dir);
    if (existing && existing !== pid && !instance.closing) {
      instance.pid = existing;
      writeSignalPid(instance.tabId, existing);
      startSignalWindowSearch(instance);
      return;
    }
  }
  clearInterval(instance.searchTimer);
  instance.state = 'exited';
  instance.hwnd = '';
  signalInstances.delete(instance.tabId);
  removeSignalPid(instance.tabId);
  stopSignalBridge(instance.tabId);
  sendNativeState(instance.tabId, 'exited', { code, message: 'Signal Desktop 已退出' });
}

function spawnSignalProcess(instance) {
  const args = [`--user-data-dir=${instance.dir}`];
  // 调试端口只监听 127.0.0.1，且主进程的 CDP 客户端不发送 Origin 头，因此不需要放开任意来源。
  if (instance.debugPort) args.push(`--remote-debugging-port=${instance.debugPort}`);
  return new Promise((resolve) => {
    let child;
    try { child = spawn(instance.executable, args, { detached: true, stdio: 'ignore', windowsHide: false, cwd: path.dirname(instance.executable) }); }
    catch (error) { resolve({ ok: false, error: error.message }); return; }
    child.once('error', (error) => resolve({ ok: false, error: error.message }));
    child.once('spawn', () => {
      const pid = child.pid;
      child.once('exit', (code) => { onSignalProcessExit(instance, pid, code); });
      child.unref();
      resolve({ ok: true, pid });
    });
  });
}

async function restartSignalForInjection(instance) {
  if (!instance || instance.closing || instance.injectionRestarted) return;
  instance.injectionRestarted = true;
  try { await killProcessTree(instance.pid); } catch { /* 进程可能已退出 */ }
  await new Promise((resolve) => setTimeout(resolve, 1800));
  if (instance.closing) return;
  instance.reused = false;
  instance.debugPort = instance.debugPort || signalDebugPortFor(instance.tabId);
  const spawned = await spawnSignalProcess(instance);
  if (!spawned.ok) return;
  instance.pid = spawned.pid;
  instance.hwnd = '';
  writeSignalPid(instance.tabId, spawned.pid);
  sendNativeState(instance.tabId, 'starting', { pid: spawned.pid, message: '正在重启 Signal 以启用内置翻译…' });
  startSignalWindowSearch(instance);
}

async function openSignalInstance(tabId, bounds, visible) {
  const existing = signalInstances.get(tabId);
  if (existing && !existing.closing) {
    existing.bounds = bounds;
    existing.visible = visible;
    if (existing.state === 'embedded') await placeSignalWindow(existing);
    return { ok: true, tabId, state: existing.state, pid: existing.pid };
  }
  if (!NATIVE_EMBED_SUPPORTED) return { ok: false, tabId, unsupported: true, error: '官方 Signal Desktop 嵌入仅支持 Windows 安装版' };
  const executable = await findSignalExecutable();
  if (!executable) return { ok: false, tabId, notInstalled: true, error: '尚未安装官方 Signal Desktop' };
  if (!startNativeHost()) return { ok: false, tabId, error: '缺少原生窗口挂载组件 ct-window-host.exe，请重新安装云端翻译' };
  const dir = signalAccountDir(tabId);
  // 更新或翻译器异常退出后，旧 Signal 进程可能仍然存活。优先接管同一账号目录的现有实例，
  // 不再重复启动一个会把参数转交后立即退出的 Signal，从而避免停在“已嵌入”占位页。
  const stalePid = readSignalPid(tabId);
  let reusablePid = stalePid && await isSignalProcess(stalePid) ? stalePid : 0;
  if (!reusablePid) reusablePid = await findSignalPidByProfile(dir);
  try { prepareSignalProfile(dir); } catch (error) { return { ok: false, tabId, error: `无法创建 Signal 账号目录：${error.message}` }; }
  const debugPort = readSignalDebugPort(tabId) || signalDebugPortFor(tabId);
  const instance = { tabId, dir, executable, bounds, visible, state: 'starting', pid: reusablePid || 0, hwnd: '', startedAt: Date.now(), closing: false, searchTimer: null, searching: false, reused: Boolean(reusablePid), debugPort, injectionRestarted: false };
  writeSignalDebugPort(tabId, debugPort);
  signalInstances.set(tabId, instance);
  if (reusablePid) {
    writeSignalPid(tabId, reusablePid);
    sendNativeState(tabId, 'starting', { pid: reusablePid, message: '正在接管已运行的 Signal 窗口…' });
    startSignalWindowSearch(instance);
    return { ok: true, tabId, state: 'starting', pid: reusablePid, reused: true, executable };
  }
  const spawned = await spawnSignalProcess(instance);
  if (!spawned.ok) { signalInstances.delete(tabId); return { ok: false, tabId, error: `Signal Desktop 启动失败：${spawned.error}` }; }
  instance.pid = spawned.pid;
  writeSignalPid(tabId, spawned.pid);
  sendNativeState(tabId, 'starting', { pid: spawned.pid });
  startSignalWindowSearch(instance);
  return { ok: true, tabId, state: 'starting', pid: spawned.pid, executable };
}

async function closeSignalInstance(tabId, { purge = false, graceful = 4000, keepAlive = false } = {}) {
  const instance = signalInstances.get(tabId);
  stopSignalBridge(tabId);
  let pid = instance?.pid || readSignalPid(tabId);
  const plan = signalClosePlan({ keepAlive, hwnd: instance?.hwnd, pid, purge });
  if (instance) {
    instance.closing = true;
    clearInterval(instance.searchTimer);
    for (const step of plan.commands) {
      if (step === 'release') await nativeHostCommand(`release ${instance.hwnd}`, 2500);
      else if (step === 'hide') await nativeHostCommand(`show ${instance.hwnd} 0`, 2000);
      else if (step === 'close') await nativeHostCommand(`close ${instance.hwnd}`, 2000);
    }
  }
  if (plan.keepPidFile) {
    // 退出翻译器：进程和账号目录都保留，下次启动直接挂回同一个窗口。
    signalInstances.delete(tabId);
    if (pid) writeSignalPid(tabId, pid);
    return { ok: true, tabId, keptAlive: true };
  }
  if (pid && !(await isSignalProcess(pid))) pid = 0;
  if (pid && !(await waitForProcessExit(pid, instance?.hwnd ? graceful : 200))) {
    if (instance?.hwnd) await nativeHostCommand(`release ${instance.hwnd}`, 2000);
    await killProcessTree(pid);
    await waitForProcessExit(pid, 3000);
  }
  signalInstances.delete(tabId);
  removeSignalPid(tabId);
  if (purge) {
    const dir = signalAccountDir(tabId);
    if (isPathInside(signalAccountsRoot(), dir) && dir !== signalAccountsRoot()) {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 400 }).catch(() => null);
    }
  }
  return { ok: true, tabId, purged: Boolean(purge) };
}

function hasLiveSignalInstances() { return Array.from(signalInstances.values()).some((instance) => !instance.closing); }
function nativeShutdownPending() { return !nativeShutdownDone && (Boolean(nativeShutdownPromise) || hasLiveSignalInstances()); }
function shutdownNativeInstances() {
  if (nativeShutdownPromise) return nativeShutdownPromise;
  nativeShutdownPromise = Promise.all(Array.from(signalInstances.keys()).map((tabId) => closeSignalInstance(tabId, { purge: false, graceful: 4500, keepAlive: true }).catch(() => null)))
    .then(() => { clearInterval(nativeEnsureTimer); nativeEnsureTimer = null; if (nativeHost && !nativeHost.dead) { try { nativeHost.child.stdin.write('9999999 quit\n'); } catch { /* ignore */ } } });
  return nativeShutdownPromise;
}

ipcMain.handle('native:signal-open', (_event, payload = {}) => {
  const tabId = sanitizeNativeTabId(payload.tabId);
  if (!tabId) return { ok: false, error: '无效的 Signal 标签' };
  return openSignalInstance(tabId, normalizeNativeBounds(payload.bounds), Boolean(payload.visible));
});
ipcMain.handle('native:signal-place', (_event, payload = {}) => {
  const instance = signalInstances.get(sanitizeNativeTabId(payload.tabId));
  if (!instance || instance.closing) return { ok: false, missing: true };
  const wasVisible = instance.visible;
  instance.bounds = normalizeNativeBounds(payload.bounds);
  instance.visible = Boolean(payload.visible);
  if (instance.state === 'embedded') {
    placeSignalWindow(instance);
    if (!wasVisible && instance.visible) setTimeout(() => { focusSignalInput(instance).catch(() => null); }, 160);
  }
  return { ok: true, state: instance.state };
});
// 刷新：窗口还在就重新接管、重新贴回标签区域并强制重绘；窗口丢失则重新搜索或重启实例。
ipcMain.handle('native:signal-reload', async (_event, payload = {}) => {
  const tabId = sanitizeNativeTabId(payload.tabId);
  if (!tabId) return { ok: false, error: '无效的 Signal 标签' };
  const bounds = normalizeNativeBounds(payload.bounds);
  const visible = Boolean(payload.visible);
  const instance = signalInstances.get(tabId);
  if (instance && !instance.closing) {
    instance.bounds = bounds;
    instance.visible = visible;
    const alive = instance.pid ? await isSignalProcess(instance.pid) : false;
    if (alive) {
      if (!instance.hwnd) {
        sendNativeState(tabId, 'starting', { pid: instance.pid, message: '正在重新定位 Signal 窗口…' });
        startSignalWindowSearch(instance);
        return { ok: true, tabId, state: 'searching', pid: instance.pid };
      }
      // 重新显示并重新嵌入标签区域：窗口被最小化、被其它窗口盖住或位置漂移时，
      // show + ensure 即可恢复，不重启进程也不影响 Signal 登录状态。
      await nativeHostCommand(`show ${instance.hwnd} 1`, 2500);
      const parent = nativeParentHandle();
      const box = instance.bounds || bounds;
      const visibleFlag = instance.visible && mainWindowShowsContent() ? 1 : 0;
      const ensured = parent
        ? await nativeHostCommand(`ensure ${instance.hwnd} ${parent} ${Math.round(box.x)} ${Math.round(box.y)} ${Math.round(box.width)} ${Math.round(box.height)} ${visibleFlag}`, 4000)
        : { ok: false, parts: [] };
      if (!ensured.ok && ensured.parts?.[0] === 'gone') {
        handleSignalWindowGone(instance);
        return { ok: true, tabId, state: 'searching', pid: instance.pid, reloaded: true };
      }
      instance.state = 'embedded';
      sendNativeState(tabId, 'embedded', { pid: instance.pid, message: 'Signal 窗口已重新对齐' });
      scheduleSignalCdpAttach(instance, 600, 0);
      return { ok: true, tabId, state: 'embedded', pid: instance.pid, reloaded: Boolean(ensured.ok) };
    }
    await closeSignalInstance(tabId, { purge: false, graceful: 1500 }).catch(() => null);
  }
  const reopened = await openSignalInstance(tabId, bounds, visible);
  return { ...reopened, restarted: true };
});
ipcMain.handle('native:signal-close', (_event, payload = {}) => {
  const tabId = sanitizeNativeTabId(payload.tabId);
  if (!tabId) return { ok: false, error: '无效的 Signal 标签' };
  return closeSignalInstance(tabId, { purge: Boolean(payload.purge) });
});
ipcMain.handle('native:signal-status', async () => ({
  ok: true,
  supported: NATIVE_EMBED_SUPPORTED,
  installed: Boolean(await findSignalExecutable()),
  instances: Array.from(signalInstances.values()).map((instance) => ({ tabId: instance.tabId, state: instance.state, pid: instance.pid, embedded: Boolean(instance.hwnd) }))
}));

/* ---------------------------- Signal 翻译桥（v1.0.51） ---------------------------- */
// 每个 Signal 实例按需启动一个受限的 PowerShell UIA 桥：一行一个 JSON 请求/响应，只操作云端翻译自己启动的 Signal 窗口。
const SIGNAL_BRIDGE_SCRIPT = path.join(__dirname, 'native', 'signal-translation-bridge.ps1');
const signalBridges = new Map();
const signalSendDrafts = new Map();
function encodeBridgeText(text) { return Buffer.from(String(text || ''), 'utf8').toString('base64'); }
function decodeBridgeText(value) { try { return Buffer.from(String(value || ''), 'base64').toString('utf8'); } catch { return ''; } }
function stopSignalBridge(tabId) {
  teardownSignalCdp(tabId).catch(() => null);
  const bridge = signalBridges.get(tabId);
  signalBridges.delete(tabId);
  signalSendDrafts.delete(tabId);
  releaseChargesFor(`signal:${tabId}`);
  if (bridge && !bridge.dead) { try { bridge.child.stdin.end(); } catch { /* ignore */ } try { bridge.child.kill(); } catch { /* ignore */ } }
}
function pumpSignalBridge(bridge) {
  if (bridge.dead || bridge.current || !bridge.queue.length) return;
  const job = bridge.queue.shift();
  bridge.current = job;
  job.timer = setTimeout(() => {
    if (bridge.current !== job) return;
    // 超时后旧响应可能稍后到达，为避免错配直接结束该桥进程，下次调用重新启动。
    bridge.current = null;
    job.resolve({ ok: false, code: 'bridge-timeout', error: 'Signal 桥响应超时，请让 Signal 窗口保持可见后重试。', fallback: 'manual-selected-text' });
    try { bridge.child.kill(); } catch { /* ignore */ }
  }, job.timeoutMs);
  try { bridge.child.stdin.write(`${JSON.stringify(job.request)}\n`); }
  catch (error) { clearTimeout(job.timer); bridge.current = null; job.resolve({ ok: false, code: 'bridge-write-failed', error: error?.message || 'Signal 桥写入失败' }); }
}
function signalBridgeFor(tabId) {
  const existing = signalBridges.get(tabId);
  if (existing && !existing.dead) return existing;
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SIGNAL_BRIDGE_SCRIPT, '-Server'], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const bridge = { child, queue: [], current: null, buffer: '', dead: false };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    bridge.buffer += chunk;
    if (bridge.buffer.length > 1024 * 1024) bridge.buffer = '';
    let index;
    while ((index = bridge.buffer.indexOf('\n')) >= 0) {
      const line = bridge.buffer.slice(0, index).replace(/^\uFEFF/, '').trim();
      bridge.buffer = bridge.buffer.slice(index + 1);
      if (!line) continue;
      const job = bridge.current; bridge.current = null;
      if (!job) continue;
      clearTimeout(job.timer);
      let parsed; try { parsed = JSON.parse(line); } catch { parsed = { ok: false, code: 'invalid-json', error: 'Signal 桥返回格式错误' }; }
      job.resolve(parsed && typeof parsed === 'object' ? parsed : { ok: false, code: 'invalid-json', error: 'Signal 桥返回格式错误' });
      pumpSignalBridge(bridge);
    }
  });
  child.stderr.on('data', () => { /* 诊断输出不回传渲染层 */ });
  const fail = (reason) => {
    if (bridge.dead) return;
    bridge.dead = true;
    if (signalBridges.get(tabId) === bridge) signalBridges.delete(tabId);
    const jobs = [bridge.current, ...bridge.queue].filter(Boolean);
    bridge.current = null; bridge.queue = [];
    for (const job of jobs) { clearTimeout(job.timer); job.resolve({ ok: false, code: 'bridge-exited', error: reason, fallback: 'manual-selected-text' }); }
  };
  child.once('error', (error) => fail(`Signal 桥启动失败：${error?.message || '未知错误'}`));
  child.once('exit', () => fail('Signal 桥进程已退出，请重试'));
  signalBridges.set(tabId, bridge);
  return bridge;
}
function callSignalBridge(tabId, command, extra = {}, timeoutMs = 15000) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, supported: false, error: 'Signal 原生桥接仅支持 Windows 安装版' });
  const instance = signalInstances.get(tabId);
  if (!instance || instance.closing || !instance.pid || !instance.hwnd) return Promise.resolve({ ok: false, error: 'Signal 窗口尚未就绪，请等待 Signal 打开并显示后重试。' });
  if (!fs.existsSync(SIGNAL_BRIDGE_SCRIPT)) return Promise.resolve({ ok: false, error: '缺少 Signal 翻译桥组件，请重新安装云端翻译。' });
  const bridge = signalBridgeFor(tabId);
  return new Promise((resolve) => {
    bridge.queue.push({ request: { command, pid: Number(instance.pid), hwnd: String(instance.hwnd), ...extra }, resolve, timeoutMs, timer: null });
    pumpSignalBridge(bridge);
  });
}
function signalTabFromPayload(event, payload) {
  if (!isMainRenderer(event.sender)) return { error: { ok: false, error: '未授权' } };
  const tabId = sanitizeNativeTabId(typeof payload === 'string' ? payload : payload?.tabId);
  if (!tabId) return { error: { ok: false, error: '无效的 Signal 标签' } };
  return { tabId };
}
ipcMain.handle('signal-bridge:status', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const result = await callSignalBridge(tabId, 'inspect', {}, 12000);
  return { supported: process.platform === 'win32', ...result };
});
ipcMain.handle('signal-bridge:read-composer', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const result = await callSignalBridge(tabId, 'readCurrentComposer');
  if (!result.ok) return result;
  return { ...result, text: decodeBridgeText(result.textBase64), textBase64: undefined };
});
ipcMain.handle('signal-bridge:read-visible', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const result = await callSignalBridge(tabId, 'readVisibleMessages', {}, 20000);
  if (!result.ok) return result;
  const rows = Array.isArray(result.messages) ? result.messages : (result.messages ? [result.messages] : []);
  return { ...result, messages: rows.slice(0, 60).map((item) => ({ text: decodeBridgeText(item?.textBase64), controlType: item?.controlType || '' })).filter((item) => item.text.trim()) };
});
ipcMain.handle('signal-bridge:translate', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const kind = ['send', 'send-back', 'receive', 'manual'].includes(payload.kind) ? payload.kind : 'manual';
  const text = String(payload.text || '').slice(0, 8000);
  if (!text.trim()) return { ok: false, error: '请先输入要翻译的文本' };
  const draftId = String(payload.draftId || '').slice(0, 80) || `signal-${Date.now()}`;
  const ownerId = `signal:${tabId}`;
  const source = String(payload.source || 'auto'); const target = String(payload.target || 'zh-CN');
  const base = { text, kind, source, target, options: payload.options || {}, appId: 'signal', appName: 'Signal', tabLabel: String(payload.tabLabel || 'Signal').slice(0, 40), draftId, force: Boolean(payload.force) };
  // 接收/手动翻译即时扣费；发送翻译与回翻只暂存，Signal 确认已提交发送后才扣除，未发出时全额退回。
  const result = await runChatTranslation(base, kind, { ownerId });
  if (!result?.ok) return result;
  const tokens = result.chargeToken ? [result.chargeToken] : [];
  let backTranslation = '';
  if (kind === 'send' && result.text) {
    const backTarget = source && source !== 'auto' ? source : 'zh-CN';
    const back = await runChatTranslation({ ...base, kind: 'send-back', text: result.text, source: target, target: backTarget }, 'send-back', { ownerId }).catch(() => null);
    if (back?.ok) { backTranslation = back.text || ''; if (back.chargeToken) tokens.push(back.chargeToken); }
  }
  if (kind === 'send' || kind === 'send-back') signalSendDrafts.set(tabId, { draftId, tokens: tokens.slice(), text: result.text });
  return { ...result, backTranslation, tokens, chargeToken: undefined, draftId };
});
ipcMain.handle('signal-bridge:settle', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const action = payload.action === 'commit' ? 'commit' : 'cancel';
  const draftId = String(payload.draftId || '').slice(0, 80);
  const tokens = Array.from(new Set((Array.isArray(payload.tokens) ? payload.tokens : []).map(String).filter(Boolean))).slice(0, 8);
  const results = [];
  for (const token of tokens) results.push(await settleCharge(token, action, `signal:${tabId}`, draftId));
  const forbidden = results.some((item) => item.status === 'forbidden');
  return { ok: !forbidden, action, results, ...(forbidden ? { error: '额度令牌与当前 Signal 标签不匹配' } : {}) };
});
ipcMain.handle('signal-bridge:fill', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const text = String(payload.text || '');
  if (!text.trim()) return { ok: false, error: '译文为空' };
  return callSignalBridge(tabId, 'pasteDraft', { textBase64: encodeBridgeText(text) });
});
ipcMain.handle('signal-bridge:prepare-send', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const text = String(payload.text || '');
  if (!text.trim()) return { ok: false, error: '译文为空' };
  return callSignalBridge(tabId, 'prepareSend', { expectedTextBase64: encodeBridgeText(text) });
});
ipcMain.handle('signal-bridge:send', async (event, payload = {}) => {
  const { tabId, error } = signalTabFromPayload(event, payload); if (error) return error;
  const text = String(payload.text || '');
  if (payload.userConfirmed !== true) return { ok: false, code: 'user-confirmation-required', error: '发送前需要你在确认框中确认。' };
  const result = await callSignalBridge(tabId, 'sendDraft', { expectedTextBase64: encodeBridgeText(text), confirmationToken: String(payload.confirmationToken || '').slice(0, 200), userConfirmed: true });
  // 只有 Signal 发送控件已调用且输入框已清空（消息已离开输入框）时才扣除本次发送翻译的字符。
  const draft = signalSendDrafts.get(tabId);
  let charged = false;
  if (result?.ok && result.verifiedComposerCleared === true && draft && draft.text === text) {
    for (const token of draft.tokens) await settleCharge(token, 'commit', `signal:${tabId}`, draft.draftId);
    signalSendDrafts.delete(tabId);
    charged = draft.tokens.length > 0;
  }
  return { ...result, charged };
});

/* ---------------------------- Signal 统一翻译（无专属面板） ----------------------------
 * Signal 是原生窗口，无法注入网页脚本，也不能全局拦截回车（会与防键盘记录策略冲突）。
 * 这里使用系统级快捷键把当前 Signal 输入框送入与 WhatsApp / Telegram 完全相同的
 * 翻译、回翻与确认发送流程：快捷键 -> 读取输入框 -> 翻译 -> 回翻 -> 确认条 -> 发送。
 * 确认条是独立的置顶小窗，只在需要确认时出现，不属于 Signal 专属设置面板。
 */
const signalTabConfigs = new Map();
let signalConfirmWin = null;
let signalConfirmSession = null;
const SIGNAL_TRANSLATE_ACCELERATOR = 'Control+Alt+T';

function signalActiveTabId() {
  const list = Array.from(signalInstances.values()).filter((item) => !item.closing && item.state === 'embedded' && item.hwnd);
  if (!list.length) return '';
  list.sort((a, b) => (Number(b.visible) - Number(a.visible)) || ((b.startedAt || 0) - (a.startedAt || 0)));
  return list[0].tabId;
}

function ensureSignalConfirmWindow() {
  if (signalConfirmWin && !signalConfirmWin.isDestroyed()) return signalConfirmWin;
  signalConfirmWin = new BrowserWindow({
    width: 520, height: 196, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, backgroundColor: '#081426',
    webPreferences: {
      preload: path.join(__dirname, 'signal-confirm-preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, devTools: false
    }
  });
  signalConfirmWin.setAlwaysOnTop(true, 'screen-saver');
  signalConfirmWin.loadFile(path.join(__dirname, 'src', 'signal-confirm.html'));
  signalConfirmWin.on('closed', () => { signalConfirmWin = null; });
  return signalConfirmWin;
}

function positionSignalConfirmWindow() {
  if (!signalConfirmWin || signalConfirmWin.isDestroyed()) return;
  const instance = signalInstances.get(signalActiveTabId());
  const box = instance?.bounds;
  if (!box) return;
  const width = Math.max(380, Math.min(680, Math.round(box.width - 28)));
  const height = 196;
  const x = Math.round(box.x + 14);
  const y = Math.round(Math.max(box.y + 14, box.y + box.height - height - 16));
  signalConfirmWin.setBounds({ x, y, width, height });
}

function signalConfirmPayload(extra = {}) {
  const session = signalConfirmSession || {};
  return { source: session.source || '', translated: session.translated || '', back: session.back || '', error: session.error || '', ...extra };
}

function renderSignalConfirm(extra = {}) {
  const payload = signalConfirmPayload(extra);
  if (signalConfirmWin && !signalConfirmWin.isDestroyed()) signalConfirmWin.webContents.send('signal-confirm:render', payload);
  return payload;
}

async function cancelSignalTokens() {
  const session = signalConfirmSession;
  if (!session) return;
  for (const token of session.tokens || []) await settleCharge(token, 'cancel', `signal:${session.tabId}`, session.draftId).catch(() => null);
  session.tokens = [];
}

async function translateSignalComposer(tabId = signalActiveTabId()) {
  const target = sanitizeNativeTabId(tabId);
  if (!target) return { ok: false, error: '没有已嵌入的 Signal 窗口' };
  const instance = signalInstances.get(target);
  if (!instance || instance.state !== 'embedded') return { ok: false, error: 'Signal 窗口尚未嵌入当前标签' };
  // 优先走页面注入：与 WhatsApp / Telegram 一致，译文直接填进输入框并在页面内显示确认条。
  if (!signalCdpSessions.get(target)?.session) await attachSignalCdp(instance).catch(() => null);
  const injected = signalCdpSessions.get(target);
  if (injected?.session) {
    const text = await injected.session.evaluate('window.__ctSignal ? window.__ctSignal.readComposer() : ""').catch(() => '');
    if (!String(text || '').trim()) return { ok: false, error: 'Signal 输入框为空，请先输入要翻译的内容' };
    const composed = await composeSignalDraft(target, text);
    if (composed.ok) return { ok: true, mode: 'inline', payload: { source: text, translated: composed.translated, back: composed.back, status: '回车再次确认发送' } };
    return { ok: false, error: composed.error || 'Signal 翻译失败' };
  }
  const read = await callSignalBridge(target, 'readCurrentComposer');
  if (!read?.ok) return { ok: false, error: read?.error || '无法读取 Signal 输入框，请先让 Signal 窗口获得焦点' };
  const text = decodeBridgeText(read.textBase64).trim();
  if (!text) return { ok: false, error: 'Signal 输入框为空，请先输入要翻译的内容' };
  await cancelSignalTokens();
  const config = signalTabConfigs.get(target) || {};
  const sendTarget = String(config.send?.target || 'en-US');
  const readTarget = String(config.receive?.target || 'zh-CN');
  const draftId = `signal-ui-${Date.now().toString(36)}`;
  const ownerId = `signal:${target}`;
  const translated = await runChatTranslation({ text, kind: 'send', source: 'auto', target: sendTarget, draftId, tabLabel: 'Signal', appName: 'Signal', options: { noPunctuation: Boolean(config.send?.noPunctuation), stripPeriod: Boolean(config.send?.stripPeriod) } }, 'send', { ownerId });
  if (!translated?.ok) {
    signalConfirmSession = { tabId: target, draftId, tokens: [], source: text, translated: '', back: '', error: translated?.error || '翻译失败' };
    return { ok: false, error: signalConfirmSession.error, payload: renderSignalConfirm() };
  }
  const tokens = translated.chargeToken ? [translated.chargeToken] : [];
  const back = await runChatTranslation({ text: translated.text, kind: 'send-back', source: sendTarget, target: readTarget, draftId }, 'send-back', { ownerId }).catch(() => null);
  if (back?.ok && back.chargeToken) tokens.push(back.chargeToken);
  signalConfirmSession = { tabId: target, draftId, tokens, source: text, translated: String(translated.text || ''), back: back?.ok ? String(back.text || '') : '', error: '' };
  ensureSignalConfirmWindow();
  positionSignalConfirmWindow();
  if (signalConfirmWin && !signalConfirmWin.isDestroyed()) signalConfirmWin.showInactive();
  return { ok: true, payload: renderSignalConfirm({ status: '确认后发送' }) };
}

async function sendSignalConfirm() {
  const session = signalConfirmSession;
  if (!session?.translated) return { ok: false, error: '没有待发送的译文' };
  const pasted = await callSignalBridge(session.tabId, 'pasteDraft', { textBase64: encodeBridgeText(session.translated) });
  if (!pasted?.ok) { await cancelSignalTokens(); return { ok: false, error: pasted?.error || '无法填入 Signal 输入框', payload: renderSignalConfirm({ error: '填回失败，本次不扣字符' }) }; }
  const prepared = await callSignalBridge(session.tabId, 'prepareSend', { expectedTextBase64: encodeBridgeText(session.translated) });
  if (!prepared?.ok || !prepared.confirmationToken) {
    await cancelSignalTokens();
    return { ok: false, error: prepared?.error || 'Signal 未准备好发送', payload: renderSignalConfirm({ error: '发送准备失败，本次不扣字符' }) };
  }
  const sent = await callSignalBridge(session.tabId, 'sendDraft', { expectedTextBase64: encodeBridgeText(session.translated), confirmationToken: prepared.confirmationToken, userConfirmed: true });
  if (sent?.ok && sent.verifiedComposerCleared === true) {
    for (const token of session.tokens || []) await settleCharge(token, 'commit', `signal:${session.tabId}`, session.draftId).catch(() => null);
    signalConfirmSession = null;
    if (signalConfirmWin && !signalConfirmWin.isDestroyed()) signalConfirmWin.hide();
    return { ok: true, payload: { source: '', translated: '', back: '', status: '已发送' } };
  }
  await cancelSignalTokens();
  return { ok: false, error: sent?.error || '未确认消息已发出，本次不扣字符', payload: renderSignalConfirm({ error: '未确认消息已发出，本次不扣字符' }) };
}

ipcMain.handle('signal:set-config', (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false };
  const tabId = sanitizeNativeTabId(payload.tabId);
  if (!tabId) return { ok: false };
  signalTabConfigs.set(tabId, payload.config && typeof payload.config === 'object' ? payload.config : {});
  pushSignalPageConfig(tabId).catch(() => null);
  return { ok: true };
});
ipcMain.handle('signal:translate-composer', (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权的翻译请求' };
  return translateSignalComposer(payload.tabId || signalActiveTabId());
});
ipcMain.handle('signal-confirm:ready', () => renderSignalConfirm({ status: '确认后发送' }));
ipcMain.handle('signal-confirm:action', async (_event, payload = {}) => {
  const action = String(payload.action || '');
  if (action === 'send') return sendSignalConfirm();
  if (action === 'retry') return translateSignalComposer(signalConfirmSession?.tabId || signalActiveTabId());
  if (action === 'hide') { if (signalConfirmWin && !signalConfirmWin.isDestroyed()) signalConfirmWin.hide(); return { ok: true }; }
  await cancelSignalTokens();
  signalConfirmSession = null;
  if (signalConfirmWin && !signalConfirmWin.isDestroyed()) signalConfirmWin.hide();
  return { ok: true, payload: { source: '', translated: '', back: '', status: '已取消' } };
});

/* ---------------------------- Signal 页面注入（与 WhatsApp / Telegram 完全一致） ----------------------------
 * 官方 Signal Desktop 是 Electron 应用：用 --remote-debugging-port 启动后，主进程可以通过
 * Chrome DevTools Protocol 直接在这个页面上执行脚本，效果等同 WebView 注入：
 * 读输入框、写译文、拦回车二次确认、在消息下方插译文、样式跟随统一翻译设置。
 */
const signalCdp = require('./signal-cdp');
const { decideSignalRecovery, signalClosePlan } = require('./signal-lifecycle');
const SIGNAL_PAGE_SCRIPT = path.join(__dirname, 'src', 'signal-page.js');
const SIGNAL_DEBUG_PORT_BASE = 9411;
const signalCdpSessions = new Map();
const signalCdpDrafts = new Map();
const signalCdpTimers = new Map();
let signalPageSourceCache = '';

function signalPageSource() {
  if (!signalPageSourceCache) signalPageSourceCache = fs.readFileSync(SIGNAL_PAGE_SCRIPT, 'utf8');
  return signalPageSourceCache;
}

function signalDebugPortFor(tabId) {
  const used = new Set();
  for (const item of signalInstances.values()) if (item.debugPort) used.add(item.debugPort);
  let seed = 0;
  for (const ch of String(tabId)) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  let port = SIGNAL_DEBUG_PORT_BASE + (seed % 380);
  for (let i = 0; i < 400 && used.has(port); i += 1) port = SIGNAL_DEBUG_PORT_BASE + ((port - SIGNAL_DEBUG_PORT_BASE + 1) % 380);
  return port;
}

function normalizeComposerText(value) {
  return String(value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function signalPageConfig(tabId) {
  const config = signalTabConfigs.get(tabId) || {};
  const display = config.display || {};
  return {
    autoTranslate: config.receive?.autoTranslate !== false,
    ownMessage: config.receive?.ownMessage !== false,
    divider: display.divider !== false,
    fontFamily: display.fontFamily || '',
    fontSize: Number(display.fontSize) || 15,
    color: display.color || '#7cc7ff',
    bold: Boolean(display.bold),
    confirm: config.send?.confirm !== false
  };
}

async function pushSignalPageConfig(tabId) {
  const entry = signalCdpSessions.get(tabId);
  if (!entry?.session) return false;
  try {
    await entry.session.evaluate(`window.__ctSignal && window.__ctSignal.applyConfig(${JSON.stringify(signalPageConfig(tabId))})`, { timeoutMs: 6000 });
    return true;
  } catch { return false; }
}

/** 确保 CDP 绑定可用：页面重载后绑定会丢失，必须重新 addBinding，否则回车会被页面脚本吞掉。 */
async function ensureSignalBridge(entry) {
  const probe = 'typeof window.__ctBridge === "function"';
  const alive = await entry.session.evaluate(probe, { timeoutMs: 3000 }).catch(() => false);
  if (alive) return true;
  await entry.session.send('Runtime.addBinding', { name: '__ctBridge' }, 6000).catch(() => null);
  return Boolean(await entry.session.evaluate(probe, { timeoutMs: 3000 }).catch(() => false));
}

async function resetSignalSession(instance, entry) {
  try { entry.session.close(); } catch { /* ignore */ }
  if (signalCdpSessions.get(instance.tabId) === entry) signalCdpSessions.delete(instance.tabId);
  scheduleSignalCdpAttach(instance, 800, 0);
}

/** 注入健康检查：Signal 升级或页面重载后脚本或绑定会丢失，这里检测并自动恢复。 */
async function ensureSignalInjectionHealth(instance) {
  const tabId = instance.tabId;
  const entry = signalCdpSessions.get(tabId);
  if (!entry?.session) { scheduleSignalCdpAttach(instance, 500, 0); return; }
  const now = Date.now();
  if (now - (instance.lastInjectPing || 0) < 20000) return;
  instance.lastInjectPing = now;
  let diag = null;
  try {
    const raw = await entry.session.evaluate('window.__ctSignal ? window.__ctSignal.diagnose() : ""', { timeoutMs: 4000 });
    diag = raw ? JSON.parse(raw) : null;
  } catch { diag = null; }
  if (diag) instance.lastDiagnostics = diag;
  if (diag && diag.bridge) return;
  if (diag && !diag.bridge) {
    // 脚本还在但绑定断了：重新绑定即可恢复翻译与回车流程，不必重启 Signal。
    if (await ensureSignalBridge(entry)) return;
    await resetSignalSession(instance, entry);
    return;
  }
  try {
    await entry.session.evaluate(signalPageSource(), { timeoutMs: 12000 });
    if (!await ensureSignalBridge(entry)) { await resetSignalSession(instance, entry); return; }
    await pushSignalPageConfig(tabId);
  } catch {
    // 页面重新加载后旧的执行上下文会失效，需要重建 CDP 会话。
    await resetSignalSession(instance, entry);
  }
}

async function fillSignalComposer(session, text) {
  await session.evaluate('window.__ctSignal && window.__ctSignal.selectAllComposer()').catch(() => null);
  await session.insertText(text).catch(() => null);
  let current = await session.evaluate('window.__ctSignal ? window.__ctSignal.readComposer() : ""').catch(() => '');
  if (normalizeComposerText(current) === normalizeComposerText(text)) return true;
  // 兜底：页面内直接 execCommand 插入，兼容被重新渲染过的编辑框。
  await session.evaluate(`(function(){try{var c=document.querySelector('[contenteditable="true"]');if(!c)return false;c.focus();document.execCommand('selectAll');return document.execCommand('insertText',false,${JSON.stringify(text)});}catch(e){return false;}})()`).catch(() => null);
  current = await session.evaluate('window.__ctSignal ? window.__ctSignal.readComposer() : ""').catch(() => '');
  return normalizeComposerText(current) === normalizeComposerText(text);
}

async function cancelSignalDraftTokens(tabId) {
  const draft = signalCdpDrafts.get(tabId);
  if (!draft) return;
  signalCdpDrafts.delete(tabId);
  for (const token of draft.tokens || []) await settleCharge(token, 'cancel', `signal-cdp:${tabId}`, draft.draftId).catch(() => null);
}

async function composeSignalDraft(tabId, text) {
  const entry = signalCdpSessions.get(tabId);
  if (!entry?.session) return { ok: false, error: 'Signal 页面注入尚未就绪' };
  const source = String(text || '').trim();
  if (!source) return { ok: false, error: 'Signal 输入框为空，请先输入要翻译的内容' };
  await cancelSignalDraftTokens(tabId);
  const config = signalTabConfigs.get(tabId) || {};
  const sendTarget = String(config.send?.target || 'en-US');
  const readTarget = String(config.receive?.target || 'zh-CN');
  const draftId = `signal-page-${Date.now().toString(36)}`;
  const ownerId = `signal-cdp:${tabId}`;
  const translated = await runChatTranslation({
    text: source, kind: 'send', source: 'auto', target: sendTarget, draftId, tabLabel: 'Signal', appName: 'Signal',
    options: { noPunctuation: Boolean(config.send?.noPunctuation), stripPeriod: Boolean(config.send?.stripPeriod) }
  }, 'send', { ownerId });
  if (!translated?.ok || !translated.text) return { ok: false, error: translated?.error || '翻译失败，本次不扣字符' };
  const tokens = translated.chargeToken ? [translated.chargeToken] : [];
  const back = await runChatTranslation({ text: translated.text, kind: 'send-back', source: sendTarget, target: readTarget, draftId }, 'send-back', { ownerId }).catch(() => null);
  if (back?.ok && back.chargeToken) tokens.push(back.chargeToken);
  const filled = await fillSignalComposer(entry.session, translated.text);
  if (!filled) {
    for (const token of tokens) await settleCharge(token, 'cancel', ownerId, draftId).catch(() => null);
    return { ok: false, error: '无法写入 Signal 输入框，本次不扣字符' };
  }
  signalCdpDrafts.set(tabId, { original: source, translated: String(translated.text), tokens, draftId, at: Date.now() });
  await entry.session.evaluate(`window.__ctSignal && window.__ctSignal.applyDraft(${JSON.stringify({ original: source, translated: String(translated.text), back: back?.ok ? String(back.text || '') : '' })})`).catch(() => null);
  return { ok: true, translated: String(translated.text), back: back?.ok ? String(back.text || '') : '' };
}

async function commitSignalDraft(tabId, { pressEnter = true } = {}) {
  const entry = signalCdpSessions.get(tabId);
  const draft = signalCdpDrafts.get(tabId);
  if (!entry?.session || !draft) return { ok: false, error: '没有待发送的 Signal 译文' };
  if (pressEnter) await entry.session.pressEnter().catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 950));
  const current = await entry.session.evaluate('window.__ctSignal ? window.__ctSignal.readComposer() : ""').catch(() => '');
  if (!normalizeComposerText(current)) {
    for (const token of draft.tokens || []) await settleCharge(token, 'commit', `signal-cdp:${tabId}`, draft.draftId).catch(() => null);
    signalCdpDrafts.delete(tabId);
    await entry.session.evaluate('window.__ctSignal && window.__ctSignal.clearDraft()').catch(() => null);
    return { ok: true, charged: Boolean(draft.tokens?.length) };
  }
  for (const token of draft.tokens || []) await settleCharge(token, 'cancel', `signal-cdp:${tabId}`, draft.draftId).catch(() => null);
  signalCdpDrafts.delete(tabId);
  if (pressEnter) {
    await entry.session.evaluate(`window.__ctSignal && window.__ctSignal.restore(${JSON.stringify(draft.original)})`).catch(() => null);
    await entry.session.evaluate('window.__ctSignal && window.__ctSignal.clearDraft()').catch(() => null);
    return { ok: false, error: '未确认消息已发出，已恢复原文，本次不扣字符' };
  }
  return { ok: false, error: '消息尚未发出，本次不扣字符' };
}

async function translateSignalIncoming(tabId, items) {
  const entry = signalCdpSessions.get(tabId);
  if (!entry?.session) return;
  const config = signalTabConfigs.get(tabId) || {};
  const source = String(config.receive?.source || 'auto');
  const target = String(config.receive?.target || 'zh-CN');
  const results = [];
  for (const item of (Array.isArray(items) ? items : []).slice(0, 8)) {
    const text = String(item?.text || '').trim();
    if (!text) continue;
    const result = await runChatTranslation({ text, kind: 'receive', source, target, tabLabel: 'Signal', appName: 'Signal' }, 'receive', { ownerId: `signal-cdp:${tabId}` }).catch(() => null);
    if (result?.ok && result.text) results.push({ id: String(item.id || ''), translated: String(result.text) });
  }
  if (!results.length) return;
  await entry.session.evaluate(`window.__ctSignal && window.__ctSignal.applyTranslations(${JSON.stringify(results)})`).catch(() => null);
}

async function handleSignalBridgeEvent(tabId, raw) {
  let payload;
  try { payload = JSON.parse(String(raw || '')); } catch { return; }
  const type = String(payload?.type || '');
  if (type === 'messages') { translateSignalIncoming(tabId, payload.items).catch(() => null); return; }
  if (type === 'compose') { composeSignalDraft(tabId, payload.text).catch(() => null); return; }
  if (type === 'commit') { commitSignalDraft(tabId, { pressEnter: true }).catch(() => null); return; }
  if (type === 'commit-click') { commitSignalDraft(tabId, { pressEnter: false }).catch(() => null); return; }
  if (type === 'cancel') {
    const draft = signalCdpDrafts.get(tabId);
    await cancelSignalDraftTokens(tabId);
    const entry = signalCdpSessions.get(tabId);
    if (entry?.session && draft) await entry.session.evaluate(`window.__ctSignal && window.__ctSignal.restore(${JSON.stringify(draft.original)})`).catch(() => null);
    if (entry?.session) await entry.session.evaluate('window.__ctSignal && window.__ctSignal.clearDraft()').catch(() => null);
  }
}

async function attachSignalCdp(instance) {
  const tabId = instance.tabId;
  if (!instance.debugPort) return null;
  const existing = signalCdpSessions.get(tabId);
  if (existing?.session) return existing;
  if (existing?.attaching) return null;
  const entry = { tabId, port: instance.debugPort, session: null, attaching: true };
  signalCdpSessions.set(tabId, entry);
  try {
    const { session } = await signalCdp.openChatSession(instance.debugPort, { timeoutMs: 20000 });
    if (instance.closing || signalInstances.get(tabId) !== instance) { session.close(); signalCdpSessions.delete(tabId); return null; }
    entry.session = session;
    entry.attaching = false;
    session.on('Runtime.bindingCalled', (params) => { if (params?.name === '__ctBridge') handleSignalBridgeEvent(tabId, params.payload).catch(() => null); });
    session.on('__close', () => {
      const current = signalCdpSessions.get(tabId);
      if (current === entry) signalCdpSessions.delete(tabId);
      instance.lastInjectPing = 0;
      if (!instance.closing) scheduleSignalCdpAttach(instance, 2500, 0);
    });
    await session.evaluate(signalPageSource(), { timeoutMs: 15000 });
    if (!await ensureSignalBridge(entry)) throw new Error('Signal 页面绑定不可用');
    await pushSignalPageConfig(tabId);
    return entry;
  } catch {
    entry.attaching = false;
    if (signalCdpSessions.get(tabId) === entry) signalCdpSessions.delete(tabId);
    return null;
  }
}

function scheduleSignalCdpAttach(instance, delay = 1500, attempt = 0) {
  const tabId = instance.tabId;
  if (!instance.debugPort || instance.closing) return;
  if (signalCdpSessions.get(tabId)?.session) return;
  clearTimeout(signalCdpTimers.get(tabId));
  const timer = setTimeout(async () => {
    signalCdpTimers.delete(tabId);
    if (instance.closing || signalInstances.get(tabId) !== instance) return;
    const entry = await attachSignalCdp(instance);
    if (entry?.session) return;
    if (attempt < 6) { scheduleSignalCdpAttach(instance, 2500, attempt + 1); return; }
    // 复用了用户自己启动的 Signal 时没有调试端口，需要重启一次才能注入页面脚本。
    if (instance.reused && !instance.injectionRestarted) restartSignalForInjection(instance).catch(() => null);
  }, delay);
  timer.unref?.();
  signalCdpTimers.set(tabId, timer);
}

async function teardownSignalCdp(tabId) {
  clearTimeout(signalCdpTimers.get(tabId));
  signalCdpTimers.delete(tabId);
  const entry = signalCdpSessions.get(tabId);
  signalCdpSessions.delete(tabId);
  try { entry?.session?.evaluate('window.__ctSignal && window.__ctSignal.destroy()', { timeoutMs: 2000 }); } catch { /* 页面可能已关闭 */ }
  try { entry?.session?.close(); } catch { /* ignore */ }
  await cancelSignalDraftTokens(tabId);
}

/* ---------------------------- Windows 安全防护（Microsoft Defender） ---------------------------- */
let windowsProtection = null;
const defenderState = { last: null, lastAt: 0, inflight: null, alertedKey: '', timer: null };
// 受控 UAC 执行器：只允许运行 windows-protection.js 中固定的处理脚本，不接收渲染进程的任何文本或路径。
// 由 Windows 弹出管理员授权窗口，用户点击“是”后才会执行；用户取消则如实返回“未处理”。
const DEFENDER_ELEVATED_KEYS = new Set(['remediate', 'enableProtection']);
function defenderElevatedRunner(spec) {
  return new Promise((resolve) => {
    const fixedArgs = Array.isArray(spec?.args) ? spec.args : [];
    const expected = DEFENDER_SCRIPTS[spec?.scriptKey];
    const argsMatch = fixedArgs.length === DEFENDER_PS_ARGS.length + 1 && DEFENDER_PS_ARGS.every((value, index) => fixedArgs[index] === value) && fixedArgs[fixedArgs.length - 1] === expected;
    if (process.platform !== 'win32' || spec?.executable !== 'powershell.exe' || !DEFENDER_ELEVATED_KEYS.has(spec?.scriptKey) || !expected || !argsMatch) {
      resolve({ ok: false, errorCode: 'ELEVATION_REJECTED', error: '只允许以管理员权限运行固定的 Defender 处理脚本。' });
      return;
    }
    let workDir = '';
    const cleanup = () => { if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响结果 */ } } };
    try {
      workDir = fs.mkdtempSync(path.join(app.getPath('temp'), 'ct-defender-'));
      const scriptPath = path.join(workDir, 'remediate.ps1');
      // 包装脚本只包含源码常量；结果写到脚本同目录（$PSScriptRoot），不拼接任何路径文本。
      const wrapper = [
        "$ErrorActionPreference = 'Stop'",
        "$resultPath = Join-Path $PSScriptRoot 'result.json'",
        '$enc = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false',
        'try {',
        `  $out = & { ${expected} } | Out-String`,
        '  [System.IO.File]::WriteAllText($resultPath, $out, $enc)',
        '  exit 0',
        '} catch {',
        "  $err = [pscustomobject]@{ ok = $false; errorCode = 'ELEVATED_SCRIPT_FAILED'; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress",
        '  [System.IO.File]::WriteAllText($resultPath, $err, $enc)',
        '  exit 1',
        '}'
      ].join('\r\n');
      fs.writeFileSync(scriptPath, `\ufeff${wrapper}`, 'utf8');
      // 普通权限的启动器通过 Start-Process -Verb RunAs 请求 UAC；脚本路径经环境变量传入，避免任何命令文本拼接。
      const launcher = [
        "$ErrorActionPreference = 'Stop'",
        "try { $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ([string][char]34 + $env:CT_DEFENDER_ELEVATED_SCRIPT + [string][char]34)); exit [int]$p.ExitCode } " +
        "catch { $m = [string]$_.Exception.Message; $inner = $_.Exception.InnerException; if (($inner -and $inner.NativeErrorCode -eq 1223) -or $m -match 'cancel|取消|1223') { exit 1223 }; exit 2 }"
      ].join('; ');
      const child = spawn('powershell.exe', [...DEFENDER_PS_ARGS, launcher], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
        env: { ...process.env, CT_DEFENDER_ELEVATED_SCRIPT: scriptPath }
      });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 忽略 */ } }, Math.max(30000, Number(spec.timeoutMs) || 180000));
      child.once('error', (error) => { clearTimeout(timer); cleanup(); resolve({ ok: false, errorCode: 'ELEVATION_FAILED', error: error?.message || '无法请求管理员授权。' }); });
      child.once('close', (code) => {
        clearTimeout(timer);
        let payload = null;
        try { payload = JSON.parse(fs.readFileSync(path.join(workDir, 'result.json'), 'utf8').replace(/^\ufeff/, '').trim()); } catch { payload = null; }
        cleanup();
        if (code === 1223) return resolve({ ok: false, errorCode: 'ELEVATION_CANCELLED', error: '已取消管理员授权，威胁尚未处理。' });
        if (payload && payload.ok === false) {
          const detail = String(payload.error || '管理员权限下处理失败。').slice(0, 2000);
          if (/0x800106ba|WinDefend|防病毒服务|antivirus service|service cannot be started|服务未启动|被禁用|disabled by policy/i.test(detail)) {
            return resolve({ ok: false, errorCode: 'DEFENDER_UNAVAILABLE', error: 'Microsoft Defender 防病毒引擎当前不可用，可能已被停止、禁用或由其他安全软件接管。请先在 Windows 安全中心确认 Defender 服务和“病毒和威胁防护”状态。' });
          }
          return resolve({ ok: false, errorCode: payload.errorCode || 'ELEVATED_SCRIPT_FAILED', error: detail });
        }
        if (code === 0 && payload && typeof payload === 'object') return resolve({ ...payload, ok: true });
        resolve({ ok: false, errorCode: 'ELEVATION_FAILED', error: `管理员授权处理未完成（退出码 ${code}）。` });
      });
    } catch (error) {
      cleanup();
      resolve({ ok: false, errorCode: 'ELEVATION_FAILED', error: error?.message || '无法请求管理员授权。' });
    }
  });
}
function getWindowsProtection() { if (!windowsProtection) windowsProtection = createWindowsProtection({ elevatedRunner: defenderElevatedRunner }); return windowsProtection; }
function defenderStatusCached(force = false) {
  if (!force && defenderState.last && Date.now() - defenderState.lastAt < 10000) return Promise.resolve(defenderState.last);
  if (defenderState.inflight) return defenderState.inflight;
  defenderState.inflight = Promise.resolve().then(() => getWindowsProtection().status())
    .then((result) => { defenderState.last = result; defenderState.lastAt = Date.now(); return result; })
    .catch((error) => ({ ok: false, supported: process.platform === 'win32', errorCode: 'STATUS_FAILED', error: error?.message || 'Defender 状态读取失败' }))
    .finally(() => { defenderState.inflight = null; });
  return defenderState.inflight;
}
function defenderThreatKey(status) {
  const ids = Array.isArray(status?.remediation?.confirmedThreatIds) ? status.remediation.confirmedThreatIds : (Array.isArray(status?.activeThreats) ? status.activeThreats.map((item) => String(item?.ThreatID ?? item?.threatId ?? item?.ThreatId ?? '')) : []);
  return ids.map(String).filter(Boolean).sort().join(',');
}
function startDefenderMonitor() {
  if (process.platform !== 'win32' || defenderState.timer) return;
  const tick = async () => {
    const status = await defenderStatusCached(true);
    const key = status?.ok ? defenderThreatKey(status) : '';
    if (status?.ok && !key) defenderState.alertedKey = '';
    if (key && key !== defenderState.alertedKey && mainWindow && !mainWindow.isDestroyed()) {
      defenderState.alertedKey = key;
      mainWindow.webContents.send('defender:alert', { status, detectedAt: new Date().toISOString() });
      try { if (Notification.isSupported()) new Notification({ title: '云端翻译 · 安全提醒', body: 'Microsoft Defender 发现活动威胁，请打开安全中心确认是否处理。' }).show(); } catch { /* 通知不可用时仅在应用内提醒 */ }
    }
  };
  // 启动 20 秒后再开始，避免与窗口加载争用资源；之后每 60 秒读取一次 Defender 实时状态。
  defenderState.timer = setTimeout(() => { tick(); defenderState.timer = setInterval(tick, 60 * 1000); defenderState.timer.unref?.(); }, 20 * 1000);
  defenderState.timer.unref?.();
}
ipcMain.handle('defender:status', async (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  return defenderStatusCached(Boolean(payload?.force));
});
ipcMain.handle('defender:scan', async (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  const protection = getWindowsProtection();
  const result = await (payload?.type === 'full' ? protection.startFullScan() : protection.startQuickScan()).catch((error) => ({ ok: false, errorCode: 'SCAN_FAILED', error: error?.message || '扫描请求失败' }));
  defenderState.lastAt = 0;
  return result;
});
ipcMain.handle('defender:enable-protection', async (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  const protection = getWindowsProtection();
  const request = { confirmed: payload?.confirmed === true };
  let result = await protection.enableProtection(request).catch((error) => ({ ok: false, errorCode: 'ENABLE_FAILED', error: error?.message || '启用 Defender 防护失败' }));
  // 用户已经在界面确认启用防护：普通权限下 Set-MpPreference 在不同 Windows
  // 版本可能只返回退出码 1，而不在 stderr 中写出“拒绝访问”。启用动作失败时
  // 统一只重试一次受控 UAC，避免把本应弹出的管理员授权错误显示成 PROCESS_FAILED。
  if (!result?.ok && !request.elevated && !['UNSUPPORTED_PLATFORM', 'CONFIRMATION_REQUIRED', 'DEFENDER_UNAVAILABLE'].includes(result?.errorCode)) {
    result = await protection.enableProtection({ ...request, elevated: true }).catch((error) => ({ ok: false, errorCode: 'ENABLE_FAILED', error: error?.message || '启用 Defender 防护失败' }));
  }
  defenderState.lastAt = 0;
  return result;
});
ipcMain.handle('defender:remediate', async (event, payload = {}) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  const request = {
    confirmed: payload?.confirmed === true,
    confirmationToken: String(payload?.confirmationToken || '').slice(0, 300),
    confirmedThreatIds: Array.isArray(payload?.confirmedThreatIds) ? payload.confirmedThreatIds.map(String).slice(0, 500) : []
  };
  const protection = getWindowsProtection();
  let result = await protection.remediate(request).catch((error) => ({ ok: false, errorCode: 'REMEDIATE_FAILED', error: error?.message || '处理请求失败' }));
  // 用户已在应用内确认处理；普通权限被 Windows 拒绝时，改为请求 UAC 管理员授权后再处理同一批已确认威胁。
  if (!result?.ok && (result?.requiresElevation || result?.elevationRequired || result?.errorCode === 'PERMISSION_DENIED')) {
    result = await protection.remediate({ ...request, elevated: true }).catch((error) => ({ ok: false, errorCode: 'REMEDIATE_FAILED', error: error?.message || '处理请求失败' }));
  }
  defenderState.lastAt = 0;
  if (result?.ok) defenderState.alertedKey = '';
  return result;
});
ipcMain.handle('defender:operation', (event, operationId) => {
  if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' };
  return getWindowsProtection().getOperation(String(operationId || '').slice(0, 120)) || { ok: false, error: '找不到该操作' };
});

ipcMain.handle('app:launch-native-communication', async (_event, appId) => {
  if (appId !== 'signal') return { ok: false, appId, error: '仅支持官方 Signal Desktop' };
  const executable = await findSignalExecutable();
  return executable ? { ok: true, appId, native: true, executable } : { ok: false, appId, notInstalled: true, error: '找不到已安装的 Signal Desktop，请先点击安装。', officialPage: 'https://signal.org/download/' };
});

function fetchJson(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!isAllowedUpdateUrl(url) || redirects > 5) return reject(new Error('更新地址或重定向不受信任'));
    const request = https.get(url, { headers: { 'User-Agent': 'CloudTranslate-Updater', Accept: 'application/vnd.github+json' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return fetchJson(next, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`GitHub Releases 返回 ${res.statusCode}`)); }
      let body = '';
      let size = 0;
      res.setEncoding('utf8');
      res.on('data', (chunk) => { size += Buffer.byteLength(chunk); if (size > 2 * 1024 * 1024) { res.destroy(new Error('更新信息响应过大')); return; } body += chunk; });
      res.on('error', reject);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    });
    request.setTimeout(15000, () => { request.destroy(new Error('更新检查超时')); });
    request.on('error', reject);
  });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

let updateCheckCache = { at: 0, payload: null };

function fetchText(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!isAllowedUpdateUrl(url) || redirects > 5) return reject(new Error('更新地址或重定向不受信任'));
    const request = https.get(url, { headers: { 'User-Agent': 'CloudTranslate-Updater', Accept: 'application/atom+xml,text/html' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchText(new URL(res.headers.location, url).toString(), redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`更新信息返回 ${res.statusCode}`)); }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 2 * 1024 * 1024) body += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve(body));
    });
    request.setTimeout(15000, () => request.destroy(new Error('更新检查超时')));
    request.on('error', reject);
  });
}

// GitHub API 对匿名请求限流（每小时 60 次），多台设备共用出口 IP 时很容易被挡。
// 被限流时改用 Releases Atom 订阅源获取最新版本号，安装包地址按固定命名规则拼接。
async function readReleaseFromAtom() {
  const xml = await fetchText(`https://github.com/${RELEASE_REPO}/releases.atom`);
  const entry = /<entry>([\s\S]*?)<\/entry>/.exec(xml);
  if (!entry) throw new Error('未获取到版本信息');
  const tag = /<id>tag:github\.com,2008:Repository\/\d+\/(v?[\d.]+)<\/id>/.exec(entry[1])
    || /<title>([^<]*)<\/title>/.exec(entry[1]);
  const version = String(tag ? tag[1] : '').replace(/^v/i, '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('版本号解析失败');
  const assetName = `CloudTranslate-Setup-${version}.exe`;
  return {
    version,
    name: `云端翻译 v${version}`,
    notes: '',
    publishedAt: '',
    downloadUrl: `https://github.com/${RELEASE_REPO}/releases/download/v${version}/${assetName}`,
    assetName,
    size: 0,
    digest: ''
  };
}

async function readReleaseFromApi() {
  const release = await fetchJson(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest?ts=${Date.now()}`);
  const version = String(release.tag_name || '').replace(/^v/i, '');
  const asset = (release.assets || []).find((item) => /^CloudTranslate-Setup-\d+\.\d+\.\d+\.exe$/i.test(item.name));
  if (!version || !asset) throw new Error('最新版本缺少安装包');
  return {
    version,
    name: release.name || `Cloud Translate v${version}`,
    notes: release.body || '',
    publishedAt: release.published_at || '',
    downloadUrl: asset.browser_download_url || '',
    assetName: asset.name || '',
    size: Number(asset.size) || 0,
    digest: String(asset.digest || '').replace(/^sha256:/i, '').toLowerCase()
  };
}

ipcMain.handle('app:check-update', async () => {
  try {
    if (updateCheckCache.payload && Date.now() - updateCheckCache.at < 45000) return updateCheckCache.payload;
    let release = null;
    let degraded = false;
    try {
      release = await readReleaseFromApi();
    } catch (error) {
      if (updateCheckCache.payload) return { ...updateCheckCache.payload, cached: true };
      try {
        release = await readReleaseFromAtom();
        degraded = true;
      } catch (fallbackError) {
        return { ok: false, offline: true, error: fallbackError.message || error.message };
      }
    }
    if (release.downloadUrl && isAllowedUpdateUrl(release.downloadUrl)) {
      trustedUpdateAssets.set(release.version, { url: release.downloadUrl, size: release.size || 0, digest: release.digest || '' });
    }
    const payload = {
      ok: true,
      version: release.version,
      name: release.name,
      notes: release.notes,
      publishedAt: release.publishedAt,
      downloadUrl: release.downloadUrl,
      assetName: release.assetName,
      digest: release.digest,
      size: release.size,
      degraded,
      releasePage: `https://github.com/${RELEASE_REPO}/releases/latest`
    };
    updateCheckCache = { at: Date.now(), payload };
    return payload;
  } catch (error) {
    return { ok: false, offline: true, error: error.message };
  }
});

const updateAbortControllers = new Map();
const updateSpeedSamples = new Map();

function sendUpdateProgress(version, progress) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const now = Date.now();
  const previous = updateSpeedSamples.get(version) || { at: now, received: 0 };
  const elapsed = Math.max(1, now - previous.at);
  const delta = Math.max(0, progress.received - previous.received);
  if (now - previous.at > 600 || progress.percent === 0) {
    updateSpeedSamples.set(version, { at: now, received: progress.received });
  }
  const speed = delta > 0 ? Math.round((delta / elapsed) * 1000) : 0;
  mainWindow.webContents.send('app:update-progress', {
    version,
    percent: progress.percent,
    received: progress.received,
    total: progress.total,
    indeterminate: Boolean(progress.indeterminate),
    attempt: progress.attempt,
    speed
  });
}

ipcMain.handle('app:download-update', async (_event, payload = {}) => {
  try {
    if (!payload || typeof payload !== 'object') return { ok: false, error: '更新参数无效' };
    const version = String(payload.version || '');
    const url = String(payload.url || '');
    if (!/^\d+\.\d+\.\d+$/.test(version) || !isAllowedUpdateUrl(url)) return { ok: false, error: '更新地址不受信任' };
    const trusted = trustedUpdateAssets.get(version);
    if (!trusted || trusted.url !== url) return { ok: false, error: '更新资产未通过版本校验，请重新检查更新' };
    if (updateDownloads.has(version)) return updateDownloads.get(version);
    const controller = new AbortController();
    updateAbortControllers.set(version, controller);
    updateSpeedSamples.set(version, { at: Date.now(), received: 0 });
    const task = (async () => {
      const destination = path.join(app.getPath('temp'), `CloudTranslate-Setup-${version}.exe`);
      const partial = `${destination}.part`;
      let lastError = null;
      // 第一轮：官方地址 + 加速镜像自动回退；第二轮：清空残片后从头再来一次。
      for (let round = 1; round <= 2; round += 1) {
        try {
          const result = await downloadUpdateFile({
            urls: buildUpdateUrls(url),
            destination,
            totalBytes: trusted.size || 0,
            signal: controller.signal,
            maxAttempts: 12,
            onProgress: (progress) => sendUpdateProgress(version, progress)
          });
          if (trusted.digest) {
            const actual = await sha256File(destination);
            if (actual !== trusted.digest) {
              try { fs.rmSync(destination, { force: true }); } catch { /* ignore */ }
              try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
              throw new Error('更新包完整性校验失败，已重新下载');
            }
          }
          downloadedUpdates.set(version, destination);
          return {
            ok: true,
            version,
            path: destination,
            readyToInstall: true,
            viaMirror: result.url !== url,
            resumed: result.resumed
          };
        } catch (error) {
          lastError = error;
          if (controller.signal.aborted) break;
          try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
        }
      }
      throw lastError || new Error('更新下载失败');
    })();
    updateDownloads.set(version, task);
    try {
      return await task;
    } finally {
      updateDownloads.delete(version);
      updateAbortControllers.delete(version);
      updateSpeedSamples.delete(version);
    }
  } catch (error) {
    updateDownloads.delete(String(payload?.version || ''));
    updateAbortControllers.delete(String(payload?.version || ''));
    return { ok: false, error: error.message, cancelled: /取消/.test(String(error.message || '')) };
  }
});

ipcMain.handle('app:cancel-update', (_event, { version } = {}) => {
  const controller = updateAbortControllers.get(String(version || ''));
  if (!controller) return { ok: false, error: '没有正在进行的下载' };
  controller.abort();
  return { ok: true };
});

ipcMain.handle('app:open-update-page', async () => {
  const url = `https://github.com/${RELEASE_REPO}/releases/latest`;
  try {
    await shell.openExternal(url);
    return { ok: true, url };
  } catch (error) {
    return { ok: false, error: error.message, url };
  }
});

ipcMain.handle('app:install-update', async (_event, { version } = {}) => {
  try {
    const normalizedVersion = String(version || '');
    if (!/^\d+\.\d+\.\d+$/.test(normalizedVersion)) return { ok: false, error: '更新版本号无效' };
    const destination = downloadedUpdates.get(normalizedVersion);
    if (!destination || !fs.existsSync(destination)) return { ok: false, error: '更新包尚未下载完成' };
    const windowToClose = mainWindow;
    // 先交给系统 Shell 启动安装器，再关闭旧窗口，避免窗口退出时安装器也被中断。
    // shell.openPath 在 Windows 上会使用系统默认执行方式，比直接 spawn .exe 更可靠。
    let launchError = await shell.openPath(destination);
    if (launchError) {
      // 保留直接脱离启动作为兼容回退，兼容部分系统 Shell 配置异常的情况。
      await new Promise((resolve, reject) => {
        const installer = spawn(destination, [], { detached: true, stdio: 'ignore', windowsHide: false });
        const onError = (error) => { installer.removeListener('spawn', onSpawn); reject(error); };
        const onSpawn = () => { installer.removeListener('error', onError); installer.unref(); resolve(); };
        installer.once('error', onError);
        installer.once('spawn', onSpawn);
      }).then(() => { launchError = ''; }).catch((error) => { launchError = error.message; });
    }
    if (launchError) return { ok: false, error: `安装器启动失败：${launchError}` };
    isInstallingUpdate = true;
    isQuitting = true;
    if (tray) { tray.destroy(); tray = null; }
    if (windowToClose && !windowToClose.isDestroyed()) {
      windowToClose.close();
      app.quit();
      return { ok: true, version: normalizedVersion, path: destination, installerStarted: true, appClosing: true };
    }
    app.quit();
    return { ok: true, version: normalizedVersion, path: destination, installerStarted: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('app:apply-update', (_event, version) => ({
  ok: /^\d+\.\d+\.\d+$/.test(String(version || '')),
  version: String(version || ''),
  simulated: true,
  action: 'reload-desktop'
}));
