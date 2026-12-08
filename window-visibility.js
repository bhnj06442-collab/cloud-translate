'use strict';

/* 云端翻译 · 窗口可见性决策
 *
 * 背景：官方 Signal Desktop 以子窗口方式嵌入主窗口后，Windows 偶尔会把 WM_CLOSE
 * 送到宿主窗口，旧逻辑一律当成“用户点了关闭”，于是窗口在 Signal 加载完成那一刻
 * 直接消失到托盘。这里把“该不该隐藏/该不该恢复”的判断抽成纯函数，方便在
 * 没有 Windows 真机的环境下逐条验证。
 */

const CLOSE_HIDE = 'hide-to-tray';
const CLOSE_QUIT = 'close';
const CLOSE_IGNORE = 'ignore';

/**
 * 收到窗口 close 事件时的处理方式。
 * @param {object} input
 * @param {boolean} input.minimizeToTray 设置里是否开启“关闭时最小化到托盘”
 * @param {boolean} input.isQuitting 是否正在退出应用
 * @param {boolean} input.isInstallingUpdate 是否正在安装更新（安装器需要独占文件）
 * @param {boolean} input.userAsked 这次关闭是否来自用户（标题栏 X / 托盘菜单 / 前台 Alt+F4）
 * @returns {'hide-to-tray'|'close'|'ignore'}
 */
function decideCloseAction({ minimizeToTray, isQuitting, isInstallingUpdate, userAsked } = {}) {
  if (isQuitting || isInstallingUpdate) return CLOSE_QUIT;
  if (!minimizeToTray) return CLOSE_QUIT;
  return userAsked ? CLOSE_HIDE : CLOSE_IGNORE;
}

/**
 * 窗口被隐藏后是否应该立刻恢复。
 * 只有“不是我们主动隐藏、也不在退出/更新中”的情况才恢复，避免抢回用户主动收进托盘的窗口。
 */
function shouldRestoreHidden({ hiddenByUs, isQuitting, isInstallingUpdate } = {}) {
  if (hiddenByUs || isQuitting || isInstallingUpdate) return false;
  return true;
}

/**
 * 窗口被最小化后是否应该恢复。
 * 只处理“Signal 刚加载完就自己缩到后台”的场景；用户自己点最小化一律尊重。
 */
function shouldRestoreMinimized({ userAction, nearSignalReady, restores, maxRestores = 5 } = {}) {
  if (userAction) return false;
  if (!nearSignalReady) return false;
  return Number(restores || 0) < maxRestores;
}

module.exports = { decideCloseAction, shouldRestoreHidden, shouldRestoreMinimized, CLOSE_HIDE, CLOSE_QUIT, CLOSE_IGNORE };
