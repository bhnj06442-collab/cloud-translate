'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reportPath = path.join(__dirname, '..', 'preview', 'tabs-scale-performance.json');
app.disableHardwareAcceleration();
require(path.join(__dirname, '..', 'main.js'));

app.whenReady().then(async () => {
  await sleep(1400);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) throw new Error('真实主窗口未创建');
  const run = (code) => win.webContents.executeJavaScript(code);
  await sleep(700);
  await run(`document.querySelector('.nav-item[data-page="appcenter"]').click()`);
  await sleep(250);
  for (const id of ['whatsapp', 'signal', 'telegram']) {
    await run(`document.querySelector('.app-card[data-id="${id}"] button[data-action="open"]').click()`);
    await sleep(650);
  }
  await sleep(1200);

  const base = await run(`([...document.querySelectorAll('#embeddedViewHost webview')]).map((view) => ({ id: view.id, webContentsId: view.getWebContentsId() }))`);
  const extraCount = 9;
  await run(`(() => {
    const urls = ['https://web.whatsapp.com/', 'https://signal.org/download/', 'https://web.telegram.org/'];
    const host = document.getElementById('embeddedViewHost');
    for (let i = 0; i < ${extraCount}; i += 1) {
      const view = document.createElement('webview');
      view.className = 'perf-probe';
      view.id = 'perf-probe-' + i;
      view.setAttribute('partition', 'persist:cloudtranslate-perf-' + i);
      view.setAttribute('useragent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
      view.setAttribute('src', urls[i % urls.length]);
      view.style.display = 'none';
      host.appendChild(view);
    }
  })()`);
  await sleep(4500);

  const ids = await run(`([...document.querySelectorAll('#embeddedViewHost webview')]).map((view) => ({ id: view.id, webContentsId: view.getWebContentsId() }))`);
  const byCount = [];
  for (const count of [3, 6, 12]) {
    const selected = ids.slice(0, count).map((item) => item.webContentsId);
    const memory = await run(`window.hello.getWebViewMemory(${JSON.stringify(selected)})`);
    const switches = await run(`(async () => {
      const views = [...document.querySelectorAll('#embeddedViewHost webview')].slice(0, ${count});
      const samples = [];
      for (const view of views.slice(0, Math.min(12, views.length))) {
        const start = performance.now();
        views.forEach((item) => { item.hidden = item !== view; });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        samples.push(performance.now() - start);
      }
      return samples;
    })()`);
    const residentSet = (memory?.samples || []).filter((sample) => sample.ok).reduce((sum, sample) => sum + (sample.residentSet || 0), 0);
    byCount.push({ count, memory, totalResidentSetKiB: residentSet, switchMs: { min: Math.min(...switches), avg: switches.reduce((a, b) => a + b, 0) / switches.length, max: Math.max(...switches) } });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    environment: { electron: process.versions.electron, chromium: process.versions.chrome, platform: process.platform, arch: process.arch },
    scenario: '3 个真实应用标签 + 9 个独立性能探针 WebView，模拟 12 个同时存在的应用标签',
    base,
    totalWebViews: ids.length,
    byCount,
    caveat: '当前应用目录只有 3 个真实应用，因此 6/12 标签阶段使用同等独立 WebView 性能探针复现多标签资源压力，不改变生产应用列表。'
  };
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log('SCALE_PERFORMANCE ' + JSON.stringify(report, null, 2));
  app.quit();
}).catch((error) => { console.error(error); app.quit(); process.exitCode = 1; });
