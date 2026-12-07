'use strict';
/* ============================================================
   Signal 生命周期决策（纯函数，便于单元测试）
   - decideSignalRecovery：窗口丢失/嵌入失败时该等待、重新查找还是重启进程
   - signalClosePlan：关闭标签或退出翻译器时对原生窗口和进程做什么
   ============================================================ */

const SIGNAL_STUCK_MS = 12000;
const SIGNAL_MAX_ATTEMPTS = 10;
const SIGNAL_RESEARCH_ATTEMPTS = 2;

/**
 * 决定下一次看护动作。
 * @returns {'none'|'wait'|'research'|'restart'|'giveup'}
 */
function decideSignalRecovery(options = {}) {
  const {
    state = 'starting',
    alive = false,
    recoverAttempts = 0,
    stuckForMs = 0,
    hasExecutable = true,
    minStuckMs = SIGNAL_STUCK_MS,
    maxAttempts = SIGNAL_MAX_ATTEMPTS,
    researchAttempts = SIGNAL_RESEARCH_ATTEMPTS
  } = options;

  // 已经正常嵌入、或系统层面不支持/未安装时，不需要看护介入。
  if (state === 'embedded') return 'none';
  if (state === 'not-installed' || state === 'unsupported') return 'none';
  if (recoverAttempts >= maxAttempts) return 'giveup';
  if (stuckForMs < minStuckMs) return 'wait';
  // 进程还活着：先尝试重新查找并挂回已有窗口，避免打断已登录的账号。
  if (alive && recoverAttempts < researchAttempts) return 'research';
  // 进程已退出且找不到可执行文件时无从重启。
  if (!alive && !hasExecutable) return 'none';
  return 'restart';
}

/**
 * 关闭标签或退出翻译器时的动作计划。
 * keepAlive=true 表示只把窗口从主窗口脱离并隐藏，进程与账号目录都保留。
 */
function signalClosePlan({ keepAlive = false, hwnd = '', pid = 0, purge = false } = {}) {
  const hasWindow = Boolean(hwnd);
  const commands = [];
  if (keepAlive) {
    if (hasWindow) commands.push('release', 'hide');
    return { commands, killProcess: false, keepPidFile: true, purgeDir: false, keepAlive: true };
  }
  if (hasWindow) commands.push('hide', 'close');
  return { commands, killProcess: Boolean(pid), keepPidFile: false, purgeDir: Boolean(purge), keepAlive: false };
}

module.exports = { decideSignalRecovery, signalClosePlan, SIGNAL_STUCK_MS, SIGNAL_MAX_ATTEMPTS };
