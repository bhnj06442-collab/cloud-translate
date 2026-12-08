'use strict';
/* 用真实的 webview-translate.js 做端到端验证：只把 electron 的 IPC 换成桩，其余逻辑原样运行。 */

const Module = require('module');

const calls = { translate: [], settle: [], dispatch: [], toHost: [], send: [] };
const handlers = new Map();
let tokenSeq = 0;

const mockIpc = {
  on(channel, handler) { handlers.set(channel, handler); },
  send(channel, payload) { calls.send.push({ channel, payload }); },
  sendToHost(channel, payload) { calls.toHost.push({ channel, payload }); },
  async invoke(channel, payload) {
    if (channel === 'ct-translate:request') {
      calls.translate.push(payload);
      const text = String(payload?.text || '');
      tokenSeq += 1;
      return { ok: true, text: `Translated: ${text}`, chargeToken: `tk-${tokenSeq}` };
    }
    if (channel === 'ct-translate:settle') { calls.settle.push(payload); return { ok: true }; }
    if (channel === 'ct-translate:dispatch') { calls.dispatch.push(payload); return { ok: true }; }
    if (channel === 'ct-translate:copy') return { ok: true };
    if (channel === 'ct-translate:media-ocr') return { ok: true, text: '' };
    if (channel === 'ct-translate:ai-reply') return { ok: true, text: 'AI reply' };
    return { ok: true };
  }
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') {
    return { ipcRenderer: mockIpc, webFrame: { executeJavaScript: () => Promise.resolve() } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

require('../../src/webview-translate.js');

window.__ctTest = { calls, ready: false };

const BASE_CONFIG = {
  enabled: true,
  appId: 'whatsapp',
  appName: 'WhatsApp',
  tabId: 'test-tab',
  tabLabel: 'WhatsApp',
  send: { enterTranslate: true, confirm: true, target: 'en-US', blockChinese: false, boxStyle: 'compact-back' },
  receive: { autoTranslate: false, ownMessage: false, source: 'auto', target: 'zh-CN' },
  display: {}
};

function applyConfig(overrides = {}) {
  const handler = handlers.get('ct:config');
  if (!handler) return false;
  const next = { ...BASE_CONFIG, ...overrides, send: { ...BASE_CONFIG.send, ...(overrides.send || {}) } };
  handler({}, next);
  window.__ctTest.ready = true;
  return true;
}
window.__ctApplyConfig = (overrides) => applyConfig(overrides || {});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(applyConfig, 60), { once: true });
} else {
  setTimeout(applyConfig, 60);
}
