'use strict';
// Signal 保活与自愈决策测试：覆盖退出保活、窗口丢失重挂、进程退出重启与放弃重试。
const test = require('node:test');
const assert = require('node:assert');
const { decideSignalRecovery, signalClosePlan } = require('./signal-lifecycle.js');

test('退出翻译器时保留 Signal 进程', () => {
  const plan = signalClosePlan({ keepAlive: true, hwnd: '0x1a2b', pid: 4321 });
  assert.deepStrictEqual(plan.commands, ['release', 'hide']);
  assert.strictEqual(plan.killProcess, false);
  assert.strictEqual(plan.keepPidFile, true);
  assert.strictEqual(plan.purgeDir, false);
});

test('关闭标签时结束进程并清除 pid', () => {
  const plan = signalClosePlan({ keepAlive: false, hwnd: '0x1a2b', pid: 4321, purge: true });
  assert.deepStrictEqual(plan.commands, ['hide', 'close']);
  assert.strictEqual(plan.killProcess, true);
  assert.strictEqual(plan.keepPidFile, false);
  assert.strictEqual(plan.purgeDir, true);
});

test('没有窗口时退出保活仍然不杀进程', () => {
  const plan = signalClosePlan({ keepAlive: true, hwnd: '', pid: 99 });
  assert.deepStrictEqual(plan.commands, []);
  assert.strictEqual(plan.killProcess, false);
  assert.strictEqual(plan.keepPidFile, true);
});

test('已嵌入的实例不需要看护动作', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'embedded', alive: true, stuckForMs: 60000 }), 'none');
});

test('未安装或系统不支持时不反复重试', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'not-installed', alive: false }), 'none');
  assert.strictEqual(decideSignalRecovery({ state: 'unsupported', alive: false }), 'none');
});

test('刚进入启动状态时先等待，不打断启动', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'starting', alive: true, stuckForMs: 3000 }), 'wait');
});

test('窗口长时间未就绪但进程仍在时，先重新查找窗口', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'starting', alive: true, recoverAttempts: 0, stuckForMs: 15000 }), 'research');
  assert.strictEqual(decideSignalRecovery({ state: 'starting', alive: true, recoverAttempts: 1, stuckForMs: 15000 }), 'research');
});

test('重新查找两次仍失败后改为重启进程', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'starting', alive: true, recoverAttempts: 2, stuckForMs: 15000 }), 'restart');
});

test('进程已退出时直接重启', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'exited', alive: false, recoverAttempts: 0, stuckForMs: 13000 }), 'restart');
});

test('找不到可执行文件且进程已退出时不再空转', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'exited', alive: false, hasExecutable: false, stuckForMs: 20000 }), 'none');
});

test('连续失败达到上限后进入冷却，避免无限重启', () => {
  assert.strictEqual(decideSignalRecovery({ state: 'error', alive: false, recoverAttempts: 10, stuckForMs: 60000 }), 'giveup');
});

test('每次恢复后重新计时，下一轮仍会尝试', () => {
  // 恢复动作会把 stuckSince 重置为当前时间，这里验证重置后的判定回到 wait。
  assert.strictEqual(decideSignalRecovery({ state: 'starting', alive: true, recoverAttempts: 3, stuckForMs: 0 }), 'wait');
});
