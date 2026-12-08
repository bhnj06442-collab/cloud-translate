'use strict';

/* ============================================================
   云端翻译 · 聊天内翻译注入脚本（WebView preload，隔离世界 + 沙箱）
   v1.0.71
   - 接收消息：原文下方一条实线，实线下方显示译文，可刷新 / 复制
   - 发送翻译：译文不再写入原聊天输入框，使用独立浮动草稿卡片
   - 发送前保持中文原文；发送仅通过主进程 ct-translate:dispatch
   - 仅在观察到当前聊天新增自己的出站消息后结算暂存额度
   - WhatsApp / Telegram 聊天列表分隔线可拖动，宽度按页面持久化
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
  sentMap: new Map(),
  quotaBlockedUntil: 0,
  ui: null,
  split: emptySplit(),
  mediaDraft: null,
  mediaBusy: false,
  mediaGeneration: 0
};
const MAX_PARALLEL = 4;
const OUTBOUND_TIMEOUT = 20000;
const OUTBOUND_LATE_WINDOW = 60000;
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
        if (child.classList?.contains('ct-tr') || child.classList?.contains('ct-chat-divider') || (skipSelector && child.matches?.(skipSelector))) continue;
        if (child.tagName === 'IMG') output += child.getAttribute('alt') || child.getAttribute('data-plain-text') || (/emoji/i.test(child.className || '') ? (child.getAttribute('title') || '') : '');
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
function clamp(value, min, max) { return Math.min(Math.max(value, min), Math.max(min, max)); }
function normalize(text) { return String(text || '').replace(/\s+/g, ' ').trim(); }
/* WhatsApp / Telegram 会把表情符号渲染成 <img alt="😀">。比较时必须读回 alt，
 * 不能“去掉 emoji 再比”，否则缺一个表情也会被误判为写入成功并继续出站。 */
function sameComposerText(left, right) {
  const clean = (value) => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\u200b|\u200e|\u200f/g, '').trim();
  return clean(left) === clean(right);
}

const ADAPTERS = {
  whatsapp: {
    id: 'whatsapp',
    messages() {
      return Array.from(document.querySelectorAll('#main [data-pre-plain-text] span.selectable-text')).filter((el) => !el.closest('.ct-tr, footer, [data-ct-ignore]') && !el.parentElement?.closest('span.selectable-text'));
    },
    own(el) { return Boolean(el.closest('.message-out') || el.closest('[data-id^="true_"]')); },
    outgoing() {
      const out = Array.from(document.querySelectorAll('#main .message-out'));
      if (out.length) return out;
      return Array.from(document.querySelectorAll('#main [data-id^="true_"]')).filter((el) => !el.closest('.ct-tr'));
    },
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
    },
    splitPane() { return { pane: firstMatch(document, ['#pane-side', '[data-testid="chat-list"]', 'div[aria-label="Chat list"]', 'div[aria-label="聊天列表"]']), content: firstMatch(document, ['#main']) }; },
    splitColumn() { return firstMatch(document, ['#side']); }
  },
  telegram: {
    id: 'telegram',
    kMode() { return /\/k\/?/.test(location.pathname) || Boolean(document.querySelector('.bubbles .bubble')); },
    messages() {
      if (this.kMode()) return Array.from(document.querySelectorAll('.bubbles .bubble .message')).filter((el) => !el.closest('.ct-tr'));
      return Array.from(document.querySelectorAll('.Message .text-content')).filter((el) => !el.closest('.ct-tr'));
    },
    own(el) { return Boolean(el.closest('.Message.own') || el.closest('.bubble.is-out')); },
    outgoing() { return Array.from(document.querySelectorAll('.Message.own, .bubble.is-out')).filter((el) => !el.closest('.ct-tr')); },
    text(el) { return textOf(el, '.MessageMeta, .time, .reactions, .message-time, .tgico, .bubble-name-first'); },
    anchor(el) { return el; },
    chatKey() { return `${location.pathname}${location.hash}`; },
    composer() { return firstMatch(document, ['#editable-message-text', '.input-message-input[contenteditable="true"]', '.composer-wrapper [contenteditable="true"]']); },
    composerBox(composer) { return composer?.closest('.Composer, .chat-input, .composer-wrapper') || composer?.parentElement; },
    sendButton() { return buttonFrom(firstMatch(document, ['.SendButton', 'button.send', '.btn-send', 'button[aria-label="Send Message"]', 'button[title="Send Message"]'])); },
    splitPane() {
      return {
        pane: firstMatch(document, ['.LeftColumn', '.left-column', '#column-left', '.chat-list', '.ChatList', '.chats-list', '[aria-label="Chat list"]', '[aria-label="对话列表"]']),
        content: firstMatch(document, ['.MiddleColumn', '.middle-column', '#column-center', '.Chat', '.chat', '.messages-container'])
      }
    }
  },
  generic: {
    id: 'generic',
    messages() {
      const selectors = [
        '[data-message-id]', '[data-messageid]', '[data-msg-id]',
        '[data-testid*="message" i]', '[id*="message" i]',
        '.message', '.Message', '[class*="message" i]'
      ];
      const candidates = [];
      const seen = new Set();
      for (const selector of selectors) {
        for (const node of document.querySelectorAll(selector)) {
          if (seen.has(node) || node.closest('.ct-tr, #cloudtranslate-ui, footer, nav, header')) continue;
          const text = textOf(node);
          const rect = node.getBoundingClientRect();
          if (!text || text.length > 8000 || rect.width < 20 || rect.height < 10) continue;
          // 优先使用消息容器的最深一层，避免同一条消息被父子节点重复翻译。
          if (Array.from(node.children).some((child) => /message/i.test(`${child.className || ''} ${child.getAttribute?.('data-testid') || ''}`))) continue;
          seen.add(node); candidates.push(node);
        }
      }
      return candidates.slice(-400);
    },
    own(el) {
      const value = `${el.className || ''} ${el.getAttribute?.('data-author') || ''} ${el.getAttribute?.('data-direction') || ''} ${el.getAttribute?.('data-message-author') || ''}`;
      return /(^|[ _-])(out|outgoing|own|sent|self)([ _-]|$)/i.test(value) || /^(out|outgoing|sent|self)$/i.test(el.getAttribute?.('data-direction') || '');
    },
    outgoing() { return this.messages().filter((el) => this.own(el)); },
    text(el) { return textOf(el); },
    anchor(el) { return el; },
    chatKey() {
      const active = document.querySelector('[aria-selected="true"], [data-active="true"], [class*="active" i][role="listitem"]');
      return `${location.origin}${location.pathname}${location.hash}|${normalize(textOf(active).slice(0, 120))}`;
    },
    composer() {
      return firstMatch(document, [
        '[contenteditable="true"][role="textbox"]',
        '[contenteditable="true"]',
        'textarea:not([disabled])',
        'input[type="text"]:not([disabled])'
      ]);
    },
    composerBox(composer) { return composer?.closest('form, footer, [class*="composer" i], [class*="input" i]') || composer?.parentElement; },
    sendButton() {
      const root = adapter()?.composerBox?.(adapter()?.composer?.()) || document;
      return buttonFrom(firstMatch(root, [
        'button[type="submit"]', '[aria-label*="send" i]', '[title*="send" i]',
        '[data-testid*="send" i]', '[class*="send" i]'
      ]));
    },
    splitPane() { return { pane: null, content: null }; }
  }
};
function adapter() {
  const appId = state.config?.appId;
  if (ADAPTERS[appId]) return ADAPTERS[appId];
  if (/whatsapp/i.test(location.hostname)) return ADAPTERS.whatsapp;
  if (/telegram/i.test(location.hostname)) return ADAPTERS.telegram;
  return ADAPTERS.generic;
}

