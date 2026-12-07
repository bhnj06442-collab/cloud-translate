'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { canFocusNativeSignal } = require('../native/focus-policy.js');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function windowState({ visible = true, minimized = false, focused = true } = {}) {
  return {
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    isDestroyed: () => false
  };
}

function instanceState({ visible = true, state = 'embedded', closing = false, hwnd = 'signal-a' } = {}) {
  return { visible, state, closing, hwnd };
}

test('前台可见的已嵌入 Signal 才允许补发焦点', () => {
  assert.equal(canFocusNativeSignal({ instance: instanceState(), mainWindow: windowState() }), true);
});

test('主窗口失焦时拒绝延迟 Signal 聚焦，避免抢 WhatsApp/其它应用键盘焦点', () => {
  assert.equal(canFocusNativeSignal({ instance: instanceState(), mainWindow: windowState({ focused: false }) }), false);
});

test('主窗口隐藏或最小化时拒绝 Signal 聚焦', () => {
  assert.equal(canFocusNativeSignal({ instance: instanceState(), mainWindow: windowState({ visible: false }) }), false);
  assert.equal(canFocusNativeSignal({ instance: instanceState(), mainWindow: windowState({ minimized: true }) }), false);
  assert.equal(canFocusNativeSignal({ instance: instanceState(), mainWindow: { ...windowState(), isDestroyed: () => true } }), false);
});

test('切到其它标签后实例已标记不可见时拒绝旧异步聚焦', () => {
  assert.equal(canFocusNativeSignal({ instance: instanceState({ visible: false }), mainWindow: windowState() }), false);
});

test('非嵌入、关闭或无句柄实例均拒绝聚焦', () => {
  assert.equal(canFocusNativeSignal({ instance: instanceState({ state: 'starting' }), mainWindow: windowState() }), false);
  assert.equal(canFocusNativeSignal({ instance: instanceState({ closing: true }), mainWindow: windowState() }), false);
  assert.equal(canFocusNativeSignal({ instance: instanceState({ hwnd: '' }), mainWindow: windowState() }), false);
});

test('主进程聚焦入口使用策略，并不保留旧固定延时聚焦', () => {
  assert.match(MAIN_SOURCE, /canFocusNativeSignal\(\{ instance, mainWindow \}\)/);
  assert.match(MAIN_SOURCE, /placeSignalWindow\(instance\)\.then\(\(\) => focusSignalInput\(instance\)\)/);
  assert.doesNotMatch(MAIN_SOURCE, /setTimeout\(\(\) => \{ focusSignalInput\(instance\)\.catch/);
});
