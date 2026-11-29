# Signal 官方 Windows Desktop 翻译桥

该模块面向 Cloud Translate 1.0.51 的**官方 Signal Desktop 独立 Electron 窗口**。它不把 Signal 当作 WebView，也不替换官方账号链接流程。Signal 官方说明桌面端必须先在手机上完成链接，链接设备随后才能发送消息；Windows 官方下载页提供 Microsoft Store 官方安装入口。[1] [2]

## 可行性结论

官方 Signal Desktop 仓库只说明它是与 Android/iOS 链接的 Windows/macOS/Linux 桌面客户端，并没有提供第三方消息读取、翻译注入或稳定的 Windows Automation API。[3] Signal 官方仓库的无障碍议题也明确记录了 Electron 页面可被辅助技术部分访问，但消息布局、阅读顺序和输入控件可随版本变化，且存在已知无障碍回归。[4]

Windows UI Automation 可以通过 `AutomationElement` 访问目标进程公开的 UI 树；文本读取依赖目标控件提供 `TextPattern`，单行可编辑控件的写入依赖 `ValuePattern.SetValue`。微软文档同时说明 TextPattern 本身是只读的，多行/Document 控件不能靠 ValuePattern 写入。[5] [6] 因此本桥是运行时探测的 best-effort，不承诺 Electron/Signal 每个版本都有稳定的 composer、消息列表或发送按钮。

当 Signal 当前版本没有暴露足够的 UIA 控件时，桥会返回明确错误和 fallback，而不是删除“不支持”、伪造成功或改用 signal-cli。最小可靠替代是：用户在 Signal 中选中文本，父应用取得选中文本后翻译；发送时用户把待翻译文字交给父应用，父应用显示译文和回翻，用户确认后手工粘贴并在 Signal 中点击发送。桥也不会监控全部聊天库、后台轮询消息、读取 QR/密码/PIN，或安装/修改 Signal 文件。

## 文件与启动

实现文件是 `native/signal-translation-bridge.ps1`。它应由 Windows `powershell.exe` 运行，而不是由 Electron renderer 直接执行：

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
  -File .\native\signal-translation-bridge.ps1 -Server