/* ---------------------------- 样式 ---------------------------- */
const BASE_CSS = `
.ct-tr{display:block;margin-top:6px;padding-top:5px;border-top:1px solid var(--ct-line,rgba(127,127,127,.55));font-family:var(--ct-font,inherit);font-size:var(--ct-size,inherit);line-height:1.45;color:var(--ct-color,inherit);font-weight:var(--ct-weight,inherit);font-style:var(--ct-style,normal);white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;user-select:text;cursor:text;text-align:start}
.ct-tr.ct-no-line{border-top:0;padding-top:0}
.ct-tr .ct-tr-text{display:inline}
.ct-tr .ct-tr-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px;font-family:system-ui,"Microsoft YaHei",sans-serif;font-size:13px;font-weight:500;font-style:normal;opacity:.92}
.ct-tr .ct-tr-actions button{all:unset;display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:inherit;padding:6px 11px;border-radius:9px;border:1px solid rgba(127,127,127,.32);background:rgba(127,127,127,.10);line-height:1;transition:background .15s ease,border-color .15s ease,transform .12s ease}
.ct-tr .ct-tr-actions button:hover{background:rgba(64,170,255,.18);border-color:rgba(64,170,255,.55)}
.ct-tr .ct-tr-actions button:active{transform:scale(.97)}
.ct-tr .ct-tr-actions button:disabled{opacity:.55;cursor:default}
.ct-tr .ct-tr-actions svg{width:16px;height:16px;flex:none}
.ct-tr.ct-pending{opacity:.6;font-style:italic}
.ct-tr.ct-error{color:#e5484d;font-style:normal}
.ct-tr.ct-hide-actions .ct-tr-actions{display:none}
.ct-chat-divider{position:fixed;top:0;left:0;width:8px;margin-left:-4px;z-index:2147483640;cursor:col-resize;background:none;border:0;outline:0;box-shadow:none;touch-action:none;pointer-events:auto}
.ct-chat-divider::after{content:'';position:absolute;top:0;bottom:0;left:50%;width:2px;margin-left:-1px;background:transparent;border-radius:1px;pointer-events:none}
.ct-chat-divider.ct-dragging::after{background:rgba(64,170,255,.55)}
body.ct-split-dragging,body.ct-split-dragging *{cursor:col-resize!important;user-select:none!important}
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
function resultTokens(result) {
  const values = [];
  if (result?.chargeToken) values.push(result.chargeToken);
  if (Array.isArray(result?.chargeTokens)) values.push(...result.chargeTokens);
  if (Array.isArray(result?.tokens)) values.push(...result.tokens);
  return values.map((value) => {
    if (value && typeof value === 'object') return String(value.token || value.id || '');
    return String(value || '');
  }).filter(Boolean);
}
async function requestTranslation(payload) {
  const config = state.config || {};
  const request = { ...payload, tabId: config.tabId, tabLabel: config.tabLabel, appId: config.appId, appName: config.appName };
  if ((payload.kind === 'send' || payload.kind === 'send-back') && payload.draftId) request.draftId = String(payload.draftId);
  try {
    const result = await ipcRenderer.invoke('ct-translate:request', request);
    if (result?.quota) { state.quotaBlockedUntil = Date.now() + 60000; ipcRenderer.sendToHost('ct:quota-empty', result.error || ''); }
    return result || { ok: false, error: '翻译服务无响应' };
  } catch (error) { return { ok: false, error: error?.message || '翻译服务无响应' }; }
}
async function settleTokens(draftId, action, tokens) {
  const clean = Array.from(new Set((tokens || []).map(String).filter(Boolean)));
  if (!clean.length) return { ok: true, skipped: true };
  try {
    const result = await ipcRenderer.invoke('ct-translate:settle', { draftId: String(draftId || ''), action, tokens: clean });
    return result || { ok: false, error: '额度结算无响应' };
  } catch (error) { return { ok: false, error: error?.message || '额度结算失败' }; }
}
async function settleTokenList(draft, action, list) {
  const entries = (list || Array.from(draft.tokens.values())).filter((item) => item && item.status === 'open');
  if (!entries.length) return { ok: true, skipped: true };
  const tokens = entries.map((item) => item.token);
  entries.forEach((item) => { item.status = 'settling'; });
  const result = await settleTokens(draft.draftId, action, tokens);
  if (result?.ok === false) entries.forEach((item) => { item.status = 'open'; });
  else entries.forEach((item) => { item.status = action === 'commit' ? 'committed' : 'cancelled'; });
  return result;
}
function registerTokens(draft, result, kind) {
  const tokens = resultTokens(result);
  for (const token of tokens) {
    if (draft.closed || draft.cancelled || draft.completed) {
      settleTokens(draft.draftId, 'cancel', [token]);
      continue;
    }
    if (!draft.tokens.has(token)) draft.tokens.set(token, { token, kind, status: 'open' });
    if (kind === 'send') draft.sendTokenNeeded = true;
    if (kind === 'send-back') draft.backTokenNeeded = true;
  }
  return tokens;
}
function openTokens(draft, kind) {
  return Array.from(draft.tokens.values()).filter((item) => item.status === 'open' && (!kind || item.kind === kind));
}
function cancelOpenTokens(draft, kind) { return settleTokenList(draft, 'cancel', openTokens(draft, kind)); }
function draftId() { return `ct-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`; }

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
  const ICON_REFRESH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M20 4v5h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_AI = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 13.9 9l5.6 1.9-5.6 1.9L12 18.4l-1.9-5.6L4.5 10.9 10.1 9Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  const ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15 5.6A2.6 2.6 0 0 0 12.4 3H6.6A2.6 2.6 0 0 0 4 5.6v5.8A2.6 2.6 0 0 0 6.6 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const refresh = document.createElement('button'); refresh.type = 'button'; refresh.innerHTML = `${ICON_REFRESH}<span>刷新</span>`; refresh.title = '重新翻译这条消息';
  const aiReply = document.createElement('button'); aiReply.type = 'button'; aiReply.innerHTML = `${ICON_AI}<span>AI 回复</span>`; aiReply.title = '根据这条消息生成回复并填入输入框';
  const copy = document.createElement('button'); copy.type = 'button'; copy.innerHTML = `${ICON_COPY}<span>复制</span>`; copy.title = '复制译文';
  const stop = (event) => { event.preventDefault(); event.stopPropagation(); };
  refresh.addEventListener('mousedown', stop); copy.addEventListener('mousedown', stop); aiReply.addEventListener('mousedown', stop);
  refresh.addEventListener('click', (event) => { stop(event); translateRecord(record, true); });
  aiReply.addEventListener('click', async (event) => { stop(event); await requestAiReply(record, aiReply); });
  copy.addEventListener('click', async (event) => {
    stop(event);
    const value = record.translation || '';
    if (!value) return;
    await ipcRenderer.invoke('ct-translate:copy', value).catch(() => null);
    copy.textContent = '已复制'; setTimeout(() => { copy.innerHTML = `${ICON_COPY}<span>复制</span>`; }, 1200);
  });
  node.addEventListener('click', (event) => event.stopPropagation());
  actions.append(refresh, aiReply, copy);
  node.append(text, actions);
  record.node = node; record.textNode = text;
  decorateNode(node);
  return node;
}

/** AI 回复：根据对方消息生成一条回复，直接填入当前聊天输入框，由用户确认后发送。 */
async function requestAiReply(record, button) {
  const source = String(record.source || '').trim();
  if (!source) { toast('这条消息没有可回复的文字', true); return; }
  const label = button?.querySelector('span');
  const original = label?.textContent || 'AI 回复';
  if (button) button.disabled = true;
  if (label) label.textContent = '生成中…';
  const send = state.config?.send || {};
  const result = await ipcRenderer.invoke('ct-translate:ai-reply', { text: source, target: send.target || 'en-US' }).catch((error) => ({ ok: false, error: error?.message }));
  if (button) button.disabled = false;
  if (label) label.textContent = original;
  if (!result?.ok || !result.text) { toast(result?.error || 'AI 回复生成失败', true); return; }
  const composer = adapter()?.composer?.();
  if (!composer) { toast('找不到聊天输入框，已复制回复内容', true); await ipcRenderer.invoke('ct-translate:copy', result.text).catch(() => null); return; }
  setComposerText(composer, result.text);
  toast('AI 回复已填入输入框，确认后按回车发送');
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
  if (record.media) return translateMediaRecord(record, force);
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

/** GIF / 动图消息：先识别关键帧文字，再按普通接收消息翻译并显示。 */
async function translateMediaRecord(record, force = false) {
  record.pending = true;
  if (!record.translation) showTranslation(record, '正在识别图片文字…', 'pending');
  const media = record.media || {};
  const payload = { frames: media.frames || [], urls: media.urls || [], hint: media.hint || '', kind: 'receive', source: state.config?.receive?.source || 'auto', target: state.config?.receive?.target || 'zh-CN', force };
  const result = await ipcRenderer.invoke('ct-translate:media-ocr', payload).catch((error) => ({ ok: false, error: error?.message || '图片识别失败' }));
  record.pending = false;
  if (!record.el?.isConnected) return;
  if (result?.ok && result.empty) {
    // 图片里没有文字：不显示译文，也不再重复识别同一张图。
    record.done = true; record.skipped = true; record.node?.remove(); media.checked = true;
    return;
  }
  if (result?.ok) {
    record.source = String(result.ocrText || '');
    record.translation = String(result.text || '');
    record.done = true; record.error = '';
    showTranslation(record, result.text);
    return;
  }
  record.error = result?.error || '图片识别失败';
  record.done = true;
  showTranslation(record, `图片识别失败：${record.error}（点“刷新”重试）`, 'error');
}

/** 收集消息里的动图资源：同源帧直接绘制成 PNG，远程 GIF 交给主进程解码关键帧。 */
function collectMedia(el) {
  if (!el) return null;
  const frames = []; const urls = [];
  for (const node of Array.from(el.querySelectorAll('img, video'))) {
    const src = String(node.getAttribute?.('src') || node.getAttribute?.('poster') || '');
    const animated = /\.gif(\?|#|$)/i.test(src) || /gif/i.test(`${node.getAttribute?.('data-testid') || ''} ${node.getAttribute?.('alt') || ''}`) || node.tagName === 'VIDEO';
    if (!animated) continue;
    if (/^(blob:|data:)/i.test(src)) {
      try {
        const width = node.naturalWidth || node.videoWidth || 0;
        const height = node.naturalHeight || node.videoHeight || 0;
        if (!width || !height) continue;
        const scale = Math.min(1, 900 / Math.max(width, height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        canvas.getContext('2d').drawImage(node, 0, 0, canvas.width, canvas.height);
        frames.push(canvas.toDataURL('image/png'));
      } catch { /* 跨域图片无法读取像素时退回远程地址 */ }
    } else if (/^https:\/\//i.test(src)) {
      urls.push(src);
    }
  }
  return frames.length || urls.length ? { frames: frames.slice(0, 3), urls: urls.slice(0, 3) } : null;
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

/* ---------------------------- WhatsApp / Telegram 分隔线 ---------------------------- */
// 只调整“整栏”的宽度：先找出与聊天区真正相邻的那一列（例如 WhatsApp 的 #side，而不是内层的 #pane-side），
// 应用后立即测量对齐；一旦布局不符合预期就立刻还原并停用，绝不让宿主应用的列表变窄或聊天区偏移。
const SPLIT_KEY_VERSION = 'v2';
let splitDisabledForPage = false;
let splitFailures = 0;
function splitStorageKey() { return `cloudtranslate.split.${SPLIT_KEY_VERSION}.${adapter()?.id || 'chat'}.${location.origin}${location.pathname}`.slice(0, 240); }
function readSplitWidth(key, fallback) {
  try { const value = Number(localStorage.getItem(key)); return Number.isFinite(value) && value > 120 ? value : fallback; } catch { return fallback; }
}
function saveSplitWidth(key, width) { try { localStorage.setItem(key, String(Math.round(width))); } catch { /* 页面禁止存储时不影响聊天 */ } }
function emptySplit() {
  return { node: null, pane: null, content: null, column: null, contentColumn: null, container: null, key: '', width: 0, naturalWidth: 0, applied: false, dragging: false, move: null, up: null, columnCss: null, contentCss: null, failures: 0, hiddenEdges: null };
}

/** 找到“可安全调整宽度的整栏”，找不到就返回 null，宁可不显示分隔线也不破坏布局。 */
function splitTarget() {
  const current = adapter();
  const found = current?.splitPane?.();
  if (!found?.pane || !found?.content) return null;
  const content = found.content;
  const contentRect = content.getBoundingClientRect();
  if (!(contentRect.width > 0) || !(contentRect.height > 0)) return null;
  const fits = (node) => {
    if (!node || node.contains(content) || content.contains(node)) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && Math.abs(rect.right - contentRect.left) <= 8;
  };
  // 适配器明确给出整栏时优先采用（例如 WhatsApp 的 #side）；是否真的安全由应用后的自检判定。
  const hint = current.splitColumn?.();
  if (hint) { const target = finishSplitTarget(hint, content); if (target) return target; }
  // 从内向外收集所有“右边缘正好贴着聊天区”的祖先，取最外层可用的一列（整栏），避免误改内层列表。
  const candidates = [];
  let node = found.pane;
  while (node && node !== document.body) { if (fits(node)) candidates.push(node); node = node.parentElement; }
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const target = finishSplitTarget(candidates[index], content);
    if (target) return target;
  }
  return null;
}

function finishSplitTarget(column, content) {
  const container = column.parentElement;
  if (!container || container === content || !container.contains(content)) return null;
  if (!/flex/.test(getComputedStyle(container).display)) return null;
  const contentColumn = Array.from(container.children).find((child) => child !== column && child.contains(content));
  if (!contentColumn) return null;
  const containerRect = container.getBoundingClientRect();
  const columnRect = column.getBoundingClientRect();
  if (!(containerRect.width > 480) || !(containerRect.height > 200)) return null;
  if (!(columnRect.width > 80) || columnRect.width > containerRect.width * 0.75) return null;
  return { column, contentColumn, container };
}

function splitBounds() {
  const width = state.split.container?.getBoundingClientRect?.().width || window.innerWidth;
  const max = Math.max(240, Math.min(width - 320, width * 0.6));
  return { min: Math.min(200, max), max };
}

function positionSplitHandle() {
  const split = state.split;
  if (!split.node) return;
  if (!split.column || !split.column.isConnected) { split.node.style.display = 'none'; return; }
  const rect = split.column.getBoundingClientRect();
  if (!(rect.width > 0)) { split.node.style.display = 'none'; return; }
  split.node.style.display = '';
  split.node.style.left = `${Math.round(rect.right)}px`;
  split.node.style.top = `${Math.round(rect.top)}px`;
  split.node.style.height = `${Math.round(rect.height)}px`;
}

function applySplitWidth(width, persist = false) {
  const split = state.split;
  if (!split.column || !split.contentColumn) return;
  const bounds = splitBounds();
  const value = clamp(Number(width) || split.width || 260, bounds.min, bounds.max);
  split.width = value;
  split.column.style.flex = `0 0 ${value}px`;
  split.column.style.width = `${value}px`;
  split.column.style.minWidth = '0';
  split.column.style.maxWidth = 'none';
  split.contentColumn.style.flex = '1 1 0';
  split.contentColumn.style.minWidth = '0';
  split.contentColumn.style.width = 'auto';
  split.contentColumn.style.marginLeft = '0';
  if (persist) saveSplitWidth(split.key, value);
  positionSplitHandle();
  hideBoundaryEdges();
}

/**
 * 应用自身常在左右两栏交界处画一条 1px 边框或阴影，看着就是一条挥之不去的竖线。
 * 这里只处理“正好压在分界线上、且高度接近整栏”的元素，把边框/阴影/细色块清掉，并记住原样以便还原。
 */
function boundaryCandidates() {
  const split = state.split;
  if (!split.column || !split.contentColumn) return [];
  const boundary = split.column.getBoundingClientRect().right;
  const list = [];
  const push = (el) => {
    if (!el || el.nodeType !== 1 || list.includes(el)) return;
    if (el.classList?.contains('ct-chat-divider') || el.hasAttribute?.('data-ct-ignore')) return;
    list.push(el);
  };
  for (const root of [split.column, split.contentColumn]) {
    push(root);
    for (const child of root.children) push(child);
  }
  return list.filter((el) => {
    const rect = el.getBoundingClientRect();
    if (!(rect.height > 120) || !(rect.width > 0)) return false;
    return Math.abs(rect.right - boundary) <= 3 || Math.abs(rect.left - boundary) <= 3;
  });
}

function hideBoundaryEdges() {
  const split = state.split;
  if (!split.column || !split.contentColumn) return;
  split.hiddenEdges = split.hiddenEdges || new Map();
  const boundary = split.column.getBoundingClientRect().right;
  for (const el of boundaryCandidates()) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const changes = {};
    const visibleColor = (value) => Boolean(value) && !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(value);
    if (Math.abs(rect.right - boundary) <= 3 && parseFloat(style.borderRightWidth) > 0 && visibleColor(style.borderRightColor)) changes.borderRightWidth = '0px';
    if (Math.abs(rect.left - boundary) <= 3 && parseFloat(style.borderLeftWidth) > 0 && visibleColor(style.borderLeftColor)) changes.borderLeftWidth = '0px';
    if (style.boxShadow && style.boxShadow !== 'none') changes.boxShadow = 'none';
    // 有些页面用 1~3px 的色块当分隔条，同样清掉，避免留下一条淡淡的线。
    if (rect.width <= 4 && visibleColor(style.backgroundColor)) changes.backgroundColor = 'transparent';
    const keys = Object.keys(changes);
    if (!keys.length) continue;
    if (!split.hiddenEdges.has(el)) split.hiddenEdges.set(el, el.getAttribute('style'));
    for (const key of keys) el.style.setProperty(key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`), changes[key], 'important');
  }
}

