'use strict';
/* ============================================================
   云端翻译 · 聊天翻译设置 / 账号布局 / 字符额度 / AI 翻译设置（宿主渲染进程）
   与 renderer.js 共用全局作用域：embeddedTabs、embeddedViews、activeEmbeddedTab、settings 等。
   ============================================================ */

const CT_FALLBACK_LANGUAGES = [
  ['auto', '自动检测'], ['zh-CN', '中文（简体）'], ['zh-TW', '中文（繁体）'], ['en-US', '英语（美式）'], ['en-GB', '英语（英式）'], ['en', '英语（通用）'],
  ['ja', '日语'], ['ko', '韩语'], ['es', '西班牙语'], ['pt', '葡萄牙语'], ['fr', '法语'], ['de', '德语'], ['it', '意大利语'], ['ru', '俄语'], ['ar', '阿拉伯语'],
  ['th', '泰语'], ['vi', '越南语'], ['id', '印尼语'], ['ms', '马来语'], ['tr', '土耳其语'], ['hi', '印地语']
].map(([id, name]) => ({ id, name }));
const CT_FALLBACK_CHANNELS = [{ id: 'ai', name: 'AI 大模型翻译', detail: '默认通道 · 未配置时自动使用智能高速通道' }, { id: 'smart', name: '智能高速通道', detail: 'Google 神经网络翻译 · 主备线路自动切换' }];
const CT_LEGACY_LANGUAGE = { '英语': 'en-US', '日语': 'ja', '韩语': 'ko', '自动检测': 'auto', '中文（简体）': 'zh-CN', '中文（繁体）': 'zh-TW' };
const CT_LEGACY_FONT = { system: '', inter: 'Arial', segoe: 'Segoe UI', 'microsoft-yahei': 'Microsoft YaHei', serif: 'SimSun', mono: 'Consolas' };
const CT_LEGACY_STYLE = { '简洁 · 回翻校对': 'compact-back', '简洁': 'compact', '正式': 'detail' };
const CT_BOOL_KEYS = ['enterTranslate', 'confirm', 'blockChinese', 'noPunctuation', 'stripPeriod', 'autoTranslate', 'history', 'ownMessage', 'showActions', 'divider', 'bold', 'italic'];
const ctState = { info: null, languages: CT_FALLBACK_LANGUAGES, channels: CT_FALLBACK_CHANNELS, channel: 'ai', appFilter: '', quota: null, quotaPages: { records: 1, adjust: 1 }, quotaRefreshTimer: null, quotaWarnAt: 0 };

