'use strict';
/*
 * 窗口可见性守护专项测试（纯 Node，不需要 Electron、不需要 Windows、不联网）。
 *
 * 覆盖这次「Signal 一加载出来，翻译器就自己退到后台」的判定：
 *  1. 用户点关闭 + 开启托盘 → 收进托盘；
 *  2. 系统转发的关闭（非用户发起）→ 必须拦下，不能收进托盘；
 *  3. 关闭托盘开关时，关闭就是关闭；
 *  4. 退出/更新安装中不受托盘开关影响；
 *  5. 非我们主动隐藏的窗口必须自动恢复，我们主动隐藏的不能被抢回来；
 *  6. Signal 刚加载完被最小化要恢复，用户自己最小化不干预，且有次数上限。
 */

const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const {
  decideCloseAction, shouldRestoreHidden, shouldRestoreMinimized, CLOSE_HIDE, CLOSE_QUIT, CLOSE_IGNORE
} = require(path.join(ROOT, 'window-visibility.js'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}

console.log('窗口关闭来源判定');
test('用户点标题栏 X 且开启托盘：收进托盘', () => {
  assert.equal(decideCloseAction({ minimizeToTray: true, isQuitting: false, isInstallingUpdate: false, userAsked: true }), CLOSE_HIDE);
});
test('系统转发的 WM_CLOSE（非用户发起）：拦下并保持可见', () => {
  assert.equal(decideCloseAction({ minimizeToTray: true, isQuitting: false, isInstallingUpdate: false, userAsked: false }), CLOSE_IGNORE);
});
test('托盘开关关闭时：正常关闭窗口', () => {
  assert.equal(decideCloseAction({ minimizeToTray: false, isQuitting: false, isInstallingUpdate: false, userAsked: true }), CLOSE_QUIT);
});
test('退出应用时：即使开了托盘也要真正关闭', () => {
  assert.equal(decideCloseAction({ minimizeToTray: true, isQuitting: true, isInstallingUpdate: false, userAsked: false }), CLOSE_QUIT);
});
test('安装更新时：直接关闭，交给安装器替换文件', () => {
  assert.equal(decideCloseAction({ minimizeToTray: true, isQuitting: false, isInstallingUpdate: true, userAsked: false }), CLOSE_QUIT);
});
test('参数缺失时默认按“非用户发起”处理，绝不误藏窗口', () => {
  assert.equal(decideCloseAction({ minimizeToTray: true }), CLOSE_IGNORE);
});
test('三种结果互不重复', () => {
  assert.equal(new Set([CLOSE_HIDE, CLOSE_QUIT, CLOSE_IGNORE]).size, 3);
});

console.log('隐藏后的自动恢复');
test('窗口自己消失（非我们隐藏）：必须恢复', () => {
  assert.equal(shouldRestoreHidden({ hiddenByUs: false, isQuitting: false, isInstallingUpdate: false }), true);
});
test('用户主动关闭到托盘：不许抢回来', () => {
  assert.equal(shouldRestoreHidden({ hiddenByUs: true, isQuitting: false, isInstallingUpdate: false }), false);
});
test('退出过程中：不恢复', () => {
  assert.equal(shouldRestoreHidden({ hiddenByUs: false, isQuitting: true, isInstallingUpdate: false }), false);
});
test('安装更新过程中：不恢复', () => {
  assert.equal(shouldRestoreHidden({ hiddenByUs: false, isQuitting: false, isInstallingUpdate: true }), false);
});

console.log('最小化后的自动恢复');
test('Signal 刚加载完被最小化且不是用户操作：恢复', () => {
  assert.equal(shouldRestoreMinimized({ userAction: false, nearSignalReady: true, restores: 0 }), true);
});
test('用户自己点最小化：尊重，不恢复', () => {
  assert.equal(shouldRestoreMinimized({ userAction: true, nearSignalReady: true, restores: 0 }), false);
});
test('和 Signal 加载无关的最小化：不干预', () => {
  assert.equal(shouldRestoreMinimized({ userAction: false, nearSignalReady: false, restores: 0 }), false);
});
test('恢复次数用尽后不再反复抢窗口', () => {
  assert.equal(shouldRestoreMinimized({ userAction: false, nearSignalReady: true, restores: 5 }), false);
  assert.equal(shouldRestoreMinimized({ userAction: false, nearSignalReady: true, restores: 4 }), true);
});

console.log(`\n结果：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) {
  for (const item of failures) console.log(`\n--- ${item.name}\n${item.error.stack}`);
  process.exitCode = 1;
}