function restoreBoundaryEdges() {
  const split = state.split;
  if (!split.hiddenEdges) return;
  for (const [el, cssText] of split.hiddenEdges) {
    if (!el || !el.isConnected) continue;
    if (el === split.column || el === split.contentColumn) continue;
    if (cssText == null) el.removeAttribute('style'); else el.setAttribute('style', cssText);
  }
  split.hiddenEdges.clear();
}

/** 应用后的自检：两列必须严丝合缝、都还有正常宽度，否则说明布局被改坏了。 */
function splitLooksRight() {
  const split = state.split;
  if (!split.column || !split.contentColumn || !split.column.isConnected) return false;
  const left = split.column.getBoundingClientRect();
  const right = split.contentColumn.getBoundingClientRect();
  const expected = Number(split.width) || 0;
  // 宽度也必须真的生效：若应用自身样式把宽度锁死，拖动会显得“没反应”，此时应退出而不是硬改。
  const widthOk = !expected || Math.abs(left.width - expected) <= 4;
  return left.width > 80 && right.width > 80 && Math.abs(left.right - right.left) <= 2 && widthOk;
}

function restoreSplitStyles() {
  const split = state.split;
  for (const [node, cssText] of [[split.column, split.columnCss], [split.contentColumn, split.contentCss]]) {
    if (!node) continue;
    if (cssText == null) node.removeAttribute('style'); else node.style.cssText = cssText;
  }
}

function removeChatSplit() {
  const split = state.split;
  if (split.move) window.removeEventListener('pointermove', split.move, true);
  if (split.up) window.removeEventListener('pointerup', split.up, true);
  restoreBoundaryEdges();
  if (split.column) restoreSplitStyles();
  split.node?.remove();
  state.split = emptySplit();
  document.body?.classList.remove('ct-split-dragging');
}

function attachSplitDrag(node) {
  const start = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const split = state.split;
    if (!split.column) return;
    event.preventDefault(); event.stopPropagation();
    const startX = event.clientX;
    const startWidth = split.column.getBoundingClientRect().width;
    split.dragging = true; node.classList.add('ct-dragging'); document.body?.classList.add('ct-split-dragging');
    const move = (moveEvent) => {
      if (!split.dragging) return;
      moveEvent.preventDefault?.();
      applySplitWidth(startWidth + (moveEvent.clientX - startX));
    };
    const up = () => {
      if (!split.dragging) return;
      split.dragging = false; node.classList.remove('ct-dragging'); document.body?.classList.remove('ct-split-dragging');
      window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true); window.removeEventListener('blur', up, true);
      split.move = null; split.up = null;
      if (splitLooksRight()) saveSplitWidth(split.key, split.width);
      else { splitDisabledForPage = true; removeChatSplit(); toast('这个应用暂不支持拖动分隔线，已恢复原样', true); }
    };
    split.move = move; split.up = up;
    window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true); window.addEventListener('blur', up, true);
  };
  node.addEventListener('pointerdown', start, true);
  node.addEventListener('dblclick', (event) => {
    const split = state.split;
    if (!split.column || !split.naturalWidth) return;
    event.preventDefault(); event.stopPropagation();
    applySplitWidth(split.naturalWidth, true);
    if (splitLooksRight()) toast('已恢复默认宽度');
    else { splitDisabledForPage = true; removeChatSplit(); toast('这个应用暂不支持拖动分隔线，已恢复原样', true); }
  });
}

function ensureChatSplit() {
  // 分隔线会改写应用自身的列宽、并在页面上插入一条全屏高度的拖动条（pointer-events:auto）。
  // 真实 WhatsApp 改版后，列识别可能选中错误的容器，导致输入框被挤窄、点击拿不到光标。
  // 这个功能只是外观调整，风险远大于收益，已整体停用：只负责清理，不再改动页面布局。
  if (state.split.node || state.split.column) removeChatSplit();
  return;
}

function ensureChatSplitLegacy() {
  if (!document.body || splitDisabledForPage) { if (state.split.node) removeChatSplit(); return; }
  const target = splitTarget();
  if (!target) { if (state.split.node || state.split.column) removeChatSplit(); return; }
  const key = splitStorageKey();
  if (state.split.column !== target.column || state.split.contentColumn !== target.contentColumn || state.split.key !== key) {
    removeChatSplit();
    const split = state.split;
    split.pane = target.column; split.content = target.contentColumn;
    split.column = target.column; split.contentColumn = target.contentColumn; split.container = target.container; split.key = key;
    split.columnCss = target.column.getAttribute('style');
    split.contentCss = target.contentColumn.getAttribute('style');
    split.naturalWidth = Math.round(target.column.getBoundingClientRect().width) || 260;
    split.width = readSplitWidth(key, split.naturalWidth);
    split.node = document.createElement('div');
    split.node.className = 'ct-chat-divider';
    split.node.setAttribute('data-ct-ignore', '1');
    split.node.setAttribute('role', 'separator');
    split.node.setAttribute('aria-label', '拖动调整聊天列表宽度');
    split.node.title = '拖动调整聊天列表宽度，双击恢复默认';
    document.body.appendChild(split.node);
    attachSplitDrag(split.node);
    split.applied = false;
  }
  if (!state.split.applied) {
    applySplitWidth(state.split.width);
    if (!splitLooksRight()) {
      // 页面可能仍在渲染，允许重试几次；连续失败才停用，并始终先还原原样式。
      splitFailures += 1;
      removeChatSplit();
      if (splitFailures >= 3) splitDisabledForPage = true;
      return;
    }
    state.split.applied = true;
    splitFailures = 0;
  } else if (state.split.dragging) {
    positionSplitHandle();
  } else {
    const rect = state.split.column.getBoundingClientRect();
    if (rect.width > 0 && Math.abs(rect.width - state.split.width) > 4) {
      // 应用重新渲染把宽度改回去了：有限次重试，仍不生效就还原并停用。
      state.split.mismatch = (state.split.mismatch || 0) + 1;
      if (state.split.mismatch <= 2) { applySplitWidth(state.split.width); return; }
      splitDisabledForPage = true;
      removeChatSplit();
      return;
    }
    state.split.mismatch = 0;
    positionSplitHandle();
    hideBoundaryEdges();
  }
}

function mediaForDraft(draft) {
  if (!draft?.media || draft.closed) return null;
  // GIF 面板里“选中即发送”的路径没有预览层，图注仍留在普通聊天框。
  if (draft.mediaTile) {
    const box = draft.mediaBox;
    if (!box || !box.isConnected) return null;
    return { box, scope: draft.mediaScope || box.parentElement, send: null, tile: draft.mediaTile };
  }
  const current = mediaComposer();
  if (!current?.box) return null;
  if (current.box === draft.mediaBox) return current;
  // React/Lexical 可能在同一预览层重挂载编辑器；只接受同一 scope 且仍为原文的替身。
  if (draft.mediaScope && current.scope === draft.mediaScope && sameComposerText(composerText(current.box), draft.original)) {
    draft.mediaBox = current.box;
    return current;
  }
  return null;
}

// 用户正在编辑媒体图注时，取消旧草稿不能把焦点抢回普通聊天框，否则下一键会落入错误输入框。
function cancelMediaDraft(draft, reason = '用户取消', { focus = true } = {}) {
  if (!draft || draft.closed) return;
  draft.closed = true; draft.cancelled = true;
  clearTimeout(draft.editTimer); clearTimeout(draft.waitTimer); clearTimeout(draft.pollTimer);
  if (draft.mediaWatch) { clearInterval(draft.mediaWatch); draft.mediaWatch = null; }
  if (state.confirm === draft) state.confirm = null;
  if (state.mediaDraft === draft) state.mediaDraft = null;
  cancelOpenTokens(draft);
  if (state.confirm === null) renderConfirm();
  if (focus) focusComposerSoon();
  if (reason && reason !== '用户取消') toast(reason, true);
}

/** GIF 选项可能被移除，也可能只是随面板一起隐藏；两种情况都不能再按它发送。 */
function tileUsable(tile) {
  if (!tile || !tile.isConnected) return false;
  return typeof tile.getClientRects !== 'function' || tile.getClientRects().length > 0;
}

function cancelClosedMediaDraft() {
  const draft = state.mediaDraft;
  if (!draft || draft.closed || draft.sending || draft.waiting) return;
  if (draft.mediaTile && !tileUsable(draft.mediaTile)) { cancelMediaDraft(draft, 'GIF 面板已关闭，未发送'); return; }
  if (!mediaForDraft(draft)) cancelMediaDraft(draft, '媒体预览已关闭，未发送');
}

function scan() {
  state.scanTimer = null;
  const current = adapter();
  if (!current || !state.config?.enabled) return;
  ensureStyles();
  ensureChatSplit();
  cancelClosedMediaDraft();
  const key = current.chatKey();
  if (key !== state.chatKey) {
    if (state.confirm && state.confirm.chatKey && state.confirm.chatKey !== key) closeConfirm('聊天已切换');
    state.chatKey = key; state.historyUntil = Date.now() + 2500;
  }
  const list = current.messages();
  const now = Date.now();
  list.forEach((el, index) => {
    let record = state.registry.get(el);
    const text = current.text(el);
    const media = text ? null : collectMedia(el);
    const signature = media ? `media:${(media.urls || []).join('|')}:${(media.frames || []).length}` : text;
    if (record && record.signature !== signature) {
      record.node?.remove();
      state.registry.delete(el); state.tracked.delete(el); state.io?.unobserve(el);
      record = null;
    }
    if (record) {
      if (record.translation && record.node && record.node.parentNode !== record.anchor) mountNode(record);
      return;
    }
    const own = current.own(el);
    const pending = state.confirm;
    if (own && pending && pending.waiting && pending.chatKey === key && !pending.baseline.has(el) && normalize(text) === normalize(pending.translated)) {
      record = { el, anchor: current.anchor(el), source: text, signature, own: true, kind: 'send', done: true, skipped: true, pendingOutbound: true };
      state.registry.set(el, record); state.tracked.add(el);
      return;
    }
    const tail = index >= list.length - 3;
    const kind = now < state.historyUntil || !tail ? 'history' : own ? 'send' : 'receive';
    // 动图消息没有文字，改为识别关键帧里的文字后再翻译。
    if (media && !own) {
      record = { el, anchor: current.anchor(el), source: '', signature, own, kind, done: false, media };
      state.registry.set(el, record); state.tracked.add(el);
      if (!allowKind(kind, own) || state.config?.receive?.autoTranslate === false) { record.done = true; record.skipped = true; return; }
      state.io.observe(el);
      return;
    }
    record = { el, anchor: current.anchor(el), source: text, signature, own, kind, done: false };
    state.registry.set(el, record); state.tracked.add(el);
    if (!needsTranslation(text) || !allowKind(kind, own)) { record.done = true; record.skipped = true; return; }
    state.io.observe(el);
  });
  for (const el of state.tracked) if (!el.isConnected) { state.tracked.delete(el); state.io?.unobserve(el); }
}
function scheduleScan(delay = 220) { if (!state.scanTimer) state.scanTimer = setTimeout(scan, delay); }
function resetAll() {
  closeConfirm('翻译设置已变化');
  if (state.mediaDraft) cancelMediaDraft(state.mediaDraft, '翻译设置已变化');
  for (const el of state.tracked) { const record = state.registry.get(el); record?.node?.remove(); state.registry.delete(el); state.io?.unobserve(el); }
  state.tracked.clear(); state.queue = [];
  state.chatKey = null;
  scheduleScan(60);
}

