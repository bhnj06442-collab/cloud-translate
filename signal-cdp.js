'use strict';
/* ============================================================
   Signal 页面注入通道（Chrome DevTools Protocol）
   官方 Signal Desktop 本身是 Electron 应用，用 --remote-debugging-port 启动后
   可以像 WebView 一样直接执行页面脚本：读输入框、写译文、拦回车、在消息下方插译文。
   这里只用 Node 内置模块实现最小 WebSocket + CDP 客户端，不引入任何依赖。
   ============================================================ */

const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');

const MAX_FRAME_BYTES = 64 * 1024 * 1024;

function parseWsUrl(value) {
  const url = new URL(String(value || ''));
  const secure = url.protocol === 'wss:';
  return { host: url.hostname, port: Number(url.port || (secure ? 443 : 80)), path: `${url.pathname}${url.search || ''}`, secure };
}

/** 最小 WebSocket 客户端：只支持 CDP 需要的文本帧、分片、ping/pong、close。 */
class MiniWebSocket {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.ready = false;
    this.closed = false;
    this.fragments = null;
    this.listeners = { message: [], close: [], error: [] };
  }

  on(event, handler) { (this.listeners[event] ||= []).push(handler); return this; }

  emit(event, payload) {
    for (const handler of this.listeners[event] || []) {
      try { handler(payload); } catch { /* 单个监听器异常不影响其它监听器 */ }
    }
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const target = parseWsUrl(this.url);
      const key = crypto.randomBytes(16).toString('base64');
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) { try { this.socket?.destroy(); } catch { /* ignore */ } reject(error); }
        else resolve(this);
      };
      const timer = setTimeout(() => finish(new Error('CDP 连接超时')), timeoutMs);
      const socket = net.connect({ host: target.host, port: target.port });
      this.socket = socket;
      socket.setNoDelay(true);
      socket.on('error', (error) => { this.emit('error', error); finish(error); });
      socket.on('close', () => { this.closed = true; this.emit('close'); });
      socket.on('connect', () => {
        socket.write([
          `GET ${target.path || '/'} HTTP/1.1`,
          `Host: ${target.host}:${target.port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '', ''
        ].join('\r\n'));
      });
      socket.on('data', (chunk) => {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        if (!this.ready) {
          const end = this.buffer.indexOf('\r\n\r\n');
          if (end < 0) return;
          const head = this.buffer.subarray(0, end).toString('latin1');
          this.buffer = this.buffer.subarray(end + 4);
          if (!/^HTTP\/1\.1 101/i.test(head)) { finish(new Error(`CDP 握手失败：${head.split('\r\n')[0]}`)); return; }
          const accept = /sec-websocket-accept:\s*(\S+)/i.exec(head)?.[1] || '';
          const expected = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
          if (accept && accept !== expected) { finish(new Error('CDP 握手校验失败')); return; }
          this.ready = true;
          finish(null);
        }
        if (this.ready) this.drain();
      });
    });
  }

  drain() {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2); offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const high = this.buffer.readUInt32BE(2);
        const low = this.buffer.readUInt32BE(6);
        length = high * 4294967296 + low; offset = 10;
      }
      if (length > MAX_FRAME_BYTES) { this.close(); return; }
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4); offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      let payload = this.buffer.subarray(offset, offset + length);
      if (masked) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      }
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 0x8) { this.emit('close'); this.close(); return; }
      if (opcode === 0x9) { this.writeFrame(0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x0) {
        if (!this.fragments) continue;
        this.fragments = Buffer.concat([this.fragments, payload]);
        if (fin) { const data = this.fragments; this.fragments = null; this.emit('message', data.toString('utf8')); }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this.emit('message', payload.toString('utf8'));
        else this.fragments = Buffer.from(payload);
      }
    }
  }

  writeFrame(opcode, payload) {
    if (!this.socket || this.socket.destroyed) return;
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | length]);
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 0x80 | 127;
      header.writeUInt32BE(Math.floor(length / 4294967296), 2); header.writeUInt32BE(length >>> 0, 6);
    }
    const mask = crypto.randomBytes(4);
    const body = Buffer.from(payload);
    for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
    try { this.socket.write(Buffer.concat([header, mask, body])); } catch { /* 写入失败由 close 事件兜底 */ }
  }

  send(text) { this.writeFrame(0x1, Buffer.from(String(text), 'utf8')); }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.writeFrame(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    try { this.socket?.end(); } catch { /* ignore */ }
  }
}

/** 读取 /json/list 中的调试目标。 */
function listTargets(port, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; if (body.length > 4 * 1024 * 1024) request.destroy(); });
      response.on('end', () => {
        try { const parsed = JSON.parse(body); resolve(Array.isArray(parsed) ? parsed : []); }
        catch { resolve([]); }
      });
    });
    request.on('timeout', () => { request.destroy(new Error('读取 CDP 目标超时')); });
    request.on('error', reject);
  });
}

function pickChatTarget(targets, { expectedPageUrl, port } = {}) {
  if (!expectedPageUrl || !Number.isInteger(port)) return null;
  const pages = (targets || []).filter(item => {
    try {
      const page = new URL(item.url), expected = new URL(expectedPageUrl), ws = new URL(item.webSocketDebuggerUrl);
      const samePath = process.platform === 'win32' ? page.pathname.toLowerCase() === expected.pathname.toLowerCase() : page.pathname === expected.pathname;
      return item.type === 'page' && page.protocol === 'file:' && expected.protocol === 'file:' && !page.hostname && samePath &&
        ws.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(ws.hostname) && Number(ws.port) === port && !ws.username && !ws.password;
    } catch { return false; }
  });
  return pages.length === 1 ? pages[0] : null;
}

/** 端口是否真的在提供 CDP（Signal 进程在，但没带调试参数时这里会失败）。 */
function probeDebugPort(port, timeoutMs = 1500) {
  const value = Number(port);
  if (!Number.isInteger(value) || value <= 1024 || value > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port: value, path: '/json/version', timeout: timeoutMs }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; if (body.length > 65536) request.destroy(); });
      response.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(response.statusCode === 200 && Boolean(parsed && (parsed.webSocketDebuggerUrl || parsed.Browser)));
        } catch { resolve(false); }
      });
    });
    request.on('timeout', () => { request.destroy(); resolve(false); });
    request.on('error', () => resolve(false));
  });
}

/**
 * 选择 Signal 聊天页。
 * 严格模式要求安装路径下的 background.html 完全一致；Signal 升级、换安装位置或改用
 * app.asar.unpacked 后路径会变，严格模式就永远找不到页面。宽松模式仍然只接受
 * Signal 自己的 background.html / app.asar 页面，不会注入到其它页面。
 */
function pickSignalPage(targets, { expectedPageUrl, port, relaxed = false } = {}) {
  if (!Number.isInteger(port)) return null;
  const wsOk = (value) => {
    try {
      const ws = new URL(value);
      return ws.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(ws.hostname) && Number(ws.port) === port && !ws.username && !ws.password;
    } catch { return false; }
  };
  let expectedPath = '';
  try { expectedPath = new URL(expectedPageUrl || '').pathname; } catch { expectedPath = ''; }
  const pages = (targets || []).filter((item) => {
    try {
      if (item.type !== 'page') return false;
      const page = new URL(item.url);
      if (page.protocol !== 'file:' || page.hostname) return false;
      if (!wsOk(item.webSocketDebuggerUrl)) return false;
      if (expectedPath) {
        const samePath = process.platform === 'win32' ? page.pathname.toLowerCase() === expectedPath.toLowerCase() : page.pathname === expectedPath;
        if (samePath) return true;
      }
      if (!relaxed) return false;
      return /(^|\/)background\.html$/i.test(page.pathname) || /app\.asar/i.test(page.pathname);
    } catch { return false; }
  });
  return pages.length === 1 ? pages[0] : null;
}

/** 等 Signal 的聊天页面出现在调试端口上。 */
async function waitForChatTarget(port, { timeoutMs = 30000, intervalMs = 400, expectedPageUrl, relaxedAfterMs } = {}) {
  const startedAt = Date.now();
  let lastError = null;
  const relaxedAfter = Number.isFinite(relaxedAfterMs) ? relaxedAfterMs : Math.min(6000, timeoutMs / 2);
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const targets = await listTargets(port);
      const strict = pickSignalPage(targets, { expectedPageUrl, port });
      if (strict) return strict;
      // 严格路径匹配不上时（Signal 升级或换安装目录）改用 Signal 页面特征匹配。
      if (Date.now() - startedAt >= relaxedAfter) {
        const relaxed = pickSignalPage(targets, { expectedPageUrl, port, relaxed: true });
        if (relaxed) return relaxed;
      }
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw lastError || new Error('未找到 Signal 聊天页面调试目标');
}

/** CDP 会话：请求/响应 + 事件 + 页面绑定回调。 */
class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.events = new Map();
    this.closed = false;
    ws.on('message', (text) => this.handleMessage(text));
    ws.on('close', () => this.handleClose());
    ws.on('error', () => this.handleClose());
  }

  static async connect(wsUrl, { timeoutMs = 8000 } = {}) {
    const ws = new MiniWebSocket(wsUrl);
    await ws.connect(timeoutMs);
    return new CdpSession(ws);
  }

  on(method, handler) {
    const list = this.events.get(method) || [];
    list.push(handler);
    this.events.set(method, list);
    return this;
  }

  handleClose() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('CDP 连接已关闭'));
    }
    this.pending.clear();
    for (const handler of this.events.get('__close') || []) { try { handler(); } catch { /* ignore */ } }
  }

  handleMessage(text) {
    let payload;
    try { payload = JSON.parse(text); } catch { return; }
    if (payload.id !== undefined && this.pending.has(payload.id)) {
      const entry = this.pending.get(payload.id);
      this.pending.delete(payload.id);
      clearTimeout(entry.timer);
      if (payload.error) entry.reject(new Error(payload.error.message || 'CDP 调用失败'));
      else entry.resolve(payload.result);
      return;
    }
    if (!payload.method) return;
    for (const handler of this.events.get(payload.method) || []) {
      try { handler(payload.params || {}); } catch { /* ignore */ }
    }
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 调用超时：${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  async evaluate(expression, { awaitPromise = false, timeoutMs = 15000 } = {}) {
    const result = await this.send('Runtime.evaluate', { expression: String(expression), awaitPromise, returnByValue: true, userGesture: true }, timeoutMs);
    if (result?.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面脚本执行失败';
      throw new Error(String(detail).split('\n')[0].slice(0, 300));
    }
    return result?.result?.value;
  }

  async insertText(text) { await this.send('Input.insertText', { text: String(text) }); }

  async pressEnter() {
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' });
    await this.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

/** 建立到 Signal 聊天页面的注入会话，并打开页面 → 主进程的回传绑定。 */
async function openChatSession(port, { bindingName = '__ctBridge', timeoutMs = 30000, expectedPageUrl, relaxedAfterMs } = {}) {
  const target = await waitForChatTarget(port, { timeoutMs, expectedPageUrl, relaxedAfterMs });
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  await session.send('Runtime.enable', {}, 10000);
  await session.send('Runtime.addBinding', { name: bindingName }, 10000).catch(() => null);
  return { session, target };
}

module.exports = { MiniWebSocket, CdpSession, listTargets, waitForChatTarget, openChatSession, pickChatTarget, pickSignalPage, probeDebugPort };
