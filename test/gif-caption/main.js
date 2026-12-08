'use strict';
/* GIF 文案发送回归：真实 Electron 输入，只使用本地夹具，不接触任何真实联系人。 */

const { app, BrowserWindow } = require('electron');
const path = require('node:path');

const results = [];
const failures = [];
let win = null;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (code) => win.webContents.executeJavaScript(code, true);
const check = (name, condition, detail = '') => {
  if (condition) results.push(`ok   ${name}`);
  else { results.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); failures.push(name); }
};

async function rect(selector) {
  return run(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  })()`);
}
async function click(selector) {
  const box = await rect(selector);
  if (!box || !box.width || !box.height) return false;
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  await win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  return true;
}
async function enter() {
  await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ENTER' });
  await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ENTER' });
}
async function type(text) { await win.webContents.insertText(String(text)); }

let loadSeq = 0;
async function load(config) {
  loadSeq += 1;
  const url = `file://${path.join(__dirname, 'page.html')}?run=${loadSeq}`;
  await win.loadURL(url);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await run('Boolean(window.__ctTest && window.__ctTest.ready)').catch(() => false)) break;
    await wait(80);
  }
  const marker = await run('location.search');
  if (marker !== `?run=${loadSeq}`) throw new Error(`夹具未重新加载：${marker}`);
  if (config) await run(`window.__ctApplyConfig(${JSON.stringify(config)})`);
  await wait(220);
}
async function state() { return run('window.__state()'); }
async function card() {
  return run(`(() => {
    const host = document.querySelector('#cloudtranslate-ui');
    const wrap = host && host.shadowRoot && host.shadowRoot.querySelector('.wrap:not([hidden])');
    if (!wrap) return null;
    const target = wrap.querySelector('textarea.editor');
    const send = wrap.querySelector('[data-role="send"]');
    return { visible: true, target: target ? target.value : '', canSend: Boolean(send && !send.disabled), disabled: Boolean(send && send.disabled) };
  })()`);
}
async function confirmSend() {
  return run(`(() => {
    const host = document.querySelector('#cloudtranslate-ui');
    const wrap = host && host.shadowRoot && host.shadowRoot.querySelector('.wrap:not([hidden])');
    const send = wrap && wrap.querySelector('[data-role="send"]');
    if (!send) return false;
    send.click();
    return true;
  })()`);
}
async function focusComposer() {
  await click('#chat-composer');
  await wait(80);
  if (!await run("document.getElementById('chat-composer').contains(document.activeElement)")) {
    await run("document.getElementById('chat-composer').focus()");
    await wait(60);
  }
}

async function composerFocusedText() {
  await focusComposer();
  await type('中文文案😀');
  await wait(120);
  return run("window.__readRich(document.getElementById('chat-composer'))");
}

async function inlineCaption(kind) {
  await load();
  await run("window.__showPreview()");
  const typed = await composerFocusedText();
  check(`内联图注可输入中文和表情（${kind}）`, typed === '中文文案😀', typed);

  if (kind === 'enter') await enter();
  else await click('#send');
  await wait(900);

  let current = await state();
  check(`内联图注 ${kind}：没有把中文 GIF 文案直接发出`, !current.sentMedia.some((item) => /[\u3400-\u9fff]/.test(item.text)), JSON.stringify(current.sentMedia));
  const cardState = await card();
  check(`内联图注 ${kind}：出现待确认的译文卡片`, Boolean(cardState && cardState.target), JSON.stringify(cardState));
  check(`内联图注 ${kind}：原文保留在输入框等待确认`, current.composer === '中文文案😀', JSON.stringify(current.composer));

  const confirmed = await confirmSend();
  await wait(1200);
  current = await state();
  check(`内联图注 ${kind}：确认后带译文发出且只发一次`, confirmed && current.sentMedia.length === 1 && current.sentMedia[0].text === 'Translated: 中文文案😀', JSON.stringify(current.sentMedia));
  check(`内联图注 ${kind}：出站气泡显示译文而不是中文`, current.bubbles[current.bubbles.length - 1] === 'Translated: 中文文案😀', JSON.stringify(current.bubbles));
}

