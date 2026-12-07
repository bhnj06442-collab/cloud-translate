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
    caption.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} }));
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

async function cardVisible() {
  return run("(function(){const host=document.querySelector('#cloudtranslate-ui');const wrap=host&&host.shadowRoot&&host.shadowRoot.querySelector('.wrap');return Boolean(wrap&&!wrap.hidden);})()");
}

async function cardText() {
  return run("(function(){const host=document.querySelector('#cloudtranslate-ui');const wrap=host&&host.shadowRoot&&host.shadowRoot.querySelector('.wrap');if(!wrap)return '';const editor=wrap.querySelector('[data-role=\"editor\"]');return editor?editor.value:'';})()");
}

async function clickCardSend() {
  return run("(function(){const host=document.querySelector('#cloudtranslate-ui');const wrap=host&&host.shadowRoot&&host.shadowRoot.querySelector('.wrap');if(!wrap)return false;const button=wrap.querySelector('[data-role=\"send\"]');if(!button)return false;button.click();return true;})()");
}

async function loadPage() {
  await win.loadFile(path.join(__dirname, 'page.html'));
  return waitForReady();
}

async function scenarioEnter() {
  await typeCaption('神鼎飞丹砂发顺丰');
  await pressEnterOn('#caption');
  await wait(600);

  const captionText = await run("document.getElementById('caption') ? window.__readRich(document.getElementById('caption')) : ''");
  const kinds = JSON.parse(await run("JSON.stringify(window.__ctTest.calls.translate.map(function(item){return item.kind;}))") || '[]');
  const dialogOpen = await run("Boolean(document.getElementById('media-dialog'))");
  check('GIF 文案按回车后先翻译', captionText === 'Translated: 神鼎飞丹砂发顺丰', captionText);
  check('只发起一次发送翻译', kinds.filter((kind) => kind === 'send').length === 1, JSON.stringify(kinds));
  check('自动回翻校对一次', kinds.filter((kind) => kind === 'send-back').length === 1, JSON.stringify(kinds));
  check('翻译后预览层保持打开，等待二次确认', dialogOpen === true);
  const kind = await run('window.__ctTest.calls.translate[0] && window.__ctTest.calls.translate[0].kind');
  check('翻译类型为发送翻译', kind === 'send', String(kind));
  check('弹出二次确认卡片', await cardVisible());
  const editorValue = await cardText();
  check('确认卡片里显示待发送译文', editorValue === 'Translated: 神鼎飞丹砂发顺丰', editorValue);
  const sentBefore = await run("document.querySelectorAll('#bubbles .message-out').length");
  check('未确认前不会发出 GIF', sentBefore === 0, String(sentBefore));

  await pressEnterOn('#caption');
  await wait(2200);

  const bubble = await run("window.__bubbleText()");
  const dialogAfter = await run("Boolean(document.getElementById('media-dialog'))");
  const settle = await run('JSON.stringify(window.__ctTest.calls.settle)');
  const parsed = JSON.parse(settle || '[]');
  check('确认后带着译文发出 GIF', bubble === 'Translated: 神鼎飞丹砂发顺丰', bubble);
  check('发送后预览层关闭', dialogAfter === false);
  check('确认发出后才结算字符', parsed.some((item) => item.action === 'commit' && item.tokens.includes('tk-1')), settle);
  check('发送完成后确认卡片自动关闭', (await cardVisible()) === false);
}

async function scenarioClick() {
  await typeCaption('这个表情包太好笑了');
  await run("document.getElementById('media-send').click()");
  await wait(900);

  const bubbleBefore = await run("document.querySelectorAll('#bubbles .message-out').length");
  const dialogOpen = await run("Boolean(document.getElementById('media-dialog'))");
  const card = await cardVisible();
  check('直接点发送按钮也会先翻译并拦截发送', bubbleBefore === 0 && dialogOpen === true, `${bubbleBefore}/${dialogOpen}`);
  check('点发送按钮同样弹出确认卡片', card === true);

  await clickCardSend();
  await wait(2200);
  const bubble = await run("window.__bubbleText()");
  const dialogAfter = await run("Boolean(document.getElementById('media-dialog'))");
  const settle = JSON.parse(await run('JSON.stringify(window.__ctTest.calls.settle)') || '[]');
  check('卡片发送后预览层关闭', dialogAfter === false);
  check('点发送路径同样只在发出后结算', settle.some((item) => item.action === 'commit'), JSON.stringify(settle));
  check('卡片发送后译文正确发出', bubble === 'Translated: 这个表情包太好笑了', bubble);
}

async function scenarioEmoji() {
  const original = '今晚吃火锅 😂🎉 太好笑了';
  await typeCaption(original);
  const rendered = await run("window.__readRich(document.getElementById('caption'))");
  check('输入框里的表情符号被页面渲染成图片节点', rendered === original, rendered);

  await pressEnterOn('#caption');
  await wait(800);

  const kinds = JSON.parse(await run("JSON.stringify(window.__ctTest.calls.translate.map(function(item){return item.kind;}))") || '[]');
  const sentText = await run("(window.__ctTest.calls.translate[0] || {}).text || ''");
  const captionText = await run("window.__readRich(document.getElementById('caption'))");
  check('带表情的文案原文完整送去翻译', sentText === original, sentText);
  check('带表情的文案翻译成功并写回', captionText === `Translated: ${original}`, captionText);
  check('带表情时同样只发一次发送翻译', kinds.filter((kind) => kind === 'send').length === 1, JSON.stringify(kinds));
  check('带表情时同样弹出二次确认卡片', await cardVisible());
  const editorValue = await cardText();
  check('确认卡片保留表情符号', editorValue === `Translated: ${original}`, editorValue);

  await pressEnterOn('#caption');
  await wait(2200);
  const bubble = await run("window.__bubbleText()");
  const settle = JSON.parse(await run('JSON.stringify(window.__ctTest.calls.settle)') || '[]');
  check('确认后表情符号随译文一起发出', bubble === `Translated: ${original}`, bubble);
  check('带表情发送后正常结算字符', settle.some((item) => item.action === 'commit'), JSON.stringify(settle));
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

  const emojiPage = await loadPage();
  if (emojiPage) await scenarioEmoji();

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
