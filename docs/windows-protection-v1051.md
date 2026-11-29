# Windows 安全中心模块（v1.0.51）

`windows-protection.js` 是一个不依赖 Electron 的独立 CommonJS 模块。它把 Windows Defender 的状态读取、扫描启动和活动威胁处理封装成父任务可以安全接入的接口；本次工作没有改动现有 `main.js`、`preload.js` 或 `src/` 文件。

现有 `main.js` 的旧安全逻辑主要扫描云端翻译自己的 `userData`、记录核心文件 SHA-256，并把自身目录中的可疑扩展名文件列为人工复核项。它不能代表整台电脑的杀毒防护，也不等价于 Windows Defender 的威胁状态。新的模块只负责调用 Microsoft Defender 官方 PowerShell cmdlet，不把应用自己的文件扫描结果冒充系统级杀毒结果。

## 父任务可接入的接口

```js
const { createWindowsProtection } = require('./windows-protection.js');

const windowsProtection = createWindowsProtection({
  // 生产环境不需要传 platform、spawnImpl；这里只展示可选的受控 UAC 适配点。
  // elevatedRunner(spec) 只能执行 spec 中被冻结的固定 powershell.exe 参数。
});

const status = await windowsProtection.status();
const quick = await windowsProtection.startQuickScan();
const full = await windowsProtection.startFullScan();
const operation = windowsProtection.getOperation(quick.operationId);
```

公开方法如下：

- `status()`：Windows 之外返回 `supported: false`。Windows 上返回 `defender`、`firewall`、`activeThreats`、与活动威胁关联的 `threatDetections` 以及 `protection`。`protection.state` 可以是 `protected`、`degraded`、`disabled`、`passive` 或 `unknown`。如果 Defender 报告停用或被动模式，结果只会说“其他杀毒软件可能正在接管”，不会声称已经识别出具体产品。
- `startQuickScan()` / `startFullScan()`：只允许快速或完整扫描。脚本使用 `Start-MpScan -ScanType ... -AsJob`，调用有时间上限并返回 `operationId`，不等待完整扫描结束。父任务按每 60 秒读取一次 `status()`，用 Defender 的扫描时间和活动威胁状态展示进度或结果。没有 `ScanPath` 接口，也不会扫描由渲染器传入的任意路径。
- `remediate({ confirmed, confirmationToken, confirmedThreatIds })`：必须传入父窗口经过详细确认后获得的完整活动威胁 ID 集合。模块会先重新读取 Defender 状态；如果威胁集合变化、状态不可读或确认过期，就拒绝调用处理命令。确认有效时只调用固定的 `Remove-MpThreat`。
- `getOperation(operationId)`：返回固定上限内的操作状态、时间、PID 和结果，便于父任务在 UI 中追踪失败、权限和超时。

`Remove-MpThreat` 的官方语义是处理计算机上 Windows Defender 识别到的全部活动威胁，而不是按任意文件路径删除。父 UI 必须明确告诉客户这一点：一次确认涵盖当前快照中的全部活动 Defender 威胁，处理执行时不传入用户文件名或路径。模块不会调用 `Remove-Item`、文件删除 API、隔离目录移动，也不会替用户决定误报恢复。

## 推荐 IPC 与 UI 流程

父任务集成时，所有相关 IPC handler 都应先复用主进程已有的主窗口可信来源判断，例如确认 `event.sender === mainWindow.webContents`，而不是信任任意 WebView 或渲染器提交的威胁对象。`windows-protection.js` 不注册 IPC，因此来源校验和窗口生命周期必须由父任务完成。

建议按以下流程接入：