async function pickerTile() {
  await load();
  await run("window.__openGifPanel('send')");
  await composerFocusedText();
  await click('#gif-panel .tile');
  await wait(900);
  let current = await state();
  check('GIF 面板选择时：没有把中文文案随 GIF 直接发出', !current.sentMedia.some((item) => /[\u3400-\u9fff]/.test(item.text)), JSON.stringify(current.sentMedia));
  const cardState = await card();
  check('GIF 面板选择时：出现待确认的译文卡片', Boolean(cardState && cardState.target === 'Translated: 中文文案😀'), JSON.stringify(cardState));
  const confirmed = await confirmSend();
  await wait(1200);
  current = await state();
  check('GIF 面板确认后按原 GIF 发出译文', confirmed && current.sentMedia.length === 1 && current.sentMedia[0].source === 'gif-tile' && current.sentMedia[0].text === 'Translated: 中文文案😀', JSON.stringify(current.sentMedia));
}

async function pickerSwitchTile() {
  await load();
  await run("window.__openGifPanel('send')");
  await composerFocusedText();
  await click('#gif-panel .tile[data-gif="g1"]');
  await wait(900);
  check('改选前：第一个 GIF 已进入待确认', Boolean((await card())?.target), JSON.stringify(await card()));
  await click('#gif-panel .tile[data-gif="g2"]');
  await wait(900);
  let current = await state();
  check('改选其他 GIF 时中文仍未被发出', !current.sentMedia.some((item) => /[\u3400-\u9fff]/.test(item.text)), JSON.stringify(current.sentMedia));
  check('改选其他 GIF 后卡片显示同一份译文', Boolean((await card())?.target === 'Translated: 中文文案😀'), JSON.stringify(await card()));
  await confirmSend();
  await wait(1200);
  current = await state();
  check('确认后按改选后的 GIF 发出译文', current.sentMedia.length === 1 && current.sentMedia[0].gif === 'g2' && current.sentMedia[0].text === 'Translated: 中文文案😀', JSON.stringify(current.sentMedia));
}


async function pickerPointerOnlyTile() {
  await load();
  await run('window.__tilePointerOnly = true');
  await run("window.__openGifPanel('send')");
  await composerFocusedText();
  await click('#gif-panel .tile');
  await wait(900);
  const cardState = await card();
  check('指针型 GIF 选项：先出现待确认卡片，没有直接发中文', Boolean(cardState && cardState.target === 'Translated: 中文文案😀'), JSON.stringify(cardState));
  await confirmSend();
  await wait(1800);
  const current = await state();
  const dispatchCalls = await run('window.__ctTest.calls.dispatch.filter((item) => item.phase === "click")');
  check('指针型 GIF 选项：合成 click 无效时改用真实鼠标点击', Array.isArray(dispatchCalls) && dispatchCalls.length === 1 && Number.isFinite(dispatchCalls[0].x) && Number.isFinite(dispatchCalls[0].y), JSON.stringify(dispatchCalls));
  check('指针型 GIF 选项：确认后仍能带译文发出且只发一次', current.sentMedia.length === 1 && current.sentMedia[0].source === 'gif-tile' && current.sentMedia[0].text === 'Translated: 中文文案😀', JSON.stringify(current.sentMedia));
}

async function backFailureStillSends() {
  await load({ send: { boxStyle: 'compact-back' } });
  await run("window.__showPreview()");
  await composerFocusedText();
  // 让回翻请求失败：真实环境里回翻服务超时不应把用户卡住。
  await run(`(function(){
    window.__ctTest.failBack = true;
    return true;
  })()`);
  await enter();
  await wait(900);
  const cardState = await card();
  check('回翻失败时卡片仍然可发送', Boolean(cardState && cardState.target && cardState.canSend !== false), JSON.stringify(cardState));
}

async function pickerPanelClosed() {
  await load();
  await run("window.__openGifPanel('send')");
  await composerFocusedText();
  await click('#gif-panel .tile[data-gif="g1"]');
  await wait(900);
  check('关闭面板前：GIF 待确认卡片可见', Boolean((await card())?.target), JSON.stringify(await card()));
  await run('window.__closeGifPanel()');
  await wait(500);
  const current = await state();
  check('GIF 面板关闭后确认卡片自动撤销', (await card()) === null, JSON.stringify(await card()));
  check('GIF 面板关闭后不会发出中文或重复发送', current.sentMedia.length === 0, JSON.stringify(current.sentMedia));
}