function ctEscape(value) { return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
function ctNumber(value) { return Number(value || 0).toLocaleString('zh-CN'); }
function ctCompact(value) {
  const number = Number(value || 0);
  if (number >= 1e8) return `${(number / 1e8).toFixed(number >= 1e9 ? 0 : 1).replace(/\.0$/, '')}亿`;
  if (number >= 1e4) return `${(number / 1e4).toFixed(number >= 1e6 ? 0 : 1).replace(/\.0$/, '')}万`;
  return String(number);
}
const CT_TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
function ctTime(timestamp) { return CT_TIME_FORMAT.format(new Date(timestamp)).replace(/\//g, '-'); }

/* ---------------------------- 设置模型与迁移 ---------------------------- */
function migrateTranslation(raw) {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_EMBEDDED_TRANSLATION };
  if (raw.v === 2) return { ...DEFAULT_EMBEDDED_TRANSLATION, ...raw };
  // v1.0.46 及更早版本：设置只保存在本地，从未生效；迁移为本窗口单独设置，保留用户已经调整过的值。
  const color = /^#[0-9a-f]{6}$/i.test(raw.translationColor || '') && raw.translationColor.toLowerCase() !== '#eaf7ff' ? raw.translationColor : '';
  return {
    ...DEFAULT_EMBEDDED_TRANSLATION,
    separate: true,
    enterTranslate: raw.enterChinese !== false,
    confirm: raw.confirm !== false,
    blockChinese: raw.blockChinese !== false,
    autoTranslate: raw.autoTranslate !== false,
    history: raw.history !== false,
    ownMessage: raw.ownMessage !== false,
    sendTarget: CT_LEGACY_LANGUAGE[raw.sendLanguage] && CT_LEGACY_LANGUAGE[raw.sendLanguage] !== 'auto' ? CT_LEGACY_LANGUAGE[raw.sendLanguage] : 'en-US',
    receiveSource: CT_LEGACY_LANGUAGE[raw.receiveLanguage] || 'auto',
    readTarget: CT_LEGACY_LANGUAGE[raw.readLanguage] && CT_LEGACY_LANGUAGE[raw.readLanguage] !== 'auto' ? CT_LEGACY_LANGUAGE[raw.readLanguage] : 'zh-CN',
    boxStyle: CT_LEGACY_STYLE[raw.translationStyle] || 'compact-back',
    fontFamily: CT_LEGACY_FONT[raw.translationFont] ?? '',
    fontSize: Number.parseInt(raw.translationSize, 10) || DEFAULT_EMBEDDED_TRANSLATION.fontSize,
    color,
    bold: Boolean(raw.translationBold)
  };
}
function sharedTranslation() { return { ...DEFAULT_EMBEDDED_TRANSLATION, ...(settings.sharedTranslation || {}), v: 2, separate: false }; }
function effectiveTranslation(tab) {
  const own = migrateTranslation(tab?.translation);
  return own.separate ? own : sharedTranslation();
}
function embeddedTranslationSettings(tab) { return effectiveTranslation(tab); }
function chatTranslationConfig(tab) {
  const c = effectiveTranslation(tab);
  return {
    // Signal 使用原生窗口，但翻译设置仍与 WhatsApp / Telegram 共用同一套配置模型。
    // 原生窗口不走 WebView 注入，具体读写由主进程 UIA 桥接承载。
    enabled: true,
    // 所有非原生应用标签都进入 WebView 通用翻译适配器；WhatsApp / Telegram
    // 仍会按域名选择专用适配器，后续新增 HTTPS 应用无需再改这里。
    appId: tab.appId || (/whatsapp/i.test(tab.url) ? 'whatsapp' : /telegram/i.test(tab.url) ? 'telegram' : 'generic'),
    tabId: tab.id, tabLabel: tab.customName || tab.name, appName: tab.name,
    send: { enterTranslate: c.enterTranslate, confirm: c.confirm, blockChinese: c.blockChinese, noPunctuation: c.noPunctuation, stripPeriod: c.stripPeriod, target: c.sendTarget, boxStyle: c.boxStyle },
    receive: { autoTranslate: c.autoTranslate, history: c.history, ownMessage: c.ownMessage, source: c.receiveSource, target: c.readTarget },
    display: { fontFamily: c.fontFamily, fontSize: Number(c.fontSize) || 15, color: c.color, bold: c.bold, italic: c.italic, showActions: c.showActions, divider: c.divider }
  };
}
function pushChatConfig(tab) {
  if (!tab || tab.native) return;
  const view = embeddedViews.get(tab.id);
  if (!view || view.tagName !== 'WEBVIEW') return;
  try { view.send('ct:config', chatTranslationConfig(tab)); } catch { /* WebView 尚未 dom-ready，ct:ready 时会再次下发 */ }
}
function pushAllChatConfigs() { embeddedTabs.forEach((tab) => pushChatConfig(tab)); }
function setTranslationValue(key, value) {
  const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null;
  if (!tab) return;
  const own = migrateTranslation(tab.translation);
  if (own.separate) { tab.translation = { ...own, [key]: value, v: 2, separate: true }; saveEmbeddedMeta(); pushChatConfig(tab); }
  else {
    settings.sharedTranslation = { ...sharedTranslation(), [key]: value };
    saveSettings();
    embeddedTabs.forEach((item) => { if (!migrateTranslation(item.translation).separate) pushChatConfig(item); });
  }
  renderEmbeddedTranslationSettings();
}
function updateEmbeddedTranslation(key, value) { setTranslationValue(key, value); }

/* ---------------------------- WebView 桥接 ---------------------------- */
/* ---------------------------- 后台消息提醒 ---------------------------- */
const CT_FALLBACK_NOTIFY_MS = 3000;
const CT_STARTUP_QUIET_MS = 10000;
const ctNotifyState = { pageNotifyAt: new Map(), fallbackTimers: new Map(), badgeTotal: -1, sent: [] };
function ctTabLabel(tab) { return tab.customName || tab.name || CT_APP_NAMES[tabAppId(tab)] || '账号'; }
function ctShouldAlert(tab) {
  if (settings.notifications === false) return false;
  const panel = $('#embeddedAppPanel');
  return document.hidden || !document.hasFocus() || activeEmbeddedTab !== tab.id || !panel || panel.hidden || panel.classList.contains('app-center-mode');
}
function ctSendNotification(tab, payload) {
  const message = { tabId: tab.id, id: String(payload.id || ''), title: String(payload.title || '').slice(0, 120), body: String(payload.body || '').slice(0, 600) };
  ctNotifyState.sent.push({ ...message, at: Date.now() }); if (ctNotifyState.sent.length > 50) ctNotifyState.sent.shift();
  if (!api.showChatNotification) return;
  Promise.resolve(api.showChatNotification(message)).catch(() => null);
}
function handlePageNotification(tab, data) {
  if (!data || typeof data !== 'object') return;
  ctNotifyState.pageNotifyAt.set(tab.id, Date.now());
  if (!ctShouldAlert(tab)) return;
  const title = String(data.title || '').trim() || '新消息';
  const body = String(data.body || '').trim();
  const translated = String(data.translated || '').trim();
  ctSendNotification(tab, { id: data.id, title: `${ctTabLabel(tab)} · ${title}`, body: translated && translated !== body ? `${body}\n译：${translated}` : (body || '你收到一条新消息') });
}
function scheduleUnreadFallback(tab, unread, previous, createdAt) {
  // 页面自身没有发出通知时（例如网页未开启通知、Telegram 静默模式），按未读数补发一条提醒，确保不漏消息。
  if (unread <= previous || Date.now() - createdAt < CT_STARTUP_QUIET_MS) return;
  const increasedAt = Date.now();
  clearTimeout(ctNotifyState.fallbackTimers.get(tab.id));
  ctNotifyState.fallbackTimers.set(tab.id, setTimeout(() => {
    ctNotifyState.fallbackTimers.delete(tab.id);
    if (!embeddedTabs.has(tab.id) || (tab.unread || 0) <= 0) return;
    if ((ctNotifyState.pageNotifyAt.get(tab.id) || 0) >= increasedAt - 1500) return;
    if (!ctShouldAlert(tab)) return;
    ctSendNotification(tab, { id: '', title: `${ctTabLabel(tab)} · 收到新消息`, body: `当前有 ${tab.unread} 条未读消息，点击查看。` });
  }, CT_FALLBACK_NOTIFY_MS));
}
function drawUnreadBadge(total) {
  try {
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 32;
    const g = canvas.getContext('2d');
    g.fillStyle = '#ff3b5c'; g.beginPath(); g.arc(16, 16, 15, 0, Math.PI * 2); g.fill();
    g.lineWidth = 2; g.strokeStyle = '#ffffff'; g.stroke();
    const text = total > 99 ? '99+' : String(total);
    g.fillStyle = '#ffffff'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = `bold ${text.length > 2 ? 12 : text.length > 1 ? 16 : 19}px "Segoe UI", Arial, sans-serif`;
    g.fillText(text, 16, 17);
    return canvas.toDataURL('image/png');
  } catch { return ''; }
}
function updateUnreadBadge() {
  const total = sortedEmbeddedTabs().reduce((sum, tab) => sum + (tab.unread || 0), 0);
  if (total === ctNotifyState.badgeTotal) return;
  ctNotifyState.badgeTotal = total;
  if (api.setUnreadBadge) Promise.resolve(api.setUnreadBadge({ total, badge: total > 0 ? drawUnreadBadge(total) : '' })).catch(() => null);
}
function openTabFromNotification(payload) {
  const tabId = String(payload?.tabId || '');
  if (!embeddedTabs.has(tabId)) return;
  activateEmbeddedTab(tabId);
  const view = embeddedViews.get(tabId);
  if (payload?.id && view?.tagName === 'WEBVIEW') { try { view.send('ct:notify-click', String(payload.id)); } catch { /* 页面正在重载 */ } }
}
function attachChatBridge(tab, view) {
  const createdAt = Date.now();
  view.addEventListener('dom-ready', () => pushChatConfig(tab));
  view.addEventListener('ipc-message', (event) => {
    if (event.channel === 'ct:ready') pushChatConfig(tab);
    else if (event.channel === 'ct:notify') handlePageNotification(tab, event.args?.[0]);
    else if (event.channel === 'ct:quota-empty') {
      if (Date.now() - ctState.quotaWarnAt > 60000) { ctState.quotaWarnAt = Date.now(); toast('字符额度不足，聊天翻译已暂停。请到“字符额度”页面申请增加额度。', 'warn'); }
    }
  });
  view.addEventListener('page-title-updated', (event) => {
    const match = String(event.title || '').match(/\((\d{1,5})\)/);
    const unread = match ? Number(match[1]) : 0;
    const previous = tab.unread || 0;
    if (unread !== previous) { tab.unread = unread; renderEmbeddedTabs(); scheduleUnreadFallback(tab, unread, previous, createdAt); }
  });
}

/* ---------------------------- 翻译设置面板 ---------------------------- */
function fillLanguageSelect(select, includeAuto) {
  const current = select.value;
  select.innerHTML = ctState.languages.filter((item) => includeAuto || item.id !== 'auto').map((item) => `<option value="${ctEscape(item.id)}">${ctEscape(item.name)}</option>`).join('');
  if (current) select.value = current;
}
function fillChannelSelect(select) {
  select.innerHTML = ctState.channels.map((item) => `<option value="${ctEscape(item.id)}">${ctEscape(item.name)}</option>`).join('');
  select.value = ctState.channel;
}
function channelName() { return ctState.channels.find((item) => item.id === ctState.channel)?.name || 'AI 大模型翻译'; }
function channelLabel() { const pending = ctState.channel === 'ai' && ctState.info && !ctState.info.aiReady; return pending ? `${channelName()}（待配置，暂由智能高速通道翻译）` : channelName(); }
function setSwitch(el, on) { if (!el) return; el.classList.toggle('is-on', Boolean(on)); el.setAttribute('aria-checked', String(Boolean(on))); }
function previewFont(c) {
  const preview = $('#embeddedTypographyPreview'); if (!preview) return;
  const tr = $('#translationPreviewText');
  tr.style.fontFamily = c.fontFamily ? `"${c.fontFamily}", "Microsoft YaHei", sans-serif` : '';
  tr.style.fontSize = `${Number(c.fontSize) || 15}px`;
  tr.style.color = c.color || '';
  tr.style.fontWeight = c.bold ? '700' : '400';
  tr.style.fontStyle = c.italic ? 'italic' : 'normal';
  tr.classList.toggle('no-line', c.divider === false);
}
function renderEmbeddedTranslationSettings() {
  const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null; if (!tab) return;
  const panel = $('#translationSettingsPanel'); if (!panel) return;
  const own = migrateTranslation(tab.translation); const c = effectiveTranslation(tab);
  const label = tab.customName || tab.name;
  $('#translationWindowTitle').textContent = label === tab.name ? tab.name : `${tab.name} · ${label}`;
  $('#translationScope').textContent = own.separate ? '仅此窗口' : '全部窗口';
  setSwitch($('#embeddedSeparateSwitch'), own.separate);
  $('#translationNativeNote').hidden = !tab.native;
  $('#translationChannelName').textContent = channelLabel();
  const provider = $('#embeddedProvider'); if (provider && provider.options.length !== ctState.channels.length) fillChannelSelect(provider); if (provider) provider.value = ctState.channel;
  $$('[data-ct-key]', panel).forEach((el) => {
    const key = el.dataset.ctKey; const value = c[key];
    if (el.classList.contains('switch')) setSwitch(el, value);
    else if (el.type === 'checkbox') el.checked = Boolean(value);
    else if (el.type === 'color') el.value = /^#[0-9a-f]{6}$/i.test(value || '') ? value : '#7cc7ff';
    else if (el.type === 'number') { if (document.activeElement !== el) el.value = String(Number(value) || 15); }
    else el.value = value ?? '';
  });
  $('#translationColorReset')?.classList.toggle('is-active', !c.color);
  renderSignalInlineTranslation(tab);
  $('#accountPositionSelect').value = settings.accountPosition === 'left' ? 'left' : 'top';
  setSwitch($('#accountGroupSwitch'), settings.accountGroup !== false);
  previewFont(c);
}
function applyEmbeddedTypography(tab) { previewFont(effectiveTranslation(tab)); }
const signalInlineState = { tabId: '', tokens: [], draftId: '', translation: '', backTranslation: '' };
function signalInlineStatus(message, kind = '') { const node = $('#signalInlineStatus'); if (node) { node.textContent = message; node.className = `signal-assistant-status ${kind}`.trim(); } }
function renderSignalInlineTranslation(tab) {
  const panel = $('#signalInlineTranslation'); if (!panel) return;
  const isSignal = Boolean(tab?.native && tabAppId(tab) === 'signal');
  panel.hidden = !isSignal;
  if (!isSignal) return;
  signalInlineState.tabId = tab.id;
  const c = effectiveTranslation(tab);
  const source = $('#signalInlineSourceLang'); const target = $('#signalInlineTargetLang');
  if (source && !source.options.length) fillLanguageSelect(source, true);
  if (target && !target.options.length) fillLanguageSelect(target, false);
  if (source) source.value = c.receiveSource || 'auto';
  if (target) target.value = c.sendTarget || 'en-US';
}
async function signalInlineReadComposer() {
  const tab = embeddedTabs.get(signalInlineState.tabId); if (!tab) return;
  signalInlineStatus('正在读取 Signal 输入框…');
  const result = await Promise.resolve(api.signalReadComposer?.(tab.id)).catch((error) => ({ ok: false, error: error?.message }));
  if (result?.ok) { $('#signalInlineSource').value = result.text || ''; signalInlineStatus('已读取，可直接点击翻译', 'success'); }
  else signalInlineStatus(result?.error || '读取失败，请让 Signal 窗口保持可见后重试', 'warn');
}
async function signalInlineTranslate() {
  const tab = embeddedTabs.get(signalInlineState.tabId); const sourceText = String($('#signalInlineSource')?.value || '').trim();
  if (!tab || !sourceText) { signalInlineStatus('请先输入或读取 Signal 文本', 'warn'); return; }
  if (signalInlineState.tokens.length) await Promise.resolve(api.signalSettle?.({ tabId: tab.id, action: 'cancel', tokens: signalInlineState.tokens }));
  signalInlineState.tokens = []; signalInlineState.draftId = `signal-inline-${Date.now()}`;
  signalInlineStatus('正在翻译…'); $('#signalInlineTranslate').disabled = true;
  const result = await Promise.resolve(api.signalTranslate?.({ tabId: tab.id, kind: 'send', draftId: signalInlineState.draftId, text: sourceText, source: $('#signalInlineSourceLang')?.value || 'auto', target: $('#signalInlineTargetLang')?.value || 'en-US', options: { ...chatTranslationConfig(tab), inline: true } })).catch((error) => ({ ok: false, error: error?.message }));
  $('#signalInlineTranslate').disabled = false;
  if (!result?.ok) { signalInlineStatus(result?.error || 'Signal 翻译失败，请重试', 'warn'); return; }
  signalInlineState.translation = String(result.text || ''); signalInlineState.backTranslation = String(result.backTranslation || ''); signalInlineState.tokens = Array.isArray(result.tokens) ? result.tokens : [];
  $('#signalInlineResult').value = signalInlineState.translation;
  $('#signalInlineBack').textContent = signalInlineState.backTranslation ? `回翻校对：${signalInlineState.backTranslation}` : '已完成翻译，可填回 Signal。';
  $('#signalInlineFill').disabled = !signalInlineState.translation; $('#signalInlineSend').disabled = !signalInlineState.translation;
  signalInlineStatus('翻译完成；填回或发送成功后才扣除字符', 'success');
}
async function signalInlineFill() {
  const tab = embeddedTabs.get(signalInlineState.tabId); const text = String($('#signalInlineResult')?.value || '').trim(); if (!tab || !text) return;
  const result = await Promise.resolve(api.signalFillDraft?.({ tabId: tab.id, text })).catch((error) => ({ ok: false, error: error?.message }));
  signalInlineStatus(result?.ok ? '已填回 Signal，请核对后发送' : (result?.error || '填回失败，请重试'), result?.ok ? 'success' : 'warn');
}
async function signalInlineSend() {
  const tab = embeddedTabs.get(signalInlineState.tabId); const text = String($('#signalInlineResult')?.value || '').trim(); if (!tab || !text) return;
  const prepared = await Promise.resolve(api.signalPrepareSend?.({ tabId: tab.id, text })).catch((error) => ({ ok: false, error: error?.message }));
  if (!prepared?.ok || !prepared.confirmationToken) { signalInlineStatus(prepared?.error || 'Signal 未准备好发送', 'warn'); return; }
  const confirmed = typeof window.askConfirmation === 'function' ? await window.askConfirmation('确认发送 Signal 翻译', '请确认译文无误，确认后将尝试发送到当前 Signal 对话。', '确认发送') : window.confirm('确认发送 Signal 翻译？');
  if (!confirmed) return;
  const result = await Promise.resolve(api.signalSendDraft?.({ tabId: tab.id, text, confirmationToken: prepared.confirmationToken, userConfirmed: true })).catch((error) => ({ ok: false, error: error?.message }));
  if (result?.ok && result.charged) signalInlineState.tokens = [];
  else if (!result?.ok && signalInlineState.tokens.length) await Promise.resolve(api.signalSettle?.({ tabId: tab.id, action: 'cancel', tokens: signalInlineState.tokens }));
  signalInlineStatus(result?.ok ? (result.charged ? '已发送并完成字符结算' : '已提交，但未确认发出') : (result?.error || '发送失败，本次不扣字符'), result?.ok && result.charged ? 'success' : 'warn');
}
function toggleSeparate() {
  const tab = activeEmbeddedTab ? embeddedTabs.get(activeEmbeddedTab) : null; if (!tab) return;
  const own = migrateTranslation(tab.translation);
  tab.translation = own.separate ? { ...own, v: 2, separate: false } : { ...sharedTranslation(), v: 2, separate: true };
  saveEmbeddedMeta(); pushChatConfig(tab); renderEmbeddedTranslationSettings();
  toast(tab.translation.separate ? '已为本窗口单独保存翻译设置' : '本窗口已改用全部窗口共用设置', 'success');
}
async function setTranslatorChannel(channel) {
  const result = await Promise.resolve(api.updateTranslatorConfig?.({ channel })).catch(() => null);
  if (result?.ok) { ctState.channel = result.config.channel; ctState.info = result.config; }
  if (channel === 'ai' && result?.config && !result.config.aiReady) toast('AI 大模型尚未配置完整，配置前将自动使用智能高速通道翻译', 'warn');
  renderEmbeddedTranslationSettings(); renderAiSettings();
}
function bindTranslationPanel() {
  const panel = $('#translationSettingsPanel'); if (!panel) return;
  $$('select[data-lang-list]', panel).forEach((select) => fillLanguageSelect(select, select.dataset.langList === 'source'));
  fillChannelSelect($('#embeddedProvider'));
  $('#embeddedSeparateSwitch').addEventListener('click', toggleSeparate);
  $('#signalInlineRead')?.addEventListener('click', signalInlineReadComposer);
  $('#signalInlineTranslate')?.addEventListener('click', signalInlineTranslate);
  $('#signalInlineFill')?.addEventListener('click', signalInlineFill);
  $('#signalInlineSend')?.addEventListener('click', signalInlineSend);
  panel.addEventListener('click', (event) => {
    const button = event.target.closest('button.switch[data-ct-key]'); if (!button) return;
    setTranslationValue(button.dataset.ctKey, !button.classList.contains('is-on'));
  });
  panel.addEventListener('change', (event) => {
    const el = event.target.closest('[data-ct-key]'); if (!el || el.classList.contains('switch')) return;
    const key = el.dataset.ctKey;
    if (el.type === 'checkbox') setTranslationValue(key, el.checked);
    else if (el.type === 'number') { const size = Math.min(Math.max(Number.parseInt(el.value, 10) || 15, 10), 32); el.value = String(size); setTranslationValue(key, size); }
    else setTranslationValue(key, el.value);
  });
  panel.addEventListener('input', (event) => {
    const el = event.target.closest('input[type="color"][data-ct-key]'); if (!el) return;
    setTranslationValue('color', el.value);
  });
  $('#translationColorReset').addEventListener('click', () => setTranslationValue('color', ''));
  $('#embeddedProvider').addEventListener('change', (event) => setTranslatorChannel(event.target.value));
  $('#embeddedAdvancedSettings').addEventListener('click', () => {
    $('#embeddedAppPanel').classList.remove('translation-open'); $('#embeddedTranslateToggle').setAttribute('aria-expanded', 'false'); $('#embeddedTranslateToggle').textContent = '翻译设置';
    goTo('settings');
    requestAnimationFrame(() => $('#aiTranslationCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  });
  $('#translationClearCache').addEventListener('click', async () => {
    await Promise.resolve(api.clearTranslationCache?.()).catch(() => null);
    embeddedTabs.forEach((tab) => { const view = embeddedViews.get(tab.id); if (view?.tagName === 'WEBVIEW') pushChatConfig(tab); });
    toast('译文缓存已清空，再次显示时会重新翻译', 'success');
  });
  $('#accountPositionSelect').addEventListener('change', (event) => { settings.accountPosition = event.target.value === 'left' ? 'left' : 'top'; saveSettings(); applyAccountLayout(); });
  $('#accountGroupSwitch').addEventListener('click', () => { settings.accountGroup = settings.accountGroup === false; saveSettings(); applyAccountLayout(); renderEmbeddedTranslationSettings(); });
  $('#embeddedTranslateSettingsClose').addEventListener('click', () => { $('#embeddedAppPanel').classList.remove('translation-open'); $('#embeddedTranslateToggle').setAttribute('aria-expanded', 'false'); $('#embeddedTranslateToggle').textContent = '翻译设置'; if (typeof scheduleNativeSync === 'function') scheduleNativeSync(); });
}

/* ---------------------------- 账号布局：位置与分类 ---------------------------- */
const CT_APP_NAMES = { whatsapp: 'WhatsApp', telegram: 'Telegram', signal: 'Signal' };
function tabAppId(tab) { return tab.appId || (tab.native ? 'signal' : /whatsapp/i.test(tab.url) ? 'whatsapp' : 'telegram'); }
function visibleEmbeddedTabs(list) {
  if (settings.accountGroup === false || !ctState.appFilter) return list;
  const filtered = list.filter((tab) => tabAppId(tab) === ctState.appFilter);
  return filtered.length ? filtered : list;
}
function renderAppRail() {
  const rail = $('#embeddedAppRail'); if (!rail) return;
  const groups = new Map();
  sortedEmbeddedTabs().forEach((tab) => { const id = tabAppId(tab); const group = groups.get(id) || { id, count: 0, unread: 0 }; group.count += 1; group.unread += tab.unread || 0; groups.set(id, group); });
  const show = settings.accountGroup !== false && groups.size > 0;
  rail.hidden = !show;
  if (!show) return;
  if (ctState.appFilter && !groups.has(ctState.appFilter)) ctState.appFilter = '';
  rail.innerHTML = Array.from(groups.values()).map((group) => `<button type="button" class="rail-app ${ctState.appFilter === group.id ? 'is-active' : ''}" data-rail-app="${group.id}" title="${CT_APP_NAMES[group.id] || group.id} · ${group.count} 个账号"><span class="rail-icon rail-${group.id}">${(CT_APP_NAMES[group.id] || group.id).slice(0, 1)}</span><span class="rail-name">${CT_APP_NAMES[group.id] || group.id}</span><small>${group.count} 个账号</small>${group.unread ? `<b class="rail-unread">${group.unread > 999 ? '999+' : group.unread}</b>` : ''}</button>`).join('');
}
function applyAccountLayout() {
  const panel = $('#embeddedAppPanel'); const tabs = $('#embeddedTabs'); const column = $('#embeddedAccountColumn'); if (!panel || !tabs || !column) return;
  const left = settings.accountPosition === 'left';
  panel.classList.toggle('accounts-left', left);
  column.hidden = !left;
  if (left && tabs.parentElement !== column) column.appendChild(tabs);
  if (!left && tabs.parentElement === column) { const toolbar = $('.embedded-toolbar', panel); toolbar.prepend(tabs); }
  renderEmbeddedTabs();
  if (typeof scheduleNativeSync === 'function') scheduleNativeSync();
}
/* ---------------------------- 标签栏：自适应宽度 + 全部账号切换面板 ----------------------------
 * 参照主流多开翻译器：标签按可用宽度平均收窄，不出现横向滚动条；放不下的账号收进“更多 N”，
 * 当前账号始终可见。“全部账号”面板按应用分组列出所有账号，支持搜索、键盘选择、未读和在线状态。 */
const CT_TAB_MIN_WIDTH = 156;
const CT_TAB_ACTIVE_EXTRA = 34;
const CT_TAB_GAP = 5;
let ctFitFrame = 0;
let ctSwitcherIndex = 0;
function fitEmbeddedTabs() {
  const tabs = $('#embeddedTabs'); const more = $('#embeddedMore'); if (!tabs || !more) return;
  const nodes = [...tabs.querySelectorAll('.embedded-tab')];
  nodes.forEach((node) => node.classList.remove('is-overflow'));
  const total = sortedEmbeddedTabs().length;
  const count = $('#embeddedAllCount'); if (count) count.textContent = String(total);
  const unread = sortedEmbeddedTabs().reduce((sum, tab) => sum + (tab.unread || 0), 0);
  $('#embeddedAll')?.classList.toggle('has-unread', unread > 0);
  updateUnreadBadge();
  if (settings.accountPosition === 'left' || !nodes.length || !tabs.clientWidth) { more.hidden = true; return; }
  const addWidth = ($('#embeddedAdd')?.offsetWidth || 28) + CT_TAB_GAP;
  const slots = (width) => Math.max(1, Math.floor((width + CT_TAB_GAP) / (CT_TAB_MIN_WIDTH + CT_TAB_GAP)));
  let capacity = slots(tabs.clientWidth - addWidth - CT_TAB_ACTIVE_EXTRA);
  if (nodes.length <= capacity) { more.hidden = true; return; }
  more.hidden = false;
  capacity = slots(tabs.clientWidth - addWidth - (more.offsetWidth || 72) - CT_TAB_GAP - CT_TAB_ACTIVE_EXTRA);
  const keep = nodes.slice(0, capacity);
  const active = nodes.find((node) => node.classList.contains('is-active'));
  if (active && !keep.includes(active)) keep[keep.length - 1] = active;
  let hiddenUnread = 0; let hidden = 0;
  nodes.forEach((node) => {
    if (keep.includes(node)) return;
    node.classList.add('is-overflow'); hidden += 1;
    hiddenUnread += embeddedTabs.get(node.dataset.tabId)?.unread || 0;
  });
  more.querySelector('b').textContent = String(hidden);
  more.classList.toggle('has-unread', hiddenUnread > 0);
  more.title = hiddenUnread ? `还有 ${hidden} 个账号，${hiddenUnread} 条未读（Ctrl+K）` : `还有 ${hidden} 个账号（Ctrl+K）`;
}
function scheduleFitEmbeddedTabs() { cancelAnimationFrame(ctFitFrame); ctFitFrame = requestAnimationFrame(() => { fitEmbeddedTabs(); updateEmbeddedToolbarReservation?.(); }); }
function switcherState(tab) { return tab.networkState || 'connecting'; }
function renderEmbeddedSwitcher() {
  const list = $('#embeddedSwitcherList'); if (!list) return;
  const query = ($('#embeddedSwitcherSearch')?.value || '').trim().toLowerCase();
  const groups = new Map();
  sortedEmbeddedTabs().forEach((tab) => {
    const appId = tabAppId(tab); const appName = CT_APP_NAMES[appId] || tab.name;
    const name = tab.customName || tab.name;
    if (query && !`${name} ${appName} ${tab.name}`.toLowerCase().includes(query)) return;
    const group = groups.get(appId) || { appId, appName, rows: [], unread: 0 };
    group.rows.push(tab); group.unread += tab.unread || 0; groups.set(appId, group);
  });
  const rows = [];
  list.innerHTML = groups.size ? [...groups.values()].map((group) => `
    <div class="sw-group"><div class="sw-group-head"><s class="tab-app tab-app-${group.appId}">${ctEscape(group.appName.slice(0, 1))}</s><b>${ctEscape(group.appName)}</b><span>${group.rows.length} 个账号${group.unread ? ` · <em>${group.unread} 条未读</em>` : ''}</span></div>
    ${group.rows.map((tab) => { const index = rows.push(tab.id) - 1; const state = switcherState(tab); return `<div class="sw-row ${tab.id === activeEmbeddedTab ? 'is-current' : ''} ${index === ctSwitcherIndex ? 'is-focus' : ''}" role="option" data-switch-tab="${tab.id}" data-index="${index}"><i class="sw-dot ${state}"></i><span class="sw-name">${ctEscape(tab.customName || tab.name)}</span>${tab.id === activeEmbeddedTab ? '<small class="sw-current">当前</small>' : ''}${tab.unread ? `<em class="tab-unread">${tab.unread > 99 ? '99+' : tab.unread}</em>` : ''}<small class="sw-state ${state}">${NETWORK_STATE_LABELS[state] || '未知'}</small><button type="button" class="sw-close" data-switch-close="${tab.id}" title="关闭此账号窗口">×</button></div>`; }).join('')}
    </div>`).join('') : `<div class="sw-empty">${query ? '没有匹配的账号' : '还没有打开任何账号'}</div>`;
  list.dataset.rows = JSON.stringify(rows);
  const total = sortedEmbeddedTabs().length; const unread = sortedEmbeddedTabs().reduce((sum, tab) => sum + (tab.unread || 0), 0);
  $('#embeddedSwitcherSummary').textContent = `共 ${total} 个账号${unread ? ` · ${unread} 条未读` : ''}`;
  list.querySelector('.sw-row.is-focus')?.scrollIntoView({ block: 'nearest' });
}
function openEmbeddedSwitcher(anchor) {
  const switcher = $('#embeddedSwitcher'); if (!switcher) return;
  $('#embeddedPicker').hidden = true; $('#embeddedTabMenu').hidden = true;
  const toolbar = $('.embedded-toolbar'); const target = anchor || $('#embeddedAll');
  const box = toolbar.getBoundingClientRect(); const rect = target.getBoundingClientRect();
  const width = Math.min(420, box.width - 16);
  switcher.style.left = `${Math.max(8, Math.min(rect.left - box.left, box.width - width - 8))}px`;
  switcher.style.width = `${width}px`;
  const ids = sortedEmbeddedTabs().map((tab) => tab.id); ctSwitcherIndex = Math.max(0, ids.indexOf(activeEmbeddedTab));
  $('#embeddedSwitcherSearch').value = '';
  switcher.hidden = false;
  ['#embeddedAll', '#embeddedMore'].forEach((sel) => $(sel)?.setAttribute('aria-expanded', 'true'));
  renderEmbeddedSwitcher();
  requestAnimationFrame(() => $('#embeddedSwitcherSearch').focus());
}
function closeEmbeddedSwitcher() {
  const switcher = $('#embeddedSwitcher'); if (!switcher || switcher.hidden) return;
  switcher.hidden = true;
  ['#embeddedAll', '#embeddedMore'].forEach((sel) => $(sel)?.setAttribute('aria-expanded', 'false'));
}
function toggleEmbeddedSwitcher(anchor) { if ($('#embeddedSwitcher').hidden) openEmbeddedSwitcher(anchor); else closeEmbeddedSwitcher(); }
function switcherRows() { try { return JSON.parse($('#embeddedSwitcherList').dataset.rows || '[]'); } catch { return []; } }
function bindEmbeddedSwitcher() {
  const switcher = $('#embeddedSwitcher'); if (!switcher) return;
  $('#embeddedAll').addEventListener('click', (event) => { event.stopPropagation(); toggleEmbeddedSwitcher($('#embeddedAll')); });
  $('#embeddedMore').addEventListener('click', (event) => { event.stopPropagation(); toggleEmbeddedSwitcher($('#embeddedMore')); });
  $('#embeddedSwitcherSearch').addEventListener('input', () => { ctSwitcherIndex = 0; renderEmbeddedSwitcher(); });
  switcher.addEventListener('click', (event) => {
    event.stopPropagation();
    const close = event.target.closest('[data-switch-close]');
    if (close) { closeEmbeddedSwitcher(); activeEmbeddedTab = close.dataset.switchClose; closeEmbeddedApp(); return; }
    const row = event.target.closest('[data-switch-tab]');
    if (row) { closeEmbeddedSwitcher(); activateEmbeddedTab(row.dataset.switchTab); return; }
    if (event.target.closest('#embeddedSwitcherAdd')) { closeEmbeddedSwitcher(); goTo('appcenter'); }
  });
  switcher.addEventListener('contextmenu', (event) => { const row = event.target.closest('[data-switch-tab]'); if (row && typeof showEmbeddedTabMenu === 'function') { event.preventDefault(); closeEmbeddedSwitcher(); showEmbeddedTabMenu(row.dataset.switchTab, event); } });
  $('#embeddedSwitcherSearch').addEventListener('keydown', (event) => {
    const rows = switcherRows();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); if (!rows.length) return; ctSwitcherIndex = (ctSwitcherIndex + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length; renderEmbeddedSwitcher(); }
    else if (event.key === 'Enter') { event.preventDefault(); const id = rows[Math.min(ctSwitcherIndex, rows.length - 1)]; if (id) { closeEmbeddedSwitcher(); activateEmbeddedTab(id); } }
    else if (event.key === 'Escape') { event.preventDefault(); closeEmbeddedSwitcher(); }
  });
  document.addEventListener('click', (event) => { if (!event.target.closest('#embeddedSwitcher')) closeEmbeddedSwitcher(); });
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k' && !$('#embeddedAppPanel').hidden && sortedEmbeddedTabs().length) { event.preventDefault(); toggleEmbeddedSwitcher(); }
    else if (event.key === 'Escape') closeEmbeddedSwitcher();
  });
  if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleFitEmbeddedTabs).observe($('#embeddedTabs'));
  window.addEventListener('resize', scheduleFitEmbeddedTabs);
}
function bindAccountLayout() {
  bindEmbeddedSwitcher();
  $('#embeddedAppRail')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-rail-app]'); if (!button) return;
    const appId = button.dataset.railApp;
    ctState.appFilter = appId;
    const candidates = sortedEmbeddedTabs().filter((tab) => tabAppId(tab) === appId).sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
    if (candidates[0]) activateEmbeddedTab(candidates[0].id); else renderEmbeddedTabs();
  });
  applyAccountLayout();
}

