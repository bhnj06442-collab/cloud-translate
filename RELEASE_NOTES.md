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
