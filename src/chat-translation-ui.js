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
const ctState = { info: null, languages: CT_FALLBACK_LANGUAGES, channels: CT_FALLBACK_CHANNELS, channel: 'ai', appFilter: '', quota: null, quotaPages: { daily: 1, records: 1, adjust: 1 }, quotaRefreshTimer: null, quotaWarnAt: 0 };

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
function ctBeijingDate(offsetDays = 0) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + offsetDays * 86400000)); }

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
    enabled: !tab.native,
    appId: tab.appId || (/whatsapp/i.test(tab.url) ? 'whatsapp' : 'telegram'),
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
function attachChatBridge(tab, view) {
  view.addEventListener('dom-ready', () => pushChatConfig(tab));
  view.addEventListener('ipc-message', (event) => {
    if (event.channel === 'ct:ready') pushChatConfig(tab);
    else if (event.channel === 'ct:quota-empty') {
      if (Date.now() - ctState.quotaWarnAt > 60000) { ctState.quotaWarnAt = Date.now(); toast('字符额度不足，聊天翻译已暂停。请到“字符额度”页面申请增加额度。', 'warn'); }
    }
  });
  view.addEventListener('page-title-updated', (event) => {
    const match = String(event.title || '').match(/\((\d{1,5})\)/);
    const unread = match ? Number(match[1]) : 0;
    if (unread !== (tab.unread || 0)) { tab.unread = unread; renderEmbeddedTabs(); }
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
  $('#accountPositionSelect').value = settings.accountPosition === 'left' ? 'left' : 'top';
  setSwitch($('#accountGroupSwitch'), settings.accountGroup !== false);
  previewFont(c);
}
function applyEmbeddedTypography(tab) { previewFont(effectiveTranslation(tab)); }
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
  if (!left && tabs.parentElement === column) { const toolbar = $('.embedded-toolbar', panel); const title = $('.embedded-title', toolbar); title.after(tabs); }
  renderEmbeddedTabs();
  if (typeof scheduleNativeSync === 'function') scheduleNativeSync();
}
function bindAccountLayout() {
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
  badge.hidden = false; badge.textContent = ctCompact(summary.available);
  badge.classList.toggle('is-low', summary.available < 20000);
  badge.title = `当前可用 ${ctNumber(summary.available)} 字符`;
}
function renderQuotaSummary(summary) {
  if (!summary) return;
  ctState.quota = summary; renderQuotaBadge(summary);
  if (!$('#quotaGranted')) return;
  $('#quotaOwnerTitle').textContent = `${summary.owner}的永久字符额度`;
  $('#quotaGranted').textContent = ctNumber(summary.granted);
  $('#quotaConsumed').textContent = ctNumber(summary.consumed);
  $('#quotaBalance').textContent = ctNumber(summary.balance);
  $('#quotaAvailable').textContent = ctNumber(summary.available);
  const remain = summary.granted ? Math.max(0, Math.min(1, summary.balance / summary.granted)) : 0;
  $('#quotaProgressBar').style.width = `${(remain * 100).toFixed(2)}%`;
  $('#quotaProgressBar').classList.toggle('is-low', remain < 0.1);
  $('#quotaProgressText').textContent = `剩余 ${(remain * 100).toFixed(1)}% · 已使用 ${(summary.usedRatio * 100).toFixed(1)}%`;
  $('#quotaTodayText').textContent = `今日（北京时间 ${summary.today}）消耗 ${ctNumber(summary.todayStats.total)} 字符 · ${summary.todayStats.count || 0} 笔`;
  $('#quotaStatusTag').textContent = summary.available > 0 ? '账号使用中' : '额度已用完';
  $('#quotaStatusTag').className = `tag ${summary.available > 0 ? 'tag-success' : 'tag-danger'}`;
  const kinds = [['send', '发送翻译', '输入框回车翻译'], ['send-back', '回翻校对', '二次确认回翻'], ['receive', '接收翻译', '新消息自动翻译'], ['history', '历史记录翻译', '打开会话的历史消息']];
  $('#quotaKinds').innerHTML = kinds.map(([id, name, hint]) => `<div class="quota-kind"><span>${name}</span><strong>${ctNumber(summary.byKind[id])}</strong><small>今日 ${ctNumber(summary.todayStats[id])} · ${hint}</small></div>`).join('');
}
function renderPager(name, data) {
  const pager = $(`.quota-pager[data-pager="${name}"]`); if (!pager) return;
  $('[data-pager-label]', pager).textContent = `第 ${data.page} 页 / 共 ${data.pages} 页 · 共 ${data.total} 条`;
  $('[data-pager-step="-1"]', pager).disabled = data.page <= 1;
  $('[data-pager-step="1"]', pager).disabled = data.page >= data.pages;
}
async function loadQuotaDaily() {
  if (!api.quotaDaily) return;
  const data = await api.quotaDaily({ from: $('#quotaDailyFrom').value, to: $('#quotaDailyTo').value, page: ctState.quotaPages.daily, pageSize: 10 }).catch(() => null); if (!data) return;
  ctState.quotaPages.daily = data.page;
  $('#quotaDailyBody').innerHTML = data.rows.map((row) => `<tr><td>${row.day}</td><td>${ctNumber(row.send)}</td><td>${ctNumber(row['send-back'])}</td><td>${ctNumber(row.receive)}</td><td>${ctNumber(row.history)}</td><td><strong>${ctNumber(row.total)}</strong></td></tr>`).join('') || '<tr><td colspan="6" class="quota-empty">所选日期内暂无记录</td></tr>';
  $('#quotaDailySum').textContent = `${data.from} 至 ${data.to} 合计 ${ctNumber(data.sum)} 字符`;
  renderPager('daily', data);
}
async function loadQuotaRecords() {
  if (!api.quotaRecords) return;
  const data = await api.quotaRecords({ page: ctState.quotaPages.records, pageSize: 12, kind: $('#quotaRecordKind').value, from: $('#quotaRecordFrom').value, to: $('#quotaRecordTo').value, keyword: $('#quotaRecordKeyword').value }).catch(() => null); if (!data) return;
  ctState.quotaPages.records = data.page;
  $('#quotaRecordBody').innerHTML = data.rows.map((row) => `<tr><td class="mono">${ctTime(row.at)}</td><td><span class="quota-kind-tag kind-${row.kind}">${ctEscape(data.kindLabels[row.kind] || row.kind)}</span></td><td>${ctEscape([row.app, row.tab].filter(Boolean).join(' · ') || '设置页测试')}</td><td class="quota-preview" title="${ctEscape(row.preview)}">${ctEscape(row.preview)}</td><td class="quota-minus">-${ctNumber(row.chars)}</td><td>${ctNumber(row.balanceAfter)}</td></tr>`).join('') || '<tr><td colspan="6" class="quota-empty">暂无使用记录。打开 WhatsApp / Telegram 聊天后，每一笔翻译都会记录在这里。</td></tr>';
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
async function loadQuotaRequests() {
  if (!api.quotaRequests) return;
  const data = await api.quotaRequests().catch(() => null); if (!data) return;
  const status = { pending: '待审核', approved: '已通过', rejected: '未通过' };
  $('#quotaRequestList').innerHTML = data.rows.length ? data.rows.map((row) => `<div class="quota-request"><div><strong>+${ctNumber(row.amount)} 字符</strong><small>${ctTime(row.at)}${row.reason ? ` · ${ctEscape(row.reason)}` : ''}</small></div><span class="tag ${row.status === 'approved' ? 'tag-success' : ''}">${status[row.status] || row.status}</span></div>`).join('') : '<p class="quota-empty">暂无申请记录。</p>';
}
async function renderQuotaPage() {
  if (!api.quotaSummary) return;
  if (!$('#quotaDailyFrom').value) { $('#quotaDailyFrom').value = ctBeijingDate(-29); $('#quotaDailyTo').value = ctBeijingDate(0); }
  renderQuotaSummary(await api.quotaSummary().catch(() => null));
  await Promise.all([loadQuotaDaily(), loadQuotaRecords(), loadQuotaAdjustments(), loadQuotaRequests()]);
}
function bindQuotaPage() {
  if (!$('#page-quota')) return;
  $('#quotaRefresh').addEventListener('click', () => { renderQuotaPage(); toast('字符额度已刷新', 'success'); });
  $('#quotaDailyQuery').addEventListener('click', () => { ctState.quotaPages.daily = 1; loadQuotaDaily(); });
  $('#quotaRecordQuery').addEventListener('click', () => { ctState.quotaPages.records = 1; loadQuotaRecords(); });
  $('#quotaRecordKind').addEventListener('change', () => { ctState.quotaPages.records = 1; loadQuotaRecords(); });
  $('#quotaRecordKeyword').addEventListener('keydown', (event) => { if (event.key === 'Enter') { ctState.quotaPages.records = 1; loadQuotaRecords(); } });
  $('#page-quota').addEventListener('click', (event) => {
    const step = event.target.closest('[data-pager-step]'); if (!step) return;
    const name = step.closest('[data-pager]').dataset.pager; ctState.quotaPages[name] = Math.max(1, ctState.quotaPages[name] + Number(step.dataset.pagerStep));
    ({ daily: loadQuotaDaily, records: loadQuotaRecords, adjust: loadQuotaAdjustments })[name]();
  });
  $('#quotaRequestSubmit').addEventListener('click', async () => {
    const result = await Promise.resolve(api.submitQuotaRequest?.({ amount: $('#quotaRequestAmount').value, reason: $('#quotaRequestReason').value })).catch(() => null);
    if (!result?.ok) { toast(result?.error || '额度申请提交失败', 'warn'); return; }
    $('#quotaRequestReason').value = '';
    toast('额度申请已提交，状态为“待审核”', 'success');
    loadQuotaRequests();
  });
  api.onQuotaChanged?.((summary) => {
    renderQuotaSummary(summary);
    if (!$('#page-quota').classList.contains('is-active')) return;
    clearTimeout(ctState.quotaRefreshTimer);
    ctState.quotaRefreshTimer = setTimeout(() => { if (ctState.quotaPages.records === 1) loadQuotaRecords(); loadQuotaDaily(); }, 500);
  });
}

/* ---------------------------- 启动 ---------------------------- */
async function initChatTranslationUi() {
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