/* ---------------------------- AI 翻译设置（设置页） ---------------------------- */
function renderAiSettings() {
  const select = $('#aiChannelSelect'); if (!select) return;
  fillChannelSelect(select);
  const info = ctState.info || {};
  $('#aiChannelStatus').textContent = channelLabel();
  $('#aiCustomFields').classList.toggle('is-disabled', ctState.channel !== 'ai');
  if (document.activeElement !== $('#aiEndpoint')) $('#aiEndpoint').value = info.ai?.endpoint || '';
  if (document.activeElement !== $('#aiModel')) $('#aiModel').value = info.ai?.model || '';
  $('#aiApiKey').placeholder = info.ai?.hasKey ? '已保存密钥（不会显示），留空表示不修改' : '请输入 API 密钥';
}
function showAiResult(html, error = false) { const box = $('#aiTestResult'); box.hidden = false; box.classList.toggle('is-error', error); box.innerHTML = html; }
function bindAiSettings() {
  if (!$('#aiChannelSelect')) return;
  $('#aiChannelSelect').addEventListener('change', (event) => setTranslatorChannel(event.target.value));
  $('#aiSaveButton').addEventListener('click', async () => {
    const patch = { channel: $('#aiChannelSelect').value, ai: { endpoint: $('#aiEndpoint').value.trim(), model: $('#aiModel').value.trim() } };
    const key = $('#aiApiKey').value.trim(); if (key) patch.ai.apiKey = key;
    const result = await Promise.resolve(api.updateTranslatorConfig?.(patch)).catch(() => null);
    if (!result?.ok) { toast(result?.error || 'AI 翻译设置保存失败', 'warn'); return; }
    ctState.info = result.config; ctState.channel = result.config.channel; $('#aiApiKey').value = '';
    renderAiSettings(); renderEmbeddedTranslationSettings();
    toast(result.config.channel === 'ai' && !result.config.aiReady ? '已保存。AI 大模型信息不完整，暂时使用智能高速通道翻译' : 'AI 翻译设置已保存，所有窗口立即生效', result.config.channel === 'ai' && !result.config.aiReady ? 'warn' : 'success');
  });
  $('#aiTestButton').addEventListener('click', async () => {
    const text = $('#aiTestText').value.trim(); if (!text) return;
    showAiResult('正在翻译…');
    const result = await Promise.resolve(api.translateText?.({ text, source: 'auto', target: 'zh-CN' })).catch((error) => ({ ok: false, error: error?.message }));
    if (result?.ok) showAiResult(`<strong>${ctEscape(result.text)}</strong><span>${result.cached ? '命中缓存 · 未扣字符' : `通道：${ctEscape(result.channel === 'ai' ? 'AI 大模型翻译' : '智能高速通道')} · 用时 ${result.latencyMs || 0} ms · 消耗 ${result.chars} 字符`}</span>`);
    else showAiResult(`翻译失败：${ctEscape(result?.error || '未知错误')}`, true);
  });
  $('#aiClearCache').addEventListener('click', async () => { await Promise.resolve(api.clearTranslationCache?.()).catch(() => null); toast('翻译缓存已清空', 'success'); });
}