```

桥采用一行一个 JSON 请求、一行一个 JSON 响应。每个请求都必须带上父进程已确认的 Signal `pid` 和窗口 `hwnd`（十进制字符串或 JSON 数字）。桥会再次验证：HWND 存活、HWND 所属 PID 与请求一致、进程名为 `Signal`、UIA 根 PID 一致。若能读取进程路径，还要求文件名为 `Signal.exe`。

固定命令只有：

- `inspect`：检查绑定、可见性、前台状态和运行时 UIA pattern 计数；不读取正文。
- `readCurrentComposer`：仅读当前可见窗口中最可能的消息 `Edit` 控件。
- `readVisibleMessages`：仅读当前可见 UIA 文本/Document/ListItem/DataItem 的快照；这是可见 UI 文本，不是完整聊天库，也不保证消息边界。
- `pasteDraft`：在 Signal 窗口可见且前台时，使用 composer 的 `ValuePattern.SetValue` 受控写入；写后逐字回读验证。
- `prepareSend`：读取当前 composer，确认它与父应用预期草稿完全一致，生成 45 秒一次性确认令牌；不发送。
- `sendDraft`：必须在同一个 `-Server` 进程中使用 `prepareSend` 的令牌，并且 `userConfirmed=true`、composer 摘要和正文仍完全一致，才调用可识别的 Signal `InvokePattern` 发送按钮。不会模拟 Enter、`SendKeys`、`SendInput` 或全局键盘。

所有输入/输出正文使用严格 UTF-8 Base64。每个文本字段最多 64 KiB；请求行最多 128 KiB；控制字符、密码/QR/PIN/recovery phrase 等敏感字段会被拒绝或跳过。桥不开放任意 PowerShell 命令、任意窗口句柄遍历、远程调试端口、DevTools 注入、Signal 数据库访问或 signal-cli。

## 父进程集成契约

现有 `main.js` 已负责 Signal Desktop 的可执行文件发现、独立 `--user-data-dir`、PID 文件、顶层 HWND 搜索、窗口挂载和进程回收；本模块不改它。父进程应在现有 `native:signal-open`/窗口状态确认后，把实例的 `pid` 和 `hwnd` 固定传给桥，并随窗口句柄变化重新绑定。不要仅使用 exe 名称或当前前台窗口作为身份。

推荐父进程流程如下：

1. 用户明确同意对当前 Signal 实例启用“仅读当前可见内容、受控填入和用户确认发送”。父进程启动一个与该实例关联的桥 `-Server`，不要把桥做成全局常驻监控器。
2. 用户点击“读取当前消息”或在当前 Signal composer 中完成输入后，父进程调用 `readVisibleMessages` / `readCurrentComposer`。父进程负责去重、选择翻译源、调用现有 `translate` 通道和扣减 quota；桥不联网、不翻译、不管理额度。
3. 对发送翻译：父进程读取 composer → 调用现有翻译 → 显示原文、译文和回翻 → 用户在 Cloud Translate 的独立确认控件中确认 → `pasteDraft` 写入译文并验证 → 重新读取/展示当前 composer → `prepareSend` → 再次显示独立发送确认 → `sendDraft`，传入同一 `confirmationToken`、同一 `expectedTextBase64` 和 `userConfirmed=true`。
4. 任一返回 `uia-*`、`window-not-visible`、`window-not-foreground`、`draft-mismatch`、`confirmation-*` 或 `fallback` 时，父进程必须停止自动写入/发送并显示手动 fallback。`sendDraft` 的 `deliveryConfirmed` 永远为 `false`；即使 UIA 调用了发送按钮，也只能提示“已提交给 Signal，请在 Signal 中核对”，不能宣称服务端送达。
5. 父进程只在当前激活的 Signal 标签可见且前台时允许写入/发送。切换标签、窗口最小化、Signal 退出、HWND 变化或桥进程退出时，立即废弃确认令牌。不要把 `readVisibleMessages` 做成后台持续轮询或消息全量同步。

桥不会捕获“全局回车”来触发翻译。若产品要实现“输入中文回车翻译”，必须由父应用在自己的确认/翻译 UI 中提供明确的动作或快捷键，并在动作发生后调用本桥；不得注册全局键盘钩子。UIA 无法识别 composer 时，产品应退回“选中文本→翻译”与“待发送文字→翻译→用户确认→手工填入 Signal”。

## 测试与实测边界

`native/signal-translation-bridge.test.js` 是独立 Node `node:test` 契约测试，验证固定命令、Base64/64 KiB 安全边界、无全局输入/远程调试/Signal CLI 路径、PID/HWND 绑定要求和 prepare-confirm-send 的 mock 事务。当前 Linux sandbox 没有真实 Windows Signal Desktop、`powershell.exe` 或 UIA provider，因此测试明确不会声称已在真实 Signal Windows 窗口上实测。发布前仍需在受控 Windows 机器上用实际官方 Signal 版本验证 `inspect` 的 pattern 计数，并分别验证 composer 读写、可见消息快照、发送按钮 InvokePattern 和失焦/切换窗口拒绝路径。

## References

[1]: https://support.signal.org/hc/en-us/articles/360007320551-Linked-Devices "Signal Support: Linked Devices"
[2]: https://signal.org/download/windows/ "Signal: Signal for Windows"
[3]: https://github.com/signalapp/Signal-Desktop "Signal Desktop official repository"
[4]: https://github.com/signalapp/Signal-Desktop/issues/2711 "Signal Desktop accessibility issue"
[5]: https://learn.microsoft.com/en-us/dotnet/framework/ui-automation/ui-automation-overview "Microsoft UI Automation Overview"
[6]: https://learn.microsoft.com/en-us/dotnet/framework/ui-automation/ui-automation-textpattern-overview "Microsoft UI Automation TextPattern Overview"
