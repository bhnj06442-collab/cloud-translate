'use strict';
// 构建期界面验证：显示真实窗口，用 scrot 抓取 X11 屏幕（避免 capturePage 的合成偏差）
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, '..', 'preview');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = 1180;
const H = 760;

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    x: 0,
    y: 0,
    width: W,
    height: H,
    show: true,
    frame: false,
    backgroundColor: '#0b0d13',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.webContents.on('console-message', (_e, level, message) => console.log(`[console:${level}] ${message}`));

  await win.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  await sleep(1500);
  await win.webContents.insertCSS('*,*::before,*::after{transition:none!important;animation:none!important;}');
  win.setBounds({ x: 0, y: 0, width: W, height: H });
  await sleep(300);

  const shoot = async (name) => {
    await sleep(500);
    execFileSync('scrot', ['-o', '-a', `0,0,${W},${H}`, path.join(OUT, `${name}.png`)]);
    console.log('shot', name);
  };

  const run = (code) => win.webContents.executeJavaScript(code);

  const setTheme = async (theme) => {
    await run(`document.querySelector('#themeSegment button[data-theme-value="${theme}"]').click();`);
    await sleep(300);
  };

  const goto = async (page) => {
    await run(`document.querySelector('.nav-item[data-page="${page}"]').click();`);
    await sleep(400);
  };

  const dump = async (label) => {
    const res = await run(`(() => {
      const g = (sel, prop) => { const el = document.querySelector(sel); return el ? getComputedStyle(el)[prop] : null; };
      return {
        theme: document.documentElement.dataset.theme,
        bodyBg: g('body','backgroundColor'),
        sidebarBg: g('.sidebar','backgroundColor'),
        sidebarColor: g('.sidebar','color'),
        navColor: g('.nav-item:not(.is-active)','color'),
        cardBg: g('.card','backgroundColor'),
        h2: g('.card-head h2','color'),
        h1: g('.page-head h1','color')
      };
    })()`);
    console.log('styles[' + label + ']', JSON.stringify(res));
  };

  // 固定到深色主题开始
  await setTheme('dark');
  await goto('home');
  await dump('dark');
  await shoot('01-home-dark');

  await goto('appcenter');
  await shoot('02-appcenter-dark');

  await goto('components');
  await shoot('03-components-dark');

  await goto('settings');
  await shoot('04-settings-dark');

  await goto('about');
  await shoot('05-about-dark');

  // 浅色主题
  await setTheme('light');
  await dump('light');
  await goto('home');
  await shoot('06-home-light');

  await goto('appcenter');
  await shoot('07-appcenter-light');

  app.quit();
});
