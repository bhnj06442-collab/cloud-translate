'use strict';

const { app, BrowserWindow, ipcMain, shell, nativeTheme, Menu, Tray, session, net, safeStorage, clipboard, Notification, nativeImage } = require('electron');
const path = require('path');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const APP_VERSION = require(path.join(__dirname, 'package.json')).version;
const RELEASE_REPO = 'bhnj06442-collab/cloud-translate';
const { TranslatorEngine } = require(path.join(__dirname, 'translator-engine.js'));
const { QuotaLedger } = require(path.join(__dirname, 'quota-ledger.js'));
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
function publicAuthState(record = readAuthRecord()) { return { authenticated: Boolean(record?.loggedIn), hasAccount: Boolean(record), username: record?.username || '' }; }

ipcMain.handle('auth:status', () => publicAuthState());
ipcMain.handle('auth:register', (_event, payload = {}) => {
  const username = String(payload.username || '').trim(); const password = String(payload.password || '');
  if (!username || username.length > 32 || !/\S/.test(username)) return { ok: false, error: '用户名不能为空，且不能超过 32 个字符。' };
  if (password.length < 8) return { ok: false, error: '密码至少需要 8 个字符。' };
  if (readAuthRecord()) return { ok: false, error: '本机已经存在账户，请直接登录。' };
  const credentials = hashAccountPassword(password);
  writeAuthRecord({ version: 1, username, ...credentials, loggedIn: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  return { ok: true, ...publicAuthState() };
});
ipcMain.handle('auth:login', (_event, payload = {}) => {
  const record = readAuthRecord(); const username = String(payload.username || '').trim(); const password = String(payload.password || '');
  if (!record) return { ok: false, error: '尚未注册本机账户，请先注册。' };
  if (username !== record.username) return { ok: false, error: '用户名或密码不正确。' };
  const candidate = Buffer.from(hashAccountPassword(password, record.salt).hash, 'hex'); const expected = Buffer.from(record.hash, 'hex');
  if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) return { ok: false, error: '用户名或密码不正确。' };
  record.loggedIn = true; record.updatedAt = new Date().toISOString(); writeAuthRecord(record);
  return { ok: true, ...publicAuthState(record) };
});
ipcMain.handle('auth:logout', () => { const record = readAuthRecord(); if (record) { record.loggedIn = false; record.updatedAt = new Date().toISOString(); writeAuthRecord(record); } return { ok: true }; });

// 仅供开发测试：未打包运行时允许本地模拟页面验证聊天翻译注入，安装版永远不会启用。
const TEST_WEBVIEW_ORIGIN = !app.isPackaged && /^http:\/\/127\.0\.0\.1:\d+$/.test(String(process.env.CLOUDTRANSLATE_TEST_WEBVIEW_ORIGIN || '')) ? process.env.CLOUDTRANSLATE_TEST_WEBVIEW_ORIGIN : '';
function isAllowedEmbeddedUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (TEST_WEBVIEW_ORIGIN && url.origin === TEST_WEBVIEW_ORIGIN) return true;
    return url.protocol === 'https:' && /^(web\.whatsapp\.com|web\.telegram\.org|signal\.org)$/i.test(url.hostname);
  } catch {
    return false;
  }
}

