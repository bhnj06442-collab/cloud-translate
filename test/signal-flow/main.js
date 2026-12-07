'use strict';
/*
 * Signal chat-flow end-to-end test.
 *
 * This is deliberately self-contained: the only page code injected is the production
 * src/signal-page.js. The flow receives a local, observable translation/settlement
 * stub and the page is driven through Electron WebContents input APIs.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const PAGE_FILE = path.join(__dirname, 'page.html');
const SIGNAL_PAGE_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'signal-page.js'), 'utf8');
const FLOW_FILE = path.join(ROOT, 'src', 'signal-chat-flow.cjs');

let createSignalChatFlow;
let flowLoadError = null;
try {
  ({ createSignalChatFlow } = require(FLOW_FILE));
} catch (error) {
  flowLoadError = error;
}

const LONG_ENGLISH = [
  'This is a deliberately long English Signal message used only by the local end to end test.',
  'It stays visible as the original while the Chinese translation is rendered directly below it.',
  'No contact, account, network request, or external translation service is involved.'
].join(' ');
const RECEIVE_CHINESE = '这是一条由可观测桩生成的中文长消息。';
const SEND_SOURCE = '你好，这是一次本地 Signal 发送确认测试。';
const SEND_TRANSLATED = 'Hello, this is a local Signal send confirmation test.';
const SEND_BACK = '你好，这是一次本地 Signal 发送确认测试。';
const TAB_ID = 'signal-flow-e2e';
const CONFIG = {
  send: {
    source: 'zh-CN',
    target: 'en-US',
    confirm: true,
    boxStyle: 'full',
    noPunctuation: false,
    stripPeriod: false
  },
  receive: {
    source: 'en',
    target: 'zh-CN',
    autoTranslate: true,
    ownMessage: true,
    history: true
  },
  display: {
    divider: true,
    fontFamily: '',
    fontSize: 15,
    color: '#7cc7ff',
    bold: false
  }
};

const failures = [];
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, condition, detail = '') {
  if (condition) {
    results.push(`ok   ${name}`);
    return true;
  }
  results.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  failures.push(name);
  return false;
}

let win = null;
let flow = null;
let clock = 0;
let scenarioSequence = 0;
let pumpInProgress = false;
const state = {
  translateFailureKind: '',
  nativeSendEnabled: true,
  translate: [],
  settle: [],
  bridge: []
};

async function run(code) {
  if (!win || win.isDestroyed()) throw new Error('测试窗口已关闭');
  return win.webContents.executeJavaScript(code, true);
}

/** Invoke exactly one method on the production window.__ctSignal API. */
async function page(method, ...args) {
  const methodJson = JSON.stringify(String(method));
  const argsJson = JSON.stringify(args);
  return run(`(async function () {
    const api = window.__ctSignal;
    const name = ${methodJson};
    if (!api || typeof api[name] !== 'function') return undefined;
    return await api[name].apply(api, ${argsJson});
  })()`);
}

async function installBridge() {
  await run(`(function () {
    window.__ctBridgeQueue = [];
    window.__ctBridge = function (raw) {
      try {
        window.__ctBridgeQueue.push(typeof raw === 'string' ? JSON.parse(raw) : raw);
      } catch (error) {
        window.__ctBridgeQueue.push({ type: '__bridge-error', error: String(error && error.message || error) });
      }
    };
    return true;
  })()`);
}

async function takeBridgeEvents() {
  return run(`(function () {
    const queue = Array.isArray(window.__ctBridgeQueue) ? window.__ctBridgeQueue.splice(0) : [];
    return queue;
  })()`);
}

async function dispatchBridge(payload) {
  state.bridge.push(payload);
  if (!flow || !payload || typeof payload !== 'object') return undefined;
  const type = String(payload.type || '');
  if (type === 'ready') return undefined;
  if (type === '__bridge-error') throw new Error(payload.error || '页面桥解析失败');
  if (type === 'messages') return flow.incoming(payload.items);

  if (type === 'compose') {
    return flow.compose(payload);
  }
  if (type === 'commit') {
    return flow.commit(payload);
  }
  if (type === 'cancel') {
    return flow.cancel(payload.requestId);
  }
  if (type === 'commit-click') {
    return flow.commit(payload);
  }
  return undefined;
}

