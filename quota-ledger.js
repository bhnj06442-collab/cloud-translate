'use strict';

/* ============================================================
   云端翻译 · 字符额度账本（主进程）
   - 每一笔翻译消耗都记录：时间、类型、窗口、字符数、内容摘要、剩余余额
   - 消耗类型：send 发送翻译 / send-back 回翻校对 / receive 接收翻译 / history 历史记录翻译 / manual 手动翻译
   - 每日按北京时间汇总；额度增加与申请单独记录
   ============================================================ */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INITIAL_GRANT = 100000;
const LEGACY_V1047_GRANT = 1000000;
const RECORD_LIMIT = 20000;
const KIND_LABELS = { send: '发送翻译', 'send-back': '回翻校对', receive: '接收翻译', history: '历史记录翻译', manual: '手动翻译' };
const KINDS = Object.keys(KIND_LABELS);

function beijingDate(timestamp = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp));
}
function sanitizePreview(text) {
  return Array.from(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 40).join('');
}
function clampPage(value) { const page = Number.parseInt(value, 10); return Number.isFinite(page) && page > 0 ? page : 1; }
function clampSize(value, fallback = 10) { const size = Number.parseInt(value, 10); return Number.isFinite(size) ? Math.min(Math.max(size, 5), 100) : fallback; }

class QuotaLedger {
  constructor({ userDataDir, ownerName = () => '' }) {
    this.file = path.join(userDataDir, 'cloudtranslate-quota.json');
    this.ownerName = ownerName;
    this.saveTimer = null;
    this.reserved = 0;
    this.listeners = new Set();
    this.data = this.load();
  }

