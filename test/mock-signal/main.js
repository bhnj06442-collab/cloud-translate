'use strict';
// 仅用于自动化测试：模拟一个与 Signal 结构相近的 Electron 聊天窗口。
const { app, BrowserWindow } = require('electron');
const path = require('node:path');

app.disableHardwareAcceleration();

app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 900, height: 640, show: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  win.loadFile(path.join(__dirname, 'mock.html'));
});

app.on('window-all-closed', () => app.quit());
