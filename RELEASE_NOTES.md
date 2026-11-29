# 云端翻译 v1.0.35

发布日期：2026-11-29

## 本次更新

### WhatsApp 二维码加载修复

- WhatsApp WebView 改用更兼容的 Chrome 浏览器 User-Agent，并在主进程 guest WebContents 层同步设置，减少被 WhatsApp 识别为不兼容 Electron 浏览器的情况。
- 增加 `httpreferrer` 和弹窗能力配置，保持页面在云端翻译内部加载。
- 页面完成首屏加载后，如果二维码在 15 秒内仍未生成，会自动执行一次恢复刷新，并在界面显示重连状态；不会无限刷新。
- 保留手动“刷新”和“立即重试”入口，网络失败时显示错误码和明确处理提示。

### Signal 官方桌面端配对

- 不再把 `signal.org/download` 当作可登录的 Web 页面打开。
- 点击应用中心的“安装并打开”后，Windows 使用官方 Microsoft Store 包标识 `XP89119P9F2PCQ` 通过 winget 安装 Signal Desktop。
- 安装完成后，云端翻译会尝试启动官方 Signal Desktop。真实二维码由官方应用生成，手机端通过 Signal → 设置 → 已连接设备 → 连接新设备扫描。
- 云端翻译不会伪造二维码，也不会读取或生成 Signal 的配对密钥。若 Windows 将 Store 应用路径隐藏，应用会通过 Start Apps 入口尝试启动；仍无法启动时可从开始菜单打开 Signal Desktop。

### 翻译设置

- 保持一屏简洁布局，移除复杂的三个翻译通道选择。
- 默认统一使用“稳定高速 AI 翻译”。
- 发送消息、接收与阅读、账号布局等选项继续支持独立打开和关闭，并兼容读取旧版本的 `channel`、`type`、`provider` 等历史配置字段。

## 构建资产

- `CloudTranslate-Setup-1.0.35.exe`
- `CloudTranslate-1.0.35-win64-portable.zip`
- `dist/build-manifest.json` 记录构建时间、Electron 版本和 SHA-256 校验值。

## 官方资料

- [Signal Linked Devices](https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices)
- [Signal Installing Signal](https://support.signal.org/hc/en-us/articles/360008216551-Installing-Signal)
- [Signal Downloads](https://signal.org/download/)
- [WhatsApp Web](https://blog.whatsapp.com/whats-app-web)