async function previewDisappears() {
  await load();
  await run("window.__showPreview()");
  await composerFocusedText();
  await enter();
  await wait(900);
  check('预览消失前：中文图注进入二次确认', Boolean((await card())?.target), JSON.stringify(await card()));
  await run('window.__hidePreview()');
  await wait(120);
  await run("document.getElementById('chat-composer').focus()");
  await enter();
  await wait(700);
  const current = await state();
  check('预览消失后再回车：中文仍不会被直接发出', !current.sentMedia.some((item) => /[\u3400-\u9fff]/.test(item.text)) && !current.sentChat.some((item) => /[\u3400-\u9fff]/.test(item.text)), JSON.stringify(current));
}

async function englishCaptionAllowed() {
  await load();
  await run("window.__showPreview()");
  await focusComposer();
  await type('hello gif');
  await wait(160);
  check('英文 GIF 文案已输入', (await state()).composer === 'hello gif', JSON.stringify((await state()).composer));
  await click('#send');
  await wait(500);
  const current = await state();
  check('英文 GIF 文案不弹确认框，直接发送', current.sentMedia.length === 1 && current.sentMedia[0].text === 'hello gif' && (await card()) === null, JSON.stringify(current));
}

async function chatImagesNotMedia() {
  await load();
  await run(`(() => {
    const node = document.createElement('div');
    node.className = 'message-in';
    const img = document.createElement('img');
    img.alt = 'photo';
    img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    node.appendChild(img);
    document.getElementById('bubbles').appendChild(node);
    return true;
  })()`);
  await composerFocusedText();
  await enter();
  await wait(900);
  const current = await state();
  check('聊天里有图片不会被误判成待发 GIF', current.sentMedia.length === 0 && current.previewVisible === false, JSON.stringify(current));
  check('聊天图片场景中文回车仍进入二次确认', Boolean((await card())?.target), JSON.stringify(await card()));
}

async function blockChineseOnly() {
  await load({ send: { enterTranslate: false, blockChinese: true } });
  await run("window.__showPreview()");
  await composerFocusedText();
  await click('#send');
  await wait(700);
  const current = await state();
  check('关闭回车翻译但开启禁止中文：中文 GIF 文案不发出', current.sentMedia.length === 0, JSON.stringify(current.sentMedia));
  check('关闭回车翻译但开启禁止中文：输入框保留原文并提示', current.composer === '中文文案😀' && current.previewVisible, JSON.stringify(current));
}

async function plainChatRegression() {
  await load();
  await composerFocusedText();
  await enter();
  await wait(900);
  const cardState = await card();
  check('普通聊天中文回车仍进入二次确认', Boolean(cardState && cardState.target === 'Translated: 中文文案😀'), JSON.stringify(cardState));
  const current = await state();
  check('普通聊天中文没有被直接发出', current.sentChat.length === 0 && current.sentMedia.length === 0, JSON.stringify(current));
  check('普通聊天原文保留在输入框等待确认', current.composer === '中文文案😀', JSON.stringify(current.composer));
}

async function main() {
  win = new BrowserWindow({
    width: 1200,
    height: 820,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, '../chat-media/preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false
    }
  });
  await inlineCaption('enter');
  await inlineCaption('send-button');
  await pickerTile();
  await pickerSwitchTile();
  await pickerPanelClosed();
  await pickerPointerOnlyTile();
  await backFailureStillSends();
  await previewDisappears();
  await englishCaptionAllowed();
  await chatImagesNotMedia();
  await blockChineseOnly();
  await plainChatRegression();
  console.log(results.join('\n'));
  console.log(`# pass ${results.length - failures.length}`);
  console.log(`# fail ${failures.length}`);
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(main).catch((error) => {
  console.log('测试异常：', error?.stack || error?.message || error);
  app.exit(1);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
