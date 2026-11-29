# 云端翻译 v1.0.46
## 本次更新概览
本版本集中解决两个通讯问题：WhatsApp 在翻译端里能加载页面，但扫码二维码一直刷不出来；官方 Signal Desktop 窗口无法真正嵌入翻译端使用。WhatsApp 现在回到翻译端内部的应用标签中直接显示官方扫码页面。Signal 每个标签都会启动一个独立账号的官方 Signal Desktop，并把它的主窗口嵌入到当前标签区域，只显示 Signal 自身内容，可以同时开多个账号。

## WhatsApp：二维码刷新问题修复
**根因**：诊断确认 Electron 33（Chromium 130）的 WebView 本身可以正常生成 WhatsApp 二维码，沙箱实测约 23 秒即出现官方二维码。问题出在旧版恢复逻辑上：28 秒内没检测到二维码时，会清掉 Service Worker 和 Cache Storage 并忽略缓存重新加载，第二次直接重建 WebView。网络较慢时，首次加载 WhatsApp 资源本来就超过 28 秒，于是二维码生成反复被打断，表现为页面已出现，但二维码一直在转圈或刷不出来。

**修复内容**：
- 删除自动清缓存和自动重建 WebView 的激进恢复逻辑，首次加载不再被打断。
- WhatsApp 使用与当前 Chromium 主版本一致的标准 Chrome 浏览器标识，不含 Electron 字样；去掉自定义 Referer，按普通浏览器方式访问 `https://web.whatsapp.com/`。
- 所有通讯 WebView 关闭后台节流，标签切到后台时二维码长连接也不会被暂停。
- 新的二维码守护每 2.5 秒检测登录状态、二维码画布和官方“重新加载二维码”按钮。二维码过期时，如果标签在前台，会自动点击官方按钮换出新二维码。
- 等待 120 秒仍没有二维码时，只做一次保留缓存的普通刷新，之后显示明确的错误提示和手动重试按钮。整个过程不会清除登录 Cookie，已登录会话不受影响。
- v1.0.45 保存的 WhatsApp Desktop 原生标签会自动迁移回翻译端内部的 WhatsApp 标签，并保留自定义名称。

## Signal：官方桌面端真正嵌入与多账号
- 每个 Signal 标签使用独立的 `--user-data-dir` 账号目录（`signal-accounts/<标签ID>`）启动官方 Signal Desktop，账号之间完全隔离，可以同时开 Signal、Signal 2、Signal 3 等多个账号，也可以右键重命名。
- 启动前为每个账号目录预置官方配置：窗口初始尺寸 960×720、自动隐藏菜单栏、不使用系统托盘。这样关闭操作由翻译端统一管理，Signal 不会缩到托盘里残留。
- 新版原生助手 `ct-window-host.exe`（Windows GUI 子系统，无黑色控制台窗口）按进程识别 Signal 主窗口，自动跳过 300×280 的启动加载窗口，然后把主窗口挂载为翻译端子窗口，并去掉标题栏和边框，只显示 Signal 内容。
- 窗口位置按 devicePixelRatio 换算为物理像素，高 DPI 屏幕下也能完全贴合标签区域。切换标签、调整窗口、最大化，或打开公告、确认、重命名等弹窗时，Signal 窗口会自动隐藏或同步位置，不会遮挡翻译端界面。后台标签保留上一次的有效尺寸，切回时不会闪烁。
- 首次打开显示官方“链接设备”二维码，用手机 Signal 扫码即可登录。账号数据保存在该标签自己的目录中，重新启动翻译器后无需再次扫码。
- 未安装 Signal 时，标签内显示安装卡片，可通过 Windows 官方软件源安装，装好后自动在该标签中打开。Signal 意外退出时，可在标签内一键重新启动。
- 关闭 Signal 标签并确认后，会先安全退出该账号的 Signal 进程，再彻底删除该账号目录。退出翻译器或安装更新前，会先安全关闭所有嵌入的 Signal 实例，不会留下后台进程。

## 稳定性与性能
- 实时安全监控跳过 WebView 分区、Signal 账号目录和各类缓存目录，避免通讯应用频繁写缓存时触发大量同步扫描，阻塞主进程。
- Signal 原生标签不参与 WebView 内存预算休眠，避免后台账号被意外挂起。
- 账户登录、持久登录、翻译设置（字体、数字字号、颜色、加粗）、标签排序和重命名全部保留，更新后无需重新登录。

