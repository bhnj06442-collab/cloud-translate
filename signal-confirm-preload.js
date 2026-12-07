'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 确认条只暴露三个固定动作，不接受任意通道或路径。
contextBridge.exposeInMainWorld('signalConfirm', {
  ready: () => ipcRenderer.invoke('signal-confirm:ready'),
  act: (action) => ipcRenderer.invoke('signal-confirm:action', { action: String(action || '') }),
  onRender: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('signal-confirm:render', handler);
    return () => ipcRenderer.removeListener('signal-confirm:render', handler);
  }
});