async function pumpBridge() {
  // The supplied sleep function calls this while flow.commit is waiting for
  // sentEvidence. Events are removed atomically in the page, so re-entrant
  // pumping is safe and lets a newly observed outgoing bubble settle the draft.
  if (pumpInProgress) return;
  pumpInProgress = true;
  try {
    for (let round = 0; round < 80; round += 1) {
      const events = await takeBridgeEvents();
      if (!Array.isArray(events) || !events.length) break;
      for (const payload of events) await dispatchBridge(payload);
    }
  } finally {
    pumpInProgress = false;
  }
}

async function flowSleep(ms) {
  const duration = Math.max(0, Number(ms) || 0);
  clock += duration;
  const deadline = Date.now() + duration;
  do {
    const remaining = deadline - Date.now();
    if (remaining > 0) await wait(Math.min(35, remaining));
    await pumpBridge();
  } while (Date.now() < deadline);
  await pumpBridge();
}

async function insertText(text) {
  await win.webContents.insertText(String(text));
}

async function pressEnter() {
  await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ENTER' });
  await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ENTER' });
}

async function pressEscape() {
  await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ESC' });
  await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ESC' });
}

async function resetObservations() {
  state.translate = [];
  state.settle = [];
  state.bridge = [];
}

async function translate(payload, kind, { ownerId } = {}) {
  const text = String(payload?.text || '');
  state.translate.push({
    kind,
    text,
    payload: { ...payload },
    ownerId
  });

  if (state.translateFailureKind === kind) {
    return { ok: false, error: `local ${kind} failure` };
  }
  if (kind === 'receive' || kind === 'history') {
    return {
      ok: true,
      text: text === LONG_ENGLISH ? RECEIVE_CHINESE : `中文桩翻译：${text}`
    };
  }
  if (kind === 'send') {
    return { ok: true, text: SEND_TRANSLATED, chargeToken: `${scenarioSequence}:send` };
  }
  if (kind === 'send-back') {
    return { ok: true, text: SEND_BACK, chargeToken: `${scenarioSequence}:send-back` };
  }
  return { ok: true, text };
}

async function settle(token, action, ownerId, draftId) {
  state.settle.push({ token, action, ownerId, draftId });
  return { ok: true };
}

function getConfig() {
  return JSON.parse(JSON.stringify(CONFIG));
}

async function createFlowForScenario() {
  flow = createSignalChatFlow({
    page,
    insertText,
    pressEnter,
    translate,
    settle,
    getConfig,
    tabId: TAB_ID,
    now: () => clock,
    sleep: flowSleep,
    observationMs: 550
  });
  return flow;
}

async function loadFixture(mode = 'quill') {
  if (flow) await flow.close().catch(() => null);
  flow = null;
  clock = 0;
  state.translateFailureKind = '';
  state.nativeSendEnabled = true;
  scenarioSequence += 1;

  await win.loadFile(PAGE_FILE);
  await wait(80);
  await run(`window.__setComposerMode(${JSON.stringify(mode)})`);
  await installBridge();
  await createFlowForScenario();
  await run(SIGNAL_PAGE_SOURCE);
  await page('applyConfig', {
    autoTranslate: true,
    ownMessage: true,
    divider: CONFIG.display.divider,
    fontFamily: CONFIG.display.fontFamily,
    fontSize: CONFIG.display.fontSize,
    color: CONFIG.display.color,
    bold: CONFIG.display.bold
  });
  await page('scan').catch(() => null);

  // Let the production MutationObserver/timer emit the initial messages, then
  // process them before counters are reset for the scenario under test.
  await wait(720);
  await pumpBridge();
  await wait(40);
  await pumpBridge();
  await resetObservations();
}

async function waitUntil(label, predicate, timeout = 2600) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    await pumpBridge();
    let value = false;
    try { value = await predicate(); } catch { value = false; }
    if (value) return true;
    await wait(30);
  }
  await pumpBridge();
  check(label, false, `timeout ${timeout}ms`);
  return false;
}

async function composerText() {
  return page('readComposer');
}

