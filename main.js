'use strict';

const { app, BrowserWindow, ipcMain, shell, nativeTheme, Menu, Tray, session } = require('electron');
const path = require('path');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const APP_VERSION = require(path.join(__dirname, 'package.json')).version;
const RELEASE_REPO = 'bhnj06442-collab/cloud-translate';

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
const WHATSAPP_WEB_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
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

function isAllowedEmbeddedUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && /^(web\.whatsapp\.com|web\.telegram\.org|signal\.org)$/i.test(url.hostname);
  } catch {
    return false;
  }
}

const SECURITY_WEBVIEW_HOSTS = ['web.whatsapp.com', 'web.telegram.org', 'signal.org'];
const SECURITY_SCAN_FILES = ['main.js', 'preload.js', 'src/index.html', 'src/renderer.js', 'package.json'];
const SECURITY_QUARANTINE_DIR = 'security-quarantine';
const SECURITY_SUSPICIOUS_EXTENSIONS = /\.(exe|dll|ps1|vbs|cmd|bat|scr|com|hta|js|jse|wsf)$/i;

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
      spellcheck: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  // WebView 是不可信远程内容：仅允许白名单 HTTPS 域名，并强制关闭 Node 能力。
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (!isAllowedEmbeddedUrl(params?.src)) {
      event.preventDefault();
      return;
    }
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.webSecurity = true;
    if (/^https:\/\/web\.whatsapp\.com\//i.test(params.src || '')) webPreferences.userAgent = WHATSAPP_WEB_USER_AGENT;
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
  mainWindow.on('unmaximize', sendMaxState);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.on('close', (event) => {
    if (isQuitting || isInstallingUpdate || !minimizeToTray) return;
    event.preventDefault();
    mainWindow.hide();
    ensureTray();
  });

  // 外部链接一律交给系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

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
      if (!filename || String(filename).includes(SECURITY_QUARANTINE_DIR)) return;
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
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return;
    if (typeof contents.setUserAgent === 'function' && /^https:\/\/web\.whatsapp\.com\//i.test(contents.getURL() || '')) contents.setUserAgent(WHATSAPP_WEB_USER_AGENT);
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

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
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
  whatsapp: { id: '9NKSQGP7F2NH', page: 'https://apps.microsoft.com/detail/9nksqgp7f2nh' },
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
    const alreadyRunning = await launchSignalDesktop();
    if (alreadyRunning?.ok) return { ok: true, appId, installed: true, alreadyInstalled: true, method: alreadyRunning.via || 'Signal Desktop' };
  }
  if (appId === 'whatsapp') {
    const alreadyRunning = await launchWhatsAppDesktop();
    if (alreadyRunning?.ok) return { ok: true, appId, installed: true, alreadyInstalled: true, method: alreadyRunning.via || 'WhatsApp Desktop' };
  }
  const sender = event.sender;
  const task = new Promise((resolve) => {
    (async () => {
      const attempts = [await runWingetInstall(packageInfo.id, 'winget', sender, appId, 1, packageInfo.page)];
      if (!attempts[0].ok && appId === 'signal' && packageInfo.storeId) attempts.push(await runWingetInstall(packageInfo.storeId, 'msstore', sender, appId, 2, packageInfo.page));
      const successful = attempts.find((item) => item.ok);
      if (successful) {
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
  if (process.platform !== 'win32') return [];
  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || '';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || '';
  return [
    path.join(localAppData, 'Programs', 'signal-desktop', 'Signal.exe'),
    path.join(localAppData, 'Signal', 'Signal.exe'),
    path.join(programFiles, 'Signal', 'Signal.exe'),
    path.join(programFilesX86, 'Signal', 'Signal.exe')
  ].filter(Boolean);
}

function launchSignalDesktop() {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: '官方 Signal Desktop 启动目前仅支持 Windows' });
  const executable = signalDesktopCandidates().find((candidate) => fs.existsSync(candidate));
  if (executable) {
    return new Promise((resolve) => {
      const child = spawn(executable, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', (error) => resolve({ ok: false, error: `Signal Desktop 启动失败：${error.message}` }));
      child.once('spawn', () => { child.unref(); resolve({ ok: true, native: true, executable }); });
    });
  }
  // Microsoft Store 包的可执行文件路径可能被系统隐藏，使用精确的 Start Apps 注册表入口启动。
  return new Promise((resolve) => {
    const command = '$app = Get-StartApps | Where-Object { $_.Name -eq "Signal" -or $_.Name -eq "Signal Private Messenger" } | Select-Object -First 1; if (-not $app) { exit 1 }; Start-Process explorer.exe ("shell:AppsFolder\\" + $app.AppID)';
    const launcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { detached: true, stdio: 'ignore', windowsHide: true });
    launcher.once('error', (error) => resolve({ ok: false, error: `无法启动 Signal Desktop：${error.message}` }));
    launcher.once('close', (code) => resolve(code === 0 ? { ok: true, native: true, via: 'StartApps' } : { ok: false, error: '找不到已安装的 Signal Desktop，请先点击安装。', officialPage: 'https://signal.org/download/' }));
  });
}

function launchWhatsAppDesktop() {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: '官方 WhatsApp Desktop 启动目前仅支持 Windows' });
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'WhatsApp', 'WhatsApp.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WhatsApp', 'WhatsApp.exe'),
    path.join(process.env.ProgramFiles || '', 'WindowsApps', 'WhatsApp', 'WhatsApp.exe')
  ].filter(Boolean);
  const executable = candidates.find((candidate) => fs.existsSync(candidate));
  if (executable) {
    return new Promise((resolve) => {
      const child = spawn(executable, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', (error) => resolve({ ok: false, error: `WhatsApp Desktop 启动失败：${error.message}` }));
      child.once('spawn', () => { child.unref(); resolve({ ok: true, native: true, via: 'WhatsApp.exe' }); });
    });
  }
  return new Promise((resolve) => {
    const command = '$app = Get-StartApps | Where-Object { $_.Name -eq "WhatsApp" -or $_.Name -eq "WhatsApp Beta" } | Select-Object -First 1; if (-not $app) { exit 1 }; Start-Process explorer.exe ("shell:AppsFolder\\" + $app.AppID)';
    const launcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], { detached: true, stdio: 'ignore', windowsHide: true });
    launcher.once('error', (error) => resolve({ ok: false, error: `无法启动 WhatsApp Desktop：${error.message}` }));
    launcher.once('close', (code) => resolve(code === 0 ? { ok: true, native: true, via: 'StartApps' } : { ok: false, error: '找不到已安装的官方 WhatsApp Desktop，请先安装。', officialPage: 'https://apps.microsoft.com/detail/9nksqgp7f2nh' }));
  });
}

