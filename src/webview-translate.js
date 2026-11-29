'use strict';

/* ============================================================
   云端翻译 · 聊天内翻译注入脚本（WebView preload，隔离世界 + 沙箱）
   - 接收消息：原文下方一条实线，实线下方显示译文，可刷新 / 复制
   - 输入框：回车翻译中文 → 回翻校对 → 再次回车发送；可禁止发送中文
   - 只与云端翻译主进程通信，页面脚本无法访问本脚本的任何对象
   ============================================================ */

const { ipcRenderer, webFrame } = require('electron');

const state = {
  config: null,
  started: false,
  registry: new WeakMap(),
  tracked: new Set(),
  chatKey: null,
  historyUntil: 0,
  scanTimer: null,
  queue: [],
  running: 0,
  observer: null,
  io: null,
  sheet: null,
  confirm: null,
  busy: false,
  bypass: false,
  sentMap: new Map(),
  quotaBlockedUntil: 0,
  ui: null
};
const MAX_PARALLEL = 4;
const HAN = /[\u3400-\u9fff\uf900-\ufaff]/;
const KANA_HANGUL = /[\u3040-\u30ff\uac00-\ud7af]/;
const LETTER = /\p{L}/u;

/* ---------------------------- 平台适配 ---------------------------- */
function textOf(node, skipSelector) {
  if (!node) return '';
  let output = '';
  const walk = (current) => {
    for (const child of current.childNodes) {
      if (child.nodeType === 3) output += child.nodeValue;
      else if (child.nodeType === 1) {
        if (child.classList?.contains('ct-tr') || (skipSelector && child.matches?.(skipSelector))) continue;
        if (child.tagName === 'IMG') output += child.getAttribute('alt') || '';
        else if (child.tagName === 'BR') output += '\n';
        else { walk(child); if (/^(DIV|P)$/.test(child.tagName) && child.nextSibling) output += '\n'; }
      }
    }
  };
  walk(node);
  return output.replace(/\u200b|\u200e|\u200f/g, '').replace(/[ \t]+\n/g, '\n').trim();
}
function firstMatch(root, selectors) {
  for (const selector of selectors) { const found = root.querySelector(selector); if (found) return found; }
  return null;
}
function buttonFrom(element) { return element ? (element.closest('button,[role="button"]') || element) : null; }

const ADAPTERS = {
  whatsapp: {
    id: 'whatsapp',
    messages() {
      return Array.from(document.querySelectorAll('#main [data-pre-plain-text] span.selectable-text')).filter((el) => !el.closest('.ct-tr, footer, [data-ct-ignore]') && !el.parentElement?.closest('span.selectable-text'));
    },
    own(el) { return Boolean(el.closest('.message-out') || el.closest('[data-id^="true_"]')); },
    text(el) { return textOf(el); },
    anchor(el) { return el; },
    chatKey() {
      const header = document.querySelector('#main header');
      if (!header) return '';
      const title = header.querySelector('span[dir="auto"]') || header;
      return (title.textContent || '').trim().slice(0, 80);
    },
    composer() { return firstMatch(document, ['#main footer div[contenteditable="true"]', 'footer div[contenteditable="true"][role="textbox"]']); },
    composerBox(composer) { return composer?.closest('footer') || composer?.parentElement; },
    sendButton() {
      const footer = document.querySelector('#main footer') || document;
      return buttonFrom(firstMatch(footer, ['button[aria-label="Send"]', 'button[aria-label="发送"]', '[aria-label="Send"]', '[aria-label="发送"]', '[data-icon="send"]', '[data-icon="wds-ic-send-filled"]', '[data-icon*="send"]']));
    }
  },
  telegram: {
    id: 'telegram',
    kMode() { return /\/k\/?/.test(location.pathname) || Boolean(document.querySelector('.bubbles .bubble')); },
    messages() {
      if (this.kMode()) return Array.from(document.querySelectorAll('.bubbles .bubble .message')).filter((el) => !el.closest('.ct-tr'));
      return Array.from(document.querySelectorAll('.Message .text-content')).filter((el) => !el.closest('.ct-tr'));
    },
    own(el) { return Boolean(el.closest('.Message.own') || el.closest('.bubble.is-out')); },
    text(el) { return textOf(el, '.MessageMeta, .time, .reactions, .message-time, .tgico, .bubble-name-first'); },
    anchor(el) { return el; },
    chatKey() { return `${location.pathname}${location.hash}`; },
    composer() { return firstMatch(document, ['#editable-message-text', '.input-message-input[contenteditable="true"]', '.composer-wrapper [contenteditable="true"]']); },
    composerBox(composer) { return composer?.closest('.Composer, .chat-input, .composer-wrapper') || composer?.parentElement; },
    sendButton() { return buttonFrom(firstMatch(document, ['.SendButton', 'button.send', '.btn-send', 'button[aria-label="Send Message"]', 'button[title="Send Message"]'])); }
  }
};
function adapter() {
  const appId = state.config?.appId;
  if (ADAPTERS[appId]) return ADAPTERS[appId];
  if (/whatsapp/i.test(location.hostname)) return ADAPTERS.whatsapp;
  if (/telegram/i.test(location.hostname)) return ADAPTERS.telegram;
  return null;
}