/* ---------------------------- 发送草稿浮动卡片 ---------------------------- */
const UI_CSS = `
:host{all:initial}
[hidden]{display:none!important}
.wrap{position:fixed;z-index:2147483646;pointer-events:none;font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif}
.card{pointer-events:auto;width:min(560px,calc(100vw - 24px));box-sizing:border-box;background:rgba(9,22,42,.98);color:#e8f4ff;border:1px solid rgba(64,170,255,.62);border-radius:12px;box-shadow:0 14px 42px rgba(0,0,0,.48),0 0 0 1px rgba(64,170,255,.12) inset;padding:12px 14px 13px;font-size:13px;line-height:1.5}
.head{display:flex;align-items:center;gap:8px;margin:-2px 0 9px;cursor:move;user-select:none}
.title{font-weight:700;color:#7cc7ff;font-size:14px}
.hint{color:#8fa7c2;font-size:12px;flex:1;min-width:0}
.close{all:unset;cursor:pointer;color:#8fa7c2;font-size:18px;line-height:1;padding:0 2px}
.close:hover{color:#fff}
.row{display:flex;gap:9px;align-items:flex-start;margin-top:8px}
.label{flex:none;color:#8fa7c2;font-size:12px;min-width:65px;padding-top:5px}
.value{flex:1;min-width:0;white-space:pre-wrap;word-break:break-word;font-size:14px;color:#f3f9ff;max-height:120px;overflow:auto}
.editor{display:block;box-sizing:border-box;width:100%;min-height:66px;max-height:180px;resize:vertical;padding:8px 9px;border:1px solid rgba(96,177,255,.45);border-radius:7px;background:rgba(5,14,29,.88);color:#f3f9ff;font:14px/1.5 "Segoe UI","Microsoft YaHei",sans-serif;outline:none}
.editor:focus{border-color:#69c5ff;box-shadow:0 0 0 2px rgba(64,170,255,.14)}
.value.loading{color:#8fa7c2;font-style:italic}
.value.error{color:#ff8a8f}
.actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
.actions button{border:1px solid rgba(111,186,255,.42);border-radius:6px;padding:5px 13px;background:rgba(35,84,130,.3);color:#dff3ff;font:12px "Segoe UI","Microsoft YaHei",sans-serif;cursor:pointer}
.actions button:hover:not(:disabled){background:rgba(48,124,190,.52);border-color:#69c5ff}
.actions button:disabled{opacity:.42;cursor:not-allowed}
.actions .secondary{background:transparent;color:#a9c0d6}
.actions .retry{margin-inline-end:auto}
.toast{position:fixed;z-index:2147483647;left:50%;bottom:96px;transform:translateX(-50%);background:rgba(9,22,42,.96);color:#e8f4ff;border:1px solid rgba(64,170,255,.5);border-radius:8px;padding:8px 14px;font:13px "Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.3);pointer-events:none}
.toast.warn{border-color:rgba(255,120,120,.6)}
`;
function ui() {
  if (state.ui && state.ui.host.isConnected) return state.ui;
  const host = document.createElement('div');
  host.setAttribute('data-ct-ignore', '1'); host.id = 'cloudtranslate-ui';
  const shadow = host.attachShadow({ mode: 'open' });
  try { const sheet = new CSSStyleSheet(); sheet.replaceSync(UI_CSS); shadow.adoptedStyleSheets = [sheet]; }
  catch { const style = document.createElement('style'); style.textContent = UI_CSS; shadow.appendChild(style); }
  const wrap = document.createElement('div'); wrap.className = 'wrap'; wrap.hidden = true;
  wrap.innerHTML = '<div class="card"><div class="head"><span class="title">发送翻译</span><span class="hint">Enter 确认发送 · Esc 取消</span><button class="close" data-role="cancel" type="button" title="取消（Esc）">×</button></div><div class="row"><span class="label">原文</span><span class="value original"></span></div><div class="row"><span class="label">待发送译文</span><textarea class="editor" data-role="editor" spellcheck="false"></textarea></div><div class="row"><span class="label">回翻</span><span class="value back"></span></div><div class="actions"><button class="retry secondary" data-role="retry-back" type="button">重新回翻</button><button class="secondary" data-role="cancel" type="button">取消</button><button class="primary" data-role="send" type="button">发送</button></div></div>';
  shadow.appendChild(wrap); (document.body || document.documentElement).appendChild(host);
  const editor = wrap.querySelector('[data-role="editor"]');
  const cancel = () => closeConfirm('用户取消');
  wrap.querySelectorAll('[data-role="cancel"]').forEach((button) => { button.addEventListener('mousedown', (event) => event.preventDefault()); button.addEventListener('click', cancel); });
  wrap.querySelector('[data-role="send"]').addEventListener('mousedown', (event) => event.preventDefault());
  wrap.querySelector('[data-role="send"]').addEventListener('click', () => confirmSend());
  wrap.querySelector('[data-role="retry-back"]').addEventListener('click', () => { if (state.confirm) startBackTranslation(state.confirm, state.confirm.translated, true); });
  editor.addEventListener('input', () => {
    const draft = state.confirm; if (!draft || draft.hidden || draft.sending || draft.waiting) return;
    const value = String(editor.value || '');
    if (value === draft.translated) return;
    draft.translated = value; draft.edited = true; draft.back = ''; draft.backDone = false; draft.backLoading = true; draft.backError = '';
    draft.sendTokenNeeded = draft.sendTokenNeeded || openTokens(draft, 'send').length > 0 || draft.sendTokenEver;
    cancelOpenTokens(draft, 'send'); cancelOpenTokens(draft, 'send-back');
    clearTimeout(draft.editTimer);
    renderConfirm();
    draft.editTimer = setTimeout(() => { if (state.confirm === draft && !draft.closed) startBackTranslation(draft, draft.translated, false); }, 180);
  });
  editor.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); closeConfirm('用户取消'); }
    else if (event.key === 'Enter' && !event.shiftKey && !event.repeat) { event.preventDefault(); confirmSend(); }
  });
  const head = wrap.querySelector('.head');
  head.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    const rect = wrap.getBoundingClientRect(); state.ui.drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
    const move = (moveEvent) => {
      if (!state.ui?.drag) return;
      const width = rect.width || 460;
      state.ui.pos = { left: clamp(moveEvent.clientX - state.ui.drag.dx, 8, window.innerWidth - width - 8), top: clamp(moveEvent.clientY - state.ui.drag.dy, 8, window.innerHeight - 70) };
      positionConfirm();
    };
    const up = () => { state.ui.drag = null; window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true); };
    window.addEventListener('pointermove', move, true); window.addEventListener('pointerup', up, true);
  });
  state.ui = { host, shadow, wrap, original: wrap.querySelector('.original'), originalRow: wrap.querySelector('.original')?.closest('.row'), editor, back: wrap.querySelector('.back'), backRow: wrap.querySelector('.back')?.closest('.row'), hint: wrap.querySelector('.hint'), send: wrap.querySelector('[data-role="send"]'), retry: wrap.querySelector('[data-role="retry-back"]'), toastTimer: null, pos: null, drag: null };
  return state.ui;
}
function positionConfirm() {
  const view = ui(); if (!state.confirm || state.confirm.hidden) return;
  const width = Math.min(560, Math.max(300, window.innerWidth - 24));
  view.wrap.style.width = `${width}px`;
  const rect = view.wrap.getBoundingClientRect();
  const pos = view.pos || { left: (window.innerWidth - width) / 2, top: Math.max(32, (window.innerHeight - rect.height) * 0.38) };
  view.pos = { left: clamp(pos.left, 8, window.innerWidth - width - 8), top: clamp(pos.top, 8, window.innerHeight - Math.min(rect.height, window.innerHeight - 16) - 8) };
  view.wrap.style.left = `${view.pos.left}px`; view.wrap.style.top = `${view.pos.top}px`; view.wrap.style.transform = 'none';
}
function renderConfirm() {
  const view = ui(); const draft = state.confirm;
  if (!draft || draft.hidden) { view.wrap.hidden = true; return; }
  view.wrap.hidden = false;
  const style = boxStyle();
  if (view.originalRow) view.originalRow.hidden = style !== 'detail';
  if (view.backRow) view.backRow.hidden = style === 'compact';
  view.original.textContent = draft.original || '';
  if (view.editor.value !== (draft.translated || '')) view.editor.value = draft.translated || '';
  view.editor.disabled = draft.sending || draft.waiting;
  view.back.className = `value back${draft.backLoading ? ' loading' : ''}${draft.backError ? ' error' : ''}`;
  view.back.textContent = draft.backLoading ? '正在回翻校对…' : draft.backError ? `回翻失败：${draft.backError}` : (draft.back || '');
  view.hint.textContent = draft.sending ? '正在发送译文…' : draft.waiting && draft.lateObserving ? '未确认消息已发出，系统继续观察中，请勿重复发送…' : draft.waiting ? '正在等待聊天确认出站消息…' : draft.error || (draft.backError ? '回翻失败，可直接发送 · Enter 确认发送' : 'Enter 确认发送 · Esc 取消');
  const backOk = style === 'compact' ? true : !backBlockedFor(draft);
  const ready = Boolean(draft.translated && backOk && !draft.rearming && !draft.sending && !draft.waiting);
  view.send.disabled = !ready;
  view.send.textContent = draft.error && /未确认|未观察到|发送失败|结算/.test(draft.error) && !draft.waiting ? '重试发送' : '发送';
  view.retry.disabled = draft.sending || draft.waiting || draft.backLoading;
  positionConfirm();
}
function closeConfirm(reason = '用户取消') {
  const draft = state.confirm;
  if (!draft) return;
  if (draft.media) {
    cancelMediaDraft(draft, reason);
    return;
  }
  state.confirm = null;
  draft.closed = true; draft.cancelled = true;
  clearTimeout(draft.editTimer); clearTimeout(draft.waitTimer); clearTimeout(draft.pollTimer);
  if (draft.mediaWatch) { clearInterval(draft.mediaWatch); draft.mediaWatch = null; }
  cancelOpenTokens(draft);
  renderConfirm();
  focusComposerSoon();
  if (reason && reason !== '用户取消') toast(reason, true);
}
function completeConfirm(draft) {
  if (state.confirm !== draft) return;
  clearTimeout(draft.editTimer); clearTimeout(draft.waitTimer); clearTimeout(draft.pollTimer);
  state.confirm = null; draft.completed = true;
  if (draft.mediaWatch) { clearInterval(draft.mediaWatch); draft.mediaWatch = null; }
  if (state.mediaDraft === draft) state.mediaDraft = null;
  renderConfirm();
  focusComposerSoon();
}
function toast(message, warn = false) {
  const view = ui();
  let node = view.shadow.querySelector('.toast');
  if (!node) { node = document.createElement('div'); node.className = 'toast'; view.shadow.appendChild(node); }
  node.textContent = message; node.classList.toggle('warn', warn); node.hidden = false;
  clearTimeout(view.toastTimer); view.toastTimer = setTimeout(() => { node.hidden = true; }, 2600);
}