  load() {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { data = null; }
    if (!data || typeof data !== 'object' || data.version !== 1) {
      const now = Date.now();
      data = { version: 1, grantPolicy: 2, createdAt: now, granted: INITIAL_GRANT, consumed: 0, balance: INITIAL_GRANT, adjustments: [{ id: crypto.randomUUID(), at: now, delta: INITIAL_GRANT, balanceAfter: INITIAL_GRANT, reason: '新用户赠送永久字符额度' }], requests: [], daily: {}, records: [], byKind: {} };
      this.data = data; this.saveNow();
    }
    data.adjustments = Array.isArray(data.adjustments) ? data.adjustments : [];
    data.requests = Array.isArray(data.requests) ? data.requests : [];
    data.records = Array.isArray(data.records) ? data.records : [];
    data.daily = data.daily && typeof data.daily === 'object' ? data.daily : {};
    data.byKind = data.byKind && typeof data.byKind === 'object' ? data.byKind : {};
    // v1.0.47 首发时新账号赠送 100 万字符；现统一为每位新用户 10 万字符。
    // 仅修正首发版本自动发放的那一笔赠送，其它调整记录保持不变。
    if (data.grantPolicy !== 2) {
      const welcome = data.adjustments.find((item) => item && item.delta === LEGACY_V1047_GRANT && /新账号赠送/.test(item.reason || ''));
      if (welcome && data.granted >= LEGACY_V1047_GRANT) {
        const diff = LEGACY_V1047_GRANT - INITIAL_GRANT;
        welcome.delta = INITIAL_GRANT; welcome.balanceAfter = INITIAL_GRANT; welcome.reason = '新用户赠送永久字符额度';
        data.granted -= diff; data.balance = Math.max(0, data.balance - diff);
      }
      data.grantPolicy = 2;
      this.data = data; this.saveNow();
    }
    return data;
  }
  saveNow() {
    clearTimeout(this.saveTimer); this.saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch { /* 写入失败时保留内存数据，下次再保存 */ }
  }
  scheduleSave() { clearTimeout(this.saveTimer); this.saveTimer = setTimeout(() => this.saveNow(), 1200); }
  onChange(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit() { const summary = this.summary(); this.listeners.forEach((listener) => { try { listener(summary); } catch { /* 忽略监听异常 */ } }); }

  available() { return Math.max(0, this.data.balance - this.reserved); }

  /** 预占额度：返回 { ok, commit(meta), release() }；commit 时写入明细。 */
  reserve(chars, meta = {}) {
    const amount = Math.max(0, Math.round(Number(chars) || 0));
    if (amount <= 0) return { ok: true, commit: () => null, release: () => {} };
    if (this.available() < amount) return { ok: false, error: `字符额度不足：本次需要 ${amount} 字符，当前可用 ${this.available()} 字符。请在“字符额度”页面申请增加额度。` };
    this.reserved += amount;
    let settled = false;
    return {
      ok: true,
      commit: () => { if (settled) return null; settled = true; this.reserved = Math.max(0, this.reserved - amount); return this.consume(amount, meta); },
      release: () => { if (settled) return; settled = true; this.reserved = Math.max(0, this.reserved - amount); }
    };
  }
  consume(amount, meta = {}) {
    const kind = KINDS.includes(meta.kind) ? meta.kind : 'manual';
    const now = Date.now(); const day = beijingDate(now);
    this.data.consumed += amount; this.data.balance = Math.max(0, this.data.balance - amount);
    const daily = this.data.daily[day] || { total: 0, send: 0, 'send-back': 0, receive: 0, history: 0, manual: 0, count: 0 };
    daily.total += amount; daily[kind] = (daily[kind] || 0) + amount; daily.count += 1; this.data.daily[day] = daily;
    this.data.byKind[kind] = (this.data.byKind[kind] || 0) + amount;
    const record = { id: crypto.randomUUID(), at: now, day, kind, chars: amount, app: String(meta.app || '').slice(0, 24), tab: String(meta.tab || '').slice(0, 40), preview: sanitizePreview(meta.preview), source: String(meta.source || ''), target: String(meta.target || ''), balanceAfter: this.data.balance };
    this.data.records.push(record);
    if (this.data.records.length > RECORD_LIMIT) this.data.records.splice(0, this.data.records.length - RECORD_LIMIT);
    this.scheduleSave(); this.emit();
    return record;
  }
  /** 云端账号模式：余额以云端为准，本机只保存明细（含本机可见的内容预览，不上传）。 */
  logUsage(amount, meta = {}, balanceAfter = null) {
    const chars = Math.max(0, Math.round(Number(amount) || 0));
    if (!chars) return null;
    const kind = KINDS.includes(meta.kind) ? meta.kind : 'manual';
    const now = Date.now(); const day = beijingDate(now);
    const daily = this.data.daily[day] || { total: 0, send: 0, 'send-back': 0, receive: 0, history: 0, manual: 0, count: 0 };
    daily.total += chars; daily[kind] = (daily[kind] || 0) + chars; daily.count += 1; this.data.daily[day] = daily;
    this.data.byKind[kind] = (this.data.byKind[kind] || 0) + chars;
    const record = { id: crypto.randomUUID(), at: now, day, kind, chars, app: String(meta.app || '').slice(0, 24), tab: String(meta.tab || '').slice(0, 40), preview: sanitizePreview(meta.preview), source: String(meta.source || ''), target: String(meta.target || ''), balanceAfter: balanceAfter !== null && Number.isFinite(Number(balanceAfter)) ? Math.max(0, Math.round(Number(balanceAfter))) : null, cloud: true, owner: String(meta.owner || this.ownerName() || '').slice(0, 64) };
    this.data.records.push(record);
    if (this.data.records.length > RECORD_LIMIT) this.data.records.splice(0, this.data.records.length - RECORD_LIMIT);
    this.scheduleSave(); this.emit();
    return record;
  }

  summary() {
    const today = beijingDate();
    const todayStats = this.data.daily[today] || { total: 0, send: 0, 'send-back': 0, receive: 0, history: 0, manual: 0, count: 0 };
    return {
      owner: this.ownerName() || '本机账号',
      granted: this.data.granted, consumed: this.data.consumed, balance: this.data.balance, available: this.available(), reserved: this.reserved,
      usedRatio: this.data.granted ? Math.min(1, this.data.consumed / this.data.granted) : 0,
      today, todayStats, byKind: { send: 0, 'send-back': 0, receive: 0, history: 0, manual: 0, ...this.data.byKind },
      kindLabels: KIND_LABELS, recordCount: this.data.records.length, pendingRequests: this.data.requests.filter((item) => item.status === 'pending').length
    };
  }

  daily({ from, to, page = 1, pageSize = 10 } = {}) {
    const end = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) ? to : beijingDate();
    const start = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? from : beijingDate(Date.now() - 29 * 86400000);
    const rows = [];
    // 按日期倒序列出区间内每一天，没有消耗的日期显示 0，方便核对。
    const cursor = new Date(`${end}T12:00:00+08:00`); const stop = new Date(`${start}T12:00:00+08:00`);
    let guard = 0;
    while (cursor >= stop && guard < 3660) {
      const day = beijingDate(cursor.getTime());
      rows.push({ day, ...{ total: 0, send: 0, 'send-back': 0, receive: 0, history: 0, manual: 0, count: 0 }, ...(this.data.daily[day] || {}) });
      cursor.setTime(cursor.getTime() - 86400000); guard += 1;
    }
    const size = clampSize(pageSize); const total = rows.length; const pages = Math.max(1, Math.ceil(total / size)); const current = Math.min(clampPage(page), pages);
    const sum = rows.reduce((acc, row) => acc + row.total, 0);
    return { from: start, to: end, page: current, pages, total, sum, rows: rows.slice((current - 1) * size, current * size) };
  }