/* ---------------------------- 样式 ---------------------------- */
const BASE_CSS = `
.ct-tr{display:block;margin-top:6px;padding-top:5px;border-top:1px solid var(--ct-line,rgba(127,127,127,.55));font-family:var(--ct-font,inherit);font-size:var(--ct-size,inherit);line-height:1.45;color:var(--ct-color,inherit);font-weight:var(--ct-weight,inherit);font-style:var(--ct-style,normal);white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;user-select:text;cursor:text;text-align:start}
.ct-tr.ct-no-line{border-top:0;padding-top:0}
.ct-tr .ct-tr-text{display:inline}
.ct-tr .ct-tr-actions{display:inline-flex;gap:8px;margin-inline-start:8px;vertical-align:baseline;font-family:system-ui,"Microsoft YaHei",sans-serif;font-size:11px;font-weight:400;font-style:normal;opacity:.62}
.ct-tr .ct-tr-actions button{all:unset;cursor:pointer;color:inherit;text-decoration:none;padding:0 1px}
.ct-tr .ct-tr-actions button:hover{opacity:1;text-decoration:underline}
.ct-tr.ct-pending{opacity:.6;font-style:italic}
.ct-tr.ct-error{color:#e5484d;font-style:normal}
.ct-tr.ct-hide-actions .ct-tr-actions{display:none}
`;
function ensureStyles() {
  if (state.sheet) return;
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(BASE_CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    state.sheet = sheet;
  } catch {
    const style = document.createElement('style');
    style.textContent = BASE_CSS;
    (document.head || document.documentElement).appendChild(style);
    state.sheet = style;
  }
}
function applyDisplay() {
  const display = state.config?.display || {};
  const root = document.documentElement;
  const set = (name, value) => { if (value) root.style.setProperty(name, value); else root.style.removeProperty(name); };
  set('--ct-font', display.fontFamily ? `${display.fontFamily}, "Microsoft YaHei", sans-serif` : '');
  set('--ct-size', Number(display.fontSize) > 0 ? `${Math.min(Math.max(Number(display.fontSize), 10), 32)}px` : '');
  set('--ct-color', display.color || '');
  set('--ct-weight', display.bold ? '700' : '');
  set('--ct-style', display.italic ? 'italic' : 'normal');
  set('--ct-line', display.color ? `color-mix(in srgb, ${display.color} 55%, transparent)` : '');
  for (const el of state.tracked) {
    const record = state.registry.get(el);
    if (record?.node) decorateNode(record.node);
  }
}
function decorateNode(node) {
  const display = state.config?.display || {};
  node.classList.toggle('ct-no-line', display.divider === false);
  node.classList.toggle('ct-hide-actions', display.showActions === false);
}