/* ---------------------------- 草稿发送、出站观察和额度结算 ---------------------------- */
function newDraft(original, translated, hidden = false) {
  return { draftId: draftId(), original, translated, back: '', backDone: false, backLoading: false, backError: '', error: '', hidden, chatKey: adapter()?.chatKey?.() || '', baseline: new Set(), baselineIds: new Set(), baselineCount: 0, waitStart: 0, lateUntil: 0, timedOut: false, lateObserving: false, observed: false, tokens: new Map(), sendTokenEver: false, sendTokenNeeded: false, backTokenNeeded: false, edited: false, sending: false, waiting: false, dispatching: false, closed: false, cancelled: false, completed: false, rearming: false, editTimer: null, waitTimer: null, pollTimer: null, backGeneration: 0 };
}
/* 用 textOf 读取而不是 innerText：表情符号在 WhatsApp / Telegram 里是带 alt 的图片节点。 */
function composerText(composer) {
  if (!composer) return '';
  if (/^(TEXTAREA|INPUT)$/.test(composer.tagName || '')) return String(composer.value || '');
  return textOf(composer);
}
function setComposerText(composer, text) {
  if (!composer) return false;
  const target = String(text ?? '');
  // 已经是目标内容时不要再次触发受控编辑器的写回，避免重复拼接或重复计费。
  if (sameComposerText(composerText(composer), target)) return true;
  if (/^(TEXTAREA|INPUT)$/.test(composer.tagName || '')) {
    try {
      const prototype = composer.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (!setter) return false;
      setter.call(composer, target);
      const event = typeof InputEvent === 'function'
        ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: target })
        : new Event('input', { bubbles: true });
      composer.dispatchEvent(event);
    } catch { return false; }
    return sameComposerText(composerText(composer), target);
  }

  const before = composerText(composer);
  let commandResult = false;
  try {
    composer.focus();
    const selection = window.getSelection();
    const range = document.createRange(); range.selectNodeContents(composer);
    selection.removeAllRanges(); selection.addRange(range);
    // 受控 contenteditable / Lexical 只允许一次真实替换；不要再串联 paste 或 textContent 兜底。
    commandResult = document.execCommand('insertText', false, target);
    if (sameComposerText(composerText(composer), target)) {
      const end = document.createRange(); end.selectNodeContents(composer); end.collapse(false);
      selection.removeAllRanges(); selection.addRange(end);
      return true;
    }
  } catch { commandResult = false; }
  // execCommand 可能在无实现的测试/旧内核中返回 false 且完全没有改动；此时只允许一次 DOM range 替换。
  // 如果第一次尝试已经产生了部分改动，立即失败，绝不再追加第二种插入方式。
  if (commandResult || !sameComposerText(composerText(composer), before)) return false;
  try {
    const selection = window.getSelection();
    const range = document.createRange(); range.selectNodeContents(composer); range.deleteContents();
    range.insertNode(document.createTextNode(target));
    const event = typeof InputEvent === 'function'
      ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: target })
      : new Event('input', { bubbles: true });
    composer.dispatchEvent(event);
    const end = document.createRange(); end.selectNodeContents(composer); end.collapse(false);
    selection.removeAllRanges(); selection.addRange(end);
  } catch { return false; }
  return sameComposerText(composerText(composer), target);
}
function rememberSent(original, translated) {
  if (!original || !translated) return;
  state.sentMap.set(normalize(translated), original);
  if (state.sentMap.size > 300) state.sentMap.delete(state.sentMap.keys().next().value);
}
function sendOptions() { const send = state.config?.send || {}; return { noPunctuation: Boolean(send.noPunctuation), stripPeriod: Boolean(send.stripPeriod) }; }
function hasOpenToken(draft, kind) { return openTokens(draft, kind).length > 0; }
async function startBackTranslation(draft, text, force = false) {
  if (!draft || draft.closed || state.confirm !== draft || !text) return;
  if (!needsBack()) { draft.backLoading = false; draft.backDone = true; draft.backError = ''; draft.back = ''; renderConfirm(); return; }
  clearTimeout(draft.editTimer);
  draft.backGeneration = (Number(draft.backGeneration) || 0) + 1;
  const generation = draft.backGeneration;
  await cancelOpenTokens(draft, 'send-back');
  if (state.confirm !== draft || draft.closed || generation !== draft.backGeneration) return;
  draft.translated = String(text); draft.backLoading = true; draft.backStart = Date.now(); draft.backDone = false; draft.backError = ''; draft.back = '';
  renderConfirm();
  const send = state.config?.send || {};
  const result = await requestTranslation({ kind: 'send-back', draftId: draft.draftId, text: draft.translated, source: send.target || 'en-US', target: state.config?.receive?.target || 'zh-CN', force });
  if (state.confirm !== draft || draft.closed || generation !== draft.backGeneration) {
    for (const token of resultTokens(result)) settleTokens(draft.draftId, 'cancel', [token]);
    return;
  }
  registerTokens(draft, result, 'send-back');
  draft.backLoading = false;
  if (result.ok) { draft.back = result.text || ''; draft.backDone = Boolean(draft.back); }
  else { draft.backError = result.error || '回翻服务无响应'; draft.backDone = false; }
  renderConfirm();
}
async function rearmDraft(draft) {
  if (draft.rearming || draft.closed || state.confirm !== draft) return false;
  draft.rearming = true; draft.error = ''; renderConfirm();
  const send = state.config?.send || {};
  if (draft.sendTokenNeeded && !hasOpenToken(draft, 'send')) {
    const sendResult = await requestTranslation({ kind: 'send', draftId: draft.draftId, text: draft.original, source: 'auto', target: send.target || 'en-US', options: sendOptions() });
    if (state.confirm !== draft || draft.closed) { for (const token of resultTokens(sendResult)) settleTokens(draft.draftId, 'cancel', [token]); draft.rearming = false; return false; }
    if (!sendResult.ok) { draft.error = `翻译失败：${sendResult.error || '发送翻译失败'}`; draft.rearming = false; renderConfirm(); return false; }
    registerTokens(draft, sendResult, 'send');
  }
  if (needsBack() && draft.backTokenNeeded && !hasOpenToken(draft, 'send-back')) {
    const backResult = await requestTranslation({ kind: 'send-back', draftId: draft.draftId, text: draft.translated, source: send.target || 'en-US', target: state.config?.receive?.target || 'zh-CN' });
    if (state.confirm !== draft || draft.closed) { for (const token of resultTokens(backResult)) settleTokens(draft.draftId, 'cancel', [token]); draft.rearming = false; return false; }
    registerTokens(draft, backResult, 'send-back');
    if (!backResult.ok) { draft.error = `回翻失败：${backResult.error || '回翻服务无响应'}`; draft.rearming = false; renderConfirm(); return false; }
    draft.back = backResult.text || draft.back; draft.backDone = Boolean(draft.back); draft.backError = '';
  }
  draft.rearming = false; renderConfirm(); return true;
}
function looseText(value) { return normalize(value).replace(/[\s\u200b]+/g, '').replace(/[.,!?;:'"\u2018\u2019\u201c\u201d\u3002\uff0c\uff01\uff1f\uff1b\uff1a]+$/g, '').toLowerCase(); }
function bubbleId(el) { return String(el?.getAttribute?.('data-id') || el?.dataset?.id || el?.getAttribute?.('data-message-id') || el?.getAttribute?.('data-mid') || ''); }

/** 只取“我发出的消息气泡”，不再依赖文字节点层级，页面改版时也能认出来。 */
function ownBubbles() {
  const current = adapter();
  if (!current) return [];
  try {
    if (typeof current.outgoing === 'function') {
      const list = current.outgoing();
      if (list && list.length) return list;
    }
    return current.messages().filter((el) => current.own(el));
  } catch { return []; }
}
function bubbleText(el) {
  const current = adapter();
  let text = '';
  try { text = current?.text ? current.text(el) : ''; } catch { text = ''; }
  if (!text) text = textOf(el) || el?.textContent || '';
  return text;
}
function findNewOwnMessage(draft) {
  const current = adapter();
  if (!current) return { changed: true };
  if (current.chatKey() !== draft.chatKey) return { changed: true };
  const bubbles = ownBubbles();
  const ids = draft.baselineIds || new Set();
  const base = draft.baseline || new Set();
  // 聊天列表会复用节点：消息编号优先，其次比较节点本身。
  const fresh = bubbles.filter((el) => {
    const id = bubbleId(el);
    if (id) return !ids.has(id);
    return !base.has(el);
  });
  const target = looseText(draft.translated);
  const head = target.slice(0, Math.min(48, target.length));
  const matches = (el) => {
    const text = looseText(bubbleText(el));
    if (!text || !target) return false;
    // 媒体预览没有“输入框清空”这一可靠证据，只接受发送后新增且内容完整相等的气泡。
    if (draft.media) return text === target;
    if (text === target || text.includes(target)) return true;
    return head.length >= 6 && text.includes(head);
  };
  const matched = fresh.find(matches);
  if (matched) return { changed: false, sent: true, element: matched, evidence: 'text' };
  const composer = draft.media ? null : current.composer?.();
  const leftover = composer ? composerText(composer) : '';
  const empty = !leftover && !draft.media;
  const grew = bubbles.length > (draft.baselineCount || 0);
  if (grew) {
    const last = bubbles[bubbles.length - 1];
    // 新出现一条我方消息：输入框已清空，或这条消息正是刚才写入的译文，都说明发送成功。
    if (empty || matches(last)) return { changed: false, sent: true, element: last, evidence: 'count' };
  }
  if (empty && Date.now() - (draft.waitStart || 0) >= 900) {
    // 输入框已被页面清空且没有报错：消息确实离开了输入框，即使气泡还没渲染出来也算发出。
    return { changed: false, sent: true, element: bubbles[bubbles.length - 1] || null, evidence: 'composer' };
  }
  return { changed: false, sent: false, element: null, evidence: 'none' };
}
async function waitForOutgoing(draft) {
  if (draft.closed || state.confirm !== draft) return;
  const result = findNewOwnMessage(draft);
  if (result.changed) {
    draft.waiting = false; draft.error = '聊天已切换，草稿未发送';
    await cancelOpenTokens(draft); renderConfirm(); return;
  }
  if (result.sent) {
    draft.waiting = false; draft.lateObserving = false; draft.observed = true; draft.timedOut = false;
    clearSentComposer(draft);
    const settled = await settleTokenList(draft, 'commit');
    if (settled?.ok === false) { draft.error = `消息已发出，但额度结算失败：${settled.error || '请重试'}`; renderConfirm(); return; }
    rememberSent(draft.original, draft.translated);
    completeConfirm(draft);
    return;
  }
  if (!draft.timedOut && Date.now() >= draft.waitDeadline) {
    // 卡片继续锁定发送按钮，避免后台仍观察旧消息时用户重试造成重复发送。
    // 页面渲染慢或网络慢时消息常晚一两秒才出现，出现后卡片会自动关闭。
    draft.timedOut = true; draft.lateObserving = true; draft.waiting = true;
    draft.error = '暂未确认消息状态，系统仍在后台观察…';
    renderConfirm();
    draft.lateUntil = Date.now() + OUTBOUND_LATE_WINDOW;
    draft.pollTimer = setTimeout(() => waitForOutgoing(draft), 800);
    return;
  }
  if (draft.timedOut && Date.now() >= (draft.lateUntil || 0)) {
    // 观察窗口结束仍未看到消息：按未确认处理，不扣字符，之后才允许安全重试。
    draft.waiting = false; draft.lateObserving = false;
    draft.error = '未确认消息已发出，可点击“重试发送”（本次不扣额度）';
    await cancelOpenTokens(draft); renderConfirm(); return;
  }
  draft.pollTimer = setTimeout(() => waitForOutgoing(draft), draft.timedOut ? 800 : 200);
}

/** 消息发出后清掉输入框里残留的译文，避免再次回车重复发送。 */
function clearSentComposer(draft) {
  const current = adapter();
  if (!current || current.chatKey() !== draft.chatKey) return;
  const composer = current.composer();
  if (!composer) return;
  const text = composerText(composer);
  if (!text || looseText(text) !== looseText(draft.translated)) return;
  try {
    composer.focus();
    const selection = window.getSelection(); const range = document.createRange();
    range.selectNodeContents(composer); selection.removeAllRanges(); selection.addRange(range);
    document.execCommand('delete');
  } catch { /* 清理失败时不影响已发送的消息 */ }
}
/** 媒体文案发送：点媒体预览层自己的发送按钮，再确认聊天里真的出现了这条消息。 */
/* GIF 选项常常只响应真实指针事件：页面里 .click() 可能完全没反应。
 * 这时请主进程在该坐标发一次真实鼠标点击。 */
async function realClickNode(node) {
  if (!node || typeof node.getBoundingClientRect !== 'function') return false;
  const rect = node.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) return false;
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
  try {
    const result = await ipcRenderer.invoke('ct-translate:dispatch', { phase: 'click', x, y });
    return result?.ok !== false;
  } catch { return false; }
}

async function dispatchMediaDraft(draft, current) {
  const media = mediaForDraft(draft);
  if (!media?.box) { cancelMediaDraft(draft, '媒体预览已关闭，未发送'); return false; }
  if (!sameComposerText(composerText(media.box), draft.original)) {
    cancelMediaDraft(draft, '媒体文案已修改，未发送', { focus: false });
    return false;
  }
  const backBlocked = backBlockedFor(draft);
  if (!draft.translated || backBlocked || draft.rearming) { toast('翻译或回翻尚未完成，暂不能发送', true); return false; }
  const prepared = await rearmDraft(draft);
  if (!prepared && (draft.sendTokenNeeded || draft.backTokenNeeded)) { toast(draft.error || '发送前校验未通过，请稍候重试', true); return false; }
  if (draft.closed || state.confirm !== draft) return false;
  draft.baseline = new Set(current.messages());
  draft.baselineIds = new Set(current.messages().map((el) => bubbleId(el)).filter(Boolean));
  draft.baselineCount = ownBubbles().length;
  draft.waitStart = Date.now(); draft.timedOut = false; draft.lateUntil = 0;
  draft.sending = true; draft.error = ''; renderConfirm();
  try {
    if (!sameComposerText(composerText(media.box), draft.translated) && !setComposerText(media.box, draft.translated)) {
      draft.sending = false; draft.error = '译文未能安全写入媒体文案输入框';
      await cancelOpenTokens(draft); renderConfirm(); return false;
    }
    if (!sameComposerText(composerText(media.box), draft.translated)) {
      draft.sending = false; draft.error = '译文校验失败，未发送';
      await cancelOpenTokens(draft); renderConfirm(); return false;
    }
    state.dispatchPass = { until: Date.now() + 2500 };
    const currentMedia = mediaForDraft(draft);
    if (currentMedia?.tile) {
      // GIF 面板选项路径：文案已换成译文，再按用户原来点过的那个 GIF 发送。
      if (!tileUsable(currentMedia.tile)) {
        draft.sending = false; draft.error = 'GIF 面板已关闭，请重新选择（本次未发送）';
        await cancelOpenTokens(draft); renderConfirm(); return false;
      }
      try { currentMedia.tile.click(); } catch { /* 下面用真实鼠标兜底 */ }
      // WhatsApp 的 GIF 选项通常由 pointerdown/pointerup 触发，合成 click 可能被忽略。
      // 半秒后如果选项还在、面板也没关，就改用主进程真实鼠标点击一次。
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!draft.closed && state.confirm === draft) {
        const again = mediaForDraft(draft);
        if (again?.tile && tileUsable(again.tile)) {
          const clicked = await realClickNode(again.tile);
          if (!clicked) {
            draft.sending = false; draft.error = 'GIF 未能发出，本次不扣字符';
            await cancelOpenTokens(draft); renderConfirm(); return false;
          }
        }
      }
    } else if (!currentMedia || !sendMediaNow(currentMedia)) {
      draft.sending = false; draft.error = '找不到媒体发送按钮，请手动点击发送'; await cancelOpenTokens(draft); renderConfirm(); return false;
    }
    draft.sending = false; draft.waiting = true; draft.waitDeadline = Date.now() + OUTBOUND_TIMEOUT;
    renderConfirm(); waitForOutgoing(draft);
    return true;
  } catch (error) {
    draft.sending = false; draft.error = `发送失败：${error?.message || '未知错误'}`;
    await cancelOpenTokens(draft); renderConfirm(); return false;
  }
}

async function dispatchDraft(draft) {
  if (!draft || draft.closed || draft.sending || draft.waiting || draft.dispatching) return false;
  const current = adapter();
  if (!current || current.chatKey() !== draft.chatKey) { draft.error = '聊天已切换，草稿未发送'; renderConfirm(); return false; }
  if (draft.media) {
    draft.dispatching = true;
    const result = await dispatchMediaDraft(draft, current);
    // 进入 waiting 后保持锁定，直到观察到同一条出站消息或用户取消。
    if (!result) draft.dispatching = false;
    return result;
  }
  const backBlocked = backBlockedFor(draft);
  if (!draft.translated || (!draft.hidden && (backBlocked || draft.rearming))) { toast('翻译或回翻尚未完成，暂不能发送', true); return false; }
  const prepared = await rearmDraft(draft);
  if (!prepared && (draft.sendTokenNeeded || draft.backTokenNeeded)) { toast(draft.error || '发送前校验未通过，请稍候重试', true); return false; }
  draft.baseline = new Set(current.messages());
  draft.baselineIds = new Set(current.messages().map((el) => bubbleId(el)).filter(Boolean));
  draft.baselineCount = ownBubbles().length;
  draft.waitStart = Date.now(); draft.timedOut = false; draft.lateUntil = 0;
  draft.sending = true; draft.error = ''; renderConfirm();
  try {
    const composer = current.composer();
    if (!composer) throw new Error('找不到聊天输入框');
    // 第一阶段：选中输入框原文，由主进程以真实输入法提交方式写入译文。
    selectComposerContents(composer);
    let result = await ipcRenderer.invoke('ct-translate:dispatch', { text: draft.translated, phase: 'insert' });
    if (result?.ok !== false) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      if (normalize(composerText(composer)) !== normalize(draft.translated)) setComposerText(composer, draft.translated);
      // 页面自身的状态可能在稍后覆盖输入框，回车前再确认一次，避免把中英混排的内容发出去。
      await new Promise((resolve) => setTimeout(resolve, 160));
      if (normalize(composerText(composer)) !== normalize(draft.translated)) setComposerText(composer, draft.translated);
      if (normalize(composerText(composer)) !== normalize(draft.translated)) result = { ok: false, error: '译文未能写入聊天输入框' };
    }
    // 第二阶段：放行一次主进程发出的真实回车，由聊天页面自己完成发送。
    if (result?.ok !== false) {
      state.dispatchPass = { until: Date.now() + 2500 };
      result = await ipcRenderer.invoke('ct-translate:dispatch', { text: draft.translated, phase: 'enter' });
      if (result?.ok !== false) setTimeout(() => clickSendFallback(draft, composer), 1400);
    }
    if (result?.ok === false) state.dispatchPass = null;
    if (state.confirm !== draft || draft.closed) { if (result?.ok === false) await cancelOpenTokens(draft); return false; }
    if (result?.ok === false) {
      draft.sending = false; draft.error = `发送失败：${result.error || '聊天未接受发送'}`;
      await cancelOpenTokens(draft); renderConfirm(); focusComposerSoon(); return false;
    }
    draft.sending = false; draft.waiting = true; draft.waitDeadline = Date.now() + OUTBOUND_TIMEOUT;
    renderConfirm(); waitForOutgoing(draft);
    return true;
  } catch (error) {
    draft.sending = false; draft.error = `发送失败：${error?.message || '主进程无响应'}`;
    await cancelOpenTokens(draft); renderConfirm(); focusComposerSoon(); return false;
  }
}
function selectComposerContents(composer) {
  try {
    composer.focus();
    const selection = window.getSelection(); const range = document.createRange();
    range.selectNodeContents(composer); selection.removeAllRanges(); selection.addRange(range);
  } catch { /* 选区失败时由主进程写入后再校验 */ }
}
function clickSendFallback(draft, composer) {
  // 少数页面不响应回车：译文仍留在输入框且尚未观察到出站消息时，点击页面自己的发送按钮一次。
  if (!draft || draft.closed || !draft.waiting || draft.observed || draft.fallbackClicked) return;
  if (normalize(composerText(composer)) !== normalize(draft.translated)) return;
  const button = adapter()?.sendButton?.();
  if (!button) return;
  draft.fallbackClicked = true;
  state.dispatchPass = { until: Date.now() + 1500 };
  try { button.click(); } catch { /* 由出站观察超时兜底 */ }
}
async function confirmSend() {
  const draft = state.confirm;
  if (!draft || draft.hidden) return;
  const view = ui();
  const value = String(view.editor.value || '');
  if (!sameComposerText(value, draft.translated)) {
    draft.translated = value;
    draft.edited = true;
    draft.back = '';
    draft.backDone = false;
    draft.backError = '';
    if (!value.trim()) { draft.backLoading = false; draft.error = '译文不能为空，未发送'; renderConfirm(); return; }
    draft.backLoading = true; renderConfirm(); startBackTranslation(draft, value, false); return;
  }
  const backBlocked = backBlockedFor(draft);
  if (!draft.translated || backBlocked || draft.rearming || draft.sending || draft.waiting) { toast('翻译或回翻尚未完成，暂不能发送', true); return; }
  await dispatchDraft(draft);
}
function openConfirm(draft) {
  state.confirm = draft; renderConfirm();
  // 不抢焦点、不全选译文：焦点留在聊天输入框，直接再按回车即可发送。
  positionConfirm();
}

