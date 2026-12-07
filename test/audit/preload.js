'use strict';
// 仅用于白天模式对比度审计：给渲染进程提供最小可用的 window.hello 桩。
const { contextBridge } = require('electron');

const ok = (value = {}) => Promise.resolve({ ok: true, ...value });
const noop = () => Promise.resolve({ ok: true });
const unsubscribe = () => () => {};

contextBridge.exposeInMainWorld('hello', {
  platform: 'win32',
  versions: { electron: '33.4.11', chrome: '130', node: '20' },
  minimize: noop, toggleMaximize: noop, close: noop,
  setMinimizeToTray: noop, setAutoStart: noop,
  isMaximized: () => Promise.resolve(false),
  onMaximizedChange: unsubscribe,
  getInfo: () => ok({ version: '1.0.69', name: '云端翻译' }),
  authStatus: () => ok({ username: 'audit', loggedIn: true, cloud: false }),
  authRegister: noop, authLogin: noop, authLogout: noop,
  getSystemMemoryInfo: () => ok({ total: 16 * 1024, free: 8 * 1024 }),
  setNativeTheme: noop, openExternal: noop,
  installCommunication: noop, launchCommunication: () => ok({ embedded: true, url: 'https://web.whatsapp.com/' }),
  launchNativeCommunication: noop,
  openSignalAccount: () => ok({ state: 'embedded' }),
  placeSignalAccount: noop, closeSignalAccount: noop, reloadSignalAccount: () => ok({ state: 'embedded' }),
  signalStatus: () => ok({ instances: [] }),
  onNativeState: unsubscribe,
  getWebViewMemory: () => ok({ items: [] }),
  setWebViewBackgroundThrottling: noop, clearWebViewData: noop, clearWebViewCache: noop,
  repairWhatsAppWebView: noop, getWhatsAppDiagnostics: () => ok({}),
  checkUpdate: () => ok({ update: null }),
  downloadUpdate: noop, installUpdate: noop, applyUpdate: noop,
  onUpdateProgress: unsubscribe, onInstallProgress: unsubscribe,
  securityScan: () => ok({ findings: [], reviewFiles: [], scannedAt: new Date().toISOString() }),
  securityWindowsStatus: () => ok({}),
  openWindowsSecurity: noop, onSecurityAlert: unsubscribe, quarantineSecurityFile: noop,
  translateWithProvider: () => ok({ text: '' }), translatorConfig: () => ok({ channels: [], languages: [] }),
  updateTranslatorConfig: noop, translateText: () => ok({ text: '' }), clearTranslationCache: noop,
  quotaSummary: () => ok({ total: 100000, used: 2400, remaining: 97600, unlimited: false }),
  quotaDaily: () => ok({ items: [] }), quotaRecords: () => ok({ rows: [], total: 0, sum: 0, page: 1, pages: 1, kindLabels: {} }),
  quotaAdjustments: () => ok({ rows: [], total: 0, page: 1, pages: 1 }), quotaRequests: () => ok({ items: [] }),
  submitQuotaRequest: noop, onQuotaChanged: unsubscribe,
  showChatNotification: noop, setUnreadBadge: noop, onChatNotifyClick: unsubscribe,
  defenderStatus: () => ok({}), defenderScan: noop, defenderEnableProtection: noop,
  defenderRemediate: noop, defenderOperation: noop, onDefenderAlert: unsubscribe,
  signalBridgeStatus: () => ok({}), signalReadComposer: () => ok({}), signalReadVisible: () => ok({}),
  signalTranslate: () => ok({}), signalSettle: noop, signalFillDraft: noop,
  signalPrepareSend: noop, signalSendDraft: noop,
  setSignalTranslationConfig: noop, translateSignalComposer: () => ok({ mode: 'inline' }),
  cloudAccountStatus: () => ok({}), onAuthChanged: unsubscribe
});