/* ---------------------------- 主进程通信 ---------------------------- */
async function requestTranslation(payload) {
  const config = state.config || {};
  try {
    const result = await ipcRenderer.invoke('ct-translate:request', { ...payload, tabId: config.tabId, tabLabel: config.tabLabel, appId: config.appId, appName: config.appName });
    if (result?.quota) { state.quotaBlockedUntil = Date.now() + 60000; ipcRenderer.sendToHost('ct:quota-empty', result.error || ''); }
    return result || { ok: false, error: '翻译服务无响应' };
  } catch (error) { return { ok: false, error: error?.message || '翻译服务无响应' }; }
}

/* ---------------------------- 接收消息翻译 ---------------------------- */
function isChinese(text) { return HAN.test(text) && !KANA_HANGUL.test(text); }
function needsTranslation(text) {
  if (!text || !LETTER.test(text.replace(/https?:\/\/\S+/g, ''))) return false;
  const target = state.config?.receive?.target || 'zh-CN';
  if (/^zh/.test(target) && isChinese(text)) {
    const han = (text.match(/[\u3400-\u9fff]/g) || []).length;
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    if (han >= latin) return false;
  }
  return true;
}
function allowKind(kind, own) {
  const receive = state.config?.receive || {};
  if (own && !receive.ownMessage) return false;
  if (kind === 'history') return receive.history !== false;
  if (own) return true;
  return receive.autoTranslate !== false;
}
function buildNode(record) {
  const node = document.createElement('div');
  node.className = 'ct-tr';
  node.setAttribute('data-ct-ignore', '1');
  node.setAttribute('dir', 'auto');
  const text = document.createElement('span'); text.className = 'ct-tr-text';
  const actions = document.createElement('span'); actions.className = 'ct-tr-actions';
  const refresh = document.createElement('button'); refresh.type = 'button'; refresh.textContent = '刷新'; refresh.title = '重新翻译这条消息';
  const copy = document.createElement('button'); copy.type = 'button'; copy.textContent = '复制'; copy.title = '复制译文';
  const stop = (event) => { event.preventDefault(); event.stopPropagation(); };
  refresh.addEventListener('mousedown', stop); copy.addEventListener('mousedown', stop);
  refresh.addEventListener('click', (event) => { stop(event); translateRecord(record, true); });
  copy.addEventListener('click', async (event) => {
    stop(event);
    const value = record.translation || '';
    if (!value) return;
    await ipcRenderer.invoke('ct-translate:copy', value).catch(() => null);
    copy.textContent = '已复制'; setTimeout(() => { copy.textContent = '复制'; }, 1200);
  });
  node.addEventListener('click', (event) => event.stopPropagation());
  actions.append(refresh, copy);
  node.append(text, actions);
  record.node = node; record.textNode = text;
  decorateNode(node);
  return node;
}
function mountNode(record) {
  if (!record.node) buildNode(record);
  const anchor = record.anchor;
  if (!anchor.isConnected) return;
  if (record.node.parentNode !== anchor) anchor.appendChild(record.node);
}
function showTranslation(record, text, status = '') {
  mountNode(record);
  record.node.classList.toggle('ct-pending', status === 'pending');
  record.node.classList.toggle('ct-error', status === 'error');
  record.textNode.textContent = text;
}
async function translateRecord(record, force = false) {
  if (!state.config?.enabled) return;
  if (!force && Date.now() < state.quotaBlockedUntil) { showTranslation(record, '字符额度不足，已暂停自动翻译', 'error'); return; }
  const source = record.source;
  const local = state.sentMap.get(normalize(source));
  if (local && !force) { record.translation = local; record.done = true; showTranslation(record, local); return; }
  record.pending = true;
  if (!record.translation) showTranslation(record, '翻译中…', 'pending');
  const receive = state.config.receive || {};
  const result = await requestTranslation({ kind: record.kind, text: source, source: receive.source || 'auto', target: receive.target || 'zh-CN', force });
  record.pending = false;
  if (record.source !== source) return;
  if (result.ok) {
    if (result.sameLanguage && !force) { record.done = true; record.skipped = true; record.node?.remove(); return; }
    record.translation = result.text; record.done = true; record.error = '';
    showTranslation(record, result.text);
  } else {
    record.error = result.error; record.done = true;
    showTranslation(record, `翻译失败：${result.error}（点“刷新”重试）`, 'error');
  }
}
function enqueue(record) {
  if (record.queued || record.pending || record.done) return;
  record.queued = true;
  state.queue.push(record);
  pump();
}
function pump() {
  while (state.running < MAX_PARALLEL && state.queue.length) {
    const record = state.queue.shift();
    record.queued = false;
    if (!record.anchor.isConnected) continue;
    state.running += 1;
    translateRecord(record).finally(() => { state.running -= 1; pump(); });
  }
}
function normalize(text) { return String(text || '').replace(/\s+/g, ' ').trim(); }