/** 翻译框样式：compact-back（译文+回翻）、compact（仅译文）、detail（原文+译文+回翻）。 */
function boxStyle() {
  const value = String(state.config?.send?.boxStyle || '');
  return ['compact-back', 'compact', 'detail'].includes(value) ? value : 'compact-back';
}
function needsBack() { return boxStyle() !== 'compact';
}
/* 回翻只是校对辅助：失败或超时都不能把用户卡在“永远发不出去”的状态。
 * 只有“正在回翻且未超过 4 秒”时才短暂阻止发送。 */
function backBlockedFor(draft) {
  if (!needsBack()) return false;
  if (draft.backError) return false;
  if (draft.backDone) return false;
  if (draft.backLoading && Date.now() - (draft.backStart || 0) < 4000) return true;
  return false;
}
function focusComposerSoon() {
  setTimeout(() => {
    if (!state.config?.enabled || state.confirm) return;
    // 只有页面本身没有焦点时才补焦点。用户正在任何输入框里打字时绝不抢，
    // 否则光标会突然消失，表现为“点输入框打不了字”。
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    const composer = adapter()?.composer?.();
    try { composer?.focus?.(); } catch { /* 页面可能已切换 */ }
  }, 30);
}
async function handleEnter(event, composer) {
  const send = state.config?.send || {};
  const text = composerText(composer);
  const block = () => { event.preventDefault(); event.stopImmediatePropagation(); };
  if (state.confirm && !state.confirm.hidden && state.confirm.chatKey === adapter()?.chatKey?.()) {
    block();
    if (!sameComposerText(text, state.confirm.original) && !state.confirm.sending && !state.confirm.waiting) { closeConfirm('输入框原文已修改'); return; }
    await confirmSend(); return;
  }
  if (!text) { if (state.confirm) closeConfirm(); return; }
  if (state.busy) { block(); return; }
  const hasChinese = isChinese(text);
  if (hasChinese && send.enterTranslate) {
    block(); state.busy = true;
    const original = text; const draft = newDraft(original, '', false); draft.chatKey = adapter()?.chatKey?.() || '';
    try {
      const result = await requestTranslation({ kind: 'send', draftId: draft.draftId, text: original, source: 'auto', target: send.target || 'en-US', options: sendOptions() });
      if (!result.ok) { toast(`翻译失败：${result.error}`, true); return; }
      draft.translated = String(result.text || '').trim(); registerTokens(draft, result, 'send'); draft.sendTokenEver = resultTokens(result).length > 0; draft.sendTokenNeeded = draft.sendTokenEver;
      if (!draft.translated) { await cancelOpenTokens(draft); toast('翻译结果为空，未发送', true); return; }
      if (send.confirm) { openConfirm(draft); if (needsBack()) await startBackTranslation(draft, draft.translated, false); else { draft.backDone = true; renderConfirm(); } }
      else { draft.hidden = true; draft.backDone = true; state.confirm = draft; await dispatchDraft(draft); }
    } finally { state.busy = false; }
    return;
  }
  if (hasChinese && send.blockChinese) { block(); toast('已开启“禁止中文发送”：请先翻译或改为外语后再发送', true); return; }
  if (send.confirm && send.enterTranslate !== false) {
    block(); const draft = newDraft(text, text, false); openConfirm(draft); if (needsBack()) await startBackTranslation(draft, text, false); else { draft.backDone = true; renderConfirm(); }
  }
}

