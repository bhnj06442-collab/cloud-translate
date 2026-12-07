'use strict';
// 仅用于视觉验证：分别渲染白天/深色模式下的“全部账号”面板并截图。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 520, height: 420, show: false, webPreferences: { offscreen: true } });
  await win.loadFile(path.join(__dirname, 'preview.html'));
  await new Promise((resolve) => setTimeout(resolve, 500));
  fs.writeFileSync(path.join(__dirname, 'light-preview.png'), (await win.webContents.capturePage()).toPNG());
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  await new Promise((resolve) => setTimeout(resolve, 400));
  fs.writeFileSync(path.join(__dirname, 'dark-preview.png'), (await win.webContents.capturePage()).toPNG());
  app.quit();
});