function scan() {
  state.scanTimer = null;
  const current = adapter();
  if (!current || !state.config?.enabled) return;
  ensureStyles();
  const key = current.chatKey();
  if (key !== state.chatKey) { state.chatKey = key; state.historyUntil = Date.now() + 2500; }
  const list = current.messages();
  const now = Date.now();
  list.forEach((el, index) => {
    let record = state.registry.get(el);
    const text = current.text(el);
    if (record && record.source !== text) {
      record.node?.remove();
      state.registry.delete(el); state.tracked.delete(el); state.io?.unobserve(el);
      record = null;
    }
    if (record) {
      if (record.translation && record.node && record.node.parentNode !== record.anchor) mountNode(record);
      return;
    }
    const own = current.own(el);
    const tail = index >= list.length - 3;
    const kind = now < state.historyUntil || !tail ? 'history' : own ? 'send' : 'receive';
    record = { el, anchor: current.anchor(el), source: text, own, kind, done: false };
    state.registry.set(el, record); state.tracked.add(el);
    if (!needsTranslation(text) || !allowKind(kind, own)) { record.done = true; record.skipped = true; return; }
    state.io.observe(el);
  });
  for (const el of state.tracked) if (!el.isConnected) { state.tracked.delete(el); state.io?.unobserve(el); }
}
function scheduleScan(delay = 220) { if (!state.scanTimer) state.scanTimer = setTimeout(scan, delay); }
function resetAll() {
  for (const el of state.tracked) { const record = state.registry.get(el); record?.node?.remove(); state.registry.delete(el); state.io?.unobserve(el); }
  state.tracked.clear(); state.queue = [];
  state.chatKey = null;
  scheduleScan(60);
}

