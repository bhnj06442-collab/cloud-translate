'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const SCRIPT = fs.readFileSync(path.join(__dirname, '../../src/signal-page.js'), 'utf8');
const failures = [];
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, condition, detail = '') {
  if (condition) { results.push(`ok   ${name}`); return true; }
  results.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  failures.push(name);
  return false;
}

let win;
const run = (code) => win.webContents.executeJavaScript(code, true);

async function inject() {
  await run(`(function(){
    window.__bridgeCalls = [];
    window.__ctBridge = function (payload) {
      try { window.__bridgeCalls.push(JSON.parse(payload)); } catch (e) {}
    };
    return true;
  })()`);
  return run(SCRIPT);
}

async function dispatchKey(selector, key, extra = {}) {
  return run(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'missing';
    const event = new KeyboardEvent('keydown', Object.assign({
      key: ${JSON.stringify(key)}, code: ${JSON.stringify(key)},
      keyCode: ${key === 'Enter' ? 13 : key === 'Escape' ? 27 : 65},
      which: ${key === 'Enter' ? 13 : key === 'Escape' ? 27 : 65},
      bubbles: true, cancelable: true
    }, ${JSON.stringify(extra)}));
    return el.dispatchEvent(event) ? 'passed' : 'blocked';
  })()`);
}

async function dispatchClick(selector) {
  return run(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'missing';
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, view: window });
    return el.dispatchEvent(event) ? 'passed' : 'blocked';
  })()`);
}

async function bridgeCount(type) {
  return run(`window.__bridgeCalls.filter((item) => item.type === ${JSON.stringify(type)}).length`);
}

