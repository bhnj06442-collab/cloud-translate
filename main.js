'use strict';

const { app, BrowserWindow, ipcMain, shell, nativeTheme, Menu } = require('electron');
const path = require('path');
const APP_VERSION = require(path.join(__dirname, 'package.json')).version;

const isMac = process.platform === 'darwin';
const APP_NAME = '云端翻译';
let mainWindow = null;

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
  try {
    await shell.openExternal(url);
    return { ok: true, appId, url };
  } catch {
    return { ok: false, appId, url };
  }
});

ipcMain.handle('app:apply-update', (_event, version) => ({
  ok: /^\d+\.\d+\.\d+$/.test(String(version || '')),
  version: String(version || ''),
  simulated: true,
  action: 'reload-desktop'
}));
