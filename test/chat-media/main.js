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
    if (/^(TEXTAREA|INPUT)$/.test(caption.tagName || '')) caption.value = ${JSON.stringify(text)};
    else caption.textContent = ${JSON.stringify(text)};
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

async function pressEscapeOn(selector) {
  await run(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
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
  const original = '哈哈哈😂Hahaha😂Hahaha😂Hahaha😂';
  await typeCaption(original);
  await pressEnterOn('#caption');
  await wait(600);

  const captionText = await run("document.getElementById('caption') ? window.__readRich(document.getElementById('caption')) : ''");
  const kinds = JSON.parse(await run("JSON.stringify(window.__ctTest.calls.translate.map(function(item){return item.kind;}))") || '[]');
  const dialogOpen = await run("Boolean(document.getElementById('media-dialog'))");
  check('GIF 文案按回车后保留原文等待确认', captionText === original, captionText);
  check('首次翻译没有再次写入富文本编辑器', await run('window.__captionInputs === 1'), String(await run('window.__captionInputs')));
  check('只发起一次发送翻译', kinds.filter((kind) => kind === 'send').length === 1, JSON.stringify(kinds));
  check('自动回翻校对一次', kinds.filter((kind) => kind === 'send-back').length === 1, JSON.stringify(kinds));
  check('翻译后预览层保持打开，等待二次确认', dialogOpen === true);
  const kind = await run('window.__ctTest.calls.translate[0] && window.__ctTest.calls.translate[0].kind');
  check('翻译类型为发送翻译', kind === 'send', String(kind));
  check('弹出二次确认卡片', await cardVisible());
  const editorValue = await cardText();
  check('确认卡片里显示待发送译文', editorValue === `Translated: ${original}`, editorValue);
  const sentBefore = await run("document.querySelectorAll('#bubbles .message-out').length");
  check('未确认前不会发出 GIF', sentBefore === 0, String(sentBefore));

  await pressEnterOn('#caption');
  await wait(2200);

  const bubble = await run("window.__bubbleText()");
  const dialogAfter = await run("Boolean(document.getElementById('media-dialog'))");
  const settle = await run('JSON.stringify(window.__ctTest.calls.settle)');
  const parsed = JSON.parse(settle || '[]');
  check('确认后带着译文发出 GIF', bubble === `Translated: ${original}`, bubble);
  check('发送后预览层关闭', dialogAfter === false);
  check('确认阶段富文本只写回一次', await run('window.__captionInputs === 2'), String(await run('window.__captionInputs')));
  check('确认发出后才结算字符', parsed.some((item) => item.action === 'commit' && item.tokens.includes('tk-1')), settle);
  check('发送完成后确认卡片自动关闭', (await cardVisible()) === false);
}

async function scenarioClick() {
  await typeCaption('这个表情包太好笑了');
  await run("document.getElementById('media-send').click()");
  await wait(900);

  const captionText = await run("window.__readRich(document.getElementById('caption'))");
  const bubbleBefore = await run("document.querySelectorAll('#bubbles .message-out').length");
  const dialogOpen = await run("Boolean(document.getElementById('media-dialog'))");
  const card = await cardVisible();
  check('直接点发送翻译期间仍保留原文', captionText === '这个表情包太好笑了', captionText);
  check('直接点发送没有提前写回编辑器', await run('window.__captionInputs === 1'), String(await run('window.__captionInputs')));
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
  const original = '哈哈哈😂Hahaha😂Hahaha😂Hahaha😂';
  await typeCaption(original);
  const rendered = await run("window.__readRich(document.getElementById('caption'))");
  check('输入框里的表情符号被页面渲染成图片节点', rendered === original, rendered);

  await pressEnterOn('#caption');
  await wait(800);

  const kinds = JSON.parse(await run("JSON.stringify(window.__ctTest.calls.translate.map(function(item){return item.kind;}))") || '[]');
  const sentText = await run("(window.__ctTest.calls.translate[0] || {}).text || ''");
  const captionText = await run("window.__readRich(document.getElementById('caption'))");
  check('带表情的文案原文完整送去翻译', sentText === original, sentText);
  check('带表情首次翻译仍保留原文', captionText === original, captionText);
  check('带表情首次翻译没有重复写回', await run('window.__captionInputs === 1'), String(await run('window.__captionInputs')));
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
  check('带表情确认阶段只写回一次', await run('window.__captionInputs === 2'), String(await run('window.__captionInputs')));
}

async function scenarioTextarea() {
  await run("window.__setCaptionMode('textarea')");
  const original = '哈哈哈😂Hahaha😂Hahaha😂Hahaha😂';
  await typeCaption(original);
  await pressEnterOn('#caption');
  await wait(800);
  const captionText = await run("window.__readRich(document.getElementById('caption'))");
  check('textarea 媒体文案首次翻译保留原文', captionText === original, captionText);
  check('textarea 媒体文案弹出既有确认卡片', await cardVisible());
  check('textarea 卡片译文保留全部 emoji', await cardText() === `Translated: ${original}`, await cardText());
  await clickCardSend();
  await wait(2200);
  const bubble = await run("window.__bubbleText()");
  check('textarea 确认后按真实 value 替换并发送', bubble === `Translated: ${original}`, bubble);
  check('textarea 确认阶段只产生一次写回 input', await run('window.__captionInputs === 2'), String(await run('window.__captionInputs')));
}

async function scenarioDuplicateAndCancel() {
  const original = '哈哈哈😂Hahaha😂Hahaha😂Hahaha😂';
  await typeCaption(original);
  await run(`(function(){
    const caption = document.getElementById('caption');
    const make = () => new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true });
    caption.dispatchEvent(make()); caption.dispatchEvent(make()); return true;
  })()`);
  await wait(850);
  const kinds = JSON.parse(await run("JSON.stringify(window.__ctTest.calls.translate.map(function(item){return item.kind;}))") || '[]');
  check('重复回车只创建一份媒体翻译草稿', kinds.filter((kind) => kind === 'send').length === 1, JSON.stringify(kinds));
  check('重复回车期间仍不改原文', await run("window.__readRich(document.getElementById('caption'))") === original);
  await pressEscapeOn('#caption');
  await wait(120);
  check('取消媒体草稿不会发出 GIF', await run("document.querySelectorAll('#bubbles .message-out').length") === 0);
  const settle = JSON.parse(await run('JSON.stringify(window.__ctTest.calls.settle)') || '[]');
  check('取消媒体草稿只取消暂存额度', settle.length > 0 && settle.every((item) => item.action === 'cancel'), JSON.stringify(settle));
}

async function scenarioPreviewClosed() {
  await typeCaption('预览关闭后不应发送');
  await pressEnterOn('#caption');
  await wait(650);
  await run("document.getElementById('media-dialog')?.remove()");
  await wait(700);
  check('媒体预览关闭后自动取消确认卡片', (await cardVisible()) === false);
  check('媒体预览关闭后不会发出气泡', await run("document.querySelectorAll('#bubbles .message-out').length") === 0);
  const settle = JSON.parse(await run('JSON.stringify(window.__ctTest.calls.settle)') || '[]');
  check('媒体预览关闭只取消暂存额度', settle.length > 0 && settle.every((item) => item.action === 'cancel'), JSON.stringify(settle));
}

async function scenarioUnrelatedBubble() {
  await typeCaption('不应被无关气泡确认');
  await pressEnterOn('#caption');
  await wait(800);
  await run('window.__suppressMediaSend = true');
  await clickCardSend();
  await wait(500);
  await run("window.__addOutgoing('无关的另一条消息')");
  await wait(900);
  check('无关气泡不能确认媒体发送成功', await cardVisible() === true);
  const settleBefore = JSON.parse(await run('JSON.stringify(window.__ctTest.calls.settle)') || '[]');
  check('无关气泡不会提前 commit 扣费', settleBefore.every((item) => item.action !== 'commit'), JSON.stringify(settleBefore));
  await pressEscapeOn('#caption');
  await wait(120);
}

async function scenarioFooterMedia() {
  await run("window.__setPreviewMode('footer')");
  const original = '哈哈哈😂Hahaha😂Hahaha😂Hahaha😂';
  await typeCaption(original);
  await run(`(function(){
    const caption = document.getElementById('caption');
    const first = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, repeat: false });
    const repeat = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, repeat: true });
    caption.dispatchEvent(first); caption.dispatchEvent(repeat); return true;
  })()`);
  await wait(850);
  const captionText = await run("window.__readRich(document.getElementById('caption'))");
  const kinds = JSON.parse(await run("JSON.stringify(window.__ctTest.calls.translate.map(function(item){return item.kind;}))") || '[]');
  check('非 dialog footer 媒体预览保留原文', captionText === original, captionText);
  check('中文添加图注只发起一次翻译', kinds.filter((kind) => kind === 'send').length === 1, JSON.stringify(kinds));
  check('长按 Enter 的 repeat 不会二次确认', await cardVisible() === true, String(await cardVisible()));
  check('footer 场景没有误识别普通 chat composer', await run('window.__captionInputs === 1'), String(await run('window.__captionInputs')));
  await clickCardSend();
  // dispatch 尚在同一份草稿的确认/写回链路中时，再点一次预览按钮也不能取消或重复发送。
  await run("document.getElementById('media-footer-send')?.click()");
  await wait(2200);
  const bubble = await run("window.__bubbleText()");
  const footerDiag = await run(`(function(){
    const caption = document.getElementById('caption');
    return JSON.stringify({
      bubble: window.__bubbleText(),
      bubbles: document.querySelectorAll('#bubbles .message-out').length,
      preview: Boolean(document.getElementById('media-footer-preview')),
      caption: caption ? window.__readRich(caption) : null,
      lastSent: window.__lastSentCaption || null,
      sendAttempts: window.__sendMediaAttempts || 0,
      sendTrace: window.__sendMediaTrace || [],
      card: Boolean(document.querySelector('#cloudtranslate-ui')?.shadowRoot?.querySelector('.wrap:not([hidden])'))
    });
  })()`);
  check('footer 预览兄弟发送按钮确认后正确发出', bubble === `Translated: ${original}`, footerDiag);
  check('footer 预览发送后关闭且无重复气泡', await run("!document.getElementById('media-footer-preview') && document.querySelectorAll('#bubbles .message-out').length === 1"), footerDiag);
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

  const textareaPage = await loadPage();
  if (textareaPage) await scenarioTextarea();

  const duplicatePage = await loadPage();
  if (duplicatePage) await scenarioDuplicateAndCancel();

  const closedPage = await loadPage();
  if (closedPage) await scenarioPreviewClosed();

  const unrelatedPage = await loadPage();
  if (unrelatedPage) await scenarioUnrelatedBubble();

  const footerPage = await loadPage();
  if (footerPage) await scenarioFooterMedia();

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