const SECURITY_WEBVIEW_HOSTS = ['web.whatsapp.com', 'web.telegram.org', 'signal.org'];
const SECURITY_SCAN_FILES = ['main.js', 'preload.js', 'src/index.html', 'src/renderer.js', 'src/chat-translation-ui.js', 'src/webview-translate.js', 'translator-engine.js', 'quota-ledger.js', 'package.json'];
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
  mainWindow.on('focus', () => { try { mainWindow.flashFrame(false); } catch { /* 部分平台不支持 */ } });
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
function initTranslationServices() {
  if (translatorEngine) return;
  const userDataDir = app.getPath('userData');
  translatorEngine = new TranslatorEngine({ net, safeStorage, userDataDir });
  quotaLedger = new QuotaLedger({ userDataDir, ownerName: () => readAuthRecord()?.username || '' });
  quotaLedger.onChange((summary) => {
    clearTimeout(quotaNotifyTimer);
    quotaNotifyTimer = setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('quota:changed', summary); }, 300);
  });
}
function isTrustedChatWebview(sender) {
  try { return sender && sender.getType() === 'webview' && mainWindow && !mainWindow.isDestroyed() && sender.hostWebContents === mainWindow.webContents; } catch { return false; }
}
function isMainRenderer(sender) { return Boolean(mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents); }
const CHAT_TRANSLATE_KINDS = new Set(['send', 'send-back', 'receive', 'history', 'manual']);
async function runChatTranslation(payload = {}, kindFallback = 'manual') {
  initTranslationServices();
  const kind = CHAT_TRANSLATE_KINDS.has(payload.kind) ? payload.kind : kindFallback;
  const text = String(payload.text || '');
  const options = { noPunctuation: Boolean(payload.options?.noPunctuation), stripPeriod: Boolean(payload.options?.stripPeriod) };
  const meta = { kind, app: payload.appName || payload.appId || '', tab: payload.tabLabel || '', preview: text, source: payload.source, target: payload.target };
  return translatorEngine.translate({ text, source: String(payload.source || 'auto'), target: String(payload.target || 'zh-CN'), options, force: Boolean(payload.force), reserve: (chars) => quotaLedger.reserve(chars, meta) });
}
ipcMain.handle('ct-translate:request', async (event, payload = {}) => {
  if (!isTrustedChatWebview(event.sender)) return { ok: false, error: '未授权的翻译请求' };
  return runChatTranslation(payload, 'receive');
});
ipcMain.handle('ct-translate:copy', (event, text) => {
  if (!isTrustedChatWebview(event.sender) && !isMainRenderer(event.sender)) return { ok: false };
  clipboard.writeText(String(text || '').slice(0, 20000)); return { ok: true };
});
ipcMain.handle('translator:config', () => { initTranslationServices(); return translatorEngine.publicConfig(); });
ipcMain.handle('translator:update', (event, patch = {}) => { if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' }; initTranslationServices(); return translatorEngine.updateConfig(patch); });
ipcMain.handle('translator:translate', (event, payload = {}) => { if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' }; return runChatTranslation({ ...payload, kind: 'manual' }, 'manual'); });
ipcMain.handle('translator:clear-cache', (event) => { if (!isMainRenderer(event.sender)) return { ok: false }; initTranslationServices(); return translatorEngine.clearCache(); });
ipcMain.handle('quota:summary', () => { initTranslationServices(); return quotaLedger.summary(); });
ipcMain.handle('quota:daily', (_event, query = {}) => { initTranslationServices(); return quotaLedger.daily(query); });
ipcMain.handle('quota:records', (_event, query = {}) => { initTranslationServices(); return quotaLedger.records(query); });
ipcMain.handle('quota:adjustments', (_event, query = {}) => { initTranslationServices(); return quotaLedger.adjustments(query); });
ipcMain.handle('quota:requests', () => { initTranslationServices(); return quotaLedger.requests(); });
ipcMain.handle('quota:submit-request', (event, payload = {}) => { if (!isMainRenderer(event.sender)) return { ok: false, error: '未授权' }; initTranslationServices(); return quotaLedger.submitRequest(payload); });
app.on('will-quit', () => { try { translatorEngine?.flushCache(); quotaLedger?.saveNow(); } catch { /* 退出时尽力保存 */ } });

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

ipcMain.handle('app:launch-communication', async (_event, appId) => {
  const urls = {
    whatsapp: 'https://web.whatsapp.com/',
    telegram: 'https://web.telegram.org/'
  };
  // Signal 没有官方 Web 客户端；二维码只由官方 Signal Desktop 生成。
  if (appId === 'signal') return { ok: true, appId, embedded: false, nativeInstallRequired: true, officialPage: 'https://signal.org/download/' };
  const url = urls[appId];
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

function startNativeEnsureLoop() {
  if (nativeEnsureTimer) return;
  // 官方客户端可能自行最大化、恢复样式或重新显示窗口；定时把它校正回标签区域。
  nativeEnsureTimer = setInterval(async () => {
    if (nativeEnsureRunning) return;
    if (!signalInstances.size) { clearInterval(nativeEnsureTimer); nativeEnsureTimer = null; return; }
    nativeEnsureRunning = true;
    try { for (const instance of Array.from(signalInstances.values())) await placeSignalWindow(instance); }
    finally { nativeEnsureRunning = false; }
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
    sendNativeState(instance.tabId, 'embedded', { pid: instance.pid });
    startNativeEnsureLoop();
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

function handleSignalWindowGone(instance) {
  if (instance.closing || instance.state === 'starting') return;
  instance.hwnd = '';
  if (isProcessAlive(instance.pid)) { startSignalWindowSearch(instance); sendNativeState(instance.tabId, 'starting', { message: 'Signal 正在重新创建窗口…' }); return; }
  instance.state = 'exited';
  signalInstances.delete(instance.tabId);
  removeSignalPid(instance.tabId);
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
  sendNativeState(instance.tabId, 'exited', { code, message: 'Signal Desktop 已退出' });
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
  // 上次异常退出时残留的同账号实例先结束，再用同一目录重新启动，登录状态保存在目录中不会丢失。
  const stalePid = readSignalPid(tabId);
  if (stalePid && await isSignalProcess(stalePid)) { await killProcessTree(stalePid); await waitForProcessExit(stalePid, 3000); }
  try { prepareSignalProfile(dir); } catch (error) { return { ok: false, tabId, error: `无法创建 Signal 账号目录：${error.message}` }; }
  const instance = { tabId, dir, executable, bounds, visible, state: 'starting', pid: 0, hwnd: '', startedAt: Date.now(), closing: false, searchTimer: null, searching: false };
  signalInstances.set(tabId, instance);
  const spawned = await new Promise((resolve) => {
    let child;
    try { child = spawn(executable, [`--user-data-dir=${dir}`], { detached: true, stdio: 'ignore', windowsHide: false, cwd: path.dirname(executable) }); }
    catch (error) { resolve({ ok: false, error: error.message }); return; }
    child.once('error', (error) => resolve({ ok: false, error: error.message }));
    child.once('spawn', () => {
      const pid = child.pid;
      child.once('exit', (code) => { onSignalProcessExit(instance, pid, code); });
      child.unref();
      resolve({ ok: true, pid });
    });
  });
  if (!spawned.ok) { signalInstances.delete(tabId); return { ok: false, tabId, error: `Signal Desktop 启动失败：${spawned.error}` }; }
  instance.pid = spawned.pid;
  writeSignalPid(tabId, spawned.pid);
  sendNativeState(tabId, 'starting', { pid: spawned.pid });
  startSignalWindowSearch(instance);
  return { ok: true, tabId, state: 'starting', pid: spawned.pid, executable };
}

async function closeSignalInstance(tabId, { purge = false, graceful = 4000 } = {}) {
  const instance = signalInstances.get(tabId);
  let pid = instance?.pid || readSignalPid(tabId);
  if (instance) {
    instance.closing = true;
    clearInterval(instance.searchTimer);
    if (instance.hwnd) {
      await nativeHostCommand(`show ${instance.hwnd} 0`, 2000);
      await nativeHostCommand(`close ${instance.hwnd}`, 2000);
    }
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
  nativeShutdownPromise = Promise.all(Array.from(signalInstances.keys()).map((tabId) => closeSignalInstance(tabId, { purge: false, graceful: 4500 }).catch(() => null)))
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
  instance.bounds = normalizeNativeBounds(payload.bounds);
  instance.visible = Boolean(payload.visible);
  if (instance.state === 'embedded') placeSignalWindow(instance);
  return { ok: true, state: instance.state };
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

ipcMain.handle('app:launch-native-communication', async (_event, appId) => {
  if (appId !== 'signal') return { ok: false, appId, error: '仅支持官方 Signal Desktop' };
  const executable = await findSignalExecutable();
  return executable ? { ok: true, appId, native: true, executable } : { ok: false, appId, notInstalled: true, error: '找不到已安装的 Signal Desktop，请先点击安装。', officialPage: 'https://signal.org/download/' };
});

const UPDATE_HOSTS = new Set(['github.com', 'api.github.com']);
function isAllowedUpdateUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && (UPDATE_HOSTS.has(parsed.hostname) || parsed.hostname.endsWith('.githubusercontent.com'));
  } catch { return false; }
}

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

function downloadFile(url, destination, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (!isAllowedUpdateUrl(url) || redirects > 5) return reject(new Error('更新下载地址或重定向不受信任'));
    const request = https.get(url, { headers: { 'User-Agent': 'CloudTranslate-Updater', Accept: 'application/octet-stream' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return downloadFile(next, destination, onProgress, redirects + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`更新包下载失败 ${res.statusCode}`)); }
      const file = fs.createWriteStream(destination);
      const total = Number(res.headers['content-length']) || 0;
      let received = 0;
      res.on('data', (chunk) => { received += chunk.length; if (total && typeof onProgress === 'function') onProgress(Math.min(100, Math.round(received / total * 100)), received, total); });
      res.on('error', (error) => { file.destroy(); reject(error); });
      file.on('error', (error) => { file.destroy(); reject(error); });
      file.on('finish', () => file.close(() => { if (typeof onProgress === 'function') onProgress(100, received, total); resolve(destination); }));
      res.pipe(file);
    });
    request.setTimeout(10 * 60 * 1000, () => { request.destroy(new Error('更新下载超时')); });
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

ipcMain.handle('app:check-update', async () => {
  try {
    const release = await fetchJson(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest?ts=${Date.now()}`);
    const version = String(release.tag_name || '').replace(/^v/i, '');
    const asset = (release.assets || []).find((item) => /^CloudTranslate-Setup-\d+\.\d+\.\d+\.exe$/i.test(item.name));
    if (version && asset) {
      trustedUpdateAssets.set(version, {
        url: asset.browser_download_url || '',
        digest: String(asset.digest || '').replace(/^sha256:/i, '').toLowerCase()
      });
    }
    return {
      ok: Boolean(version && asset),
      version,
      name: release.name || `Cloud Translate v${version}`,
      notes: release.body || '',
      publishedAt: release.published_at || '',
      downloadUrl: asset?.browser_download_url || '',
      assetName: asset?.name || '',
      digest: asset?.digest || ''
    };
  } catch (error) {
    return { ok: false, offline: true, error: error.message };
  }
});

ipcMain.handle('app:download-update', async (_event, payload = {}) => {
  try {
    if (!payload || typeof payload !== 'object') return { ok: false, error: '更新参数无效' };
    const version = String(payload.version || '');
    const url = String(payload.url || '');
    if (!/^\d+\.\d+\.\d+$/.test(version) || !isAllowedUpdateUrl(url)) return { ok: false, error: '更新地址不受信任' };
    const trusted = trustedUpdateAssets.get(version);
    if (!trusted || trusted.url !== url) return { ok: false, error: '更新资产未通过版本校验，请重新检查更新' };
    if (updateDownloads.has(version)) return updateDownloads.get(version);
    const task = (async () => {
      const destination = path.join(app.getPath('temp'), `CloudTranslate-Setup-${version}.exe`);
      const partial = `${destination}.part`;
      try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }
      await downloadFile(url, partial, (percent, received, total) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app:update-progress', { version, percent, received, total });
      }
      });
      if (trusted.digest) {
        const actual = await sha256File(partial);
        if (actual !== trusted.digest) throw new Error('更新包完整性校验失败');
      }
      fs.renameSync(partial, destination);
      downloadedUpdates.set(version, destination);
      return { ok: true, version, path: destination, readyToInstall: true };
    })();
    updateDownloads.set(version, task);
    try { return await task; } finally { updateDownloads.delete(version); }
  } catch (error) {
    updateDownloads.delete(String(payload?.version || ''));
    return { ok: false, error: error.message };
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
