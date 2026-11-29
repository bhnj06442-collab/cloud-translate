# 云端翻译 v1.0.42

发布日期：2026-11-29

本版本针对 WhatsApp 二维码无法显示，以及 Signal 已安装仍无法打开的问题进行强制修复。

## WhatsApp 二维码

- 二维码检测不再把页面中任意隐藏 canvas 视为成功。
- 只有可见、宽高均至少 120 px 的二维码元素才会判定为已加载。
- 首次恢复会清理对应 WebView 的缓存、Service Worker、Cache Storage、AppCache、文件缓存和着色器缓存。
- 恢复流程保留 Cookie、本地存储和 IndexedDB，尽量不影响已完成的 WhatsApp 登录状态。
- 清理后使用忽略缓存重新加载，并继续执行二维码轮询和重连。

## Signal 官方安装与启动

- 首选 `winget` 的官方 `OpenWhisperSystems.Signal` 包，并明确指定 `winget` 源。
- 失败后尝试 Signal 官方 Windows 页面指向的 Microsoft Store 产品 ID `XP89119P9F2PCQ`，并明确指定 `msstore` 源。
- 如果 Signal 已经安装，点击应用中心会直接启动，不再重复安装。
- Microsoft Store 版本使用精确的 Start Apps 名称启动，避免误启动其他同名或相似应用。
- 仍不捆绑未经确认来源的第三方二进制。Signal 官方 Windows 下载页明确指向 Microsoft Store，二维码和配对界面由官方 Signal Desktop 提供。

## 验证

- JavaScript 语法检查通过。
- 全新用户数据下 WhatsApp 可见二维码检测通过。
- 中文账户注册、持久登录、翻译字体和字号回归测试通过。