1. 主窗口可信请求 `status()`。若不支持 Windows，UI 直接显示“当前平台不支持 Windows Defender 集成”。若 PowerShell、Defender 或权限失败，UI 显示模块返回的错误码和 `requiresElevation`，不显示“已保护”。
2. 若 `activeThreats` 非空，父 UI 展示每条威胁的名称、严重级别、ThreatID、检测证据和资源信息，同时展示 Defender 当前状态、实时防护、签名更新时间以及防火墙配置。不要只显示“发现病毒”而隐藏证据。
3. UI 让客户明确确认“请 Microsoft Defender 处理当前列出的全部活动威胁；处理可能需要管理员权限或重启”。只有用户点击确认后，父任务才把 `confirmed: true`、原始 `remediation.confirmationToken` 和完整 `remediation.confirmedThreatIds` 传入 `remediate()`。不要让 renderer 自己伪造这些字段，也不要把任意路径作为参数转给模块。
4. 如果 `remediate()` 返回 `THREAT_SET_CHANGED`、`STALE_CONFIRMATION` 或 `STATUS_UNAVAILABLE`，回到第 1 步重新展示状态。成功只表示已向官方 Defender 引擎提交 `Remove-MpThreat`；如果 Defender 提示需要重启，UI 应如实告知客户，由客户决定是否重启。
5. 快速扫描或完整扫描按钮调用对应的 `start...Scan()`，立即显示“已启动请求，扫描仍在后台进行”，然后由父任务每 60 秒调用 `status()`。完整扫描不能在 IPC handler 中无限等待，也不能因为一次 PowerShell 超时就宣称“没有病毒”。

状态监控的 60 秒定时器由父任务持有。模块没有后台定时器，避免多个窗口或重复实例自行轮询。模块的命令超时、输出上限和 `operationId` 仍会保护每次调用。

## 执行安全边界

- 可执行文件固定为 `powershell.exe`。调用使用 Node `spawn`、`shell: false`、隐藏窗口和固定的 `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command` 参数；没有 `exec`、用户 shell、任意 PowerShell 文本或用户路径拼接。
- `status`、快速扫描、完整扫描和处理脚本在源码中是固定常量。脚本统一设置 UTF-8 输出并通过 `ConvertTo-Json` 返回 JSON。脚本键由模块内部白名单选择，外部只能选择 `status`、`quickScan`、`fullScan` 或 `remediate`。
- stdout 和 stderr 合计受字节上限保护；命令有超时；超时、输出过大、非零退出码、无效 JSON、spawn 失败和权限拒绝都有结构化错误码。错误结果保留有限诊断文本，不把无限输出交给 UI。
- 默认不自动提权。权限失败会返回 `PERMISSION_DENIED`、`requiresElevation: true`，由 UI 告知客户。若产品已有受控 UAC 组件，可通过 `elevatedRunner` 注入适配器；适配器只收到被冻结的可执行文件、固定参数、脚本键、操作 ID 和超时，不能收到 renderer 文本或路径。适配器应返回同样的 `{ ok, ... }` 结果，并负责把 UAC 结果关联到 `operationId`。模块不会静默弹 UAC，不会关闭 Defender，不会修改 Defender 设置，不会卸载其他杀毒软件。
- `Get-MpThreat` 结果只有显式 `IsActive: true` 才进入 `activeThreats`；历史或缺少活动标志的记录不会进入处理确认集。`Get-MpThreatDetection` 只作为与活动 ThreatID 对齐的证据，不会把历史检测直接显示成当前活动威胁。

## 能力边界

这不是云端翻译自有的杀毒引擎。它通过 Windows Defender 官方引擎读取状态、启动扫描并请求处理，因此不能承诺 100% 发现或阻止未知病毒。签名、策略、篡改保护、设备管理策略或其他安全软件都可能影响结果。Defender 处于被动或停用模式时，模块会如实报告状态；“其他杀毒软件可能正在接管”不是对第三方产品的识别或安全保证。

`Get-MpComputerStatus`、`Get-MpThreatDetection`、`Get-MpThreat`、`Start-MpScan` 和 `Remove-MpThreat` 都可能需要管理员权限或受到组织策略覆盖。完成修复有时需要重启；模块不会自动重启。扫描超时只代表本次 PowerShell 调用没有在限定时间内返回，不能据此判断扫描失败或电脑安全。

