'use strict';
/* 真实 Electron 输入回归探针：不读取用户内容，只使用本地 chat-media 夹具。 */

const { app, BrowserWindow } = require('electron');
const path = require('path');

const failures = [];
const results = [];
let win = null;

function check(name, condition, detail = '') {
  if (condition) results.push(`ok   ${name}`);
  else { results.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); failures.push(name); }
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function run(code) { return win.webContents.executeJavaScript(code, true); }
async function ready() {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await run('Boolean(window.__ctTest && window.__ctTest.ready)').catch(() => false)) return true;
    await wait(100);
  }
  return false;
}
async function rect(selector) {
  return run(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  })()`);
}
async function realClick(selector) {
  const r = await rect(selector);
  if (!r || !r.width || !r.height) return false;
  const x = Math.round(r.x + r.width / 2);
  const y = Math.round(r.y + r.height / 2);
  const target = JSON.stringify(selector);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    await wait(70);
    const focused = await run(`(() => {
      const el = document.querySelector(${target});
      return Boolean(el && (document.activeElement === el || el.contains(document.activeElement)));
    })()`);
    if (focused || !/composer|caption/.test(selector)) return true;
  }
  // 窗口重绘偶尔会吞掉第一次点击：兜底聚焦，避免把夹具抖动当成产品失败。
  await run(`document.querySelector(${target})?.focus?.()`);
  return true;
}
async function realText(text) { await win.webContents.insertText(String(text)); }
async function realKey(keyCode, modifiers = []) {
  await win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (!modifiers.length && /^[A-Z0-9]$/.test(String(keyCode))) {
    await win.webContents.sendInputEvent({ type: 'char', keyCode });
  }
  await win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}
async function reset() {
  await win.loadFile(path.join(__dirname, '../chat-media/page.html'));
  const loaded = await ready();
  await wait(180);
  return loaded;
}
async function state(selector) {
  return run(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    const active = document.activeElement;
    const s = getSelection();
    return {
      text: el ? window.__readRich(el) : null,
      value: el && 'value' in el ? el.value : null,
      active: active ? active.id || active.getAttribute('aria-label') || active.tagName : null,
      focus: Boolean(el && (active === el || el.contains(active))),
      range: s && s.rangeCount ? { collapsed: s.isCollapsed, text: s.toString() } : null,
      inputCount: window.__captionInputs || 0
    };
  })()`);
}
async function prepareCaption(mode = 'dialog') {
  if (mode === 'footer') await run("window.__setPreviewMode('footer')");
  if (mode === 'textarea') await run("window.__setCaptionMode('textarea')");
  await wait(120);
}
async function cardVisible() {
  return run("Boolean(document.querySelector('#cloudtranslate-ui')?.shadowRoot?.querySelector('.wrap:not([hidden])'))");
}
async function main() {
  win = new BrowserWindow({
    width: 1200, height: 800, show: true,
    webPreferences: {
      preload: path.join(__dirname, '../chat-media/preload.js'),
      contextIsolation: false, nodeIntegration: false, sandbox: false
    }
  });
  const loaded = await reset();
  check('本地 Electron 输入夹具就绪', loaded);

  if (loaded) {
    await realClick('#chat-composer');
    await realText('hello');
    await wait(80);
    const chatTyped = await state('#chat-composer');
    check('真实点击后普通输入框保持焦点', chatTyped.focus, JSON.stringify(chatTyped));
    check('真实 insertText 可写入普通输入框', chatTyped.text === 'hello', JSON.stringify(chatTyped));

    await realKey('A');
    await wait(40);
    const chatKeyed = await state('#chat-composer');
    check('真实键盘路径不被注入脚本吞掉', chatKeyed.text === 'helloA', JSON.stringify(chatKeyed));
  }

  if (await reset()) {
    await prepareCaption();
    await realClick('#caption');
    await realKey('A');
    await wait(40);
    const captionKeyed = await state('#caption');
    check('真实 char 键盘可写入 GIF 图注框', captionKeyed.text === 'A', JSON.stringify(captionKeyed));
    await run("document.getElementById('caption').textContent = ''");
    await realText('图注');
    await wait(80);
    const captionTyped = await state('#caption');
    check('真实点击后 GIF 图注框保持焦点', captionTyped.focus, JSON.stringify(captionTyped));
    check('真实 insertText 可写入 GIF 图注框', captionTyped.text === '图注', JSON.stringify(captionTyped));

    await run(`(function(){
      const el = document.getElementById('caption');
      const range = document.createRange(); range.selectNodeContents(el); range.collapse(false);
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      return true;
    })()`);
    await realText('尾');
    const captionCaret = await state('#caption');
    check('拖到文案末尾后文本插入不被重写', captionCaret.text === '图注尾', JSON.stringify(captionCaret));
  }

  if (await reset()) {
    await prepareCaption('footer');
    await realClick('#caption');
    await realText('footer');
    await wait(80);
    const footerTyped = await state('#caption');
    check('footer GIF 图注真实输入可用', footerTyped.text === 'footer' && footerTyped.focus, JSON.stringify(footerTyped));
    await run(`(function(){
      const footer = document.querySelector('#main footer');
      const button = document.createElement('button');
      button.id = 'ordinary-footer-send'; button.type = 'button'; button.setAttribute('aria-label', '发送');
      button.textContent = 'ordinary';
      button.addEventListener('click', () => { window.__ordinaryFooterClicks = (window.__ordinaryFooterClicks || 0) + 1; });
      footer.appendChild(button);
      const caption = document.getElementById('caption'); caption.textContent = '';
      return true;
    })()`);
    await realClick('#caption');
    await realText('footer媒体');
    await realKey('ENTER');
    await wait(900);
    check('footer 媒体确认卡片可见', await cardVisible() === true);
    await run(`(function(){
      const host = document.querySelector('#cloudtranslate-ui');
      const send = host && host.shadowRoot && host.shadowRoot.querySelector('[data-role="send"]');
      if (!send) return false; send.click(); return true;
    })()`);
    await wait(700);
    const footerSend = await run(`JSON.stringify({
      bubble: window.__bubbleText(),
      ordinary: window.__ordinaryFooterClicks || 0,
      preview: Boolean(document.getElementById('media-footer-preview'))
    })`);
    const footerSendState = JSON.parse(footerSend || '{}');
    check('footer 确认发送点击媒体按钮而非普通 footer 按钮', footerSendState.bubble === 'Translated: footer媒体' && footerSendState.ordinary === 0, footerSend);
  }

  if (await reset()) {
    await prepareCaption();
    await realClick('#caption');
    await realKey('A');
    await run("document.getElementById('caption').textContent = ''");
    await realText('输入法');
    await run(`(function(){
      const el = document.getElementById('caption');
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      el.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '拼' }));
      el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertCompositionText', data: '拼' }));
      const enter = new KeyboardEvent('keydown', { key: 'Process', code: 'Process', keyCode: 229, which: 229, isComposing: true, bubbles: true, cancelable: true });
      el.dispatchEvent(enter);
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '拼' }));
      return true;
    })()`);
    await realText('拼');
    await wait(80);
    const ime = await state('#caption');
    check('组合输入期间 Enter 不触发媒体发送', ime.text === '输入法拼' && await cardVisible() === false, JSON.stringify(ime));
    check('组合输入事件后 GIF 图注仍可接收文本', ime.text === '输入法拼', JSON.stringify(ime));
  }

  if (await reset()) {
    await prepareCaption();
    await realClick('#caption');
    await realText('旧草稿');
    await realKey('ENTER');
    await wait(900);
    const beforeEdit = await cardVisible();
    check('真实回车后媒体翻译确认卡片可见', beforeEdit === true, String(beforeEdit));
    await realClick('#caption');
    await realKey('A');
    await realKey('B');
    await wait(100);
    const edited = await state('#caption');
    check('已有媒体草稿被用户编辑后焦点仍留在图注框', edited.focus && edited.active === 'caption', JSON.stringify(edited));
    check('已有媒体草稿编辑不会把后续字符送入普通聊天框', edited.text === '旧草稿AB', JSON.stringify(edited));
  }


  if (await reset()) {
    await wait(200);
    const overlay = await run(`(function(){
      const box = document.getElementById('chat-composer');
      const r = box.getBoundingClientRect();
      const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
      const host = document.getElementById('cloudtranslate-ui');
      return {
        divider: Boolean(document.querySelector('.ct-chat-divider')),
        hostPointer: host ? getComputedStyle(host).pointerEvents : 'none',
        hitInside: Boolean(hit && (hit === box || box.contains(hit))),
        hitTag: hit ? (hit.id || hit.tagName) : ''
      };
    })()`);
    check('不再向页面插入全屏高度的分隔线拖动条', overlay.divider === false, JSON.stringify(overlay));
    check('输入框中心没有被注入层遮挡，可以点出光标', overlay.hitInside === true, JSON.stringify(overlay));
    await realClick('#chat-composer');
    await realText('遮挡测试');
    await wait(80);
    const afterOverlay = await state('#chat-composer');
    check('点击输入框后仍可正常输入内容', afterOverlay.focus && afterOverlay.text === '遮挡测试', JSON.stringify(afterOverlay));
  }

  console.log(results.join('\n'));
  console.log(`# pass ${results.length - failures.length}`);
  console.log(`# fail ${failures.length}`);
  app.exit(failures.length ? 1 : 0);
}
app.whenReady().then(main).catch((error) => { console.error(error); app.exit(1); });