  records({ page = 1, pageSize = 10, kind = '', from = '', to = '', keyword = '', owner = '' } = {}) {
    let rows = this.data.records;
    if (owner) rows = rows.filter((item) => !item.owner || item.owner === owner);
    if (KINDS.includes(kind)) rows = rows.filter((item) => item.kind === kind);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(from))) rows = rows.filter((item) => item.day >= from);
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(to))) rows = rows.filter((item) => item.day <= to);
    const word = String(keyword || '').trim().toLowerCase();
    if (word) rows = rows.filter((item) => `${item.tab} ${item.app} ${item.preview}`.toLowerCase().includes(word));
    const size = clampSize(pageSize); const total = rows.length; const pages = Math.max(1, Math.ceil(total / size)); const current = Math.min(clampPage(page), pages);
    const ordered = rows.slice().reverse();
    return { page: current, pages, total, sum: rows.reduce((acc, item) => acc + item.chars, 0), rows: ordered.slice((current - 1) * size, current * size), kindLabels: KIND_LABELS };
  }

  adjustments({ page = 1, pageSize = 5 } = {}) {
    const size = clampSize(pageSize, 5); const rows = this.data.adjustments.slice().reverse(); const total = rows.length; const pages = Math.max(1, Math.ceil(total / size)); const current = Math.min(clampPage(page), pages);
    return { page: current, pages, total, rows: rows.slice((current - 1) * size, current * size) };
  }

  requests() { return { rows: this.data.requests.slice().reverse().slice(0, 10) }; }

  submitRequest({ amount, reason } = {}) {
    const value = Number.parseInt(amount, 10);
    if (!Number.isFinite(value) || value < 1000 || value > 100000000) return { ok: false, error: '希望增加的字符数需在 1,000 到 100,000,000 之间' };
    const pending = this.data.requests.filter((item) => item.status === 'pending');
    if (pending.length >= 3) return { ok: false, error: '已有 3 条待审核申请，请等待处理后再提交' };
    const request = { id: crypto.randomUUID(), at: Date.now(), amount: value, reason: String(reason || '').trim().slice(0, 200), status: 'pending' };
    this.data.requests.push(request); this.saveNow(); this.emit();
    return { ok: true, request };
  }
}

module.exports = { QuotaLedger, KIND_LABELS, beijingDate, INITIAL_GRANT };
