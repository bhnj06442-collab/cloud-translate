'use strict';

const { app, BrowserWindow, ipcMain, shell, nativeTheme, Menu, Tray } = require('electron');
const path = require('path');
const https = require('https');
const fs = require('fs');
const { spawn } = require('child_process');
const APP_VERSION = require(path.join(__dirname, 'package.json')).version;
const RELEASE_REPO = 'bhnj06442-collab/cloud-translate';

const isMac = process.platform === 'darwin';
const APP_NAME = '云端翻译';
let mainWindow = null;
const downloadedUpdates = new Map();
let tray = null;
let minimizeToTray = false;
let isQuitting = false;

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
    width: 1200,
    height: 780,
    minWidth: 940,
    minHeight: 620,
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
    if (!minimizeToTray || isQuitting) return;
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

app.whenReady().then(() => {
  if (!isMac) Menu.setApplicationMenu(null);
  createWindow();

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
  minimizeToTray = Boolean(enabled);
  if (minimizeToTray) ensureTray();
  else if (tray) { tray.destroy(); tray = null; }
  return { ok: true, enabled: minimizeToTray };
});

ipcMain.handle('app:set-auto-start', (_event, enabled) => {
  if (process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux') {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
  }
  return { ok: true, enabled: Boolean(enabled) };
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

ipcMain.handle('theme:set', (_event, theme) => {
  if (['light', 'dark', 'system'].includes(theme)) nativeTheme.themeSource = theme;
  return nativeTheme.shouldUseDarkColors;
});

ipcMain.handle('app:open-external', (_event, url) => {
  if (/^https?:/i.test(url)) return shell.openExternal(url);
  return false;
});

// 应用中心默认使用模拟启动，不下载或拉起真实第三方应用。
ipcMain.handle('app:simulate-open', (_event, appId) => {
  const allowedApps = new Set(['whatsapp', 'signal', 'telegram']);
  if (!allowedApps.has(appId)) return { ok: false, appId, simulated: true };
  return { ok: true, appId, simulated: true, action: 'launch-preview' };
});

ipcMain.handle('app:launch-communication', async (_event, appId) => {
  const urls = {
    whatsapp: 'https://web.whatsapp.com/',
    signal: 'https://signal.org/download/',
    telegram: 'https://web.telegram.org/'
  };
  const url = urls[appId];
  if (!url) return { ok: false, appId };
  return { ok: true, appId, url, embedded: true };
});

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'CloudTranslate-Updater', Accept: 'application/vnd.github+json' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchJson(res.headers.location).then(resolve, reject);
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`GitHub Releases 返回 ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

function downloadFile(url, destination, onProgress) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'CloudTranslate-Updater', Accept: 'application/octet-stream' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return downloadFile(res.headers.location, destination, onProgress).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`更新包下载失败 ${res.statusCode}`));
      }
      const file = fs.createWriteStream(destination);
      const total = Number(res.headers['content-length']) || 0;
      let received = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (total && typeof onProgress === 'function') onProgress(Math.min(100, Math.round(received / total * 100)), received, total);
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => {
        if (typeof onProgress === 'function') onProgress(100, received, total);
        resolve(destination);
      }));
      file.on('error', (error) => { file.destroy(); reject(error); });
    }).on('error', reject);
  });
}

ipcMain.handle('app:check-update', async () => {
  try {
    const release = await fetchJson(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest?ts=${Date.now()}`);
    const version = String(release.tag_name || '').replace(/^v/i, '');
    const asset = (release.assets || []).find((item) => /^CloudTranslate-Setup-\d+\.\d+\.\d+\.exe$/i.test(item.name));
    return {
      ok: Boolean(version && asset),
      version,
      name: release.name || `Cloud Translate v${version}`,
      notes: release.body || '',
      publishedAt: release.published_at || '',
      downloadUrl: asset?.browser_download_url || '',
      assetName: asset?.name || ''
    };
  } catch (error) {
    return { ok: false, offline: true, error: error.message };
  }
});

ipcMain.handle('app:download-update', async (_event, { version, url } = {}) => {
  try {
    const parsed = new URL(String(url || ''));
    const allowedHost = parsed.hostname === 'github.com' || parsed.hostname.endsWith('.githubusercontent.com');
    if (!allowedHost || !/^\d+\.\d+\.\d+$/.test(String(version || ''))) return { ok: false, error: '更新地址不受信任' };
    const destination = path.join(app.getPath('temp'), `CloudTranslate-Setup-${version}.exe`);
    await downloadFile(parsed.toString(), destination, (percent, received, total) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app:update-progress', { version, percent, received, total });
      }
    });
    downloadedUpdates.set(String(version), destination);
    return { ok: true, version, path: destination, readyToInstall: true };
  } catch (error) {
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
    if (windowToClose && !windowToClose.isDestroyed()) {
      setTimeout(() => {
        if (windowToClose && !windowToClose.isDestroyed()) windowToClose.close();
      }, 250);
      return { ok: true, version: normalizedVersion, path: destination, installerStarted: true, appClosing: true };
    }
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