/* ---------------------------- 字符额度 ---------------------------- */
function renderQuotaBadge(summary) {
  const badge = $('#navQuotaBadge'); if (!badge || !summary) return;
  badge.hidden = false;
  if (summary.unlimited) { badge.textContent = '∞'; badge.classList.remove('is-low'); badge.title = '字符额度无限制'; return; }
  badge.textContent = ctCompact(summary.available);
  badge.classList.toggle('is-low', summary.available < 20000);
  badge.title = `当前可用 ${ctNumber(summary.available)} 字符`;
}
function renderQuotaSummary(summary) {
  if (!summary) return;
  ctState.quota = summary; renderQuotaBadge(summary);
  if (!$('#quotaGranted')) return;
  const setText = (selector, value) => { const node = $(selector); if (node) node.textContent = value; };
  const unlimited = Boolean(summary.unlimited);
  const todayStats = summary.todayStats || { total: 0, count: 0 };
  setText('#quotaOwnerTitle', unlimited ? `${summary.owner}的字符额度 · 无限制` : `${summary.owner}的永久字符额度`);
  setText('#quotaGranted', unlimited ? '无限制' : ctNumber(summary.granted));
  setText('#quotaConsumed', ctNumber(summary.consumed));
  setText('#quotaBalance', unlimited ? '无限制' : ctNumber(summary.balance));
  setText('#quotaAvailable', unlimited ? '无限制' : ctNumber(summary.available));
  const remain = unlimited ? 1 : (summary.granted ? Math.max(0, Math.min(1, summary.balance / summary.granted)) : 0);
  const bar = $('#quotaProgressBar');
  if (bar) { bar.style.width = `${(remain * 100).toFixed(2)}%`; bar.classList.toggle('is-low', !unlimited && remain < 0.1); }
  const syncText = summary.cloud ? (summary.pendingSync ? ` · ${ctNumber(summary.pendingSync)} 字符待同步云端` : ' · 已与云端账号同步') : '';
  setText('#quotaProgressText', unlimited ? `无限制额度，可随时使用 · 累计已使用 ${ctNumber(summary.consumed)} 字符${syncText}` : `剩余 ${(remain * 100).toFixed(1)}% · 已使用 ${((summary.usedRatio || 0) * 100).toFixed(1)}%${syncText}`);
  setText('#quotaTodayText', `今日（北京时间 ${summary.today}）消耗 ${ctNumber(todayStats.total)} 字符 · ${todayStats.count || 0} 笔`);
  const active = unlimited || summary.available > 0;
  const tag = $('#quotaStatusTag');
  if (tag) { tag.textContent = unlimited ? '无限制额度' : (active ? '账号使用中' : '额度已用完'); tag.className = `tag ${active ? 'tag-success' : 'tag-danger'}`; }
  const kinds = [['send', '发送翻译', '输入框回车翻译'], ['send-back', '回翻校对', '二次确认回翻'], ['receive', '接收翻译', '新消息自动翻译'], ['history', '历史记录翻译', '打开会话的历史消息']];
  const kindsNode = $('#quotaKinds');
  if (kindsNode) kindsNode.innerHTML = kinds.map(([id, name, hint]) => `<div class="quota-kind"><span>${name}</span><strong>${ctNumber(summary.byKind?.[id])}</strong><small>今日 ${ctNumber(todayStats[id])} · ${hint}</small></div>`).join('');
}
function renderPager(name, data) {
  const pager = $(`.quota-pager[data-pager="${name}"]`); if (!pager) return;
  $('[data-pager-label]', pager).textContent = `第 ${data.page} 页 / 共 ${data.pages} 页 · 共 ${data.total} 条`;
  $('[data-pager-step="-1"]', pager).disabled = data.page <= 1;
  $('[data-pager-step="1"]', pager).disabled = data.page >= data.pages;
}
async function loadQuotaRecords() {
  if (!api.quotaRecords) return;
  const data = await api.quotaRecords({ page: ctState.quotaPages.records, pageSize: 12, kind: $('#quotaRecordKind').value, from: $('#quotaRecordFrom').value, to: $('#quotaRecordTo').value, keyword: $('#quotaRecordKeyword').value }).catch(() => null); if (!data) return;
  ctState.quotaPages.records = data.page;
  $('#quotaRecordBody').innerHTML = data.rows.map((row) => `<tr><td class="mono">${ctTime(row.at)}</td><td><span class="quota-kind-tag kind-${row.kind}">${ctEscape(data.kindLabels[row.kind] || row.kind)}</span></td><td>${ctEscape([row.app, row.tab].filter(Boolean).join(' · ') || '设置页测试')}</td><td class="quota-preview" title="${ctEscape(row.preview)}">${ctEscape(row.preview)}</td><td class="quota-minus">-${ctNumber(row.chars)}</td><td>${row.balanceAfter === null || row.balanceAfter === undefined ? (ctState.quota?.unlimited ? '无限制' : '—') : ctNumber(row.balanceAfter)}</td></tr>`).join('') || '<tr><td colspan="6" class="quota-empty">暂无使用记录。打开 WhatsApp / Telegram 聊天后，每一笔翻译都会记录在这里。</td></tr>';
  $('#quotaRecordSum').textContent = `共 ${ctNumber(data.total)} 笔 · 合计 ${ctNumber(data.sum)} 字符`;
  renderPager('records', data);
}
async function loadQuotaAdjustments() {
  if (!api.quotaAdjustments) return;
  const data = await api.quotaAdjustments({ page: ctState.quotaPages.adjust, pageSize: 5 }).catch(() => null); if (!data) return;
  ctState.quotaPages.adjust = data.page;
  $('#quotaAdjustBody').innerHTML = data.rows.map((row) => `<tr><td class="mono">${ctTime(row.at)}</td><td class="${row.delta >= 0 ? 'quota-plus' : 'quota-minus'}">${row.delta >= 0 ? '+' : ''}${ctNumber(row.delta)}</td><td>${ctNumber(row.balanceAfter)}</td><td>${ctEscape(row.reason || '')}</td></tr>`).join('') || '<tr><td colspan="4" class="quota-empty">暂无调整记录</td></tr>';
  renderPager('adjust', data);
}
async function renderQuotaPage() {
  if (!api.quotaSummary) return;
  renderQuotaSummary(await api.quotaSummary().catch(() => null));
  await Promise.all([loadQuotaRecords(), loadQuotaAdjustments()]);
}
function bindQuotaPage() {
  if (!$('#page-quota')) return;
  $('#quotaRefresh').addEventListener('click', () => { renderQuotaPage(); toast('字符额度已刷新', 'success'); });
  $('#quotaRecordQuery').addEventListener('click', () => { ctState.quotaPages.records = 1; loadQuotaRecords(); });
  $('#quotaRecordKind').addEventListener('change', () => { ctState.quotaPages.records = 1; loadQuotaRecords(); });
  $('#quotaRecordKeyword').addEventListener('keydown', (event) => { if (event.key === 'Enter') { ctState.quotaPages.records = 1; loadQuotaRecords(); } });
  $('#page-quota').addEventListener('click', (event) => {
    const step = event.target.closest('[data-pager-step]'); if (!step) return;
    const name = step.closest('[data-pager]').dataset.pager; ctState.quotaPages[name] = Math.max(1, ctState.quotaPages[name] + Number(step.dataset.pagerStep));
    ({ records: loadQuotaRecords, adjust: loadQuotaAdjustments })[name]?.();
  });
  api.onQuotaChanged?.((summary) => {
    renderQuotaSummary(summary);
    if (!$('#page-quota').classList.contains('is-active')) return;
    clearTimeout(ctState.quotaRefreshTimer);
    ctState.quotaRefreshTimer = setTimeout(() => { loadQuotaRecords(); loadQuotaAdjustments(); }, 500);
  });
}

/* ---------------------------- 启动 ---------------------------- */
async function initChatTranslationUi() {
  api.onChatNotifyClick?.(openTabFromNotification);
  bindTranslationPanel(); bindAccountLayout(); bindAiSettings(); bindQuotaPage();
  const info = await Promise.resolve(api.translatorConfig?.()).catch(() => null);
  if (info) {
    ctState.info = info; ctState.channel = info.channel || 'ai';
    if (Array.isArray(info.languages) && info.languages.length) ctState.languages = info.languages;
    if (Array.isArray(info.channels) && info.channels.length) ctState.channels = info.channels;
    $$('#translationSettingsPanel select[data-lang-list]').forEach((select) => fillLanguageSelect(select, select.dataset.langList === 'source'));
    fillChannelSelect($('#embeddedProvider'));
  }
  renderAiSettings(); renderEmbeddedTranslationSettings();
  renderQuotaSummary(await Promise.resolve(api.quotaSummary?.()).catch(() => null));
  pushAllChatConfigs();
}
