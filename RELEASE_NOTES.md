# 云端翻译 v1.0.44

## 本次更新

- 新增应用内 Signal 官方配对中心：在云端翻译内展示官方配对说明、安装状态和“启动官方 Signal Desktop”入口。二维码仍由官方 Signal Desktop 生成，不伪造网页登录或二维码。
- WhatsApp WebView 增加二维码候选节点、页面标题、URL、加载状态和错误码诊断。
- 延长 WhatsApp 二维码生成等待时间，优化首次缓存修复、第二次 WebView 重建和手动重试流程。
- 增加官方 WhatsApp Desktop 的 Windows 安装入口作为 WebView 无法恢复时的兜底方案，来源仅使用 Microsoft Store 官方包。
- 保持登录账户、通讯会话分区和翻译设置数据，不影响已登录用户的持久登录。

## 官方来源

- Signal 官方下载页：https://signal.org/download/
- Signal 官方已连接设备说明：https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices
- WhatsApp 官方浏览器兼容性：https://faq.whatsapp.com/803865374003522
- WhatsApp 官方 Windows 下载说明：https://faq.whatsapp.com/1513589699119080