async function pageState() {
  return run(`(function () {
    const conversation = document.getElementById('conversation');
    const incoming = document.getElementById('message-accessibility-contents:incoming-long');
    const incomingBody = incoming && incoming.querySelector('.module-message__text');
    const incomingBodyText = incomingBody && (incomingBody.querySelector('.module-message__body-text') || incomingBody);
    const incomingTranslation = incoming && incoming.querySelector('.ct-signal-translation');
    const newOutgoing = conversation
      ? Array.from(conversation.querySelectorAll('.module-message__container--outgoing:not([data-seed="true"])'))
      : [];
    const seededOutgoing = conversation
      ? Array.from(conversation.querySelectorAll('.module-message__container--outgoing[data-seed="true"] .module-message__text'))
      : [];
    const chip = document.querySelector('.ct-signal-chip');
    return {
      incomingOriginal: incomingBodyText ? incomingBodyText.textContent : '',
      incomingTranslation: incomingTranslation ? incomingTranslation.textContent : '',
      outgoing: newOutgoing.map(node => {
        const body = node.querySelector('.module-message__text');
        const bodyText = body && (body.querySelector('.module-message__body-text') || body);
        return bodyText ? bodyText.textContent : '';
      }),
      seededOutgoing: seededOutgoing.map(node => {
        const bodyText = node.querySelector('.module-message__body-text') || node;
        return bodyText.textContent || '';
      }),
      chip: chip ? chip.textContent : '',
      nativeSends: Array.isArray(window.__nativeSends) ? window.__nativeSends.slice() : []
    };
  })()`);
}

async function typeSource() {
  await page('focusComposer');
  await insertText(SEND_SOURCE);
}

async function scenarioReceiveAndCommit() {
  await loadFixture('quill');
  const initial = await pageState();
  check('英文长消息原文保留不改', initial.incomingOriginal === LONG_ENGLISH, initial.incomingOriginal);
  check('英文长消息原文下显示中文', initial.incomingTranslation === RECEIVE_CHINESE, initial.incomingTranslation);
  check('真实 metadata 与 sr-only 重复正文不混入原文', !initial.incomingOriginal.includes('刚刚') && !initial.incomingOriginal.includes('metadata'), initial.incomingOriginal);

  await typeSource();
  check('Quill 编辑器真实输入可读回原文', (await composerText()) === SEND_SOURCE, String(await composerText()));

  await pressEnter();
  await waitUntil('首次回车完成发送翻译与回翻', async () => {
    const calls = state.translate.map(item => item.kind);
    const text = await composerText();
    return text === SEND_SOURCE && calls.includes('send') && calls.includes('send-back');
  });
  const draftState = await pageState();
  check('首次回车不触发原生发送', draftState.nativeSends.length === 0, JSON.stringify(draftState.nativeSends));
  check('首次回车原文不改且确认条可见回翻', draftState.chip.includes(`回翻：${SEND_BACK}`) && (await composerText()) === SEND_SOURCE, draftState.chip);
  check('首次回车不结算任何字符', state.settle.length === 0, JSON.stringify(state.settle));
  check('发送翻译与回翻各只调用一次', state.translate.filter(item => item.kind === 'send').length === 1 && state.translate.filter(item => item.kind === 'send-back').length === 1, JSON.stringify(state.translate.map(item => item.kind)));

  await pressEnter();
  await waitUntil('二次回车观察到新的出站气泡', async () => {
    const current = await pageState();
    return current.outgoing.length === 1 && current.nativeSends.length === 1 && state.settle.some(item => item.action === 'commit');
  }, 2600);
  const sent = await pageState();
  const committed = state.settle.filter(item => item.action === 'commit');
  check('二次回车确实由页面原生发出译文', sent.outgoing.length === 1 && sent.outgoing[0] === SEND_TRANSLATED, JSON.stringify(sent.outgoing));
  check('新出站气泡原文只出现一次且不含 metadata', sent.outgoing.length === 1 && sent.outgoing[0] === SEND_TRANSLATED && !sent.outgoing[0].includes('刚刚'), JSON.stringify(sent.outgoing));
  check('只有新出站气泡出现后才结算', committed.length === 2, JSON.stringify(state.settle));

  const settleCount = state.settle.length;
  await pressEnter();
  await wait(220);
  await pumpBridge();
  const repeated = await pageState();
  check('重复回车不重复原生发送', repeated.nativeSends.length === 1, JSON.stringify(repeated.nativeSends));
  check('重复回车不重复扣费', state.settle.length === settleCount, JSON.stringify(state.settle));
}

