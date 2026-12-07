'use strict';
/* 端到端验证：媒体（GIF / 图片）预览里的文案也必须先翻译再发送。 */

const { app, BrowserWindow } = require('electron');
const path = require('path');

const failures = [];
const results = [];

function check(name, condition, detail = '') {
  if (condition) { results.push(`ok   ${name}`); return true; }
  results.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  failures.push(name);
  return false;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let win = null;

async function run(code) { return win.webContents.executeJavaScript(code, true); }

async function waitForReady(timeout = 8000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    const ready = await run('Boolean(window.__ctTest && window.__ctTest.ready)').catch(() => false);
    if (ready) return true;
    await wait(120);
  }
  return false;
}

async function typeCaption(text) {
  await run(`(function(){
    const caption = document.getElementById('caption');
    caption.focus();
    caption.textContent = ${JSON.stringify(text)};
    const range = document.createRange(); range.selectNodeContents(caption);
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
    return true;
  })()`);
}

async function pressEnterOn(selector) {
  await run(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    return true;
  })()`);
}

async function loadPage() {
  await win.loadFile(path.join(__dirname, 'page.html'));
  return waitForReady();
}

async function scenarioEnter() {
  await typeCaption('神鼎飞丹砂发顺丰');
  await pressEnterOn('#caption');
  await wait(600);

  const captionText = await run("document.getElementById('caption') ? document.getElementById('caption').innerText.trim() : ''");
  const translateCount = await run('window.__ctTest.calls.translate.length');
  const dialogOpen = await run("Boolean(document.getElementById('media-dialog'))");
  check('GIF 文案按回车后先翻译', captionText === 'Translated: 神鼎飞丹砂发顺丰', captionText);
  check('触发了一次发送翻译请求', translateCount === 1, String(translateCount));
  check('翻译后预览层保持打开，等待二次确认', dialogOpen === true);
  const kind = await run('window.__ctTest.calls.translate[0] && window.__ctTest.calls.translate[0].kind');
  check('翻译类型为发送翻译', kind === 'send', String(kind));

  await pressEnterOn('#caption');
  await wait(1800);

  const bubble = await run("(document.querySelector('#bubbles .message-out span.selectable-text') || {}).textContent || ''");
  const dialogAfter = await run("Boolean(document.getElementById('media-dialog'))");
  const settle = await run('JSON.stringify(window.__ctTest.calls.settle)');
  const parsed = JSON.parse(settle || '[]');
  check('再次回车后带着译文发出 GIF', bubble === 'Translated: 神鼎飞丹砂发顺丰', bubble);
  check('发送后预览层关闭', dialogAfter === false);
  check('确认发出后才结算字符', parsed.some((item) => item.action === 'commit' && item.tokens.includes('tk-1')), settle);
}

async function scenarioClick() {
  await typeCaption('这个表情包太好笑了');
  await run("document.getElementById('media-send').click()");
  await wait(1500);

  const bubble = await run("(document.querySelector('#bubbles .message-out span.selectable-text') || {}).textContent || ''");
  const dialogAfter = await run("Boolean(document.getElementById('media-dialog'))");
  const settle = JSON.parse(await run('JSON.stringify(window.__ctTest.calls.settle)') || '[]');
  check('直接点发送按钮也会先翻译文案', bubble === 'Translated: 这个表情包太好笑了', bubble);
  check('点发送后预览层关闭', dialogAfter === false);
  check('点发送路径同样只在发出后结算', settle.some((item) => item.action === 'commit'), JSON.stringify(settle));
}

async function scenarioChatComposerUnaffected() {
  await run(`(function(){
    const composer = document.getElementById('chat-composer');
    composer.focus();
    composer.textContent = '你好世界';
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    return true;
  })()`);
  await wait(500);
  const hasConfirm = await run("Boolean(document.querySelector('#cloudtranslate-ui'))");
  const bubbles = await run("document.querySelectorAll('#bubbles .message-out').length");
  check('普通聊天输入框回车仍走二次确认', hasConfirm === true);
  check('普通聊天不会直接发出消息', bubbles === 0, String(bubbles));
}

async function main() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) console.log('[page]', String(message).slice(0, 300));
  });

  const loaded = await loadPage();
  check('测试页面与注入脚本就绪', loaded);
  if (loaded) await scenarioEnter();

  const reloaded = await loadPage();
  if (reloaded) await scenarioClick();

  const again = await loadPage();
  if (again) await scenarioChatComposerUnaffected();

  console.log(results.join('\n'));
  console.log(`# pass ${results.length - failures.length}`);
  console.log(`# fail ${failures.length}`);
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(main).catch((error) => {
  console.log('测试异常：', error?.message || error);
  app.exit(1);
});
