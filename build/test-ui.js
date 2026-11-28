'use strict';
// 构建期交互自测：安装模拟、翻译、主题切换、搜索筛选
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, '..', 'preview');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1180, height: 760, show: true, frame: false, backgroundColor: '#04070e',
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true }
  });

  const errors = [];
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) errors.push(message);
  });

  await win.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  await sleep(1400);

  const run = (code) => win.webContents.executeJavaScript(code);
  const results = {};
  results.updatePromptVisible = await run(`!document.getElementById('updateOverlay').hidden`);
  if (results.updatePromptVisible) {
    await run(`document.getElementById('btnApplyUpdate').click()`);
    await sleep(1000);
  }

  // 1. 应用中心：安装一个应用
  await run(`document.querySelector('.nav-item[data-page="appcenter"]').click()`);
  await sleep(400);
  results.appCount = await run(`document.querySelectorAll('.app-card').length`);

  await run(`(() => {
    const card = [...document.querySelectorAll('.app-card')].find(c => c.dataset.id === 'whatsapp');
    card.querySelector('button[data-action]').click();
  })()`);
  await sleep(300);
  results.installingText = await run(`document.querySelector('.app-card[data-id="whatsapp"] .btn').textContent.trim()`);
  await sleep(1800);
  results.installedText = await run(`document.querySelector('.app-card[data-id="whatsapp"] .btn').textContent.trim()`);
  results.installedCount = await run(`document.getElementById('installedCount').textContent`);

  execFileSync('scrot', ['-o', '-a', '0,0,1180,760', path.join(OUT, '08-appcenter-installed.png')]);

  // 2. 搜索筛选
  await run(`(() => { const i = document.getElementById('appSearch'); i.value = 'WhatsApp'; i.dispatchEvent(new Event('input')); })()`);
  await sleep(300);
  results.searchResult = await run(`document.querySelectorAll('.app-card').length`);
  await run(`(() => { const i = document.getElementById('appSearch'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);

  // 3. 分类筛选
  await run(`document.querySelector('#appFilters .chip[data-filter="communication"]').click()`);
  await sleep(300);
  results.filterResult = await run(`document.querySelectorAll('.app-card').length`);
  await run(`document.querySelector('#appFilters .chip[data-filter="all"]').click()`);

  // 4. 翻译
  await run(`document.querySelector('.nav-item[data-page="home"]').click()`);
  await sleep(300);
  await run(`document.getElementById('btnTranslate').click()`);
  await sleep(900);
  results.translated = await run(`document.getElementById('outputText').textContent`);

  // 5. 交换语言
  await run(`document.getElementById('btnSwap').click()`);
  await sleep(200);
  results.swapped = await run(`document.getElementById('sourceLang').value + '>' + document.getElementById('targetLang').value`);

  // 6. 主题切换
  await run(`document.querySelector('#themeSegment button[data-theme-value="light"]').click()`);
  await sleep(400);
  results.theme = await run(`document.documentElement.dataset.theme`);
  await run(`document.querySelector('#themeSegment button[data-theme-value="dark"]').click()`);
  await sleep(300);

  // 7. 网格开关
  await run(`document.getElementById('gridSwitch').click()`);
  await sleep(200);
  results.grid = await run(`document.documentElement.dataset.grid`);
  await run(`document.getElementById('gridSwitch').click()`);

  await sleep(300);
  execFileSync('scrot', ['-o', '-a', '0,0,1180,760', path.join(OUT, '09-home-translated.png')]);

  results.consoleErrors = errors;
  console.log('RESULT ' + JSON.stringify(results, null, 1));
  app.quit();
});