/* ---------------------------- 回翻校对弹窗 ---------------------------- */
const UI_CSS = `
:host{all:initial}
[hidden]{display:none!important}
.wrap{position:fixed;z-index:2147483646;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;pointer-events:none}
.card{pointer-events:auto;background:rgba(9,22,42,.97);color:#e8f4ff;border:1px solid rgba(64,170,255,.55);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.35),0 0 0 1px rgba(64,170,255,.12) inset;padding:10px 12px 11px;font-size:13px;line-height:1.5}
.head{display:flex;align-items:center;gap:8px;margin-bottom:6px}
.title{font-weight:700;color:#7cc7ff;font-size:13px}
.hint{color:#8fa7c2;font-size:12px;flex:1}
.close{all:unset;cursor:pointer;color:#8fa7c2;font-size:16px;line-height:1;padding:0 2px}
.close:hover{color:#fff}
.row{display:flex;gap:8px;align-items:flex-start;margin-top:3px}
.label{flex:none;color:#8fa7c2;font-size:12px;min-width:56px;padding-top:1px}
.value{flex:1;white-space:pre-wrap;word-break:break-word;font-size:14px;color:#f3f9ff}
.value.loading{color:#8fa7c2;font-style:italic}
.value.error{color:#ff8a8f}
.toast{position:fixed;z-index:2147483647;left:50%;bottom:96px;transform:translateX(-50%);background:rgba(9,22,42,.96);color:#e8f4ff;border:1px solid rgba(64,170,255,.5);border-radius:8px;padding:8px 14px;font:13px "Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.3);pointer-events:none}
.toast.warn{border-color:rgba(255,120,120,.6)}
`;
function ui() {
  if (state.ui && state.ui.host.isConnected) return state.ui;
  const host = document.createElement('div');
  host.setAttribute('data-ct-ignore', '1');
  host.id = 'cloudtranslate-ui';
  const shadow = host.attachShadow({ mode: 'closed' });
  try { const sheet = new CSSStyleSheet(); sheet.replaceSync(UI_CSS); shadow.adoptedStyleSheets = [sheet]; }
  catch { const style = document.createElement('style'); style.textContent = UI_CSS; shadow.appendChild(style); }
  const wrap = document.createElement('div'); wrap.className = 'wrap'; wrap.hidden = true;
  wrap.innerHTML = '<div class="card"><div class="head"><span class="title">回翻校对</span><span class="hint">编辑后回车更新校对，再次回车发送</span><button class="close" type="button" title="关闭（Esc）">×</button></div><div class="row row-original" hidden><span class="label">中文原文</span><span class="value original"></span></div><div class="row row-back"><span class="label">回翻译文</span><span class="value back"></span></div></div>';
  shadow.appendChild(wrap);
  (document.body || document.documentElement).appendChild(host);
  wrap.querySelector('.close').addEventListener('mousedown', (event) => { event.preventDefault(); closeConfirm(); });
  state.ui = { host, shadow, wrap, original: wrap.querySelector('.original'), back: wrap.querySelector('.back'), rowOriginal: wrap.querySelector('.row-original'), rowBack: wrap.querySelector('.row-back'), hint: wrap.querySelector('.hint'), toastTimer: null };
  return state.ui;
}
function positionConfirm() {
  if (!state.confirm) return;
  const view = ui(); const current = adapter(); const composer = current?.composer();
  const box = current?.composerBox(composer) || composer;
  if (!box) return;
  const rect = box.getBoundingClientRect();
  const width = Math.max(260, Math.min(rect.width - 16, 760));
  view.wrap.style.left = `${Math.max(8, rect.left + 8)}px`;
  view.wrap.style.width = `${width}px`;
  view.wrap.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 8)}px`;
}
function renderConfirm() {
  const view = ui(); const confirm = state.confirm;
  if (!confirm) { view.wrap.hidden = true; return; }
  const style = state.config?.send?.boxStyle || 'compact-back';
  view.wrap.hidden = false;
  view.rowOriginal.hidden = !(style === 'detail' && confirm.original);
  view.original.textContent = confirm.original || '';
  view.rowBack.hidden = style === 'compact';
  view.hint.textContent = style === 'compact' ? '译文已填入输入框，确认无误再次回车发送' : '编辑后回车更新校对，再次回车发送';
  view.back.className = `value back${confirm.loading ? ' loading' : ''}${confirm.error ? ' error' : ''}`;
  view.back.textContent = confirm.loading ? '正在回翻校对…' : confirm.error ? `回翻失败：${confirm.error}（仍可再次回车发送）` : (confirm.back || '');
  positionConfirm();
}
function closeConfirm() { state.confirm = null; renderConfirm(); }
function toast(message, warn = false) {
  const view = ui();
  let node = view.shadow.querySelector('.toast');
  if (!node) { node = document.createElement('div'); node.className = 'toast'; view.shadow.appendChild(node); }
  node.textContent = message; node.classList.toggle('warn', warn); node.hidden = false;
  clearTimeout(view.toastTimer); view.toastTimer = setTimeout(() => { node.hidden = true; }, 2600);
}

/* ---------------------------- 输入框处理 ---------------------------- */
function composerText(composer) { return String(composer?.innerText || '').replace(/\u200b/g, '').replace(/\n+$/, '').trim(); }
function setComposerText(composer, text) {
  composer.focus();
  const selection = window.getSelection();
  const range = document.createRange(); range.selectNodeContents(composer);
  selection.removeAllRanges(); selection.addRange(range);
  let ok = false;
  try { ok = document.execCommand('insertText', false, text); } catch { ok = false; }
  if (!ok || normalize(composerText(composer)) !== normalize(text)) {
    try {
      selection.removeAllRanges(); const again = document.createRange(); again.selectNodeContents(composer); selection.addRange(again);
      const data = new DataTransfer(); data.setData('text/plain', text);
      composer.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    } catch { /* 忽略 */ }
  }
  if (normalize(composerText(composer)) !== normalize(text)) { composer.textContent = text; composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })); }
  const end = document.createRange(); end.selectNodeContents(composer); end.collapse(false); selection.removeAllRanges(); selection.addRange(end);
}
function sendNow(composer) {
  const button = adapter()?.sendButton();
  // 一次性放行：只放过本函数同步派发的这一次点击 / 回车，用户随后的输入仍会正常拦截翻译。
  state.bypass = true;
  try {
    if (button) button.click();
    else composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  } finally { state.bypass = false; }
}
function rememberSent(original, translated) {
  if (!original || !translated) return;
  state.sentMap.set(normalize(translated), original);
  if (state.sentMap.size > 300) state.sentMap.delete(state.sentMap.keys().next().value);
}
function sendOptions() { const send = state.config?.send || {}; return { noPunctuation: Boolean(send.noPunctuation), stripPeriod: Boolean(send.stripPeriod) }; }
async function startBackTranslation(text) {
  const send = state.config?.send || {};
  const confirm = state.confirm;
  if (!confirm) return;
  if ((send.boxStyle || 'compact-back') === 'compact') { confirm.loading = false; renderConfirm(); return; }
  confirm.loading = true; confirm.error = ''; renderConfirm();
  const result = await requestTranslation({ kind: 'send-back', text, source: send.target || 'en-US', target: state.config?.receive?.target || 'zh-CN' });
  if (state.confirm !== confirm || confirm.translated !== text) return;
  confirm.loading = false;
  if (result.ok) confirm.back = result.text; else confirm.error = result.error;
  renderConfirm();
}
async function handleEnter(event, composer) {
  const send = state.config?.send || {};
  const text = composerText(composer);
  if (!text) { closeConfirm(); return; }
  const block = () => { event.preventDefault(); event.stopImmediatePropagation(); };
  if (state.busy) { block(); return; }
  const hasChinese = isChinese(text);
  // 已打开回翻校对：内容未改动则放行（第二次回车发送）。
  if (state.confirm && !state.confirm.loading && normalize(text) === normalize(state.confirm.translated)) {
    rememberSent(state.confirm.original, state.confirm.translated);
    closeConfirm();
    return;
  }
  if (hasChinese && send.enterTranslate) {
    block(); state.busy = true;
    const original = text;
    try {
      const result = await requestTranslation({ kind: 'send', text: original, source: 'auto', target: send.target || 'en-US', options: sendOptions() });
      if (!result.ok) { toast(`翻译失败：${result.error}`, true); return; }
      setComposerText(composer, result.text);
      if (send.confirm) {
        state.confirm = { original, translated: composerText(composer) || result.text, back: '', loading: true };
        renderConfirm();
        startBackTranslation(state.confirm.translated);
      } else {
        rememberSent(original, result.text);
        setTimeout(() => sendNow(composer), 80);
      }
    } finally { state.busy = false; }
    return;
  }
  if (hasChinese && send.blockChinese) { block(); toast('已开启“禁止中文发送”：请先翻译或改为外语后再发送', true); return; }
  if (send.confirm && send.enterTranslate !== false && !hasChinese) {
    block();
    const previous = state.confirm;
    state.confirm = { original: previous?.original || '', translated: text, back: '', loading: true };
    renderConfirm();
    startBackTranslation(text);
  }
}
function onKeyDown(event) {
  if (!state.config?.enabled) return;
  if (event.key === 'Escape' && state.confirm) { closeConfirm(); return; }
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
  if (state.bypass) return;
  const composer = adapter()?.composer();
  if (!composer || !(composer === event.target || composer.contains(event.target))) return;
  handleEnter(event, composer);
}
function onClick(event) {
  if (!state.config?.enabled || state.bypass) return;
  const current = adapter(); const button = current?.sendButton();
  if (!button || !(button === event.target || button.contains(event.target))) return;
  const composer = current.composer(); const text = composerText(composer); const send = state.config.send || {};
  if (!text) return;
  if (state.confirm && normalize(text) === normalize(state.confirm.translated)) { rememberSent(state.confirm.original, state.confirm.translated); closeConfirm(); return; }
  if (isChinese(text) && (send.enterTranslate || send.blockChinese)) {
    event.preventDefault(); event.stopImmediatePropagation();
    if (send.enterTranslate) handleEnter({ preventDefault() {}, stopImmediatePropagation() {} }, composer);
    else toast('已开启“禁止中文发送”：请先翻译或改为外语后再发送', true);
  }
}
function onInput() {
  if (!state.confirm) return;
  const composer = adapter()?.composer();
  if (!composer || !composerText(composer)) closeConfirm();
}

/* ---------------------------- 启动 ---------------------------- */
function start() {
  if (state.started) return;
  state.started = true;
  state.io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const record = state.registry.get(entry.target);
      state.io.unobserve(entry.target);
      if (record && !record.done) enqueue(record);
    }
  }, { rootMargin: '600px 0px 600px 0px' });
  state.observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
      if (target && target.closest?.('.ct-tr, #cloudtranslate-ui')) continue;
      scheduleScan(); return;
    }
  });
  state.observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('input', onInput, true);
  window.addEventListener('resize', () => positionConfirm());
  scheduleScan(100);
}
ipcRenderer.on('ct:config', (_event, config) => {
  const previous = state.config;
  state.config = config && typeof config === 'object' ? config : null;
  if (!state.config) return;
  if (document.body) { start(); ensureStyles(); applyDisplay(); }
  const languageChanged = previous && (previous.receive?.target !== state.config.receive?.target || previous.receive?.source !== state.config.receive?.source);
  const togglesChanged = previous && ['autoTranslate', 'history', 'ownMessage'].some((key) => previous.receive?.[key] !== state.config.receive?.[key]);
  if (!state.config.enabled) { closeConfirm(); for (const el of state.tracked) state.registry.get(el)?.node?.remove(); return; }
  if (languageChanged || togglesChanged || (previous && !previous.enabled)) resetAll(); else scheduleScan(60);
  if (state.confirm) renderConfirm();
});
/* ---------------------------- 后台消息通知 ----------------------------
 * 在页面主世界接管 Notification / ServiceWorkerRegistration.showNotification：
 * 页面始终认为通知权限已开启，每条新消息通知交给云端翻译用系统通知弹出（附中文译文），
 * 点击通知后回到对应账号并触发页面原本的点击行为（打开对应聊天）。 */
const NOTIFY_HOOK = `(() => {
  if (window.__ctNotifyHooked) return; window.__ctNotifyHooked = true;
  let seq = 0; const live = new Map();
  const post = (title, options) => { const o = options || {}; const id = 'n' + (++seq) + '-' + Date.now(); window.postMessage({ __ctNotify: 'show', id, title: String(title || ''), body: String(o.body || ''), tag: String(o.tag || '') }, '*'); return id; };
  class CTNotification extends EventTarget {
    constructor(title, options) {
      super(); const o = options || {};
      this.title = String(title || ''); this.body = String(o.body || ''); this.tag = String(o.tag || ''); this.data = o.data === undefined ? null : o.data; this.icon = o.icon || ''; this.silent = Boolean(o.silent);
      this.onclick = null; this.onclose = null; this.onshow = null; this.onerror = null;
      this.__ctId = post(title, o); live.set(this.__ctId, this); if (live.size > 60) live.delete(live.keys().next().value);
      setTimeout(() => { const ev = new Event('show'); this.dispatchEvent(ev); if (typeof this.onshow === 'function') this.onshow(ev); }, 0);
    }
    close() { if (!live.delete(this.__ctId)) return; const ev = new Event('close'); this.dispatchEvent(ev); if (typeof this.onclose === 'function') this.onclose(ev); }
    static get permission() { return 'granted'; }
    static requestPermission(callback) { if (typeof callback === 'function') callback('granted'); return Promise.resolve('granted'); }
    static get maxActions() { return 0; }
  }
  try { Object.defineProperty(window, 'Notification', { value: CTNotification, configurable: true, writable: true }); } catch {}
  try { if (window.ServiceWorkerRegistration) ServiceWorkerRegistration.prototype.showNotification = function (title, options) { post(title, options); return Promise.resolve(); }; } catch {}
  try { if (navigator.permissions && navigator.permissions.query) { const query = navigator.permissions.query.bind(navigator.permissions); navigator.permissions.query = (desc) => desc && desc.name === 'notifications' ? Promise.resolve({ state: 'granted', status: 'granted', name: 'notifications', onchange: null, addEventListener() {}, removeEventListener() {} }) : query(desc); } } catch {}
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ctNotify !== 'click') return;
    const n = live.get(e.data.id); if (!n) return;
    try { window.focus(); } catch {}
    const ev = new Event('click', { cancelable: true }); n.dispatchEvent(ev); if (typeof n.onclick === 'function') n.onclick.call(n, ev);
  });
})();`;
try { webFrame.executeJavaScript(NOTIFY_HOOK).catch(() => {}); } catch { /* 页面不支持时退回未读数提醒 */ }
const notifyState = { lastAt: 0, burst: 0 };
window.addEventListener('message', async (event) => {
  if (event.source !== window || !event.data || event.data.__ctNotify !== 'show') return;
  const now = Date.now();
  if (now - notifyState.lastAt > 10000) notifyState.burst = 0;
  notifyState.lastAt = now; notifyState.burst += 1;
  if (notifyState.burst > 20) return; // 防止页面异常时短时间内刷屏
  const id = String(event.data.id || '').slice(0, 40);
  const title = String(event.data.title || '').slice(0, 120);
  const body = String(event.data.body || '').slice(0, 400);
  let translated = '';
  const receive = state.config?.receive || {};
  if (state.config?.enabled && receive.autoTranslate !== false && body && needsTranslation(body) && Date.now() > state.quotaBlockedUntil) {
    const result = await Promise.race([
      requestTranslation({ kind: 'receive', text: body, source: receive.source || 'auto', target: receive.target || 'zh-CN' }),
      new Promise((resolve) => setTimeout(() => resolve(null), 2500))
    ]);
    if (result?.ok && result.text && !result.sameLanguage) translated = String(result.text).slice(0, 400);
  }
  ipcRenderer.sendToHost('ct:notify', { id, title, body, translated, tag: String(event.data.tag || '').slice(0, 80) });
});
ipcRenderer.on('ct:notify-click', (_event, id) => { window.postMessage({ __ctNotify: 'click', id: String(id || '') }, '*'); });
ipcRenderer.on('ct:quota', (_event, payload) => { if (payload && payload.available > 0) state.quotaBlockedUntil = 0; });
function ready() {
  ipcRenderer.sendToHost('ct:ready', { href: location.href });
  if (state.config) { start(); ensureStyles(); applyDisplay(); }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true }); else ready();