## 本地测试

```bash
node --check /home/ubuntu/helloworld/windows-protection.js
node /tmp/test-v1051-security.js
```

`/tmp/test-v1051-security.js` 使用 mock PowerShell 子进程，不会在当前 Linux 沙箱上调用真实 Defender。测试覆盖非 Windows、固定脚本和 `shell:false`、UTF-8 JSON、活动威胁过滤、快速/完整扫描、进程错误、权限失败、超时、输出上限、确认令牌、威胁集合变化以及受控 UAC 适配器。

## 官方微软来源

[1]: https://learn.microsoft.com/en-us/powershell/module/defender/get-mpcomputerstatus?view=windowsserver2025-ps "Get-MpComputerStatus"
[2]: https://learn.microsoft.com/en-us/powershell/module/defender/get-mpthreatdetection?view=windowsserver2025-ps "Get-MpThreatDetection"
[3]: https://learn.microsoft.com/en-us/powershell/module/defender/get-mpthreat?view=windowsserver2025-ps "Get-MpThreat"
[4]: https://learn.microsoft.com/en-us/powershell/module/defender/start-mpscan?view=windowsserver2025-ps "Start-MpScan"
[5]: https://learn.microsoft.com/en-us/powershell/module/defender/remove-mpthreat?view=windowsserver2025-ps "Remove-MpThreat"
[6]: https://learn.microsoft.com/en-us/defender-endpoint/use-powershell-cmdlets-microsoft-defender-antivirus "Use PowerShell cmdlets to configure and run Microsoft Defender Antivirus"
[7]: https://learn.microsoft.com/en-us/defender-endpoint/configure-remediation-microsoft-defender-antivirus "Configure remediation for Microsoft Defender Antivirus detections"

微软文档说明 `Get-MpComputerStatus` 用于获取反恶意软件状态；`Get-MpThreatDetection` 返回 Defender 检测到的活动及历史威胁；`Get-MpThreat` 返回威胁历史及其状态；`Start-MpScan` 支持 `FullScan`、`QuickScan` 和 `CustomScan`；`Remove-MpThreat` 处理当前活动威胁。[1] [2] [3] [4] [5] 微软还明确说明 PowerShell cmdlet 只修改本地端点设置，可能需要以管理员身份运行；修复动作可能包括移除、隔离或允许，某些修复需要重启。[6] [7]

## 主进程受控 UAC 执行器（v1.0.51 集成）
- `main.js` 的 `defenderElevatedRunner` 只接受 `scriptKey === 'remediate'`，并逐项核对 `spec.args` 与模块导出的 `POWERSHELL_BASE_ARGS + SCRIPTS.remediate` 完全一致，否则拒绝执行。
- 执行方式：在临时目录写入只含源码常量的包装脚本，由普通权限的 PowerShell 调用 `Start-Process -Verb RunAs -Wait` 请求 Windows“用户账户控制”授权；脚本路径通过环境变量传递，不拼接命令文本。结果写入同目录 `result.json` 后读取，临时目录随即删除。
- 用户点“否”（Win32 错误 1223）时返回 `ELEVATION_CANCELLED`，界面如实提示“威胁尚未处理”。
- `defender:remediate` 先以普通权限处理；只有返回 `PERMISSION_DENIED`/`requiresElevation` 时才对同一批已确认威胁发起 UAC 重试。
- 同一批活动威胁在有效期内沿用同一个确认令牌，后台 60 秒刷新或处理前复核不会让用户正在确认的令牌失效；威胁集合变化或过期时生成新令牌并要求重新确认。
- 快速/完整扫描改为由独立隐藏进程执行（优先 `MpCmdRun.exe -Scan -ScanType 1|2`，缺失时退回 `Start-MpScan`），调用进程退出不会取消扫描。
