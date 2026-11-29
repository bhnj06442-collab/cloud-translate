# 云端翻译 v1.0.39

发布日期：2026-11-29

## 本次更新

### 本机账户登录与注册

首次使用云端翻译时需要注册本机账户，用户名支持中文，密码至少 8 个字符。未登录时无法进入首页、应用中心、设置和翻译功能。登录界面采用云端翻译科技蓝视觉风格，并显示应用 Logo。

账户数据保存在 Electron userData 安全数据目录中。密码不会保存到网页 localStorage，也不会以明文写入；主进程使用 scrypt 哈希保存密码。登录状态会跨应用更新保留，用户可以在左下角主动退出登录；卸载并清除应用数据后才会移除本机账户。

### WhatsApp 二维码加载修复

WhatsApp WebView 使用与应用内 Electron Chromium 版本匹配的 Chrome 130 User-Agent。页面加载完成后会检查二维码元素；如果二维码未出现，应用会分阶段执行最多两次连接恢复。

### Signal 安装修复

Signal 安装流程改用官方 winget 包 `OpenWhisperSystems.Signal`，取消错误的 Microsoft Store 源限定。安装完成后继续启动官方 Signal Desktop，由官方应用生成真实二维码。[Signal for Windows](https://signal.org/download/windows/)

### 翻译设置重新整理

翻译设置栏统一显示为“翻译通道”，不再显示重复的“稳定高速 AI 翻译”文字。译文字号改为 12 px、14 px、16 px、18 px、20 px 和 24 px 数字选项。字体、字号、颜色和加粗按应用窗口保存并即时预览。

## 发布资产

本版本只发布 Windows 安装版，不发布免安装版。
