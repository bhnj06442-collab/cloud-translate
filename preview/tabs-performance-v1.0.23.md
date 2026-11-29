# 浏览器式多标签页性能测试报告

测试时间：2026-11-28T19:30:02.775Z  
运行环境：Electron 33.4.11 / Chromium 130.0.6723.191 / linux arm64

## 测试场景

依次打开 WhatsApp、Signal、Telegram 三个独立 WebView，等待页面稳定后同时保留三个标签页，再测量标签切换响应。内存通过 Electron `app.getAppMetrics()` 按 WebView 进程 PID 采样。

## 结果

- 同时保留标签页：3 个。
- WebView working set 合计：约 **440.5 MiB**（451,072 KiB）。
- 单个 WebView working set：约 **103.0–223.9 MiB**。
- 标签切换耗时：约 **88.4–111.7 ms**，最大值 111.7 ms。

## 判断

当前测试环境下，三个独立 WebView 可以同时保留并正常切换。切换响应保持在约 120 ms 以内，交互没有出现明显卡顿。内存方面，每个通讯 WebView 都会带来约百兆级工作集，三个同时加载时总工作集约 440 MiB；这属于当前“每个应用保持独立 WebView 状态”设计的主要资源成本。

本次测试只代表当前 Linux ARM64 沙箱、网络状态和页面内容，Windows 用户端的实际内存会因 Chromium、GPU、登录状态和网页缓存而变化。后续可以增加“关闭标签即销毁 WebView”的可选节省内存模式。
