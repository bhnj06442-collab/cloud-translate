'use strict';
// Electron 真实入口回归测试：首页公告、应用中心直接打开、应用内任务栏与主题设置
const { app, BrowserWindow } = require('electron');
const path = require('path');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, '..', 'preview');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.disableHardwareAcceleration();
require(path.join(__dirname, '..', 'main.js'));

app.whenReady().then(async () => {
  await sleep(1200);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) throw new Error('真实主窗口未创建');
  const errors = [];
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 2) errors.push(message); });
  await sleep(700);
  const run = (code) => win.webContents.executeJavaScript(code);
  const results = {};

  results.homeTitle = await run(`document.querySelector('.nav-item[data-page="home"] span').textContent`);
  results.homeAnnouncement = await run(`document.getElementById('homeReleaseList').children.length`);
  results.quickTranslateRemoved = await run(`!document.getElementById('translateCard') && !document.getElementById('btnTranslate')`);

  await run(`document.querySelector('.nav-item[data-page="appcenter"]').click()`);
  await sleep(300);
  results.appCount = await run(`document.querySelectorAll('.app-card').length`);
  results.filtersRemoved = await run(`!document.getElementById('appFilters') && !document.getElementById('installedCount') && !document.getElementById('simulationStatus')`);
  results.openButtonText = await run(`document.querySelector('.app-card[data-id="whatsapp"] .btn').textContent.trim()`);
  await run(`(() => { const i = document.getElementById('appSearch'); i.value = 'WhatsApp'; i.dispatchEvent(new Event('input')); })()`);
  await sleep(200);
  results.searchResult = await run(`document.querySelectorAll('.app-card').length`);
  await run(`(() => { const i = document.getElementById('appSearch'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);

  await run(`document.querySelector('.app-card[data-id="whatsapp"] .btn').click()`);
  await sleep(1100);
  results.embeddedPanelVisible = await run(`!document.getElementById('embeddedAppPanel').hidden`);
  results.embeddedTabCount = await run(`document.querySelectorAll('#embeddedTabs .embedded-tab').length`);
  results.addButtonVisible = await run(`!!document.getElementById('embeddedAdd')`);
  await run(`document.querySelector('#embeddedTabs .embedded-tab').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 400, clientY: 120 }))`);
  results.tabMenuVisible = await run(`!document.getElementById('embeddedTabMenu').hidden`);
  await run(`document.querySelector('[data-tab-menu-theme="light"]').click()`);
  await run(`document.querySelector('[data-tab-menu-accent="violet"]').click()`);
  results.tabTheme = await run(`document.getElementById('embeddedAppPanel').dataset.tabTheme`);
  results.tabAccent = await run(`document.getElementById('embeddedAppPanel').dataset.tabAccent`);
  results.updatePollingRemoved = await run(`!String(document.documentElement.outerHTML).includes('每 60 秒')`);

  await run(`document.querySelector('#themeSegment button[data-theme-value="light"]').click()`);
  await sleep(200);
  results.theme = await run(`document.documentElement.dataset.theme`);
  await run(`document.querySelector('#themeSegment button[data-theme-value="dark"]').click()`);
  await sleep(200);
  results.consoleErrors = errors;
  try { execFileSync('scrot', ['-o', '-a', '0,0,1180,760', path.join(OUT, '09-home-appcenter.png')]); } catch { /* screenshot tool unavailable */ }
  console.log('RESULT ' + JSON.stringify(results, null, 1));
  app.quit();
}).catch((error) => { console.error(error); app.quit(); process.exitCode = 1; });
