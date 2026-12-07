'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hello', {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  },
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  close: () => ipcRenderer.send('win:close'),
  setMinimizeToTray: (enabled) => ipcRenderer.invoke('app:set-minimize-to-tray', enabled),
  setAutoStart: (enabled) => ipcRenderer.invoke('app:set-auto-start', enabled),
  isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  onMaximizedChange: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_e, value) => cb(value);
    ipcRenderer.on('win:maximized-changed', handler);
    return () => ipcRenderer.removeListener('win:maximized-changed', handler);
  },
  getInfo: () => ipcRenderer.invoke('app:info'),
  authStatus: () => ipcRenderer.invoke('auth:status'),
  authRegister: (payload) => ipcRenderer.invoke('auth:register', payload),
  authLogin: (payload) => ipcRenderer.invoke('auth:login', payload),
  authLogout: () => ipcRenderer.invoke('auth:logout'),
  getSystemMemoryInfo: () => ipcRenderer.invoke('app:system-memory'),
  setNativeTheme: (theme) => ipcRenderer.invoke('theme:set', theme),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  installCommunication: (appId) => ipcRenderer.invoke('app:install-communication', appId),
  launchCommunication: (appId, url) => ipcRenderer.invoke('app:launch-communication', appId, url),
  launchNativeCommunication: (appId) => ipcRenderer.invoke('app:launch-native-communication', appId),
  openSignalAccount: (payload) => ipcRenderer.invoke('native:signal-open', payload),
  placeSignalAccount: (payload) => ipcRenderer.invoke('native:signal-place', payload),
  closeSignalAccount: (payload) => ipcRenderer.invoke('native:signal-close', payload),
  reloadSignalAccount: (payload) => ipcRenderer.invoke('native:signal-reload', payload),
  signalStatus: () => ipcRenderer.invoke('native:signal-status'),
  onNativeState: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('native:state', handler);
    return () => ipcRenderer.removeListener('native:state', handler);
  },
  getWebViewMemory: (webContentsIds) => ipcRenderer.invoke('webview:memory', webContentsIds),
  setWebViewBackgroundThrottling: (webContentsId, enabled) => ipcRenderer.invoke('webview:set-background-throttling', { webContentsId, enabled }),
  clearWebViewData: (partition) => ipcRenderer.invoke('webview:clear-data', partition),
  clearWebViewCache: (partition) => ipcRenderer.invoke('webview:clear-cache', partition),
  repairWhatsAppWebView: (partition) => ipcRenderer.invoke('webview:repair-whatsapp', partition),
  getWhatsAppDiagnostics: (webContentsId) => ipcRenderer.invoke('webview:whatsapp-diagnostics', webContentsId),
  checkUpdate: () => ipcRenderer.invoke('app:check-update'),
  downloadUpdate: (payload) => ipcRenderer.invoke('app:download-update', payload),
  installUpdate: (payload) => ipcRenderer.invoke('app:install-update', payload),
  cancelUpdate: (payload) => ipcRenderer.invoke('app:cancel-update', payload),
  openUpdatePage: () => ipcRenderer.invoke('app:open-update-page'),
  onUpdateProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, progress) => cb(progress);
    ipcRenderer.on('app:update-progress', handler);
    return () => ipcRenderer.removeListener('app:update-progress', handler);
  },
  onInstallProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, progress) => cb(progress);
    ipcRenderer.on('app:install-progress', handler);
    return () => ipcRenderer.removeListener('app:install-progress', handler);
  },
  applyUpdate: (version) => ipcRenderer.invoke('app:apply-update', version),
  securityScan: () => ipcRenderer.invoke('security:scan'),
  securityWindowsStatus: () => ipcRenderer.invoke('security:windows-status'),
  openWindowsSecurity: () => ipcRenderer.invoke('security:open-windows'),
  onSecurityAlert: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('security:alert', handler);
    return () => ipcRenderer.removeListener('security:alert', handler);
  },
  quarantineSecurityFile: (filePath) => ipcRenderer.invoke('security:quarantine', filePath)
  ,translateWithProvider: (payload) => ipcRenderer.invoke('translation:request', payload)
  ,translatorConfig: () => ipcRenderer.invoke('translator:config')
  ,updateTranslatorConfig: (patch) => ipcRenderer.invoke('translator:update', patch)
  ,translateText: (payload) => ipcRenderer.invoke('translator:translate', payload)
  ,clearTranslationCache: () => ipcRenderer.invoke('translator:clear-cache')
  ,quotaSummary: () => ipcRenderer.invoke('quota:summary')
  ,quotaDaily: (query) => ipcRenderer.invoke('quota:daily', query)
  ,quotaRecords: (query) => ipcRenderer.invoke('quota:records', query)
  ,quotaAdjustments: (query) => ipcRenderer.invoke('quota:adjustments', query)
  ,quotaRequests: () => ipcRenderer.invoke('quota:requests')
  ,submitQuotaRequest: (payload) => ipcRenderer.invoke('quota:submit-request', payload)
  ,onQuotaChanged: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('quota:changed', handler);
    return () => ipcRenderer.removeListener('quota:changed', handler);
  }
  ,showChatNotification: (payload) => ipcRenderer.invoke('chat:notify', payload)
  ,setUnreadBadge: (payload) => ipcRenderer.invoke('chat:unread', payload)
  ,onChatNotifyClick: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('chat-notify:click', handler);
    return () => ipcRenderer.removeListener('chat-notify:click', handler);
  }
  // v1.0.51：Windows 安全中心（Microsoft Defender 官方引擎）
  ,defenderStatus: () => ipcRenderer.invoke('defender:status')
  ,defenderScan: (type) => ipcRenderer.invoke('defender:scan', { type })
  ,defenderEnableProtection: (payload) => ipcRenderer.invoke('defender:enable-protection', payload)
  ,defenderRemediate: (payload) => ipcRenderer.invoke('defender:remediate', payload)
  ,defenderOperation: (operationId) => ipcRenderer.invoke('defender:operation', operationId)
  ,onDefenderAlert: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('defender:alert', handler);
    return () => ipcRenderer.removeListener('defender:alert', handler);
  }
  // v1.0.51：官方 Signal Desktop 翻译助手（UI Automation 桥）
  ,signalBridgeStatus: (tabId) => ipcRenderer.invoke('signal-bridge:status', { tabId })
  ,signalReadComposer: (tabId) => ipcRenderer.invoke('signal-bridge:read-composer', { tabId })
  ,signalReadVisible: (tabId) => ipcRenderer.invoke('signal-bridge:read-visible', { tabId })
  ,signalTranslate: (payload) => ipcRenderer.invoke('signal-bridge:translate', payload)
  ,signalSettle: (payload) => ipcRenderer.invoke('signal-bridge:settle', payload)
  ,signalFillDraft: (payload) => ipcRenderer.invoke('signal-bridge:fill', payload)
  ,signalPrepareSend: (payload) => ipcRenderer.invoke('signal-bridge:prepare-send', payload)
  ,signalSendDraft: (payload) => ipcRenderer.invoke('signal-bridge:send', payload)
  // v1.0.67：Signal 与其它应用共用同一套翻译设置（无专属面板）
  ,setSignalTranslationConfig: (payload) => ipcRenderer.invoke('signal:set-config', payload)
  ,translateSignalComposer: (payload) => ipcRenderer.invoke('signal:translate-composer', payload)
  // v1.0.51：云端账号状态（停用、密码重置后会收到 auth:changed）
  ,cloudAccountStatus: (payload) => ipcRenderer.invoke('cloud:status', payload && typeof payload === 'object' ? { force: Boolean(payload.force) } : {})
  ,onAuthChanged: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('auth:changed', handler);
    return () => ipcRenderer.removeListener('auth:changed', handler);
  }
});
