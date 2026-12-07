'use strict';
// 每个页会话有独立的事务。页面负责识别可见消息；只有本模块决定预留额度何时结算。
const { randomUUID } = require('node:crypto');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function createSignalChatFlow({ page, insertText, pressEnter, translate, settle, getConfig, tabId, now = Date.now, sleep = pause, observationMs = 9000 }) {
  const ownerId = `signal-cdp:${tabId}`;
  let active = null, closed = false;
  const live = d => !closed && active === d && !d.finished;
  const run = (params, kind, cfg) => translate({ appId: 'signal', appName: 'Signal', tabLabel: cfg.tabLabel || 'Signal', ...params, kind }, kind, { ownerId });
  async function finish(d, action, error = '') {
    if (!d || d.finished) return;
    d.finished = true;
    if (active === d) active = null;
    // 清理也必须携带原请求编号，不能让旧请求关闭新会话的确认条。
    const reset = closed ? null : page('clearDraft', d.id, error).catch(() => null);
    await Promise.all([...d.tokens].map(t => settle(t, action, ownerId, d.draftId)));
    await reset;
  }
  async function reserveStep(d, payload, kind, cfg) {
    const r = await run({ ...payload, draftId: d.draftId }, kind, cfg);
    if (r?.chargeToken) {
      if (!live(d)) await settle(r.chargeToken, 'cancel', ownerId, d.draftId);
      else d.tokens.add(r.chargeToken);
    }
    if (!live(d)) throw new Error('草稿已变更');
    if (!r?.ok || !String(r.text || '').trim()) throw new Error(r?.error || '翻译未返回文字，本次不发送');
    return r.text;
  }
  async function compose({ requestId, text } = {}) {
    const id = String(requestId || '');
    const original = String(text || '').trim();
    if (closed || !id || id.length > 160 || !original || original.length > 8000) return { ok: false };
    if (active?.id === id) return { ok: false, busy: true };
    if (active?.stage === 'dispatch') { await page('clearDraft', id, '上一条消息还在确认中').catch(() => null); return { ok: false }; }
    const old = active;
    const d = { id, draftId: `sig-${randomUUID()}`, original, translated: '', tokens: new Set(), stage: 'translating' };
    active = d;
    try {
      if (old) await finish(old, 'cancel');
      if (!live(d)) return { ok: false };
      const cfg = getConfig() || {}, send = cfg.send || {}, target = send.target || 'en-US';
      d.translated = await reserveStep(d, { text: original, source: 'auto', target, options: { noPunctuation: !!send.noPunctuation, stripPeriod: !!send.stripPeriod } }, 'send', cfg);
      const readTarget = cfg.receive?.target || 'zh-CN';
      const back = send.boxStyle === 'compact' ? '' : await reserveStep(d, { text: d.translated, source: target, target: readTarget }, 'send-back', cfg);
      if (!live(d)) return { ok: false };
      d.stage = 'ready';
      const shown = await page('applyDraft', { requestId: id, original, translated: d.translated, back, readTarget });
      if (shown !== true && shown !== 'ok') throw new Error('原文或会话已变更，本次不发送');
      return { ok: true };
    } catch (e) { await finish(d, 'cancel', e.message || '翻译失败，本次未发送'); return { ok: false }; }
  }
  async function commit({ requestId } = {}) {
    const d = active;
    if (!d || !live(d) || d.id !== requestId || d.stage !== 'ready') return { ok: false };
    d.stage = 'dispatch';
    try {
      if (await page('prepareCommit', d.id) !== true || !live(d)) throw new Error('输入内容或会话已变更，本次不发送');
      if (d.original !== d.translated) await insertText(d.translated); // 仅插入一次，失败不再粘贴或重复回车。
      if (!live(d) || await page('armSend', d.id) !== true || !live(d)) throw new Error('译文未完整写入，本次不发送');
      // 回车已交给客户端后，后续按键回执或一次页面读取失败，不能据此认定消息未发。
      // 不重按回车；只在原事务的有限观察期内再核对新出站气泡。
      try { await pressEnter(); } catch { /* 已部分投递和未投递统一以气泡判定 */ }
      const deadline = now() + observationMs;
      do {
        if (!live(d)) return { ok: false };
        let observed = false;
        try { observed = await page('sentEvidence', d.id) === true; } catch { /* 页面可能正在重排或关闭 */ }
        if (observed && live(d)) { await finish(d, 'commit'); return { ok: true }; }
        if (now() >= deadline) break;
        await sleep(150);
      } while (true);
      throw new Error('未观察到对应的已发消息，本次不扣字符，不会自动重发');
    } catch (e) { await finish(d, 'cancel', e.message || '发送未确认，本次不扣字符'); return { ok: false }; }
  }
  async function incoming(items) {
    if (closed || !Array.isArray(items)) return;
    const cfg = getConfig() || {}, receive = cfg.receive || {};
    await Promise.all(items.slice(0, 8).map(async item => {
      const id = String(item?.id || ''), sourceText = String(item?.text || '').trim();
      if (!id || !sourceText || sourceText.length > 8000) return;
      let result;
      try {
        const kind = item.kind === 'history' ? 'history' : 'receive';
        if ((item.outbound && receive.ownMessage === false) || (kind === 'history' ? receive.history === false : receive.autoTranslate === false)) throw new Error('该项翻译已关闭');
        const r = await run({ text: sourceText, source: receive.source || 'auto', target: receive.target || 'zh-CN', force: !!item.force }, kind, cfg);
        result = r?.ok && r.text ? { translated: r.text } : { error: r?.error || '翻译失败' };
      } catch (e) { result = { error: e.message || '翻译失败' }; }
      if (!closed) await page('applyTranslations', [{ id, sourceText, ...result }]).catch(() => null);
    }));
  }
  const cancel = id => active && active.id === id ? finish(active, 'cancel') : Promise.resolve();
  const close = () => { closed = true; return finish(active, 'cancel'); };
  return { compose, commit, incoming, cancel, close };
}
module.exports = { createSignalChatFlow };
