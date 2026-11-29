# v1.0.46 诊断记录

## WhatsApp Web
- curl 只带 UA 访问 https://web.whatsapp.com/ 返回 HTTP 400；补齐 Chromium 的 Sec-Fetch-* / sec-ch-ua / Accept 等导航请求头后返回 200。响应头含 `vary: Sec-Fetch-Site, Sec-Fetch-Mode`、`cross-origin-embedder-policy: require-corp`、`cross-origin-opener-policy: same-origin-allow-popups`，CSP connect-src 包括 wss://web.whatsapp.com、wss://*.web.whatsapp.com、https://*.whatsapp.net 等。
- 沙箱 Electron 早期测试“没有二维码”无效：渲染进程因 /dev/shm 共享内存创建失败（ESRCH）崩溃。加 `--no-zygote --disable-gpu`（仅限沙箱测试）后，Electron 33.4.11（Chrome 130.0.6723.191）BrowserWindow、完整 Chrome UA，23 秒出现 WhatsApp 二维码：CANVAS 228px，data-ref=https://wa.me/settings/linked_devices#2@...，crossOriginIsolated=true。
- 诊断脚本：/tmp/wa-diag/wa-diag.js（WA_MODE=window|webview，WA_FLAGS=no-zygote,disable-gpu）。

## Signal Desktop
- 多实例：`Signal.exe --user-data-dir=<path>` 可运行独立实例（https://wiki.systemli.org/howto/several_signal_desktop_instances ，https://pramen.io/en/2023/01/how-do-i-run-signal-desktop-with-multiple-accounts-on-my-computer/ ，https://github.com/signalapp/Signal-Desktop/issues/1720）。
- Signal 官方源码 app/main.ts（https://raw.githubusercontent.com/signalapp/Signal-Desktop/main/app/main.ts）：requestSingleInstanceLock 基于 userData 目录；Windows 主窗口 `titleBarStyle: 'default'`（仅 macOS hidden），即系统原生标题栏，去掉 WS_CAPTION/WS_THICKFRAME 即可无边框嵌入；主窗口 `show:false` 创建后再显示；若保存 maximized 会调用 maximize()；sql 初始化超过 3 秒会显示 300x280 无边框 loading 窗口。
- app/user_config.main.ts：userData 默认 app.getPath('userData')，--user-data-dir 由 Electron/Chromium 处理。
- Signal 许可证 AGPL-3.0；本方案使用用户安装的官方 Signal Desktop，不修改其代码。

## 环境限制
- 沙箱为 ARM64 Ubuntu，无法用 Wine 运行 Windows x64 程序；无 Windows 云电脑（manus-device list_devices 仅 sandbox）。
- 已安装 x86_64-w64-mingw32-gcc 13 用于交叉编译 native/ct-window-host.c。

## Signal 账号目录预置配置（来源：Signal-Desktop 官方源码）
来源 https://raw.githubusercontent.com/signalapp/Signal-Desktop/main/app/main.ts 、 app/ephemeral_config.main.ts 、 app/SystemTraySettingCache.node.ts 、 ts/types/SystemTraySetting.std.ts。窗口配置保存在 `<userData>/ephemeral.json` 的 `window` 键（schema：maximized、autoHideMenuBar、fullscreen 可选，width/height/x/y 必填数字），默认 800x610，最小 300x200；Windows 主窗口 `autoHideMenuBar` 默认 false，会读取保存值。托盘设置键为 `system-tray-setting`，取值 DoNotUseSystemTray / MinimizeToSystemTray / MinimizeToAndStartInSystemTray；使用托盘时关闭窗口只会隐藏。加载窗口参数：show:false、300x280、resizable:false、frame:false，因此没有 WS_THICKFRAME/WS_MAXIMIZEBOX，可与主窗口区分。

## v1.0.46 沙箱测试
WebView 模式（Electron 33.4.11，持久分区）在完整 UA 与 Chrome/130.0.0.0 简化 UA 下都在约 23 秒内出现 WhatsApp 二维码（data-ref=https://wa.me/settings/linked_devices#2@...，CANVAS 228px）。旧版 28 秒后清理 Service Worker/Cache Storage 并重载、第二次直接重建 WebView 的恢复逻辑会在慢网络下反复打断首次资源下载，是二维码一直出不来的主要原因。
