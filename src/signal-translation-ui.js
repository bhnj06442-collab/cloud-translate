'use strict';

/*
 * Signal Desktop is a native window, not a WebView. This helper is therefore
 * an explicit, user-triggered best-effort bridge UI. It never captures a
 * global Enter key, never bulk-translates history, and never claims delivery.
 */
(() => {
  const signalApi = window.hello || {};
  const q = (selector, root = document) => root.querySelector(selector);
  const qq = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const FALLBACK_LANGUAGES = [
    ['auto', '自动检测'], ['zh-CN', '中文（简体）'], ['zh-TW', '中文（繁体）'], ['en-US', '英语（美式）'],
    ['en-GB', '英语（英式）'], ['ja', '日语'], ['ko', '韩语'], ['es', '西班牙语'], ['fr', '法语'],
    ['de', '德语'], ['it', '意大利语'], ['pt', '葡萄牙语'], ['ru', '俄语']
  ];
  const model = {
    open: false,
    tabId: '',
    kind: 'send',
    sourceText: '',
    sourceLang: '',
    targetLang: '',
    draftId: '',
    translation: '',
    backTranslation: '',
    tokens: [],
    bridge: null,
    request: 0,
    messageRows: []
  };

  function escapeText(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
  }
  function asArray(value) { return value == null ? [] : (Array.isArray(value) ? value : [value]); }
  function notify(message, kind = 'warn') { if (typeof window.toast === 'function') window.toast(message, kind); }
  function statusText(message, kind = '') {
    const node = q('#signalAssistantStatus');
    if (!node) return;
    node.textContent = message;
    node.className = `signal-assistant-status ${kind}`.trim();
  }
  function fallbackText(message) {
    const node = q('#signalAssistantFallback');
    if (!node) return;
    node.hidden = !message;
    node.textContent = message || '';
  }
  function activeTab() {
    try {
      if (typeof activeEmbeddedTab === 'string' && typeof embeddedTabs !== 'undefined') return embeddedTabs.get(activeEmbeddedTab) || null;
    } catch { /* renderer globals may not exist in static tests */ }
    return null;
  }
  function tabById(tabId) {
    try { return typeof embeddedTabs !== 'undefined' ? embeddedTabs.get(tabId) || null : null; } catch { return null; }
  }
  function signalTab(tab = activeTab()) {
    return tab && (tab.native === true || tab.appId === 'signal' || tabAppIdSafe(tab) === 'signal') ? tab : null;
  }
  function tabAppIdSafe(tab) {
    if (tab?.appId) return tab.appId;
    if (tab?.native) return 'signal';
    return /signal/i.test(String(tab?.url || '')) ? 'signal' : '';
  }
  function currentConfig(tab) {
    try {
      if (typeof chatTranslationConfig === 'function') return chatTranslationConfig(tab);
    } catch { /* use safe fallback */ }
    return {
      send: { target: 'en-US', noPunctuation: false, stripPeriod: false },
      receive: { source: 'auto', target: 'zh-CN' },
      display: { fontFamily: '', fontSize: 15, color: '', bold: false, italic: false }
    };
  }
  function languageItems() {
    try {
      if (typeof ctState !== 'undefined' && Array.isArray(ctState.languages) && ctState.languages.length) return ctState.languages;
    } catch { /* fallback */ }
    return FALLBACK_LANGUAGES.map(([id, name]) => ({ id, name }));
  }
  function channelId() {
    try { return typeof ctState !== 'undefined' ? (ctState.channel || 'ai') : 'ai'; } catch { return 'ai'; }
  }
  function configOptions(tab) {
    const config = currentConfig(tab);
    return {
      channel: channelId(),
      punctuation: {
        noPunctuation: Boolean(config.send?.noPunctuation),
        stripPeriod: Boolean(config.send?.stripPeriod)
      },
      font: {
        family: config.display?.fontFamily || '',
        size: Number(config.display?.fontSize) || 15,
        color: config.display?.color || '',
        bold: Boolean(config.display?.bold),
        italic: Boolean(config.display?.italic)
      },
      chat: config
    };
  }
  function applyDisplayStyle() {
    const tab = tabById(model.tabId);
    const config = currentConfig(tab);
    const node = q('#signalAssistantTranslation');
    if (!node) return;
    node.style.fontFamily = config.display?.fontFamily ? `"${config.display.fontFamily}", "Microsoft YaHei", sans-serif` : '';
    node.style.fontSize = `${Number(config.display?.fontSize) || 15}px`;
    node.style.color = config.display?.color || '';
    node.style.fontWeight = config.display?.bold ? '700' : '400';
    node.style.fontStyle = config.display?.italic ? 'italic' : 'normal';
  }
  function fillSelect(select, value) {
    if (!select) return;
    select.innerHTML = languageItems().map((item) => `<option value="${escapeText(item.id)}">${escapeText(item.name)}</option>`).join('');
    if (value && Array.from(select.options).some((option) => option.value === value)) select.value = value;
  }
  function modeLabel(kind) {
    return ({ send: '发送翻译', 'send-back': '回翻校对', receive: '接收翻译', manual: '手动翻译' }[kind] || '手动翻译');
  }
  function setModeDefaults(kind = model.kind, force = false) {
    const tab = tabById(model.tabId);
    const config = currentConfig(tab);
    const source = q('#signalAssistantSourceLang');
    const target = q('#signalAssistantTargetLang');
    if (kind === 'send') {
      if (force || !model.sourceLang) model.sourceLang = 'zh-CN';
      if (force || !model.targetLang) model.targetLang = config.send?.target || 'en-US';
    } else if (kind === 'send-back') {
      if (force || !model.sourceLang) model.sourceLang = config.send?.target || 'en-US';
      if (force || !model.targetLang) model.targetLang = config.receive?.target || 'zh-CN';
    } else if (kind === 'receive') {
      if (force || !model.sourceLang) model.sourceLang = config.receive?.source || 'auto';
      if (force || !model.targetLang) model.targetLang = config.receive?.target || 'zh-CN';
    } else {
      if (force || !model.sourceLang) model.sourceLang = 'auto';
      if (force || !model.targetLang) model.targetLang = 'zh-CN';
    }
    fillSelect(source, model.sourceLang);
    fillSelect(target, model.targetLang);
  }
  function renderMode() {
    const kind = q('#signalAssistantKind');
    if (kind) kind.value = model.kind;
    setModeDefaults(model.kind);
    const source = q('#signalAssistantSourceLang');
    const target = q('#signalAssistantTargetLang');
    if (source && model.sourceLang) source.value = model.sourceLang;
    if (target && model.targetLang) target.value = model.targetLang;
    const label = q('#signalAssistantModeLabel');
    if (label) label.textContent = modeLabel(model.kind);
    q('#signalAssistantCommit')?.toggleAttribute('hidden', !model.tokens.length || ['send', 'send-back'].includes(model.kind));
  }
  function renderResult() {
    const original = q('#signalAssistantOriginal');
    const translation = q('#signalAssistantTranslation');
    const back = q('#signalAssistantBackTranslation');
    if (original) original.textContent = model.sourceText || '尚未读取或输入原文';
    if (translation && document.activeElement !== translation) translation.value = model.translation || '';
    if (back) back.textContent = model.backTranslation || '翻译后会在这里显示回翻校对';
    q('#signalAssistantResult')?.toggleAttribute('hidden', !model.translation);
    q('#signalAssistantUse')?.toggleAttribute('hidden', !model.translation);
    q('#signalAssistantSend')?.toggleAttribute('hidden', !model.translation || !['send', 'send-back'].includes(model.kind));
    applyDisplayStyle();
    renderMode();
  }
  function renderBridge(result) {
    model.bridge = result || null;
    const node = q('#signalAssistantBridge');
    if (!node) return;
    if (result?.ok && result?.supported !== false) {
      node.textContent = result.foreground ? '桥接可用 · Signal 窗口可见' : '桥接可用 · 读取前请让 Signal 窗口保持可见';
      node.className = 'signal-bridge-state security-pass';
      fallbackText('');
      return;
    }
    const reason = result?.error || (result?.supported === false ? '当前平台不支持 Signal 原生桥接' : 'Signal 原生桥接暂不可用');
    node.textContent = `桥接不可用：${reason}`;
    node.className = 'signal-bridge-state security-warn';
    fallbackText('可继续手动输入文本并翻译；读取、填入或发送失败时，请复制译文，在 Signal 原生窗口中手工粘贴并点击发送。桥接不会自动翻译后台全部历史，也不捕获全局回车。');
  }
  function renderVisibleMessages(messages) {
    const list = q('#signalAssistantMessages');
    model.messageRows = asArray(messages).filter((item) => String(item?.text || '').trim()).slice(0, 30);
    if (!list) return;
    list.hidden = !model.messageRows.length;
    list.innerHTML = model.messageRows.length
      ? `<div class="signal-message-pick-note">仅读取当前可见内容。请选择一条文本再翻译：</div>${model.messageRows.map((item, index) => `<button type="button" class="signal-message-row" data-signal-message-index="${index}"><span>${escapeText(item.text)}</span><small>${escapeText(item.sender || item.author || '可见消息')}</small></button>`).join('')}`
      : '';
  }
  function normalizeTokens(result) {
    const values = result?.tokens ?? result?.chargeToken ?? result?.chargeTokens;
    return asArray(values).filter((value) => value != null && String(value) !== '').map(String);
  }
  async function settleTokens(action) {
    const tokens = model.tokens.slice();
    if (!tokens.length || typeof signalApi.signalSettle !== 'function') return null;
    model.tokens = [];
    renderMode();
    return Promise.resolve(signalApi.signalSettle({ tabId: model.tabId, draftId: model.draftId, action, tokens })).catch(() => null);
  }
  function invalidateResult(reason = '') {
    if (model.tokens.length) settleTokens('cancel');
    model.translation = '';
    model.backTranslation = '';
    if (reason) statusText(reason, 'muted');
    renderResult();
  }
  async function readBridgeStatus() {
    if (!model.tabId || typeof signalApi.signalBridgeStatus !== 'function') {
      renderBridge({ ok: false, supported: false, error: '父进程未暴露 Signal 桥接接口' });
      return null;
    }
    statusText('正在检查 Signal 原生桥接…');
    const result = await Promise.resolve(signalApi.signalBridgeStatus(model.tabId)).catch((error) => ({ ok: false, error: error?.message || '桥接检查失败' }));
    renderBridge(result);
    statusText(result?.ok ? '可按需读取当前 Signal 内容' : '可继续手动输入，读取/填入需原生桥接可用', result?.ok ? 'success' : 'warn');
    return result;
  }
  async function readComposer() {
    if (!model.tabId || typeof signalApi.signalReadComposer !== 'function') { notify('当前环境没有 Signal 读取输入框接口', 'warn'); return null; }
    statusText('正在读取当前 Signal 输入框…');
    const result = await Promise.resolve(signalApi.signalReadComposer(model.tabId)).catch((error) => ({ ok: false, error: error?.message || '读取输入框失败' }));
    if (result?.ok) {
      invalidateResult('已读取输入框内容，可编辑后翻译');
      model.sourceText = String(result.text || '');
      const sourceText = q('#signalAssistantSourceText'); if (sourceText) sourceText.value = model.sourceText;
      statusText('已读取当前输入框；请确认原文后点击翻译', 'success');
      fallbackText('');
    } else {
      statusText(`读取输入框失败：${result?.error || 'Signal 未提供可读输入框'}`, 'warn');
      fallbackText('请让 Signal 原生窗口可见并置于前台后重试；如果仍不可读，请手动粘贴文本。');
    }
    return result;
  }
  async function readVisible() {
    if (!model.tabId || typeof signalApi.signalReadVisible !== 'function') { notify('当前环境没有 Signal 可见消息接口', 'warn'); return null; }
    statusText('正在读取当前可见消息…');
    const result = await Promise.resolve(signalApi.signalReadVisible(model.tabId)).catch((error) => ({ ok: false, error: error?.message || '读取可见消息失败' }));
    if (result?.ok) {
      renderVisibleMessages(result.messages);
      statusText(model.messageRows.length ? '请选择一条可见消息再翻译' : '当前没有可选的可见消息', model.messageRows.length ? 'success' : 'warn');
      fallbackText('');
    } else {
      renderVisibleMessages([]);
      statusText(`读取可见消息失败：${result?.error || 'Signal 未提供可见文本'}`, 'warn');
      fallbackText('仅读取当前可见内容；失败时请复制一条消息到下方文本框再翻译。');
    }
    return result;
  }
  async function translate() {
    const textNode = q('#signalAssistantSourceText');
    const input = String(textNode?.value || '').trim();
    if (!input) { notify('请先输入或读取一段 Signal 文本', 'warn'); textNode?.focus(); return null; }
    if (model.tokens.length) await settleTokens('cancel');
    model.sourceText = input;
    model.draftId = `signal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const requestId = ++model.request;
    statusText(`正在通过${channelId()}翻译…`);
    fallbackText('');
    const payload = {
      tabId: model.tabId,
      kind: model.kind,
      draftId: model.draftId,
      text: input,
      source: q('#signalAssistantSourceLang')?.value || model.sourceLang || 'auto',
      target: q('#signalAssistantTargetLang')?.value || model.targetLang || 'zh-CN',
      options: configOptions(tabById(model.tabId))
    };
    const result = await Promise.resolve(signalApi.signalTranslate?.(payload)).catch((error) => ({ ok: false, error: error?.message || 'Signal 翻译调用失败' }));
    if (requestId !== model.request) return result;
    if (!result?.ok) {
      model.translation = '';
      model.backTranslation = '';
      renderResult();
      statusText(`翻译失败：${result?.error || '未返回译文'}`, 'warn');
      fallbackText('本次没有扣除字符；请检查通道、语言或手动复制文本重试。');
      return result;
    }
    model.translation = String(result.text || result.translation || result.translatedText || '');
    model.backTranslation = String(result.backTranslation || result.backText || result.reverseText || result.retranslated || '');
    model.tokens = normalizeTokens(result);
    // 发送翻译与回翻只暂存字符：Signal 确认消息已从输入框发出后才扣除；取消、编辑或未发出时全额退回。
    if (['send', 'send-back'].includes(model.kind) && model.tokens.length) {
      statusText('翻译完成 · 消息发出后才扣字符，取消或未发出不扣', 'success');
    } else {
      statusText('翻译完成', 'success');
    }
    renderResult();
    return result;
  }
  async function copyTranslation() {
    const value = String(q('#signalAssistantTranslation')?.value || model.translation || '').trim();
    if (!value) { notify('没有可复制的译文', 'warn'); return; }
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else { const input = q('#signalAssistantTranslation'); input.focus(); input.select(); document.execCommand('copy'); }
      notify('译文已复制，可在 Signal 中手工粘贴', 'success');
      fallbackText('手工回退：请在 Signal 输入框中粘贴译文并由你点击发送。');
    } catch { notify('复制失败，请手动选择译文复制', 'warn'); }
  }
  function nativeVisibleHint() {
    return '正在暂时显示 Signal 原生窗口并尝试操作。请确保 Signal 位于前台；UIA 只代表尝试，不能验证送达。';
  }
  async function withNativeVisible(task) {
    const reopen = model.open;
    if (reopen) {
      statusText(nativeVisibleHint(), 'warn');
      const overlay = q('#signalTranslationOverlay');
      if (overlay) overlay.hidden = true;
      model.open = false;
      if (typeof window.scheduleNativeSync === 'function') window.scheduleNativeSync();
      await new Promise((resolve) => setTimeout(resolve, 180));
    }
    const result = await Promise.resolve().then(task).catch((error) => ({ ok: false, error: error?.message || 'Signal 原生操作失败' }));
    if (reopen) {
      const overlay = q('#signalTranslationOverlay');
      if (overlay) overlay.hidden = false;
      model.open = true;
      if (typeof window.scheduleNativeSync === 'function') window.scheduleNativeSync();
    }
    return result;
  }
  function evaluateFill(result) {
    return Boolean(result?.ok && result?.verified !== false && result?.filled !== false && result?.valid !== false);
  }
  async function fillDraft() {
    const value = String(q('#signalAssistantTranslation')?.value || model.translation || '').trim();
    if (!value) { notify('请先生成译文', 'warn'); return null; }
    const result = await withNativeVisible(() => signalApi.signalFillDraft?.({ tabId: model.tabId, text: value }));
    if (evaluateFill(result)) {
      statusText('已尝试填入 Signal，并完成桥接回读验证', 'success');
      fallbackText('请在 Signal 中核对输入框内容；云端翻译不会替你点击发送。');
      notify('已填入 Signal，请核对后自行发送', 'success');
    } else {
      statusText(`未验证填入：${result?.error || 'Signal 原生窗口未确认文本一致'}`, 'warn');
      fallbackText('未验证成功，不能冒充已填入。请复制译文，在 Signal 原生窗口中手工粘贴并核对。');
      notify('Signal 未验证填入，请使用手工回退', 'warn');
    }
    return result;
  }
  async function trySend() {
    const value = String(q('#signalAssistantTranslation')?.value || model.translation || '').trim();
    if (!value) { notify('请先生成译文', 'warn'); return null; }
    statusText('正在准备受控发送；不会模拟全局回车…');
    const fill = await withNativeVisible(() => signalApi.signalFillDraft?.({ tabId: model.tabId, text: value }));
    if (!evaluateFill(fill)) {
      statusText(`发送已停止：未验证填入 ${fill?.error ? `（${fill.error}）` : ''}`, 'warn');
      fallbackText('保守回退：复制译文，手工粘贴到 Signal 并由你点击发送；本次不扣字符。');
      return fill;
    }
    const prepared = await withNativeVisible(() => signalApi.signalPrepareSend?.({ tabId: model.tabId, text: value }));
    if (!prepared?.ok || !prepared.confirmationToken) {
      statusText(`发送已停止：${prepared?.error || 'Signal 未返回一次性确认令牌'}`, 'warn');
      fallbackText('没有可靠的发送前确认，未继续发送。本次不扣字符，请手工粘贴并发送。');
      return prepared;
    }
    const message = 'Signal 将调用原生发送按钮发送这条译文。确认后请在 Signal 中核对是否已发出。\n\n只有 Signal 确认消息已从输入框发出时才扣除字符；未发出不扣字符。';
    const confirmed = typeof window.askConfirmation === 'function' ? await window.askConfirmation('确认尝试发送到 Signal', message, '确认尝试发送') : window.confirm(message);
    if (!confirmed) {
      statusText('已取消发送', 'muted');
      fallbackText('译文仍可复制，或点击“填入 Signal”后由你手工发送。');
      return { ok: false, cancelled: true };
    }
    const sent = await withNativeVisible(() => signalApi.signalSendDraft?.({ tabId: model.tabId, text: value, confirmationToken: prepared.confirmationToken, userConfirmed: true }));
    if (sent?.ok && sent.charged) {
      model.tokens = [];
      statusText('已通过 Signal 发送，已按实际发送扣除字符', 'success');
      fallbackText('Signal 已确认消息离开输入框。请在 Signal 中核对是否已送达。');
    } else if (sent?.ok) {
      statusText('已提交给 Signal，但未确认发出，本次不扣字符', 'warn');
      fallbackText('Signal 未确认输入框已清空，本次不扣字符。请在 Signal 中核对是否实际发送。');
    } else {
      statusText(`Signal 未确认发送：${sent?.error || 'UIA 尝试失败'}`, 'warn');
      fallbackText('未确认发送，本次不扣字符。请复制译文，在 Signal 中手工粘贴并点击发送。');
    }
    if (model.tokens.length) await settleTokens('cancel');
    return sent;
  }
  async function commitTranslation() {
    if (!model.tokens.length) return;
    const result = await settleTokens('commit');
    if (result?.ok === false) {
      statusText(`字符结算失败：${result.error || '未完成结算'}`, 'warn');
      return;
    }
    statusText('已确认译文并完成字符结算', 'success');
    renderResult();
  }
  function setDialogVisible(visible) {
    const overlay = q('#signalTranslationOverlay');
    if (!overlay) return;
    overlay.hidden = !visible;
    model.open = Boolean(visible);
    if (typeof window.scheduleNativeSync === 'function') window.scheduleNativeSync();
  }
  async function openAssistant() {
    const tab = signalTab();
    if (!tab) { notify('请先激活 Signal 标签', 'warn'); return; }
    if (model.open && model.tabId === tab.id) return;
    model.tabId = tab.id;
    model.kind = q('#signalAssistantKind')?.value || 'send';
    model.sourceText = '';
    model.sourceLang = '';
    model.targetLang = '';
    model.translation = '';
    model.backTranslation = '';
    model.tokens = [];
    model.draftId = '';
    const sourceText = q('#signalAssistantSourceText'); if (sourceText) sourceText.value = '';
    renderMode(); renderVisibleMessages([]); renderResult();
    setDialogVisible(true);
    await readBridgeStatus();
    q('#signalAssistantSourceText')?.focus();
  }
  async function closeAssistant() {
    if (model.tokens.length) await settleTokens('cancel');
    model.request += 1;
    setDialogVisible(false);
    statusText('已关闭 Signal 翻译助手');
  }
  function updateEntry(tab) {
    const isSignal = Boolean(signalTab(tab));
    ['#signalTranslationAssistant', '#signalTranslationAssistantSettings'].forEach((selector) => {
      const node = q(selector); if (node) node.hidden = !isSignal;
    });
    if (!isSignal && model.open) closeAssistant();
  }
  function bind() {
    q('#signalTranslationAssistant')?.addEventListener('click', openAssistant);
    q('#signalTranslationAssistantSettings')?.addEventListener('click', openAssistant);
    q('#signalTranslationClose')?.addEventListener('click', closeAssistant);
    q('#signalTranslationCancel')?.addEventListener('click', closeAssistant);
    q('#signalAssistantReadComposer')?.addEventListener('click', readComposer);
    q('#signalAssistantReadVisible')?.addEventListener('click', readVisible);
    q('#signalAssistantTranslate')?.addEventListener('click', translate);
    q('#signalAssistantCopy')?.addEventListener('click', copyTranslation);
    q('#signalAssistantUse')?.addEventListener('click', fillDraft);
    q('#signalAssistantSend')?.addEventListener('click', trySend);
    q('#signalAssistantCommit')?.addEventListener('click', commitTranslation);
    q('#signalAssistantKind')?.addEventListener('change', (event) => { model.kind = event.target.value; model.sourceLang = ''; model.targetLang = ''; invalidateResult('翻译类型已切换，请重新翻译'); });
    q('#signalAssistantSourceLang')?.addEventListener('change', (event) => { model.sourceLang = event.target.value; invalidateResult('源语言已修改，请重新翻译'); });
    q('#signalAssistantTargetLang')?.addEventListener('change', (event) => { model.targetLang = event.target.value; invalidateResult('目标语言已修改，请重新翻译'); });
    q('#signalAssistantSourceText')?.addEventListener('input', (event) => {
      model.sourceText = event.target.value;
      if (model.tokens.length || model.translation) invalidateResult('原文已编辑，旧翻译预占已取消，请重新翻译');
    });
    q('#signalAssistantTranslation')?.addEventListener('input', (event) => {
      model.translation = event.target.value;
      if (model.tokens.length) { settleTokens('cancel'); statusText('译文已编辑，旧字符预占已取消；发送/复制前请重新确认', 'warn'); }
      model.backTranslation = '';
      const back = q('#signalAssistantBackTranslation'); if (back) back.textContent = '译文已编辑，回翻需要重新翻译';
    });
    q('#signalAssistantMessages')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-signal-message-index]');
      if (!button) return;
      const row = model.messageRows[Number(button.dataset.signalMessageIndex)];
      if (!row) return;
      model.kind = 'receive';
      model.sourceLang = '';
      model.targetLang = '';
      model.sourceText = String(row.text || '');
      const sourceText = q('#signalAssistantSourceText'); if (sourceText) sourceText.value = model.sourceText;
      renderMode();
      statusText('已选择一条可见消息；请点击翻译，不会批量翻译其他消息', 'success');
    });
    q('#signalTranslationOverlay')?.addEventListener('click', (event) => { if (event.target.id === 'signalTranslationOverlay') closeAssistant(); });
    q('#signalTranslationDialog')?.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); closeAssistant(); } });
    window.signalTranslationTabChanged = updateEntry;
    window.SignalTranslationUI = Object.freeze({ open: openAssistant, close: closeAssistant, refreshBridge: readBridgeStatus, readComposer, readVisible, translate, fillDraft, send: trySend, state: model });
    updateEntry(activeTab());
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true });
  else bind();
})();
