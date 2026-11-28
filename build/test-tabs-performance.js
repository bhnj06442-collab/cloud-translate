'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reportPath = path.join(__dirname, '..', 'preview', 'tabs-performance-v1.0.23.json');
app.disableHardwareAcceleration();
require(path.join(__dirname, '..', 'main.js'));

app.whenReady().then(async () => {
  await sleep(1200);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) throw new Error('真实主窗口未创建');
  const run = (code) => win.webContents.executeJavaScript(code);
  await sleep(700);
  await run(`document.querySelector('.nav-item[data-page="appcenter"]').click()`);
  await sleep(250);

  const apps = ['whatsapp', 'signal', 'telegram'];
  const loads = [];
  for (const id of apps) {
    const result = await run(`(async () => {
      const card = document.querySelector('.app-card[data-id="${id}"]');
      const start = performance.now();
      card.querySelector('button[data-action="open"]').click();
      await new Promise((resolve) => setTimeout(resolve, 900));
      return { id: '${id}', elapsedMs: Math.round(performance.now() - start), tabCount: document.querySelectorAll('#embeddedTabs .embedded-tab').length, webviewIds: [...document.querySelectorAll('#embeddedViewHost webview')].map((view) => view.getWebContentsId()) };
    })()`);
    loads.push(result);
    await sleep(300);
  }
  await sleep(1800);

  const ids = await run(`[...document.querySelectorAll('#embeddedViewHost webview')].map((view) => view.getWebContentsId())`);
  const memory = await run(`window.hello.getWebViewMemory(${JSON.stringify(ids)})`);
  const switchSamples = [];
  for (const id of apps) {
    const sample = await run(`(async () => { const start = performance.now(); document.querySelector('#embeddedTabs [data-tab-id="${id}"]').click(); await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))); return { id: '${id}', elapsedMs: Number((performance.now() - start).toFixed(2)) }; })()`);
    switchSamples.push(sample);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    environment: { electron: process.versions.electron, chromium: process.versions.chrome, platform: process.platform, arch: process.arch },
    scenario: 'WhatsApp、Signal、Telegram 三个独立 WebView 顺序打开，等待稳定后采样',
    loads,
    switchSamples,
    memory,
    summary: {
      tabs: ids.length,
      totalPrivateBytes: memory?.samples?.reduce((sum, item) => sum + (item.private || 0), 0) || 0,
      totalResidentSetBytes: memory?.samples?.reduce((sum, item) => sum + (item.residentSet || 0), 0) || 0,
      maxSwitchMs: Math.max(...switchSamples.map((item) => item.elapsedMs))
    }
  };
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('PERFORMANCE ' + JSON.stringify(report, null, 2));
  app.quit();
}).catch((error) => { console.error(error); app.quit(); process.exitCode = 1; });
