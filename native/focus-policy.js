'use strict';

/**
 * 跨进程 SetParent 后，原生 Signal 子窗口只能在宿主窗口仍处于前台时补发焦点。
 * 这是纯策略函数，便于在不启动 Electron/Signal 的情况下覆盖失焦与切标签竞态。
 */
function canFocusNativeSignal({ instance, mainWindow } = {}) {
  if (!instance?.hwnd || instance.closing || instance.state !== 'embedded' || !instance.visible) return false;
  if (!mainWindow || typeof mainWindow.isVisible !== 'function' || typeof mainWindow.isMinimized !== 'function' || typeof mainWindow.isFocused !== 'function') return false;
  if (typeof mainWindow.isDestroyed === 'function' && mainWindow.isDestroyed()) return false;
  return Boolean(mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused());
}

module.exports = { canFocusNativeSignal };
