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
  launchCommunication: (appId) => ipcRenderer.invoke('app:launch-communication', appId),
  launchNativeCommunication: (appId) => ipcRenderer.invoke('app:launch-native-communication', appId),
  openSignalAccount: (payload) => ipcRenderer.invoke('native:signal-open', payload),
  placeSignalAccount: (payload) => ipcRenderer.invoke('native:signal-place', payload),
  closeSignalAccount: (payload) => ipcRenderer.invoke('native:signal-close', payload),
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
});