async function scenarioCancel() {
  await loadFixture('quill');
  await typeSource();
  await pressEnter();
  await waitUntil('取消场景先完成待确认草稿', async () => (await composerText()) === SEND_SOURCE && state.translate.some(item => item.kind === 'send-back'));
  const composePayload = state.bridge.find(item => item && item.type === 'compose');
  check('取消前已有生产请求编号', Boolean(composePayload && composePayload.requestId), JSON.stringify(composePayload || {}));
  await pressEscape();
  await waitUntil('取消清理待确认草稿', async () => {
    const current = await pageState();
    return !current.chip && state.settle.some(item => item.action === 'cancel');
  });
  const cancelled = await pageState();
  check('取消不发出消息', cancelled.nativeSends.length === 0 && cancelled.outgoing.length === 0, JSON.stringify(cancelled));
  check('取消不产生提交扣费', !state.settle.some(item => item.action === 'commit'), JSON.stringify(state.settle));
}

async function scenarioTranslationFailure() {
  await loadFixture('textarea');
  state.translateFailureKind = 'send';
  await typeSource();
  await pressEnter();
  await waitUntil('翻译失败结束请求', async () => state.translate.some(item => item.kind === 'send') && !state.translate.some(item => item.kind === 'send-back'));
  await wait(100);
  await pumpBridge();
  const failed = await pageState();
  check('翻译失败不发送消息', failed.nativeSends.length === 0 && failed.outgoing.length === 0, JSON.stringify(failed));
  check('翻译失败不产生扣费结算', state.settle.length === 0 || !state.settle.some(item => item.action === 'commit'), JSON.stringify(state.settle));
  check('真实 textarea 仍可读回原文', (await composerText()) === SEND_SOURCE, String(await composerText()));
}

async function scenarioNoBubbleFailure() {
  await loadFixture('textarea');
  await typeSource();
  await pressEnter();
  await waitUntil('无气泡失败场景完成发送翻译', async () => (await composerText()) === SEND_SOURCE && state.translate.some(item => item.kind === 'send-back'));
  await run('window.__nativeSendEnabled = false');
  await pressEnter();
  await waitUntil('未观察到出站气泡后取消预留', async () => state.settle.some(item => item.action === 'cancel'), 2200);
  const failed = await pageState();
  check('旧同文出站仍在基线中', failed.seededOutgoing.length === 1 && failed.seededOutgoing[0] === SEND_TRANSLATED, JSON.stringify(failed.seededOutgoing));
  check('无新出站气泡时不发送', failed.nativeSends.length === 0 && failed.outgoing.length === 0, JSON.stringify(failed));
  check('无新出站气泡时不提交扣费', !state.settle.some(item => item.action === 'commit'), JSON.stringify(state.settle));
  check('未确认不会把原草稿恢复回输入框', (await composerText()) !== SEND_SOURCE, String(await composerText()));
}

async function runScenario(name, fn) {
  try {
    await fn();
  } catch (error) {
    check(`${name}运行无异常`, false, error?.stack || error?.message || String(error));
  }
}

async function main() {
  if (!createSignalChatFlow) {
    console.error(`FAIL signal-chat-flow.cjs 尚未就绪：${flowLoadError?.message || '模块不可用'}`);
    app.exit(1);
    return;
  }

  win = new BrowserWindow({
    width: 1180,
    height: 820,
    show: false,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  });
  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) console.log('[page]', String(message).slice(0, 300));
  });

  await runScenario('接收翻译与二次确认发送', scenarioReceiveAndCommit);
  await runScenario('取消请求', scenarioCancel);
  await runScenario('翻译失败', scenarioTranslationFailure);
  await runScenario('未观察到出站气泡', scenarioNoBubbleFailure);

  if (flow) await flow.close().catch(() => null);
  flow = null;
  if (win && !win.isDestroyed()) win.destroy();

  console.log(results.join('\n'));
  console.log(`# pass ${results.length - failures.length}`);
  console.log(`# fail ${failures.length}`);
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(main).catch((error) => {
  console.log('测试异常：', error?.stack || error?.message || error);
  try { if (flow) flow.close(); } catch { /* ignore */ }
  app.exit(1);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