## 官方来源
- Signal 官方下载页：https://signal.org/download/
- Signal 已连接设备说明：https://support.signal.org/hc/en-us/articles/360007320551/Linked-Devices
- Signal Desktop 官方源码（窗口、ephemeral.json、托盘设置参考）：https://github.com/signalapp/Signal-Desktop
- WhatsApp Web：https://web.whatsapp.com/

## 验证说明
已完成主进程、预加载和渲染进程 JavaScript 语法检查，并在 Linux 沙箱里用模拟原生助手和模拟 Signal 进程完成多账号集成测试。测试覆盖：两个 Signal 标签各自使用独立目录启动并进入嵌入状态、弹窗出现时 Signal 窗口隐藏、弹窗关闭后恢复显示、关闭标签后进程结束且目录删除、退出翻译器时没有残留进程、旧标签迁移、WhatsApp 使用 WebView 且浏览器标识为标准 Chrome。Electron WebView 下 WhatsApp 官方二维码实际生成也已验证。

本项目的沙箱是 Linux ARM64 环境，无法运行 Windows Win32 窗口挂载（`SetParent`、`SetWindowPos`）和真实的 Signal Desktop。官方 Signal 窗口在 Windows 上的最终嵌入效果，需要在 Windows 安装版上验证。本版本仅提供 Windows 安装版，不提供免安装版。

---
# 云端翻译 v1.0.45

## 本次更新

本版本将 WhatsApp 从软件内 WebView 入口切换为 Microsoft Store 官方 WhatsApp Desktop，并将 Signal Desktop 与 WhatsApp Desktop 的官方 Windows 窗口挂载到云端翻译对应的应用标签页中。二维码和扫码登录界面均由官方桌面客户端生成，云端翻译不伪造二维码，也不捆绑来源未经确认的第三方二进制。

应用标签会在切换、最大化、窗口调整和宿主尺寸变化时同步官方桌面窗口。关闭原生标签时会解绑官方窗口；旧版本保存的 WhatsApp WebView 标签会自动迁移为官方 WhatsApp Desktop 标签。Telegram 仍保持原有 WebView 标签流程，翻译设置、标签排序、重命名、持久登录和账户数据继续保留。

## 官方来源

- Signal 官方下载页：https://signal.org/download/
- Signal 官方已连接设备说明：https://support.signal.org/hc/en-us/articles/360007320551/Linked-Devices
- WhatsApp 官方 Windows 下载说明：https://faq.whatsapp.com/1513589699119080
- WhatsApp Microsoft Store 官方产品：https://apps.microsoft.com/store/detail/whatsapp-desktop/9NKSQGP7F2NH

## 验证说明

本项目的 Sandbox 为 Linux 环境，无法执行 Windows Win32 `SetParent`、`SetWindowPos` 和 Microsoft Store 客户端的真实窗口挂载验证。已完成 JavaScript 语法检查、静态路径检查和 Windows 安装包构建；官方窗口嵌入、二维码显示和扫码登录必须在 Windows 安装版上验证。仅提供 Windows 安装版，不提供免安装版。

---

# 云端翻译 v1.0.44

## 本次更新

- 新增应用内 Signal 官方配对中心：在云端翻译内展示官方配对说明、安装状态和“启动官方 Signal Desktop”入口。二维码仍由官方 Signal Desktop 生成，不伪造网页登录或二维码。
- WhatsApp WebView 增加二维码候选节点、页面标题、URL、加载状态和错误码诊断。
- 延长 WhatsApp 二维码生成等待时间，优化首次缓存修复、第二次 WebView 重建和手动重试流程。
- 增加官方 WhatsApp Desktop 的 Windows 安装入口作为 WebView 无法恢复时的兜底方案，来源仅使用 Microsoft Store 官方包。
- 保持登录账户、通讯会话分区和翻译设置数据，不影响已登录用户的持久登录。

## 官方来源

- Signal 官方下载页：https://signal.org/download/
- Signal 官方已连接设备说明：https://support.signal.org/hc/en-us/articles/360007320551/Linked-Devices
- WhatsApp 官方浏览器兼容性：https://faq.whatsapp.com/803865374003522
- WhatsApp 官方 Windows 下载说明：https://faq.whatsapp.com/1513589699119080