async function main() {
  win = new BrowserWindow({
    width: 1100, height: 800, show: false,
    webPreferences: { contextIsolation: false, nodeIntegration: false, sandbox: false }
  });
  await win.loadFile(path.join(__dirname, 'page.html'));
  await wait(120);
  await run(`(function(){ for (let i = 3; i < 18; i += 1) window.addSignalMessage('初始历史消息 ' + i, i % 2 === 0); })()`);
  await inject();
  await run(`window.__ctSignal.applyConfig(${JSON.stringify({ autoTranslate: true, ownMessage: true, history: true, receiveTarget: 'zh-CN' })})`);
  await wait(900);

  const version = await run('window.__ctSignal && window.__ctSignal.version');
  const expectedVersion = require('../../package.json').version;
  check(`v${expectedVersion} 页面脚本加载成功`, version === expectedVersion, String(version));

  const diag = JSON.parse(await run('window.__ctSignal.diagnose()') || '{}');
  check('按官方 CompositionInput/Quill 语义识别编辑框', Boolean(diag.composer) && /ql-editor/.test(diag.composer.cls || '') && diag.composer.testId === '', JSON.stringify(diag.composer));
  check('按官方 module-message 语义识别双向消息', diag.messages === 18, String(diag.messages));
  check('绑定状态正常', diag.bridge === true);

  const firstScan = await run('window.__bridgeCalls.find((item) => item.type === "messages")');
  check('历史消息扫描最多 8 条且包含自己的出站消息', Boolean(firstScan) && firstScan.items.length <= 8 && firstScan.items.some((item) => item.outbound === true) && firstScan.items.some((item) => item.outbound === false), JSON.stringify(firstScan));
  check('历史扫描项带 history kind、稳定 id 与原文', Boolean(firstScan) && firstScan.items.every((item) => item.kind === 'history' && item.id && item.text), JSON.stringify(firstScan));
  const initialItems = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').flatMap((item) => item.items || []).filter((item) => item.text === 'Hi, this is Bella. 👋' || item.text === 'Hello Bella, nice to meet you.' || item.text === 'See you tomorrow at nine.' || item.text.indexOf('初始历史消息 ') === 0)`);
  check('首轮 18 条消息均固定为 history，第二批第 9 条不重分类', initialItems.length >= 18 && initialItems[8]?.kind === 'history', JSON.stringify(initialItems.slice(7, 10)));
  check('首轮第三批第 17 条仍固定为 history', initialItems.length >= 18 && initialItems[16]?.kind === 'history', JSON.stringify(initialItems.slice(15, 18)));
  check('消息正文优先语义外层并合并多个 dir 子节点', Boolean(firstScan) && firstScan.items.some((item) => item.text === 'Hi, this is Bella. 👋') && !firstScan.items.some((item) => item.text === 'React'), JSON.stringify(firstScan));
  check('真实 metadata、时间和 sr-only 重复正文不进入消息正文', Boolean(firstScan) && firstScan.items.some((item) => item.text === 'Hello Bella, nice to meet you.') && !firstScan.items.some((item) => /刚刚|双勾|metadata|Hi, this is Bella\. 👋Hi/.test(item.text)), JSON.stringify(firstScan));

  const applied = await run(`window.__ctSignal.applyTranslations(${JSON.stringify((firstScan?.items || []).map((item) => ({ id: item.id, sourceText: item.text, translated: '译文：' + item.text })))})`);
  check('双向消息原文下各显示一次译文', applied === firstScan.items.length && await run('document.querySelectorAll(".ct-signal-tr").length') === firstScan.items.length, String(applied));
  check('译文没有重复挂载到同一气泡', await run(`Array.from(document.querySelectorAll('.module-message__container')).every((holder) => holder.querySelectorAll(':scope > .ct-signal-tr').length <= 1)`), 'same bubble');

  const copyBefore = await bridgeCount('copy');
  const copyResult = await dispatchClick('.ct-signal-tr [data-ct-action="copy"]');
  const copyAfter = await bridgeCount('copy');
  check('译文复制通过既有 bridge 事件', (copyResult === 'passed' || copyResult === 'blocked') && copyAfter === copyBefore + 1, `${copyResult}/${copyBefore}->${copyAfter}`);
  const refreshBefore = await bridgeCount('messages');
  const refreshResult = await dispatchClick('.ct-signal-tr [data-ct-action="refresh"]');
  const refreshCall = await run('window.__bridgeCalls.filter((item) => item.type === "messages").slice(-1)[0]');
  check('刷新只请求当前气泡且标记 force', (refreshResult === 'passed' || refreshResult === 'blocked') && await bridgeCount('messages') === refreshBefore + 1 && refreshCall.items.length === 1 && refreshCall.items[0].force === true, JSON.stringify(refreshCall));
  await run(`window.__ctSignal.applyTranslations(${JSON.stringify([{ id: refreshCall.items[0].id, sourceText: refreshCall.items[0].text, translated: '刷新后的译文' }])})`);

  await run(`window.addSignalMessage('<b>text</b>', false, 'literal-message')`);
  await wait(700);
  const literalCall = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').flatMap((item) => item.items || []).find((item) => item.text === '<b>text</b>')`);
  check('literal HTML 仅作为正文文本发送', Boolean(literalCall) && literalCall.text === '<b>text</b>', JSON.stringify(literalCall));
  await run(`window.__ctSignal.applyTranslations(${JSON.stringify([{ id: literalCall?.id, sourceText: '<b>text</b>', translated: '<b>translated</b>' }])})`);
  check('literal HTML 翻译使用 textContent 不执行或改写 HTML', await run(`(function(){ const box=Array.from(document.querySelectorAll('.ct-signal-tr')).find((node) => node.getAttribute('data-source-text') === '<b>text</b>'); return Boolean(box) && box.textContent.includes('<b>translated</b>') && !box.querySelector('b'); })()`));

  await run(`window.addSignalMessage('待恢复的错误状态', false, 'error-message')`);
  await wait(700);
  const errorCall = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').flatMap((item) => item.items || []).find((item) => item.text === '待恢复的错误状态')`);
  await run(`window.__ctSignal.applyTranslations(${JSON.stringify([{ id: errorCall?.id, sourceText: '待恢复的错误状态', error: 'local error' }])})`);
  check('消息翻译错误状态显示', await run(`Array.from(document.querySelectorAll('.ct-signal-tr[data-error="1"]')).some((box) => box.textContent.includes('local error'))`));
  await run(`window.__ctSignal.applyTranslations(${JSON.stringify([{ id: errorCall?.id, sourceText: '待恢复的错误状态', translated: '错误状态已恢复' }])})`);
  check('迟到成功结果会清除消息错误状态', await run(`(function(){ const box=Array.from(document.querySelectorAll('.ct-signal-tr')).find((node) => node.getAttribute('data-source-text') === '待恢复的错误状态'); return Boolean(box) && !box.hasAttribute('data-error') && box.textContent.includes('错误状态已恢复'); })()`));

  const messageCallStart = await bridgeCount('messages');
  await run(`(function(){ for (let i = 0; i < 17; i += 1) window.addSignalMessage('连续加载消息 ' + i, i % 2 === 0); })()`);
  await wait(1200);
  const bulkCalls = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').slice(${messageCallStart})`);
  const bulkItems = bulkCalls.flatMap((item) => item.items || []);
  check('超过 16 条消息分批发送且每批不超过 8 条', bulkCalls.length >= 3 && bulkCalls.every((item) => item.items.length <= 8), JSON.stringify(bulkCalls.map((item) => item.items.length)));
  check('连续 DOM 变化最终覆盖全部新消息且使用 receive kind', new Set(bulkItems.map((item) => item.text)).size >= 17 && bulkItems.every((item) => item.kind === 'receive'), `items=${bulkItems.length}`);

  // 虚拟列表复用同一个官方 data-testid 外壳：旧译文必须被移除，不能串到新原文。
  await run(`(function(){ const body=document.querySelector('[data-testid="1001"] .module-message__text'); body.textContent='复用后的新消息 🧩'; })()`);
  await wait(700);
  const reusedScan = await run('window.__bridgeCalls.filter((item) => item.type === "messages").slice(-1)[0]');
  check('虚拟复用后按新原文重新请求', reusedScan.items.length === 1 && reusedScan.items[0].text === '复用后的新消息 🧩', JSON.stringify(reusedScan));
  await run(`window.__ctSignal.applyTranslations(${JSON.stringify([{ id: reusedScan.items[0].id, sourceText: reusedScan.items[0].text, translated: '复用消息译文' }])})`);
  check('虚拟复用不会保留旧气泡译文', await run(`(function(){ const holder=document.querySelector('[data-testid="1001"] .module-message__container'); return holder.querySelectorAll(':scope > .ct-signal-tr').length === 1 && holder.querySelector('.ct-signal-tr').textContent.indexOf('复用消息译文') >= 0; })()`));

  const languageOld = firstScan.items.find((item) => item.text === 'See you tomorrow at nine.');
  const languageCallStart = await bridgeCount('messages');
  await run(`window.__ctSignal.applyConfig(${JSON.stringify({ receiveTarget: 'en-US' })})`);
  await wait(700);
  const languageCalls = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').slice(${languageCallStart}).flatMap((item) => item.items || []).filter((item) => item.text === ${JSON.stringify(languageOld?.text || '')})`);
  const languageNew = languageCalls.find((item) => item.id !== languageOld?.id) || languageCalls[0];
  check('切换语言为消息 ID 增加本地代次', Boolean(languageOld && languageNew && languageNew.id !== languageOld.id), JSON.stringify({ old: languageOld, fresh: languageNew }));
  const lateLanguage = await run(`window.__ctSignal.applyTranslations(${JSON.stringify([{ id: languageOld?.id || 'missing', sourceText: languageOld?.text || '', translated: '旧语言迟到译文' }])})`);
  check('迟到的旧语言结果被忽略', lateLanguage === 0 && await run(`!Array.from(document.querySelectorAll('.ct-signal-tr')).some((box) => box.textContent.includes('旧语言迟到译文'))`), String(lateLanguage));
  const freshLanguage = await run(`window.__ctSignal.applyTranslations(${JSON.stringify(languageNew ? [{ id: languageNew.id, sourceText: languageNew.text, translated: '新语言译文' }] : [])})`);
  check('当前语言代次结果正常显示', freshLanguage === 1 && await run(`Array.from(document.querySelectorAll('.ct-signal-tr')).some((box) => box.textContent.includes('新语言译文'))`), String(freshLanguage));

  // 普通字母完全不拦截；IME 候选确认 Enter 也不拦截。
  await run("document.getElementById('signal-composer').textContent='普通字母测试'");
  check('普通字母不被页面逻辑拦截', await dispatchKey('#signal-composer', 'a') === 'passed');
  check('IME 组合回车不被拦截', await dispatchKey('#signal-composer', 'Enter', { isComposing: true }) === 'passed');

  await run(`window.__ctSignal.applyConfig({ receiveTarget:'zh-CN' })`);
  // 新协议：首次 Enter 只建立 pending 快照并发 compose，不改写原文。
  await run("document.getElementById('signal-composer').textContent='你好，👋 很高兴认识你'");
  const composeBefore = await bridgeCount('compose');
  const firstEnter = await dispatchKey('#signal-composer', 'Enter');
  await wait(80);
  const composeCall = await run('window.__bridgeCalls.filter((item) => item.type === "compose").slice(-1)[0]');
  check('首次回车被拦截并建立 compose requestId', firstEnter === 'blocked' && await bridgeCount('compose') === composeBefore + 1 && composeCall.requestId && composeCall.text === '你好，👋 很高兴认识你', JSON.stringify(composeCall));
  check('首次翻译请求不改写编辑框原文', await run('window.__ctSignal.readComposer()') === '你好，👋 很高兴认识你');

  const staleDraft = await run(`window.__ctSignal.applyDraft(${JSON.stringify({ requestId: 'stale-request', original: composeCall.text, translated: 'stale', back: 'stale' })})`);
  check('过期 requestId 不覆盖当前草稿卡片', staleDraft === false && !(await run('document.querySelector(".ct-signal-chip")?.textContent || ""')).includes('stale'));
  const acceptedDraft = await run(`window.__ctSignal.applyDraft(${JSON.stringify({ requestId: composeCall.requestId, original: composeCall.text, translated: 'Nice to meet you 👋', back: '你好，👋 很高兴认识你', readTarget: 'zh-CN' })})`);
  const chipText = await run('document.querySelector(".ct-signal-chip")?.textContent || ""');
  check('匹配 requestId 才显示页内确认卡片', acceptedDraft === true && /Nice to meet you/.test(chipText) && /你好/.test(chipText) && /回翻/.test(chipText), chipText);
  check('确认卡片不拦截鼠标', await run('getComputedStyle(document.querySelector(".ct-signal-chip")).pointerEvents') === 'none');

  const commitBefore = await bridgeCount('commit');
  const confirmEnter = await dispatchKey('#signal-composer', 'Enter');
  const commitCall = await run('window.__bridgeCalls.filter((item) => item.type === "commit").slice(-1)[0]');
  check('二次回车只发送一次 commit requestId', confirmEnter === 'blocked' && await bridgeCount('commit') === commitBefore + 1 && commitCall.requestId === composeCall.requestId, JSON.stringify(commitCall));
  check('主进程 prepareCommit 只接受当前 pending', await run(`window.__ctSignal.prepareCommit(${JSON.stringify(composeCall.requestId + '-stale')})`) === false);
  check('prepareCommit 校验原文、会话并选中原文', await run(`window.__ctSignal.prepareCommit(${JSON.stringify(composeCall.requestId)})`) === true);
  await run("(function(){ const c=document.getElementById('signal-composer'); c.textContent='Nice to meet you 👋'; c.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'Nice to meet you 👋'})); })()");
  check('主进程只写入一次译文后可 armSend', await run(`window.__ctSignal.armSend(${JSON.stringify(composeCall.requestId)})`) === true);
  const nativeEnter = await dispatchKey('#signal-composer', 'Enter');
  await wait(80);
  const sentTranslated = await run('window.__sent.includes("Nice to meet you 👋")');
  const nativeSawOpen = await run('window.__nativeSendSawOpenEvent === true');
  check('armSend 后仅放行一次真实回车', nativeSawOpen && sentTranslated, `${nativeEnter}/${nativeSawOpen}/${sentTranslated}/${await run('window.__ctSignal.status()')}`);
  check('sentEvidence 只认可同会话新出站气泡', await run(`window.__ctSignal.sentEvidence(${JSON.stringify(composeCall.requestId)})`) === true);
  check('同一新出站 stable bubble 就地显示 readTarget 回翻且不重复原文', await run(`(function(){ const bubbles=Array.from(document.querySelectorAll('.module-message__container--outgoing')).filter((node) => !node.getAttribute('data-seed')); const bubble=bubbles[bubbles.length - 1]; const box=bubble && bubble.querySelector(':scope > .ct-signal-tr'); return Boolean(box) && box.querySelector('.ct-signal-translation')?.textContent === '你好，👋 很高兴认识你' && !box.querySelector('.ct-signal-source'); })()`));
  const ownReceiveBefore = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').flatMap((item) => item.items || []).filter((item) => item.text === 'Nice to meet you 👋').length`);
  await wait(650);
  const ownReceiveAfter = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').flatMap((item) => item.items || []).filter((item) => item.text === 'Nice to meet you 👋').length`);
  check('同一新出站回翻绑定不另计接收翻译请求', ownReceiveAfter === ownReceiveBefore, `${ownReceiveBefore}->${ownReceiveAfter}`);
  const lateOwnResult = await run(`(function(){ const bubble=Array.from(document.querySelectorAll('.module-message__container--outgoing')).filter((node) => !node.getAttribute('data-seed')).pop(); const box=bubble && bubble.querySelector(':scope > .ct-signal-tr'); return window.__ctSignal.applyTranslations([{ id: box?.getAttribute('data-message-id'), sourceText: 'Nice to meet you 👋', translated: '迟到的接收译文' }]); })()`);
  check('迟到接收翻译不能覆盖同一新出站回翻', lateOwnResult === 0 && await run(`!Array.from(document.querySelectorAll('.ct-signal-tr')).some((box) => box.textContent.includes('迟到的接收译文'))`), String(lateOwnResult));
  check('成功 clearDraft 清理页内卡片', await run(`window.__ctSignal.clearDraft(${JSON.stringify(composeCall.requestId)})`) === 'ok' && await run('document.querySelector(".ct-signal-chip") === null'));

  await run("document.getElementById('signal-composer').textContent='超时提示不恢复原文'");
  await dispatchKey('#signal-composer', 'Enter');
  const timeoutCompose = await run('window.__bridgeCalls.filter((item) => item.type === "compose").slice(-1)[0]');
  await run(`window.__ctSignal.applyDraft(${JSON.stringify({ requestId: timeoutCompose.requestId, original: timeoutCompose.text, translated: 'Timeout translated', back: timeoutCompose.text, readTarget: 'zh-CN' })})`);
  await run(`window.__ctSignal.prepareCommit(${JSON.stringify(timeoutCompose.requestId)})`);
  await run("(function(){ const c=document.getElementById('signal-composer'); c.textContent='Timeout translated'; c.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'Timeout translated'})); })()");
  await run(`window.__ctSignal.armSend(${JSON.stringify(timeoutCompose.requestId)})`);
  await run(`window.__ctSignal.clearDraft(${JSON.stringify(timeoutCompose.requestId)}, '未观察到对应的已发消息，本次不扣字符，不会自动重发')`);
  check('未确认错误提示短暂显示且可关闭', await run(`(function(){ const chip=document.querySelector('.ct-signal-chip'); return Boolean(chip) && chip.getAttribute('data-error') === '1' && chip.querySelector('[data-ct-action="dismiss"]') && getComputedStyle(chip).pointerEvents !== 'none' && document.getElementById('signal-composer').textContent === 'Timeout translated'; })()`));
  await dispatchClick('.ct-signal-chip [data-ct-action="dismiss"]');
  check('关闭未确认提示不会留下错误卡片', await run('document.querySelector(".ct-signal-chip") === null'));

  // 失败 / Esc / 用户新输入：旧 requestId 不能恢复或覆盖新内容。
  await run("document.getElementById('signal-composer').textContent='这次取消测试'");
  await dispatchKey('#signal-composer', 'Enter');
  const cancelCompose = await run('window.__bridgeCalls.filter((item) => item.type === "compose").slice(-1)[0]');
  await run(`window.__ctSignal.applyDraft(${JSON.stringify({ requestId: cancelCompose.requestId, original: cancelCompose.text, translated: 'cancel me', back: cancelCompose.text })})`);
  const cancelBefore = await bridgeCount('cancel');
  const escResult = await dispatchKey('#signal-composer', 'Escape');
  check('Esc 取消并只回调一次 cancel', escResult === 'blocked' && await bridgeCount('cancel') === cancelBefore + 1, String(escResult));
  await run("document.getElementById('signal-composer').textContent='用户已经输入的新内容'");
  check('取消后新输入保持不变', await run('window.__ctSignal.readComposer()') === '用户已经输入的新内容');
  check('旧 requestId 的失败通知不覆盖新输入', await run(`window.__ctSignal.clearDraft(${JSON.stringify({ requestId: cancelCompose.requestId, error: '发送失败' })})`) === false && await run('window.__ctSignal.readComposer()') === '用户已经输入的新内容');

  // 发送按钮使用与 Enter 相同的 compose/commit 流程，不能让原生按钮提前发送。
  await run("document.getElementById('signal-composer').textContent='点击发送也先翻译'");
  const clickResult = await dispatchClick('#send-button');
  const clickCompose = await run('window.__bridgeCalls.filter((item) => item.type === "compose").slice(-1)[0]');
  check('发送按钮拦截原生发送并走 compose', clickResult === 'blocked' && clickCompose.text === '点击发送也先翻译' && !(await run('window.__sent.includes("点击发送也先翻译")')), JSON.stringify(clickCompose));
  await dispatchKey('#signal-composer', 'Escape');

  // 附件/GIF 文案框优先级与 Esc 取消。
  await run('window.openAttachmentPreview()');
  await wait(80);
  const captionDiag = JSON.parse(await run('window.__ctSignal.diagnose()') || '{}');
  check('附件预览优先识别文案框', /module-attachment-preview__caption/.test(captionDiag.composer?.cls || ''), JSON.stringify(captionDiag.composer));
  await run("document.getElementById('attachment-caption').textContent='图片说明 ✨'");
  const captionEnter = await dispatchKey('#attachment-caption', 'Enter');
  const captionCompose = await run('window.__bridgeCalls.filter((item) => item.type === "compose").slice(-1)[0]');
  check('附件文案框 Enter 同样建立 compose', captionEnter === 'blocked' && captionCompose.text === '图片说明 ✨', JSON.stringify(captionCompose));
  await dispatchKey('#attachment-caption', 'Escape');

  // 独立首轮：关闭历史时，初始 DOM 不得因后续 MutationObserver 扫描补发；只有新消息进入 receive。
  await win.loadFile(path.join(__dirname, 'page.html'));
  await wait(120);
  await run(SCRIPT);
  await run(`window.__ctSignal.applyConfig(${JSON.stringify({ autoTranslate: true, ownMessage: true, history: false, receiveTarget: 'zh-CN' })})`);
  await wait(900);
  const bridgeOffBefore = await run(`Array.isArray(window.__bridgeCalls) ? window.__bridgeCalls.filter((item) => item.type === 'messages').length : 0`);
  check('bridge 未连接时不建立首轮消息请求', bridgeOffBefore === 0, String(bridgeOffBefore));
  await run(`(function(){ window.__bridgeCalls = []; window.__ctBridge = function (payload) { try { window.__bridgeCalls.push(JSON.parse(payload)); } catch (e) {} }; })()`);
  await run('window.__ctSignal.scan()');
  await wait(500);
  const historyOffBefore = await bridgeCount('messages');
  check('关闭历史后首轮老消息不发请求', historyOffBefore === 0, String(historyOffBefore));
  await run(`window.addSignalMessage('关闭历史后新消息', false)`);
  await wait(700);
  const historyOffCalls = await run(`window.__bridgeCalls.filter((item) => item.type === 'messages').flatMap((item) => item.items || [])`);
  check('关闭历史后只发送新消息且使用 receive kind', historyOffCalls.length === 1 && historyOffCalls[0].text === '关闭历史后新消息' && historyOffCalls[0].kind === 'receive', JSON.stringify(historyOffCalls));

  async function fixedWindowSend(changeTarget) {
    return run(`(() => {
      const api=window.__ctSignal, editor=document.getElementById('signal-composer'), target='Hahaha';
      api.applyConfig({autoTranslate:true,ownMessage:true,history:true,receiveTarget:'zh-CN'});
      const old=window.addSignalMessage(target,true); old.dataset.timestamp=String(Date.now()-5000);
      const oldRow=old.closest('.module-message__container-outer');
      editor.textContent='哈哈哈'; const id=api.beginCompose();
      if(!id || !api.applyDraft({requestId:id,original:'哈哈哈',translated:target,back:'哈哈',readTarget:'zh-CN'}))throw Error('未开始草稿');
      if(${changeTarget})api.applyConfig({receiveTarget:'ja'});
      if(!api.prepareCommit(id))throw Error('未准备草稿');
      editor.textContent=target; if(!api.armSend(id))throw Error('未允许发送');
      editor.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      const fresh=document.querySelector('#conversation').lastElementChild;
      fresh.remove(); old.dataset.timestamp=String(Date.now()-1000);
      const sameIdEvidence=api.sentEvidence(id);
      // 旧尾离开可视列表，新的尾消息补其位置：可见出站数不增加。
      oldRow.remove(); document.querySelector('#conversation').appendChild(fresh);
      const failed=document.createElement('span'); failed.className='module-message__error--outgoing'; fresh.appendChild(failed);
      const failedEvidence=api.sentEvidence(id); failed.remove();
      const sent=api.sentEvidence(id), local=fresh.querySelector('.ct-signal-translation')?.textContent||'';
      fresh.querySelector('[data-ct-action="refresh"]')?.click(); const refreshed=fresh.querySelector('.ct-signal-translation')?.textContent||'';
      api.clearDraft(id); return {sameIdEvidence,failedEvidence,sent,local,refreshed,closed:!document.querySelector('.ct-signal-chip')};
    })()`);
  }
  const fixed=await fixedWindowSend(false);
  check('同文旧气泡仅更新时戳，不算再次发送', !fixed.sameIdEvidence);
  check('虚拟列表头尾替换但长度不变，仍以新消息和顺序核对发送', fixed.sent && fixed.closed);
  check('自己刚发出的气泡保留准确中文原稿，不把三个哈变成两个', fixed.local==='哈哈哈',fixed.local);
  check('明确标记为发送失败的气泡不能结算', !fixed.failedEvidence);
  check('刷新已绑定的中文翻译不清空译文或反复请求', fixed.refreshed===fixed.local && !!fixed.local);
  const switched=await fixedWindowSend(true);
  check('确认后切换阅读语言，原中文不能覆盖新语言气泡', switched.sent && !switched.local,switched.local);


  // 页面重载后 __ctBridge 会丢失：此时中文回车必须被拦住并提示，绝不能直接发出中文原文。
  await run(`(function(){
    delete window.__ctBridge;
    window.__bridgeCalls = [];
    const chip = document.querySelector('.ct-signal-chip');
    chip?.querySelector('[data-ct-action="dismiss"]')?.click();
    const c = document.getElementById('signal-composer');
    c.textContent = '通道断开时不能发中文';
    return true;
  })()`);
  const bridgeDownDiag = JSON.parse(await run('window.__ctSignal.diagnose()') || '{}');
  check('通道断开时 diagnose 如实报告桥接不可用', bridgeDownDiag.bridge === false, JSON.stringify(bridgeDownDiag));
  check('diagnose 同时报告设置是否已下发', bridgeDownDiag.config === true, JSON.stringify(bridgeDownDiag));
  const bridgeDownEnter = await dispatchKey('#signal-composer', 'Enter');
  const bridgeDownState = await run(`(function(){
    const chip = document.querySelector('.ct-signal-chip');
    return { text: document.getElementById('signal-composer').textContent, chip: Boolean(chip), message: chip ? chip.textContent : '' };
  })()`);
  check('通道断开时中文回车被拦住，不直接发出', bridgeDownEnter === 'blocked' && /通道断开时不能发中文/.test(bridgeDownState.text), JSON.stringify(bridgeDownState));
  check('通道断开时给出刷新提示而不是静默发送', bridgeDownState.chip === true && /翻译通道未连接/.test(bridgeDownState.message), JSON.stringify(bridgeDownState));
  await run(`(function(){
    window.__ctBridge = function (payload) { try { window.__bridgeCalls.push(JSON.parse(payload)); } catch (e) {} };
    document.querySelector('.ct-signal-chip [data-ct-action="dismiss"]')?.click();
    const c = document.getElementById('signal-composer'); c.textContent = '桥接恢复后的中文';
    return true;
  })()`);
  await wait(120);
  const resumed = await dispatchKey('#signal-composer', 'Enter');
  check('桥接恢复后中文回车重新进入翻译流程（被拦截并请求译文）', resumed === 'blocked', resumed);
  await dispatchKey('#signal-composer', 'Escape');

  console.log(results.join('\n'));
  console.log(`# pass ${results.length - failures.length}`);
  console.log(`# fail ${failures.length}`);
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(main).catch((error) => {
  console.log('测试异常：', error?.stack || error);
  app.exit(1);
});