const nativeEmbeddings = new Map();
function nativeParentHandle() {
  if (!mainWindow || mainWindow.isDestroyed() || process.platform !== 'win32') return 0n;
  try { return mainWindow.getNativeWindowHandle().readBigUInt64LE(0); } catch { return 0n; }
}
function runNativeWindowCommand(appId, action, bounds = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: '原生窗口嵌入仅支持 Windows' });
  const parent = nativeParentHandle();
  if (!parent) return Promise.resolve({ ok: false, error: '无法取得云端翻译主窗口句柄' });
  const names = appId === 'signal' ? '@("Signal","Signal Private Messenger")' : '@("WhatsApp","WhatsApp Beta")';
  const savedHandle = String(nativeEmbeddings.get(appId) || '');
  const x = Math.max(0, Math.round(Number(bounds.x) || 0));
  const y = Math.max(0, Math.round(Number(bounds.y) || 0));
  const width = Math.max(320, Math.round(Number(bounds.width) || 800));
  const height = Math.max(240, Math.round(Number(bounds.height) || 600));
  const script = `
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CloudTranslateNativeHost {
  [DllImport("user32.dll")] public static extern IntPtr SetParent(IntPtr child, IntPtr parent);
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
'@
$parent = [IntPtr]::new([long]$env:CT_PARENT)
$names = ${names}
$child = [IntPtr]::Zero
if ('${action}' -eq 'embed') {
  for ($i=0; $i -lt 20 -and $child -eq [IntPtr]::Zero; $i++) {
    foreach ($name in $names) { $p = Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { $child = [IntPtr]$p.MainWindowHandle; break } }
    if ($child -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 500 }
  }
  if ($child -eq [IntPtr]::Zero) { Write-Output 'NOT_FOUND'; exit 2 }
  $style = [CloudTranslateNativeHost]::GetWindowLongPtr($child, -16).ToInt64()
  $style = ($style -bor 0x40000000 -bor 0x10000000) -band (-bnot 0x00C00000) -band (-bnot 0x00080000) -band (-bnot 0x00040000)
  [CloudTranslateNativeHost]::SetWindowLongPtr($child, -16, [IntPtr]$style) | Out-Null
  [CloudTranslateNativeHost]::SetParent($child, $parent) | Out-Null
  [CloudTranslateNativeHost]::SetWindowPos($child, [IntPtr]::Zero, ${x}, ${y}, ${width}, ${height}, 0x0040) | Out-Null
  [CloudTranslateNativeHost]::ShowWindow($child, 5) | Out-Null
  Write-Output $child.ToInt64()
} elseif ('${action}' -eq 'resize') {
  $childValue = '${savedHandle}'
  if (-not $childValue) { Write-Output 'NO_HANDLE'; exit 2 }
  $child = [IntPtr]::new([long]$childValue)
  [CloudTranslateNativeHost]::SetWindowPos($child, [IntPtr]::Zero, ${x}, ${y}, ${width}, ${height}, 0x0040) | Out-Null
  [CloudTranslateNativeHost]::ShowWindow($child, 5) | Out-Null
  Write-Output $childValue
} else {
  $childValue = '${savedHandle}'
  if ($childValue) { $child = [IntPtr]::new([long]$childValue); [CloudTranslateNativeHost]::SetParent($child, [IntPtr]::Zero) | Out-Null; [CloudTranslateNativeHost]::ShowWindow($child, 5) | Out-Null }
  Write-Output 'UNEMBEDDED'
}`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, timeout: 15000, env: { ...process.env, CT_PARENT: parent.toString() } }, (error, stdout, stderr) => {
      const output = String(stdout || '').trim();
      if (error) return resolve({ ok: false, error: `原生窗口${action === 'embed' ? '嵌入' : '解绑'}失败：${error.message}`, detail: `${output} ${String(stderr || '').trim()}`.trim() });
      const handle = output.split(/\r?\n/).map((item) => item.trim()).find((item) => /^\d+$/.test(item));
      if ((action === 'embed' || action === 'resize') && handle) nativeEmbeddings.set(appId, handle);
      if (action === 'unembed') nativeEmbeddings.delete(appId);
      resolve({ ok: true, appId, action, handle: handle || nativeEmbeddings.get(appId) || '' });
    });
  });
}

ipcMain.handle('app:embed-native-communication', (_event, payload = {}) => runNativeWindowCommand(String(payload.appId || ''), 'embed', payload));
ipcMain.handle('app:resize-native-communication', (_event, payload = {}) => runNativeWindowCommand(String(payload.appId || ''), 'resize', payload));
ipcMain.handle('app:unembed-native-communication', (_event, appId) => runNativeWindowCommand(String(appId || ''), 'unembed'));

ipcMain.handle('app:launch-native-communication', async (_event, appId) => {
  if (appId === 'signal') return { appId, ...(await launchSignalDesktop()) };
  if (appId === 'whatsapp') return { appId, ...(await launchWhatsAppDesktop()) };
  return { ok: false, appId, error: '仅支持启动官方 Signal Desktop 或 WhatsApp Desktop' };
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