/* ---------------------------- 媒体（GIF / 图片 / 视频）文案翻译 ---------------------------- */
function rectVisible(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 40 && rect.height > 10 && rect.bottom > 0 && rect.top < window.innerHeight;
}

const MEDIA_SCOPE_SELECTORS = [
  '[role="dialog"]',
  '[data-animate-modal-body="true"]',
  '[data-testid*="media-editor" i]',
  '[data-testid*="media-preview" i]',
  '[data-testid*="composer-preview" i]',
  '[class*="media-editor" i]',
  '[class*="media-preview" i]',
  '[class*="attachment" i]',
  '[class*="composer-preview" i]',
  '#main footer',
  '.popup',
  '[class*="media-viewer" i]'
];

const CAPTION_BOX_SELECTORS = [
  '[contenteditable="true"][aria-label*="caption" i]',
  '[contenteditable="true"][aria-label*="说明"]',
  '[contenteditable="true"][aria-label*="描述"]',
  '[contenteditable="true"][aria-label*="添加说明"]',
  '[contenteditable="true"][aria-label*="添加图注"]',
  '[contenteditable="true"][aria-label*="添加文字"]',
  '[contenteditable="true"][data-testid*="caption" i]',
  'textarea[placeholder*="caption" i]',
  'textarea[placeholder*="说明"]',
  'textarea[placeholder*="添加说明"]',
  'textarea[placeholder*="添加图注"]',
  'textarea[placeholder*="添加文字"]'
];

const MEDIA_SEND_SELECTORS = [
  'button[aria-label*="send" i]',
  '[role="button"][aria-label*="send" i]',
  'button[aria-label*="发送"]',
  '[role="button"][aria-label*="发送"]',
  '[data-testid*="send" i]',
  '[data-icon*="send" i]',
  'button[type="submit"]'
].join(',');

function mediaSendButton(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return null;
  const buttons = Array.from(root.querySelectorAll(MEDIA_SEND_SELECTORS))
    .filter((button) => rectVisible(button) && !button.disabled && !button.closest('.ct-tr'));
  if (!buttons.length) return null;
  return buttons[buttons.length - 1];
}

const MEDIA_CONTEXT_RE = /media|preview|attachment|composer-preview|gif|sticker|image|photo|picture|video|图片|图像|动图|视频|附件|预览|媒体|图注|说明/i;
const CAPTION_HINT_RE = /caption|说明|描述|添加说明|添加图注|添加文字|图注/i;

function elementDescriptor(element) {
  if (!element || element.nodeType !== 1) return '';
  return [element.id, element.className, element.getAttribute('data-testid'), element.getAttribute('aria-label'), element.getAttribute('placeholder')]
    .filter(Boolean).join(' ');
}

function isCaptionBox(box) { return CAPTION_HINT_RE.test(elementDescriptor(box)); }

function mediaScopePriority(scope) {
  if (!scope?.matches) return 0;
  let score = 0;
  // 具体预览/dialog 优先于整片 footer；footer 可能同时包含普通聊天输入和发送按钮。
  if (scope.matches('[role="dialog"]')) score += 40;
  if (scope.matches('[data-testid*="media-editor" i], [data-testid*="media-preview" i], [data-testid*="composer-preview" i], [class*="media-editor" i], [class*="media-preview" i], [class*="attachment" i], [class*="composer-preview" i], [class*="media-viewer" i]')) score += 100;
  if (scope.matches('#main footer')) score -= 100;
  if (scope.matches('.popup')) score -= 10;
  return score;
}

/** 只把带有媒体/附件证据的容器当作预览；普通搜索框或聊天输入框不能凭“可编辑”单独命中。 */
function insideMessageNode(node) {
  return Boolean(node?.closest?.('.message-out, .message-in, .Message, [data-pre-plain-text], [data-message-id], [data-id^="true_"], [data-id^="false_"]'));
}

function hasMediaContext(root, box) {
  if (!root) return false;
  // 只看预览容器自身和输入框所在的一层；扫描上层会把聊天记录里的图片当成“待发送预览”。
  const nodes = Array.from(new Set([root, box?.parentElement, root.closest?.('#main footer')].filter(Boolean)));
  for (const node of nodes) {
    if (MEDIA_CONTEXT_RE.test(elementDescriptor(node))) return true;
    for (const media of Array.from(node.querySelectorAll?.('video,canvas,img,[data-testid*="media" i],[data-testid*="preview" i],[class*="media" i],[class*="preview" i],[class*="attachment" i]') || [])) {
      if (media.closest?.('[contenteditable="true"]')) continue;
      if (insideMessageNode(media)) continue;
      // 已关闭但还留在 DOM 里的预览不能继续当作“待发送媒体”。
      if (typeof media.getClientRects === 'function' && media.getClientRects().length === 0) continue;
      if (media.tagName !== 'IMG' || !/emoji/i.test(elementDescriptor(media))) return true;
    }
  }
  return false;
}

function siblingOffset(anchor, node) {
  if (!anchor?.parentElement || node?.parentElement !== anchor.parentElement) return null;
  const children = Array.from(anchor.parentElement.children);
  const left = children.indexOf(anchor); const right = children.indexOf(node);
  return left < 0 || right < 0 ? null : right - left;
}

function mediaSendButtonNear(scope, box) {
  const roots = [];
  const seenRoots = new Set();
  let node = scope;
  for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
    if (!seenRoots.has(node)) { seenRoots.add(node); roots.push(node); }
  }
  if (box?.parentElement && !seenRoots.has(box.parentElement)) roots.unshift(box.parentElement);
  const buttons = [];
  const seenButtons = new Set();
  for (const root of roots) {
    for (const button of Array.from(root.querySelectorAll?.(MEDIA_SEND_SELECTORS) || [])) {
      if (seenButtons.has(button) || button.disabled || !rectVisible(button) || button.closest('.ct-tr')) continue;
      seenButtons.add(button); buttons.push(button);
    }
  }
  if (!buttons.length) return null;
  const chatButton = adapter()?.sendButton?.();
  const score = (button) => {
    let value = 0;
    if (scope?.contains(button)) value += 120;
    if (box?.parentElement === button.parentElement) value += 160;
    if (scope?.parentElement === button.parentElement) value += 100;
    if (MEDIA_CONTEXT_RE.test(elementDescriptor(button))) value += 30;
    const offset = siblingOffset(scope, button);
    if (offset !== null && offset > 0) value += Math.max(0, 80 - offset * 25);
    const immediatelyAfterPreview = offset === 1;
    if (button === chatButton && buttons.length > 1 && !immediatelyAfterPreview && !scope.contains(button)) value -= 100;
    return value;
  };
  return buttons.sort((left, right) => score(right) - score(left))[0];
}

/**
 * 发送 GIF / 图片时，WhatsApp、Telegram 等会弹出媒体预览层，文案输入框是另一个编辑框。
 * 原来的实现只认聊天输入框，导致文案没翻译就跟着 GIF 一起发出去了。
 */
function mediaComposer() {
  const chat = adapter()?.composer?.() || null;
  const isChatBox = (box) => box === chat || Boolean(chat?.contains(box));
  const scopes = Array.from(document.querySelectorAll(MEDIA_SCOPE_SELECTORS.join(',')))
    .sort((left, right) => mediaScopePriority(right) - mediaScopePriority(left));
  for (const scope of scopes) {
    if (!scope || scope.closest('.ct-tr, #cloudtranslate-ui')) continue;
    if (!rectVisible(scope)) continue;
    const allBoxes = Array.from(scope.querySelectorAll('[contenteditable="true"], textarea:not([disabled])'))
      .filter((box) => rectVisible(box) && !box.closest('.ct-tr'));
    if (!allBoxes.length || !hasMediaContext(scope, allBoxes[allBoxes.length - 1])) continue;
    const hinted = allBoxes.filter((box) => isCaptionBox(box));
    // 有文字的输入框才是真正会被发出去的图注；WhatsApp 的 GIF 图注就是普通聊天框本身。
    const withText = allBoxes.filter((box) => Boolean(composerText(box).trim()));
    const boxes = hinted.length ? hinted : (withText.length ? withText : allBoxes);
    const box = boxes[boxes.length - 1];
    return { scope, box, send: mediaSendButtonNear(scope, box) };
  }
  for (const selector of CAPTION_BOX_SELECTORS) {
    const box = document.querySelector(selector);
    if (!box || !rectVisible(box)) continue;
    const scope = box.closest('[role="dialog"], [data-testid*="media" i], [data-testid*="preview" i], [class*="media" i], [class*="attachment" i], #main footer') || box.parentElement || box;
    if (isChatBox(box) && !isCaptionBox(box)) continue;
    if (!hasMediaContext(scope, box)) continue;
    return { scope, box, send: mediaSendButtonNear(scope, box) };
  }
  return null;
}

function mediaDraftMatches(draft, box) {
  if (!draft || draft.closed || !draft.media || !box) return false;
  const media = mediaForDraft(draft);
  return Boolean(media?.box === box && sameComposerText(composerText(box), draft.original));
}

/** 任意发送样式控件：WhatsApp 的媒体预览按钮并不总是和聊天按钮同一个节点。 */
function sendLikeNode(target) {
  if (!target?.closest) return null;
  const node = target.closest('button, [role="button"], [data-icon*="send" i], [data-testid*="send" i], [aria-label*="send" i], [aria-label*="发送"], [title*="send" i]');
  if (!node) return null;
  if (node.closest('.ct-tr, #cloudtranslate-ui, .ct-signal-chip')) return null;
  const label = [node.getAttribute?.('aria-label'), node.getAttribute?.('data-testid'), node.getAttribute?.('data-icon'), node.getAttribute?.('title'), node.className, node.textContent]
    .filter((value) => typeof value === 'string').join(' ');
  return /send|发送|submit/i.test(label) ? node : null;
}

/** GIF / 贴纸面板里的单个选项：真实 WhatsApp 会在选择后立刻把 GIF 和现有文案一起发出。 */
function pickerTileFrom(target) {
  if (!target?.closest) return null;
  if (target.closest('[contenteditable="true"], textarea, input')) return null;
  const panel = target.closest('[role="dialog"], [data-testid*="gif" i], [data-testid*="sticker" i], [class*="gif" i], [class*="sticker" i], [aria-label*="GIF" i], [aria-label*="贴纸"], [aria-label*="动图"]');
  if (!panel) return null;
  const composer = adapter()?.composer?.();
  if (composer && panel.contains(composer)) return null;
  const media = target.closest('img, video, canvas') || target.querySelector?.('img, video, canvas');
  if (!media) return null;
  const hint = `${elementDescriptor(panel)} ${elementDescriptor(media)} ${media.getAttribute?.('src') || ''} ${media.getAttribute?.('alt') || ''}`;
  if (!/gif|sticker|动图|贴纸/i.test(hint)) return null;
  return { panel, tile: target.closest('button, [role="button"], li, [data-testid]') || target };
}

/** 返回真正会随媒体发出的中文图注：媒体框优先，其次是普通聊天框（WhatsApp 内联图注）。 */
function captionNeedingTranslation(media) {
  const chat = adapter()?.composer?.() || null;
  const boxes = [];
  for (const box of [media?.box, chat]) {
    if (!box || boxes.includes(box)) continue;
    boxes.push(box);
  }
  for (const box of boxes) {
    const value = composerText(box);
    if (value && value.trim() && isChinese(value)) return { box, text: value };
  }
  return null;
}

function sendMediaNow(media) {
  const button = media?.send || mediaSendButton(media?.scope);
  if (!button) return false;
  state.dispatchPass = { until: Date.now() + 2000 };
  try { button.click(); return true; } catch { state.dispatchPass = null; return false; }
}

