# 官方通讯应用资料（v1.0.45 开发依据）

- Signal 官方已连接设备说明：https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices
  - Signal Desktop 首次安装或重装后由官方桌面端显示二维码。
  - 手机 Signal → 设置 → 已连接设备 → 连接新设备 → 扫描桌面端二维码。
  - Signal 没有官方 Web 登录客户端，因此云端翻译不伪造 Web 二维码。
- Signal 官方下载页：https://signal.org/download/
  - Windows 官方下载入口为 Microsoft Store 产品 ID XP89119P9F2PC。
- WhatsApp 官方浏览器兼容性：https://faq.whatsapp.com/803865374003522
  - WhatsApp Web 支持 Windows、Linux、macOS；官方列出的最低 Chrome 版本为 100+。
- WhatsApp 官方 Windows 下载说明：https://faq.whatsapp.com/1513589699119080
  - Windows 官方桌面端通过 Microsoft App Store 产品 ID 9NKSQGP7F2NH 获取。
- v1.0.45 方案：Signal 和 WhatsApp 均安装/启动官方桌面端，并在 Windows 上通过 SetParent/SetWindowPos 将官方窗口挂载到云端翻译应用标签区域；不修改官方客户端内容，不伪造二维码。Linux/Sandbox 无法真实验证 Win32 挂载，需在 Windows 安装包上实测。
