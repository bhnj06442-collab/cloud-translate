#requires -Version 5.1
<##
.SYNOPSIS
    Consent-gated UI Automation bridge for an already-linked official Signal Desktop window.

.DESCRIPTION
    This bridge never talks to Signal's database, signal-cli, DevTools, remote-debugging
    ports, or global keyboard hooks. Every request names both the Signal.exe PID and the
    exact HWND discovered by the existing native host. Read operations are limited to the
    visible UI Automation tree. Write/send operations require the bound window to be
    visible and foreground, and sendDraft additionally requires a prepareSend token plus
    an explicit userConfirmed flag.

    Use Windows PowerShell (powershell.exe) on Windows. The project cannot exercise the
    real UI Automation provider from this Linux sandbox; the independent Node contract
    test therefore covers protocol/security invariants and a mock transaction.

.PROTOCOL
    One-shot example:
      powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File signal-translation-bridge.ps1 `
        -Command readCurrentComposer -TargetPid 1234 -Hwnd 456789

    Server mode reads one JSON object per stdin line and writes one JSON object per line.
    Commands are fixed: inspect, readCurrentComposer, readVisibleMessages, pasteDraft,
    prepareSend, sendDraft. Text is always UTF-8 base64 in textBase64/expectedTextBase64.

    prepareSend and sendDraft must use the same -Server process. The parent application
    should show its independent confirmation UI between those two requests.
#>
[CmdletBinding()]
param(
    [ValidateSet('inspect', 'readCurrentComposer', 'readVisibleMessages', 'pasteDraft', 'prepareSend', 'sendDraft')]
    [string] $Command = '',
    [ValidateRange(1, 2147483647)]
    [int] $TargetPid = 0,
    [ValidateRange(1, 9223372036854775807)]
    [long] $Hwnd = 0,
    [string] $TextBase64 = '',
    [string] $ExpectedTextBase64 = '',
    [string] $ConfirmToken = '',
    [switch] $UserConfirmed,
    [switch] $Server
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$script:BridgeVersion = '1.0.0'
$script:MaxTextBytes = 64 * 1024
$script:MaxRequestBytes = 128 * 1024
$script:MaxElements = 2500
$script:MaxReturnedMessages = 100
$script:ConfirmationLifetimeSeconds = 45
$script:ConfirmationSessions = @{}
$script:AllowedCommands = @(
    'inspect',
    'readCurrentComposer',
    'readVisibleMessages',
    'pasteDraft',
    'prepareSend',
    'sendDraft'
)
$script:SensitiveLabelPattern = '(?i)(password|passcode|pass-word|pin|qr|qrcode|verification|one[- ]?time|验证码|密码|口令|二维码|安全码|link\s*device|链接\s*设备|恢复短语|recovery\s*phrase)'
$script:ComposerHintPattern = '(?i)(message|compose|composer|type|text|input|chat|reply|内容|消息|输入|回复|写)'
$script:SearchHintPattern = '(?i)(search|find|filter|conversation|contact|联系人|搜索|查找|筛选|会话)'
$script:SendHintPattern = '(?i)(^|[^a-z])(send|发送|传送|enviar|envoyer|senden|送信|보내)([^a-z]|$)|send[-_ ]?(button|message)'

function New-BridgeError {
    param(
        [string] $Code,
        [string] $Message,
        [string] $Fallback = ''
    )
    $result = [ordered]@{
        ok = $false
        bridge = 'signal-translation-bridge'
        version = $script:BridgeVersion
        code = $Code
        error = $Message
    }
    if ($Fallback) { $result.fallback = $Fallback }
    return $result
}

function New-BridgeOk {
    param([hashtable] $Fields)
    $result = [ordered]@{
        ok = $true
        bridge = 'signal-translation-bridge'
        version = $script:BridgeVersion
    }
    if ($Fields) {
        foreach ($key in $Fields.Keys) { $result[$key] = $Fields[$key] }
    }
    return $result
}

function Ensure-UiAutomation {
    try {
        Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
        Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    }
    catch {
        throw [System.InvalidOperationException]::new('Windows UI Automation .NET assemblies are unavailable')
    }
}

if (-not ('SignalBridge.NativeMethods' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace SignalBridge {
    public static class NativeMethods {
        public const uint GA_ROOT = 2;

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    }
}
'@
}

function ConvertTo-IntPtr {
    param([long] $Value)
    if ($Value -le 0) { throw [System.ArgumentException]::new('HWND must be a positive decimal integer') }
    return [System.IntPtr]::new($Value)
}

function Get-WindowRectInfo {
    param([System.IntPtr] $WindowHandle)
    $rect = New-Object SignalBridge.NativeMethods+RECT
    if (-not [SignalBridge.NativeMethods]::GetWindowRect($WindowHandle, [ref] $rect)) { return $null }
    return [ordered]@{
        left = $rect.Left
        top = $rect.Top
        right = $rect.Right
        bottom = $rect.Bottom
        width = [Math]::Max(0, $rect.Right - $rect.Left)
        height = [Math]::Max(0, $rect.Bottom - $rect.Top)
    }
}

function Get-UiString {
    param(
        [object] $Element,
        [string] $Property
    )
    try {
        $value = $Element.Current.$Property
        if ($null -eq $value) { return '' }
        return [string] $value
    }
    catch { return '' }
}

function Get-UiBool {
    param(
        [object] $Element,
        [string] $Property,
        [bool] $Default = $false
    )
    try { return [bool] $Element.Current.$Property }
    catch { return $Default }
}

function Get-UiInt {
    param(
        [object] $Element,
        [string] $Property,
        [int] $Default = 0
    )
    try { return [int] $Element.Current.$Property }
    catch { return $Default }
}

function Get-UiRect {
    param([object] $Element)
    try {
        $rect = $Element.Current.BoundingRectangle
        if ($null -eq $rect) { return $null }
        if ([double]::IsNaN($rect.Left) -or [double]::IsNaN($rect.Top)) { return $null }
        if ($rect.Width -le 0 -or $rect.Height -le 0) { return $null }
        return [ordered]@{
            left = [Math]::Round($rect.Left)
            top = [Math]::Round($rect.Top)
            width = [Math]::Round($rect.Width)
            height = [Math]::Round($rect.Height)
        }
    }
    catch { return $null }
}

function Test-RectVisible {
    param(
        [hashtable] $Rect,
        [hashtable] $WindowRect
    )
    if ($null -eq $Rect -or $null -eq $WindowRect) { return $false }
    $right = $Rect.left + $Rect.width
    $bottom = $Rect.top + $Rect.height
    $windowRight = $WindowRect.left + $WindowRect.width
    $windowBottom = $WindowRect.top + $WindowRect.height
    return ($right -gt $WindowRect.left -and $Rect.left -lt $windowRight -and $bottom -gt $WindowRect.top -and $Rect.top -lt $windowBottom)
}

function Limit-Utf8Text {
    param(
        [AllowNull()][string] $Text,
        [int] $MaxBytes = $script:MaxTextBytes
    )
    if ($null -eq $Text) { return '' }
    $encoding = New-Object System.Text.UTF8Encoding($false, $true)
    try { $bytes = $encoding.GetBytes($Text) }
    catch { return '' }
    if ($bytes.Length -le $MaxBytes) { return $Text }
    $length = 0
    for ($index = 0; $index -lt $Text.Length; $index++) {
        try { $size = $encoding.GetByteCount($Text[$index].ToString()) }
        catch { break }
        if (($length + $size) -gt $MaxBytes) { break }
        $length += $size
    }
    if ($length -le 0) { return '' }
    return $Text.Substring(0, [Math]::Min($length, $Text.Length))
}

function Decode-TextBase64 {
    param(
        [AllowNull()][string] $Value,
        [string] $FieldName
    )
    if ([string]::IsNullOrEmpty($Value)) { return '' }
    if ($Value -notmatch '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$') {
        throw [System.ArgumentException]::new("$FieldName must be standard base64")
    }
    try { $bytes = [Convert]::FromBase64String($Value) }
    catch { throw [System.ArgumentException]::new("$FieldName is invalid base64") }
    if ($bytes.Length -gt $script:MaxTextBytes) {
        throw [System.ArgumentException]::new("$FieldName exceeds 64 KiB")
    }
    try {
        $encoding = New-Object System.Text.UTF8Encoding($false, $true)
        $text = $encoding.GetString($bytes)
    }
    catch { throw [System.ArgumentException]::new("$FieldName must be strict UTF-8") }
    if ($text.IndexOf([char]0) -ge 0 -or $text -match '[\x00-\x08\x0B\x0C\x0E-\x1F]') {
        throw [System.ArgumentException]::new("$FieldName contains disallowed control characters")
    }
    return $text
}

function Encode-TextBase64 {
    param([AllowNull()][string] $Text)
    $safe = Limit-Utf8Text $Text
    $encoding = New-Object System.Text.UTF8Encoding($false, $true)
    return [Convert]::ToBase64String($encoding.GetBytes($safe))
}

function Get-Sha256Hex {
    param([AllowNull()][string] $Text)
    $encoding = New-Object System.Text.UTF8Encoding($false, $true)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash($encoding.GetBytes([string] $Text))
        return ([BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
    }
    finally { $sha.Dispose() }
}

function Get-ElementTypeName {
    param([object] $Element)
    try { return [string] $Element.Current.ControlType.ProgrammaticName }
    catch { return '' }
}

function Get-ElementLabels {
    param([object] $Element)
    return @(
        (Get-UiString $Element 'Name'),
        (Get-UiString $Element 'AutomationId'),
        (Get-UiString $Element 'HelpText'),
        (Get-UiString $Element 'ClassName')
    ) | Where-Object { $_ } | Select-Object -Unique
}

function Test-SensitiveElement {
    param([object] $Element)
    if (Get-UiBool $Element 'IsPassword' $false) { return $true }
    $labels = Get-ElementLabels $Element
    foreach ($label in $labels) {
        if ($label -match $script:SensitiveLabelPattern) { return $true }
    }
    return $false
}

function Get-ElementScore {
    param(
        [object] $Element,
        [string] $Purpose
    )
    if (Test-SensitiveElement $Element) { return -10000 }
    $type = Get-ElementTypeName $Element
    $labels = (Get-ElementLabels $Element) -join ' '
    $score = 0
    if ($Purpose -eq 'composer') {
        if ($type -notmatch '(?i)Edit') { return -10000 }
        if ($labels -match $script:SearchHintPattern) { return -1000 }
        if ($labels -match $script:ComposerHintPattern) { $score += 100 }
        if ($labels -match '(?i)(message|compose|composer|reply|消息|输入|回复)') { $score += 40 }
        if (Get-UiBool $Element 'IsKeyboardFocusable' $false) { $score += 10 }
        if (Get-UiBool $Element 'IsEnabled' $false) { $score += 10 }
        return $score
    }
    if ($Purpose -eq 'send') {
        if ($type -notmatch '(?i)Button') { return -10000 }
        if ($labels -match $script:SensitiveLabelPattern) { return -10000 }
        if ($labels -match $script:SendHintPattern) { $score += 100 }
        if ($labels -match '(?i)send[-_ ]?(button|message)') { $score += 50 }
        if (Get-UiBool $Element 'IsEnabled' $false) { $score += 10 }
        return $score
    }
    return $score
}

function Get-DescendantElements {
    param([object] $Root)
    $items = @()
    try {
        $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        $limit = [Math]::Min([int] $all.Count, $script:MaxElements)
        for ($index = 0; $index -lt $limit; $index++) { $items += $all.Item($index) }
    }
    catch { }
    return $items
}

function Find-BestComposer {
    param(
        [object] $Root,
        [hashtable] $WindowRect
    )
    $candidates = @()
    foreach ($element in @(Get-DescendantElements $Root)) {
        try {
            $score = Get-ElementScore $element 'composer'
            if ($score -lt 0) { continue }
            $rect = Get-UiRect $element
            if (-not (Test-RectVisible $rect $WindowRect)) { continue }
            $candidates += [pscustomobject]@{ Element = $element; Score = $score; Rect = $rect }
        }
        catch { }
    }
    if (-not $candidates.Count) { return $null }
    return $candidates | Sort-Object -Property Score -Descending | Select-Object -First 1
}

function Find-BestSendButton {
    param(
        [object] $Root,
        [hashtable] $WindowRect
    )
    $candidates = @()
    foreach ($element in @(Get-DescendantElements $Root)) {
        try {
            $score = Get-ElementScore $element 'send'
            if ($score -lt 100) { continue }
            $rect = Get-UiRect $element
            if (-not (Test-RectVisible $rect $WindowRect)) { continue }
            if (-not (Get-UiBool $element 'IsEnabled' $false)) { continue }
            $candidates += [pscustomobject]@{ Element = $element; Score = $score; Rect = $rect }
        }
        catch { }
    }
    if (-not $candidates.Count) { return $null }
    return $candidates | Sort-Object -Property Score -Descending | Select-Object -First 1
}

function Read-ElementText {
    param([object] $Element)
    if (Test-SensitiveElement $Element) { return $null }
    $pattern = $null
    try {
        if ($Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref] $pattern)) {
            $value = [string] $pattern.Current.Value
            return Limit-Utf8Text $value
        }
    }
    catch { }
    $pattern = $null
    try {
        if ($Element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref] $pattern)) {
            $value = [string] $pattern.DocumentRange.GetText($script:MaxTextBytes)
            return Limit-Utf8Text $value
        }
    }
    catch { }
    return $null
}

function Read-ComposerText {
    param([object] $Element)
    if ($null -eq $Element -or (Test-SensitiveElement $Element)) { return $null }
    $value = Read-ElementText $Element
    if ($null -eq $value) { return $null }
    return $value.TrimEnd([char]0x0000)
}

function Get-WindowContext {
    param(
        [int] $ProcessId,
        [long] $WindowNumber
    )
    Ensure-UiAutomation
    if ($ProcessId -le 0) { throw [System.ArgumentException]::new('pid must be a positive integer') }
    $windowHandle = ConvertTo-IntPtr $WindowNumber
    if (-not [SignalBridge.NativeMethods]::IsWindow($windowHandle)) {
        throw [System.InvalidOperationException]::new('bound HWND is not a live window')
    }

    [uint32] $windowPid = 0
    [void] [SignalBridge.NativeMethods]::GetWindowThreadProcessId($windowHandle, [ref] $windowPid)
    if ([int] $windowPid -ne $ProcessId) {
        throw [System.InvalidOperationException]::new("HWND belongs to PID $windowPid, not requested Signal PID $ProcessId")
    }

    try { $process = Get-Process -Id $ProcessId -ErrorAction Stop }
    catch { throw [System.InvalidOperationException]::new("Signal PID $ProcessId is not running") }
    if ($process.ProcessName -notmatch '(?i)^signal$') {
        throw [System.InvalidOperationException]::new("refusing non-Signal process '$($process.ProcessName)'")
    }
    $pathVerified = $false
    try {
        if ($process.Path -and ([System.IO.Path]::GetFileName($process.Path) -notmatch '(?i)^Signal\.exe$')) {
            throw [System.InvalidOperationException]::new('bound process path is not Signal.exe')
        }
        $pathVerified = [bool] $process.Path
    }
    catch [System.InvalidOperationException] { throw }
    catch { }

    $element = $null
    try { $element = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandle) }
    catch { throw [System.InvalidOperationException]::new('Signal HWND is not exposed through Windows UI Automation') }
    if ($null -eq $element) { throw [System.InvalidOperationException]::new('Signal HWND has no UI Automation root') }
    if ((Get-UiInt $element 'ProcessId' 0) -ne $ProcessId) {
        throw [System.InvalidOperationException]::new('UI Automation root PID does not match the bound Signal PID')
    }
    $windowRect = Get-WindowRectInfo $windowHandle
    $visible = [SignalBridge.NativeMethods]::IsWindowVisible($windowHandle) -and -not [SignalBridge.NativeMethods]::IsIconic($windowHandle) -and $windowRect -and $windowRect.width -gt 0 -and $windowRect.height -gt 0
    $foregroundWindow = [SignalBridge.NativeMethods]::GetForegroundWindow()
    $rootWindow = [SignalBridge.NativeMethods]::GetAncestor($windowHandle, [SignalBridge.NativeMethods]::GA_ROOT)
    $foreground = ($foregroundWindow -eq $windowHandle -or $foregroundWindow -eq $rootWindow)
    $focusedPid = 0
    try { $focusedPid = Get-UiInt ([System.Windows.Automation.AutomationElement]::FocusedElement()) 'ProcessId' 0 } catch { }
    $focusedSignal = ($focusedPid -eq $ProcessId)

    return [pscustomobject]@{
        Pid = $ProcessId
        Hwnd = $WindowNumber
        Handle = $windowHandle
        Root = $element
        WindowRect = $windowRect
        Visible = [bool] $visible
        Foreground = [bool] $foreground
        FocusedSignal = [bool] $focusedSignal
        PathVerified = [bool] $pathVerified
    }
}

function Require-Visible {
    param([pscustomobject] $Context)
    if (-not $Context.Visible) {
        return New-BridgeError 'window-not-visible' '绑定的 Signal 窗口不可见、最小化或没有有效尺寸。' 'manual-select-text'
    }
    return $null
}

function Test-ContextForegroundNow {
    param([pscustomobject] $Context)
    if (-not [SignalBridge.NativeMethods]::IsWindow($Context.Handle)) { return $false }
    if (-not [SignalBridge.NativeMethods]::IsWindowVisible($Context.Handle)) { return $false }
    if ([SignalBridge.NativeMethods]::IsIconic($Context.Handle)) { return $false }
    $foregroundWindow = [SignalBridge.NativeMethods]::GetForegroundWindow()
    $rootWindow = [SignalBridge.NativeMethods]::GetAncestor($Context.Handle, [SignalBridge.NativeMethods]::GA_ROOT)
    if ($foregroundWindow -ne $Context.Handle -and $foregroundWindow -ne $rootWindow) { return $false }
    try {
        $focused = [System.Windows.Automation.AutomationElement]::FocusedElement()
        return ((Get-UiInt $focused 'ProcessId' 0) -eq $Context.Pid)
    }
    catch { return $false }
}

function Require-Foreground {
    param([pscustomobject] $Context)
    $visibleError = Require-Visible $Context
    if ($null -ne $visibleError) { return $visibleError }
    if (-not (Test-ContextForegroundNow $Context)) {
        return New-BridgeError 'window-not-foreground' '为防止误写或误发，Signal 绑定窗口必须可见且处于前台焦点。' 'activate-signal-window-and-retry'
    }
    return $null
}

function Invoke-Inspect {
    param([pscustomobject] $Context)
    $visibleError = Require-Visible $Context
    if ($null -ne $visibleError) { return $visibleError }
    $elements = @(Get-DescendantElements $Context.Root)
    $editCount = 0
    $textPatternCount = 0
    $valuePatternCount = 0
    foreach ($element in $elements) {
        try {
            if ((Get-ElementTypeName $element) -match '(?i)Edit') { $editCount++ }
            $pattern = $null
            if ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref] $pattern)) { $textPatternCount++ }
            $pattern = $null
            if ($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref] $pattern)) { $valuePatternCount++ }
        }
        catch { }
    }
    return New-BridgeOk ([ordered]@{
        capability = 'windows-uia'
        pid = $Context.Pid
        hwnd = [string] $Context.Hwnd
        signalPathVerified = $Context.PathVerified
        visible = $Context.Visible
        foreground = $Context.Foreground
        focusedSignal = $Context.FocusedSignal
        descendantsScanned = $elements.Count
        editControls = $editCount
        textPatternControls = $textPatternCount
        valuePatternControls = $valuePatternCount
        automaticMonitoring = $false
        remoteDebugging = $false
        globalKeyboardHook = $false
        databaseAccess = $false
        reliability = 'best-effort; Signal Electron accessibility tree is version-dependent and must be checked on the user Windows installation'
        fallback = 'manual-selected-text'
    })
}

function Invoke-ReadCurrentComposer {
    param([pscustomobject] $Context)
    $visibleError = Require-Visible $Context
    if ($null -ne $visibleError) { return $visibleError }
    $candidate = Find-BestComposer $Context.Root $Context.WindowRect
    if ($null -eq $candidate) {
        return New-BridgeError 'uia-composer-unavailable' '当前 Signal UI Automation 树没有可安全识别的消息输入框。' 'manual-selected-text'
    }
    $text = Read-ComposerText $candidate.Element
    if ($null -eq $text) {
        return New-BridgeError 'uia-composer-read-unavailable' '当前消息输入框未暴露可读取的 ValuePattern 或 TextPattern。' 'manual-selected-text'
    }
    return New-BridgeOk ([ordered]@{
        operation = 'readCurrentComposer'
        pid = $Context.Pid
        hwnd = [string] $Context.Hwnd
        textBase64 = Encode-TextBase64 $text
        textLengthBytes = ([System.Text.Encoding]::UTF8.GetByteCount($text))
        control = [ordered]@{ type = 'Edit'; score = $candidate.Score; bounds = $candidate.Rect }
        automaticMonitoring = $false
    })
}

function Invoke-ReadVisibleMessages {
    param([pscustomobject] $Context)
    $visibleError = Require-Visible $Context
    if ($null -ne $visibleError) { return $visibleError }
    $messages = @()
    $seen = @{}
    $totalBytes = 0
    $elements = @(Get-DescendantElements $Context.Root)
    foreach ($element in $elements) {
        if ($messages.Count -ge $script:MaxReturnedMessages) { break }
        try {
            if (Test-SensitiveElement $element) { continue }
            $type = Get-ElementTypeName $element
            if ($type -notmatch '(?i)(Text|Document|ListItem|DataItem|Group)') { continue }
            $rect = Get-UiRect $element
            if (-not (Test-RectVisible $rect $Context.WindowRect)) { continue }
            $textValues = @()
            $pattern = $null
            if ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref] $pattern)) {
                try {
                    foreach ($range in @($pattern.GetVisibleRanges())) {
                        $textValues += [string] $range.GetText($script:MaxTextBytes)
                    }
                }
                catch { }
            }
            if (-not $textValues.Count -and $type -match '(?i)(Text|ListItem|DataItem)') {
                $name = Get-UiString $element 'Name'
                if ($name) { $textValues += $name }
            }
            foreach ($raw in $textValues) {
                $text = (Limit-Utf8Text ([string] $raw)).Trim()
                if (-not $text) { continue }
                $key = $text -replace '\s+', ' '
                if ($seen.ContainsKey($key)) { continue }
                $bytes = [System.Text.Encoding]::UTF8.GetByteCount($text)
                if (($totalBytes + $bytes) -gt $script:MaxTextBytes) { break }
                $seen[$key] = $true
                $messages += [ordered]@{
                    textBase64 = Encode-TextBase64 $text
                    textLengthBytes = $bytes
                    controlType = $type
                    bounds = $rect
                }
                $totalBytes += $bytes
            }
        }
        catch { }
    }
    if (-not $messages.Count) {
        return New-BridgeError 'uia-messages-unavailable' '当前 Signal UI Automation 树没有可安全读取的可见消息文本；未读取聊天库或后台内容。' 'manual-selected-text'
    }
    return New-BridgeOk ([ordered]@{
        operation = 'readVisibleMessages'
        pid = $Context.Pid
        hwnd = [string] $Context.Hwnd
        messages = $messages
        partial = $true
        scope = 'visible-ui-automation-only'
        maxBytes = $script:MaxTextBytes
        automaticMonitoring = $false
        warning = '这是当前可见 UIA 文本的 best-effort 快照，不代表完整聊天记录或可靠消息边界。'
    })
}

function Invoke-PasteDraft {
    param(
        [pscustomobject] $Context,
        [string] $Text
    )
    $foregroundError = Require-Foreground $Context
    if ($null -ne $foregroundError) { return $foregroundError }
    $candidate = Find-BestComposer $Context.Root $Context.WindowRect
    if ($null -eq $candidate) {
        return New-BridgeError 'uia-composer-unavailable' '当前 Signal UI Automation 树没有可安全识别的消息输入框。' 'manual-fill-and-confirm'
    }
    $pattern = $null
    try {
        if (-not $candidate.Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref] $pattern)) {
            return New-BridgeError 'uia-composer-write-unavailable' 'Signal composer 没有暴露 ValuePattern；桥不会使用 SendKeys、SendInput 或全局键盘注入。' 'manual-fill-and-confirm'
        }
        if ([bool] $pattern.Current.IsReadOnly) {
            return New-BridgeError 'uia-composer-readonly' 'Signal composer 被 UI Automation 标记为只读。' 'manual-fill-and-confirm'
        }
        $candidate.Element.SetFocus()
        if (-not (Test-ContextForegroundNow $Context)) {
            return New-BridgeError 'window-not-foreground' 'Signal 在受控写入前失去前台焦点，未写入草稿。' 'activate-signal-window-and-retry'
        }
        $pattern.SetValue($Text)
    }
    catch {
        return New-BridgeError 'uia-composer-write-failed' "Signal composer 受控写入失败：$($_.Exception.Message)" 'manual-fill-and-confirm'
    }
    Start-Sleep -Milliseconds 80
    $after = Read-ComposerText $candidate.Element
    $verified = ($null -ne $after -and $after -ceq $Text)
    if (-not $verified) {
        return New-BridgeError 'uia-composer-write-unverified' 'UI Automation 写入后无法逐字验证 composer 内容，未进入发送流程。' 'manual-fill-and-confirm'
    }
    return New-BridgeOk ([ordered]@{
        operation = 'pasteDraft'
        pid = $Context.Pid
        hwnd = [string] $Context.Hwnd
        textLengthBytes = [System.Text.Encoding]::UTF8.GetByteCount($Text)
        verified = $true
        sent = $false
        automaticMonitoring = $false
    })
}

function New-ConfirmationToken {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) }
    finally { $rng.Dispose() }
    return [Convert]::ToBase64String($bytes)
}

function Get-ConfirmationKey {
    param([int] $ProcessId, [long] $WindowNumber)
    return "$ProcessId/$WindowNumber"
}

function Invoke-PrepareSend {
    param(
        [pscustomobject] $Context,
        [string] $ExpectedText
    )
    $foregroundError = Require-Foreground $Context
    if ($null -ne $foregroundError) { return $foregroundError }
    $candidate = Find-BestComposer $Context.Root $Context.WindowRect
    if ($null -eq $candidate) {
        return New-BridgeError 'uia-composer-unavailable' '发送确认前找不到安全的 Signal composer。' 'manual-fill-and-confirm'
    }
    $current = Read-ComposerText $candidate.Element
    if ($null -eq $current) {
        return New-BridgeError 'uia-composer-read-unavailable' '发送确认前无法读取 Signal composer。' 'manual-fill-and-confirm'
    }
    $expectedHash = Get-Sha256Hex $ExpectedText
    if ($current -cne $ExpectedText) {
        return New-BridgeError 'draft-mismatch' 'Signal composer 内容已变化；为防止误发，必须重新翻译并确认。' 'read-current-composer-again'
    }
    $token = New-ConfirmationToken
    $key = Get-ConfirmationKey $Context.Pid $Context.Hwnd
    $script:ConfirmationSessions[$key] = [ordered]@{
        token = $token
        expectedHash = $expectedHash
        expires = (Get-Date).AddSeconds($script:ConfirmationLifetimeSeconds)
    }
    return New-BridgeOk ([ordered]@{
        operation = 'prepareSend'
        pid = $Context.Pid
        hwnd = [string] $Context.Hwnd
        confirmationToken = $token
        confirmationExpiresInMs = $script:ConfirmationLifetimeSeconds * 1000
        expectedDraftHash = $expectedHash
        userConfirmationRequired = $true
        invoked = $false
        automaticMonitoring = $false
    })
}

function Invoke-SendDraft {
    param(
        [pscustomobject] $Context,
        [string] $ExpectedText,
        [string] $Token,
        [bool] $Confirmed
    )
    if (-not $Confirmed) {
        return New-BridgeError 'user-confirmation-required' '发送必须由父应用独立确认后以 userConfirmed=true 调用；桥不会代替用户确认。' 'show-independent-confirmation'
    }
    if ([string]::IsNullOrEmpty($Token)) {
        return New-BridgeError 'confirmation-token-required' '发送必须使用同一桥进程 prepareSend 返回的一次性确认令牌。' 'prepare-send-first'
    }
    $foregroundError = Require-Foreground $Context
    if ($null -ne $foregroundError) { return $foregroundError }
    $key = Get-ConfirmationKey $Context.Pid $Context.Hwnd
    if (-not $script:ConfirmationSessions.ContainsKey($key)) {
        return New-BridgeError 'confirmation-session-missing' '发送确认会话不存在或已使用。' 'prepare-send-first'
    }
    $session = $script:ConfirmationSessions[$key]
    if ((Get-Date) -gt $session.expires) {
        $script:ConfirmationSessions.Remove($key)
        return New-BridgeError 'confirmation-expired' '发送确认已过期，请重新读取并翻译当前 composer。' 'prepare-send-first'
    }
    $expectedHash = Get-Sha256Hex $ExpectedText
    if ($Token -cne [string] $session.token -or $expectedHash -cne [string] $session.expectedHash) {
        return New-BridgeError 'confirmation-mismatch' '确认令牌或草稿摘要不匹配，未执行发送。' 'prepare-send-first'
    }
    $candidate = Find-BestComposer $Context.Root $Context.WindowRect
    if ($null -eq $candidate) {
        return New-BridgeError 'uia-composer-unavailable' '发送前找不到安全的 Signal composer。' 'manual-fill-and-confirm'
    }
    $current = Read-ComposerText $candidate.Element
    if ($null -eq $current -or $current -cne $ExpectedText) {
        $script:ConfirmationSessions.Remove($key)
        return New-BridgeError 'draft-mismatch' '发送前 composer 内容已变化，确认已作废。' 'read-current-composer-again'
    }
    $button = Find-BestSendButton $Context.Root $Context.WindowRect
    if ($null -eq $button) {
        return New-BridgeError 'uia-send-unavailable' 'Signal 当前 UI Automation 树没有安全可识别的发送按钮；桥不会模拟回车或键盘输入。' 'manual-press-send'
    }
    try {
        $pattern = $null
        if (-not $button.Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref] $pattern)) {
            return New-BridgeError 'uia-send-invoke-unavailable' '发送按钮未暴露 InvokePattern，未执行发送。' 'manual-press-send'
        }
        $button.Element.SetFocus()
        if (-not (Test-ContextForegroundNow $Context)) {
            return New-BridgeError 'window-not-foreground' 'Signal 在受控发送前失去前台焦点，未执行发送。' 'activate-signal-window-and-retry'
        }
        $pattern.Invoke()
    }
    catch {
        return New-BridgeError 'uia-send-failed' "Signal 受控发送调用失败：$($_.Exception.Message)" 'manual-press-send'
    }
    $script:ConfirmationSessions.Remove($key)
    Start-Sleep -Milliseconds 120
    $after = Read-ComposerText $candidate.Element
    $cleared = ($null -ne $after -and $after.Length -eq 0)
    return New-BridgeOk ([ordered]@{
        operation = 'sendDraft'
        pid = $Context.Pid
        hwnd = [string] $Context.Hwnd
        invoked = $true
        verifiedComposerCleared = $cleared
        deliveryConfirmed = $false
        warning = if ($cleared) { '已通过 Signal UIA 发送控件提交；桥不宣称服务端送达。' } else { '已调用 Signal UIA 发送控件，但 composer 未能验证清空；请在 Signal 中人工核对。' }
        automaticMonitoring = $false
    })
}

function Invoke-BridgeRequest {
    param(
        [object] $Request,
        [switch] $IsServerRequest
    )
    try {
        $command = [string] $Request.command
        if ($script:AllowedCommands -notcontains $command) {
            return New-BridgeError 'command-not-allowed' '命令不在固定白名单中。'
        }
        $processId = [int] $Request.pid
        $windowNumber = [long] $Request.hwnd
        if ($processId -le 0 -or $windowNumber -le 0) {
            return New-BridgeError 'binding-required' '每个请求都必须同时提供 Signal 进程 pid 和窗口 hwnd。'
        }
        if ($command -eq 'sendDraft' -and -not $IsServerRequest) {
            return New-BridgeError 'server-required-for-send' 'sendDraft 必须在同一 -Server 桥进程中完成 prepareSend → 独立确认 → sendDraft。'
        }
        $context = Get-WindowContext $processId $windowNumber
        switch ($command) {
            'inspect' { return Invoke-Inspect $context }
            'readCurrentComposer' { return Invoke-ReadCurrentComposer $context }
            'readVisibleMessages' { return Invoke-ReadVisibleMessages $context }
            'pasteDraft' {
                $text = Decode-TextBase64 ([string] $Request.textBase64) 'textBase64'
                return Invoke-PasteDraft $context $text
            }
            'prepareSend' {
                $expected = Decode-TextBase64 ([string] $Request.expectedTextBase64) 'expectedTextBase64'
                return Invoke-PrepareSend $context $expected
            }
            'sendDraft' {
                $expected = Decode-TextBase64 ([string] $Request.expectedTextBase64) 'expectedTextBase64'
                $confirmed = [bool] $Request.userConfirmed
                return Invoke-SendDraft $context $expected ([string] $Request.confirmationToken) $confirmed
            }
        }
    }
    catch [System.ArgumentException] {
        return New-BridgeError 'invalid-request' $_.Exception.Message
    }
    catch {
        return New-BridgeError 'bridge-failed' $_.Exception.Message 'manual-selected-text'
    }
}

function Write-BridgeJson {
    param([object] $Value)
    try {
        $json = $Value | ConvertTo-Json -Compress -Depth 8
        if ([System.Text.Encoding]::UTF8.GetByteCount($json) -gt $script:MaxRequestBytes) {
            $json = (New-BridgeError 'response-too-large' '桥响应超过协议上限；请缩小读取范围。' | ConvertTo-Json -Compress -Depth 6)
        }
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    }
    catch {
        [Console]::Out.WriteLine('{"ok":false,"bridge":"signal-translation-bridge","code":"serialization-failed","error":"bridge response serialization failed"}')
        [Console]::Out.Flush()
    }
}

if ($Server) {
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if ([System.Text.Encoding]::UTF8.GetByteCount($line) -gt $script:MaxRequestBytes) {
            Write-BridgeJson (New-BridgeError 'request-too-large' '单条 JSON 请求超过 128 KiB。')
            continue
        }
        try { $request = $line | ConvertFrom-Json }
        catch {
            Write-BridgeJson (New-BridgeError 'invalid-json' '每行必须是一个 JSON 请求对象。')
            continue
        }
        Write-BridgeJson (Invoke-BridgeRequest $request -IsServerRequest)
    }
    exit 0
}

if ([string]::IsNullOrEmpty($Command)) {
    Write-BridgeJson (New-BridgeError 'command-required' '请提供固定命令，或使用 -Server 读取 JSON 行协议。')
    exit 2
}
$request = [pscustomobject]@{
    command = $Command
    pid = $TargetPid
    hwnd = $Hwnd
    textBase64 = $TextBase64
    expectedTextBase64 = $ExpectedTextBase64
    confirmationToken = $ConfirmToken
    userConfirmed = [bool] $UserConfirmed
}
Write-BridgeJson (Invoke-BridgeRequest $request)