async function translateMediaCaption(media, { autoSend = false } = {}) {
  if (!media?.box) return false;
  if (state.mediaDraft && !state.mediaDraft.closed) {
    if (mediaDraftMatches(state.mediaDraft, media.box)) {
      if (state.confirm !== state.mediaDraft && state.mediaDraft.translated) openConfirm(state.mediaDraft);
      return true;
    }
    if (state.confirm === state.mediaDraft || state.mediaDraft.mediaBox === media.box) cancelMediaDraft(state.mediaDraft, '媒体文案已修改，未发送');
  }
  if (state.mediaBusy) return false;
  const send = state.config?.send || {};
  const text = composerText(media.box);
  if (!text) return false;
  state.mediaBusy = true;
  const draft = newDraft(text, '', false);
  draft.media = true;
  draft.mediaDraft = true;
  draft.mediaBox = media.box;
  draft.mediaScope = media.scope;
  draft.mediaTile = media.tile || null;
  draft.mediaRequest = ++state.mediaGeneration;
  draft.baseline = new Set(adapter()?.messages?.() || []);
  state.mediaDraft = draft;
  // 面板隐藏不会触发 DOM 变更通知，只能用轻量轮询确认选项是否还在。
  // 关键：取消时禁止抢焦点（focus:false），否则用户正在打字时光标会突然消失。
  if (draft.mediaTile) {
    draft.mediaWatch = setInterval(() => {
      if (draft.closed) { clearInterval(draft.mediaWatch); draft.mediaWatch = null; return; }
      if (!tileUsable(draft.mediaTile)) cancelMediaDraft(draft, 'GIF 面板已关闭，未发送', { focus: false });
    }, 300);
  }
  try {
    const result = await requestTranslation({
      kind: 'send', draftId: draft.draftId, text, source: 'auto',
      target: send.target || 'en-US', options: sendOptions()
    });
    // 请求返回前预览可能已关闭、编辑器可能已被页面重挂载；此时只取消暂存令牌，绝不写回或出站。
    if (state.mediaDraft !== draft || draft.closed || draft.mediaRequest !== state.mediaGeneration || !mediaForDraft(draft)) {
      for (const token of resultTokens(result)) settleTokens(draft.draftId, 'cancel', [token]);
      if (state.mediaDraft === draft) cancelMediaDraft(draft, '媒体预览已关闭，未发送');
      return false;
    }
    if (!result?.ok || !String(result.text || '').trim()) {
      state.mediaDraft = null; draft.closed = true;
      toast(`GIF/图片文案翻译失败：${result?.error || '翻译服务无响应'}`, true);
      return false;
    }
    draft.translated = String(result.text).trim();
    registerTokens(draft, result, 'send');
    // 首次翻译不触碰真实媒体文案；原文保持可见，译文只进入既有确认卡片。
    openConfirm(draft);
    if (needsBack()) await startBackTranslation(draft, draft.translated, false);
    else { draft.backDone = true; renderConfirm(); }
    return true;
  } catch (error) {
    toast(`GIF/图片文案翻译失败：${error?.message || '未知错误'}`, true);
    return false;
  } finally {
    state.mediaBusy = false;
  }
}

/**
 * 统一的图注发送闸门。
 * 只要会随 GIF / 图片发出的文案里还有中文，就绝不放行：先翻译并等待二次确认。
 * 这条规则不受“回车翻译”开关影响，避免关闭开关后中文图注被直接发出。
 */
function guardCaptionSend(event, media) {
  const draft = state.confirm;
  const block = () => { event.preventDefault(); event.stopImmediatePropagation(); };
  if (event.repeat) { block(); return true; }
  if (draft?.media && !draft.hidden) {
    if (draft.sending || draft.waiting) { block(); return true; }
    const matches = media ? mediaDraftMatches(draft, media.box) : false;
    if (!matches) {
      block();
      cancelMediaDraft(draft, '媒体文案已修改，未发送', { focus: false });
      const retry = captionNeedingTranslation(media);
      if (retry) translateMediaCaption({ ...(media || {}), box: retry.box }).catch(() => null);
      return true;
    }
    // 卡片已打开：这一次回车 / 点击就是“二次确认”，由卡片负责发送。
    block();
    if (!draft.sending && !draft.waiting) confirmSend();
    return true;
  }
  const hit = captionNeedingTranslation(media);
  if (!hit) return false;
  block();
  if (state.config?.send?.enterTranslate === false) toast('GIF/图片文案包含中文，已先翻译并等待确认，避免中文随图发出');
  translateMediaCaption({ ...(media || {}), box: hit.box }).catch(() => null);
  return true;
}

function handleMediaKeyDown(event, media) { return guardCaptionSend(event, media); }
function handleMediaClick(event, media) { return guardCaptionSend(event, media); }

function onKeyDown(event) {
  if (!state.config?.enabled) return;
  if (event.key === 'Enter' && state.dispatchPass && Date.now() < state.dispatchPass.until) { state.dispatchPass = null; return; }
  if (event.key === 'Escape' && state.confirm) { closeConfirm('用户取消'); return; }
  const path = event.composedPath?.() || [];
  if (state.ui?.editor && path.includes(state.ui.editor)) return;
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
  const media = mediaComposer();
  if (state.confirm?.media && !media) {
    const stale = state.confirm;
    // GIF 面板选项草稿没有预览层：回车仍然代表“二次确认”。
    if (stale.mediaTile && !stale.hidden && !stale.sending && !stale.waiting) {
      event.preventDefault(); event.stopImmediatePropagation(); confirmSend(); return;
    }
    cancelMediaDraft(stale, '媒体预览已关闭，未发送');
    // 取消后不能直接放行：输入框里可能仍是中文文案，继续交给下面的普通输入框逻辑。
  }
  if (media && (media.box === event.target || media.box.contains?.(event.target))) { handleMediaKeyDown(event, media); return; }
  // 焦点可能停在普通聊天框，而带中文的图注在预览层里：回车同样不能放行。
  if (media && captionNeedingTranslation(media)) { handleMediaKeyDown(event, media); return; }
  const composer = adapter()?.composer();
  if (!composer) return;
  const target = event.target;
  const active = document.activeElement;
  const insideComposer = composer === target || composer.contains(target);
  // 焦点落在页面空白处（切换标签后常见）时也按输入框回车处理，不必先点一下输入框。
  const onBlank = target === document.body || target === document.documentElement || !active || active === document.body || active === document.documentElement;
  if (!insideComposer && !onBlank) return;
  handleEnter(event, composer);
}
/* 有些版本的 WhatsApp 在 pointerdown/mousedown 就发出 GIF，合成 click 阶段再拦已经晚了。
 * 这里在按下阶段先拦一次：有中文图注就翻译并等确认，卡片已开就当作二次确认。 */
function onPointerDown(event) {
  if (!state.config?.enabled) return;
  if (event.button !== undefined && event.button !== 0) return;
  if (state.dispatchPass && Date.now() < state.dispatchPass.until) return;
  const tile = pickerTileFrom(event.target);
  if (!tile) return;
  const draft = state.confirm;
  if (draft?.media && !draft.hidden) {
    if (draft.sending || draft.waiting) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (draft.mediaTile === tile.tile) confirmSend();
    return;
  }
  const hit = captionNeedingTranslation(mediaComposer());
  if (!hit) return;
  event.preventDefault(); event.stopImmediatePropagation();
  // 同一次物理点击后面还会跟一个 click：标记一下，别让这个 click 把刚打开的卡片当成二次确认。
  state.tilePress = { tile: tile.tile, until: Date.now() + 600 };
  if (state.config?.send?.enterTranslate === false) toast('GIF 文案包含中文，已先翻译并等待确认，避免中文随图发出');
  translateMediaCaption({ box: hit.box, scope: hit.box.parentElement || hit.box, send: null, tile: tile.tile }).catch(() => null);
}

function onClick(event) {
  if (!state.config?.enabled) return;
  if (state.dispatchPass && Date.now() < state.dispatchPass.until) { state.dispatchPass = null; return; }
  const tile = pickerTileFrom(event.target);
  const media = mediaComposer();
  if (tile) {
    if (state.tilePress && state.tilePress.tile === tile.tile && Date.now() < state.tilePress.until) {
      // 这次 click 属于刚刚那次按下，卡片是它打开的，不能再当成“确认发送”。
      state.tilePress = null;
      event.preventDefault(); event.stopImmediatePropagation();
      return;
    }
    const draft = state.confirm;
    if (draft?.media && draft.mediaTile && !draft.hidden) {
      if (draft.mediaTile === tile.tile) {
        // 卡片已打开时再次点同一个 GIF：视为二次确认，避免重复建草稿。
        event.preventDefault(); event.stopImmediatePropagation();
        if (!draft.sending && !draft.waiting) confirmSend();
        return;
      }
      // 改选了别的 GIF：先撤掉旧草稿，再按新选项重新翻译。
      cancelMediaDraft(draft, '已改选其他 GIF，未发送', { focus: false });
    }
    const hit = captionNeedingTranslation(media);
    if (hit) {
      // 选择 GIF 会立刻把现有文案一起发出：先拦住，翻译并确认后再按原路径发送。
      event.preventDefault(); event.stopImmediatePropagation();
      if (state.config?.send?.enterTranslate === false) toast('GIF 文案包含中文，已先翻译并等待确认，避免中文随图发出');
      translateMediaCaption({ box: hit.box, scope: hit.box.parentElement || hit.box, send: null, tile: tile.tile }).catch(() => null);
      return;
    }
  }
  if (state.confirm?.media && !media) {
    const stale = state.confirm;
    if (stale.mediaTile && !stale.hidden && !stale.sending && !stale.waiting) {
      event.preventDefault(); event.stopImmediatePropagation(); confirmSend(); return;
    }
    cancelMediaDraft(stale, '媒体预览已关闭，未发送');
  }
  if (media && (media.send === event.target || media.send?.contains?.(event.target))) { handleMediaClick(event, media); return; }
  // 预览层的发送按钮不一定被识别成 media.send：只要是发送样式控件且图注有中文，同样拦截。
  if (media && sendLikeNode(event.target) && captionNeedingTranslation(media)) { handleMediaClick(event, media); return; }
  const current = adapter(); const button = current?.sendButton();
  if (!button || !(button === event.target || button.contains(event.target))) return;
  const composer = current.composer(); const text = composerText(composer); const send = state.config.send || {};
  if (state.confirm && !state.confirm.hidden && state.confirm.chatKey === current.chatKey()) {
    event.preventDefault(); event.stopImmediatePropagation(); confirmSend(); return;
  }
  if (!text) return;
  if (isChinese(text) && (send.enterTranslate || send.blockChinese)) {
    event.preventDefault(); event.stopImmediatePropagation();
    if (send.enterTranslate) handleEnter({ preventDefault() {}, stopImmediatePropagation() {} }, composer);
    else toast('已开启“禁止中文发送”：请先翻译或改为外语后再发送', true);
  }
}
function onInput() {
  const draft = state.confirm;
  if (!draft || draft.hidden || draft.sending || draft.waiting) return;
  if (draft.media) {
    const media = mediaForDraft(draft);
    if (!media || !sameComposerText(composerText(media.box), draft.original)) cancelMediaDraft(draft, '媒体文案已修改，未发送', { focus: false });
    return;
  }
  const composer = adapter()?.composer();
  if (!composer) return;
  const text = composerText(composer);
  if (!text || normalize(text) !== normalize(draft.original)) closeConfirm('输入框原文已修改');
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
      if (target && target.closest?.('.ct-tr, #cloudtranslate-ui, .ct-chat-divider')) continue;
      scheduleScan(); return;
    }
  });
  state.observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('mousedown', onPointerDown, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('input', onInput, true);
  window.addEventListener('resize', () => { positionConfirm(); positionSplitHandle(); });
  // 切换标签或窗口重新激活后，焦点常停在页面空白处，回车会失效；这里把焦点交回聊天输入框。
  window.addEventListener('focus', () => {
    if (!state.config?.enabled || state.confirm) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    try { adapter()?.composer?.()?.focus?.(); } catch { /* 忽略 */ }
  });
  ensureChatSplit();
  scheduleScan(100);
}
ipcRenderer.on('ct:config', (_event, config) => {
  const previous = state.config;
  state.config = config && typeof config === 'object' ? config : null;
  if (!state.config) return;
  if (document.body) { start(); ensureStyles(); applyDisplay(); }
  const languageChanged = previous && (previous.receive?.target !== state.config.receive?.target || previous.receive?.source !== state.config.receive?.source);
  const togglesChanged = previous && ['autoTranslate', 'history', 'ownMessage'].some((key) => previous.receive?.[key] !== state.config.receive?.[key]);
  if (!state.config.enabled) { closeConfirm('翻译已关闭'); removeChatSplit(); for (const el of state.tracked) state.registry.get(el)?.node?.remove(); return; }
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
