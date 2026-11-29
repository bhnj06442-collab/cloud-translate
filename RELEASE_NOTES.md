# 云端翻译 v1.0.36

发布日期：2026-11-29

## 本次更新

### 正式版发布

- 云端翻译 v1.0.36 按正式版维护，不再以测试版定位。
- 左下角运行状态统一显示为“引擎在线”，并增加“正式版”标识。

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

### 系统语言

- 设置 → 通用新增“系统语言”选项，支持简体中文和 English。
- 切换后会立即更新导航、首页、应用中心、设置、安全监控和关于页面的主要文案，并保存语言偏好。
- 旧版配置没有语言字段时默认使用简体中文；通讯网页内容仍由 WhatsApp、Telegram 和 Signal 官方应用自行决定语言。

### 透明安全中心

- 安全中心持续展示云端翻译自身数据与通讯会话分区的监控状态，并保留立即检查、风险提示和用户确认式隔离流程。
- 新增 Windows Defender 与 Windows 防火墙只读状态检查，可显示防护正常、已启用或需要关注。
- 可从安全中心打开 Windows 安全中心；该功能不会修改系统设置、接管电脑或扫描私人文件。
- 风险处理范围仍仅限应用自身目录，默认隔离而非静默删除，不触碰系统文件、注册表、WMI 或其他用户文件。

## 构建资产

- `CloudTranslate-Setup-1.0.36.exe`
- `CloudTranslate-1.0.36-win64-portable.zip`
- `dist/build-manifest.json` 记录构建时间、Electron 版本和 SHA-256 校验值。

## 官方资料

- [Signal Linked Devices](https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices)
- [Signal Installing Signal](https://support.signal.org/hc/en-us/articles/360008216551-Installing-Signal)
- [Signal Downloads](https://signal.org/download/)
- [WhatsApp Web](https://blog.whatsapp.com/whats-app-web)
