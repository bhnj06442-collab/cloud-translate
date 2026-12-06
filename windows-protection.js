'use strict';

/**
 * Windows Defender integration for Cloud Translate v1.0.51.
 *
 * This module intentionally does not import Electron and does not register IPC.
 * The parent process must validate the IPC sender and obtain an explicit, detailed
 * user confirmation before calling remediate().
 */

const crypto = require('crypto');
const { spawn: defaultSpawn } = require('child_process');

const POWERSHELL_EXE = 'powershell.exe';
const POWERSHELL_BASE_ARGS = Object.freeze([
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-Command'
]);

// These scripts are deliberately static. No user value, file path, ThreatID, or
// UI text is interpolated into PowerShell. The only variable part is selected by
// an internal script key after strict validation.
const UTF8_PREFIX = [
  '$ErrorActionPreference = \'Stop\'',
  '$ProgressPreference = \'SilentlyContinue\'',
  '$utf8 = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false',
  '$OutputEncoding = $utf8',
  '[Console]::OutputEncoding = $utf8',
  '[Console]::InputEncoding = $utf8'
].join('; ');

const STATUS_SCRIPT = `${UTF8_PREFIX}; ` + [
  '$d = Get-MpComputerStatus | Select-Object AMProductVersion,AMRunningMode,AMServiceEnabled,AntivirusEnabled,AntispywareEnabled,BehaviorMonitorEnabled,IoavProtectionEnabled,OnAccessProtectionEnabled,RealTimeProtectionEnabled,AntivirusSignatureLastUpdated,AntivirusSignatureVersion,QuickScanStartTime,QuickScanEndTime,FullScanStartTime,FullScanEndTime',
  '$f = @(Get-NetFirewallProfile | Select-Object Name,Enabled,DefaultInboundAction,DefaultOutboundAction)',
  // Get-MpThreat is retained as the active-threat evidence source. The explicit
  // IsActive filter prevents history-only records from becoming remediation UI.
  '$t = @(Get-MpThreat | Where-Object { $_.IsActive -eq $true } | Select-Object ThreatID,ThreatName,SeverityID,CategoryID,IsActive,DidThreatExecute,Resources,RollupStatus)',
  '$h = @(Get-MpThreatDetection | Select-Object ActionSuccess,CurrentThreatExecutionStatusID,DetectionID,DetectionTime,InitialDetectionTime,LastThreatStatusChangeTime,Path,ProcessName,Resources,ThreatID,ThreatStatusErrorCode,ThreatStatusID,User)',
  '[pscustomobject]@{ defender = $d; firewall = $f; activeThreats = $t; threatDetections = $h; checkedAt = (Get-Date).ToUniversalTime().ToString(\'o\') } | ConvertTo-Json -Depth 8 -Compress'
].join('; ');

// 扫描交给独立的隐藏进程执行：本次 PowerShell 调用很快退出，扫描不会因为调用进程结束而被取消。
// 优先使用 Microsoft Defender 自带的 MpCmdRun.exe（普通用户权限即可发起扫描，资源管理器右键扫描也使用它），
// 找不到时再退回官方 Start-MpScan。参数全部为源码常量，不接收任何外部路径。
function scanScript(scanTypeName, mpCmdRunType) {
  return `${UTF8_PREFIX}; ` + [
    '$mp = Join-Path $env:ProgramFiles \'Windows Defender\\MpCmdRun.exe\'',
    `if (Test-Path -LiteralPath $mp) { $engine = 'MpCmdRun'; $p = Start-Process -FilePath $mp -ArgumentList @('-Scan', '-ScanType', '${mpCmdRunType}') -WindowStyle Hidden -PassThru } else { $engine = 'Start-MpScan'; $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Start-MpScan -ScanType ${scanTypeName}') -WindowStyle Hidden -PassThru }`,
    `[pscustomobject]@{ accepted = $true; scanType = '${scanTypeName}'; engine = $engine; jobId = [string]$p.Id; startedAt = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Depth 4 -Compress`
  ].join('; ');
}

const QUICK_SCAN_SCRIPT = scanScript('QuickScan', '1');

const FULL_SCAN_SCRIPT = scanScript('FullScan', '2');

const REMEDIATE_SCRIPT = `${UTF8_PREFIX}; ` + [
  // Remove-MpThreat has no file/path argument and acts only on active Defender
  // threats. It is never called with input supplied by the renderer.
  'Remove-MpThreat',
  '[pscustomobject]@{ accepted = $true; action = \'Remove-MpThreat\'; completedAt = (Get-Date).ToUniversalTime().ToString(\'o\') } | ConvertTo-Json -Depth 4 -Compress'
].join('; ');

// 只恢复 Microsoft Defender 自身的保护开关，不修改排除项、策略或任意文件。
// 父进程会在普通权限失败时通过受控 UAC 流程再次执行。
const ENABLE_SCRIPT = `${UTF8_PREFIX}; ` + [
  '$errors = @(); $steps = @()',
  // 0x800106ba 常见于 WinDefend 服务已停止；用户已明确确认启用后，先尝试恢复服务。
  // 如果服务被组策略或第三方安全软件锁定，记录失败并继续读取其他可执行步骤。
  'try { $svc = Get-Service -Name WinDefend -ErrorAction Stop; if ($svc.Status -ne \'Running\') { Start-Service -Name WinDefend -ErrorAction Stop; $svc.WaitForStatus(\'Running\', \'00:00:15\') }; $steps += \'WinDefend\' } catch { $errors += (\'WinDefend：\' + [string]$_.Exception.Message) }',
  'try { $svc = Get-Service -Name WdNisSvc -ErrorAction Stop; if ($svc.Status -ne \'Running\') { Start-Service -Name WdNisSvc -ErrorAction Stop; $svc.WaitForStatus(\'Running\', \'00:00:15\') }; $steps += \'WdNisSvc\' } catch { $errors += (\'WdNisSvc：\' + [string]$_.Exception.Message) }',
  'try { Set-MpPreference -DisableRealtimeMonitoring $false -DisableBehaviorMonitoring $false -DisableIOAVProtection $false -DisableScriptScanning $false -DisableArchiveScanning $false -DisableIntrusionPreventionSystem $false -DisableBlockAtFirstSeen $false -DisableEmailScanning $false -DisableRemovableDriveScanning $false -DisableScanningMappedNetworkDrivesForFullScan $false -DisableScanningNetworkFiles $false -PUAProtection Enabled -MAPSReporting Advanced -SubmitSamplesConsent SendSafeSamples -ErrorAction Stop; $steps += \'DefenderPreferences\' } catch { $errors += (\'DefenderPreferences：\' + [string]$_.Exception.Message) }',
  'try { Set-MpPreference -EnableNetworkProtection Enabled -ErrorAction Stop; $steps += \'NetworkProtection\' } catch { $errors += (\'NetworkProtection：\' + [string]$_.Exception.Message) }',
  'try { Set-NetFirewallProfile -Profile Domain,Private,Public -Enabled True -ErrorAction Stop; $steps += \'Firewall\' } catch { $errors += (\'Firewall：\' + [string]$_.Exception.Message) }',
  '[pscustomobject]@{ accepted = ($errors.Count -eq 0); action = \'Enable-MpProtection\'; steps = $steps; errors = $errors; errorCode = if ($errors.Count) { \'ENABLE_PARTIAL\' } else { $null }; error = if ($errors.Count) { $errors -join \' | \' } else { $null }; completedAt = (Get-Date).ToUniversalTime().ToString(\'o\') } | ConvertTo-Json -Depth 6 -Compress'
].join('; ');

const SCRIPTS = Object.freeze({
  status: STATUS_SCRIPT,
  quickScan: QUICK_SCAN_SCRIPT,
  fullScan: FULL_SCAN_SCRIPT,
  remediate: REMEDIATE_SCRIPT,
  enableProtection: ENABLE_SCRIPT
});

const DEFAULTS = Object.freeze({
  commandTimeoutMs: 12_000,
  scanTimeoutMs: 12_000,
  // Remove-MpThreat 可能需要较长时间；经 UAC 授权时还要等待用户点击“是”。
  remediateTimeoutMs: 120_000,
  elevatedTimeoutMs: 180_000,
  outputLimitBytes: 256 * 1024,
  confirmationTtlMs: 5 * 60 * 1000,
  maxThreats: 100,
  maxDetections: 300
});

const ERROR_MESSAGES = Object.freeze({
  unsupported: 'Windows Defender 集成仅支持 Windows。',
  confirmationRequired: '必须由父窗口展示详细威胁信息并取得明确确认后才能处理。',
  staleConfirmation: '威胁列表已变化或确认已过期，请重新读取状态并再次确认。',
  noActiveThreats: '当前没有可由 Microsoft Defender 处理的已确认活动威胁。',
  elevationUnavailable: '此操作需要管理员权限。请告知用户并通过受控的 UAC 流程重新发起；不会静默提权。',
  defenderUnavailable: 'Microsoft Defender 防病毒引擎当前不可用，可能已被停止、禁用或由其他安全软件接管。请先在 Windows 安全中心确认 Defender 服务和“病毒和威胁防护”状态。'
});

function defenderFailure(stderr) {
  const value = String(stderr || '');
  if (/0x800106ba|WinDefend|防病毒服务|antivirus service|service cannot be started|服务未启动|被禁用|disabled by policy/i.test(value)) {
    return { errorCode: 'DEFENDER_UNAVAILABLE', message: ERROR_MESSAGES.defenderUnavailable };
  }
  return null;
}

function nowIso(clock) {
  return new Date(clock()).toISOString();
}

function boundedText(value, limit = 4 * 1024) {
  return String(value == null ? '' : value).slice(0, limit);
}

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function asBoolean(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    if (value.toLowerCase() === 'true') return true;
    if (value.toLowerCase() === 'false') return false;
  }
  return null;
}

function normalizedKey(value) {
  return String(value || '').trim().toLowerCase();
}

function getField(object, ...names) {
  if (!object || typeof object !== 'object') return undefined;
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(object, name)) return object[name];
  }
  return undefined;
}

function threatIsActive(threat) {
  // A missing marker is intentionally treated as inactive. The PowerShell
  // script always selects IsActive, so this fail-closed rule also protects
  // callers that supply mocked or malformed records.
  return asBoolean(getField(threat, 'IsActive', 'isActive', 'Active', 'active')) === true;
}

function safeResources(value) {
  return asArray(value).slice(0, 50).map((item) => {
    if (item && typeof item === 'object') {
      const result = {};
      for (const key of ['Path', 'path', 'SHA256', 'Sha256', 'File', 'file', 'Resource', 'resource']) {
        if (Object.prototype.hasOwnProperty.call(item, key)) result[key] = boundedText(item[key], 2048);
      }
      return result;
    }
    return boundedText(item, 2048);
  });
}

function normalizeThreat(threat) {
  const result = {};
  for (const [output, names] of Object.entries({
    threatId: ['ThreatID', 'ThreatId', 'threatId'],
    threatName: ['ThreatName', 'threatName'],
    severityId: ['SeverityID', 'SeverityId', 'severityId'],
    categoryId: ['CategoryID', 'CategoryId', 'categoryId'],
    isActive: ['IsActive', 'isActive', 'Active', 'active'],
    didThreatExecute: ['DidThreatExecute', 'didThreatExecute'],
    rollupStatus: ['RollupStatus', 'rollupStatus']
  })) {
    const value = getField(threat, ...names);
    if (value !== undefined && value !== null) result[output] = typeof value === 'string' ? boundedText(value) : value;
  }
  if (Object.prototype.hasOwnProperty.call(threat || {}, 'Resources') || Object.prototype.hasOwnProperty.call(threat || {}, 'resources')) {
    result.resources = safeResources(getField(threat, 'Resources', 'resources'));
  }
  return result;
}

function threatIdentity(threat) {
  const id = getField(threat, 'ThreatID', 'ThreatId', 'threatId');
  if (id !== undefined && id !== null && String(id).trim()) return `id:${String(id)}`;
  const name = boundedText(getField(threat, 'ThreatName', 'threatName'), 512);
  const resources = JSON.stringify(safeResources(getField(threat, 'Resources', 'resources')));
  return `evidence:${name}:${resources}`;
}

function sortIdentities(threats) {
  return threats.map(threatIdentity).sort();
}

function sameIdentities(left, right) {
  const a = Array.isArray(left) ? [...left].map(String).sort() : [];
  const b = Array.isArray(right) ? [...right].map(String).sort() : [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function normalizeDefender(raw) {
  const defender = raw && typeof raw === 'object' ? raw : {};
  const result = {};
  const fields = [
    'AMProductVersion', 'AMRunningMode', 'AMServiceEnabled', 'AntivirusEnabled',
    'AntispywareEnabled', 'BehaviorMonitorEnabled', 'IoavProtectionEnabled',
    'OnAccessProtectionEnabled', 'RealTimeProtectionEnabled',
    'AntivirusSignatureLastUpdated', 'AntivirusSignatureVersion',
    'QuickScanStartTime', 'QuickScanEndTime', 'FullScanStartTime', 'FullScanEndTime'
  ];
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(defender, field)) {
      const value = defender[field];
      result[field] = typeof value === 'string' ? boundedText(value, 512) : value;
    }
  }
  return result;
}

function normalizeFirewall(raw) {
  return asArray(raw).slice(0, 10).map((profile) => {
    const result = {};
    if (!profile || typeof profile !== 'object') return result;
    for (const field of ['Name', 'Enabled', 'DefaultInboundAction', 'DefaultOutboundAction']) {
      if (Object.prototype.hasOwnProperty.call(profile, field)) {
        result[field] = typeof profile[field] === 'string' ? boundedText(profile[field], 128) : profile[field];
      }
    }
    return result;
  });
}

function deriveProtection(defender, firewall) {
  const serviceEnabled = asBoolean(defender.AMServiceEnabled);
  const antivirusEnabled = asBoolean(defender.AntivirusEnabled);
  const realtimeEnabled = asBoolean(defender.RealTimeProtectionEnabled);
  const mode = normalizedKey(defender.AMRunningMode);
  const passive = mode.includes('passive');
  const unavailable = serviceEnabled === false || antivirusEnabled === false;
  let state = 'unknown';
  if (unavailable) state = 'disabled';
  else if (passive) state = 'passive';
  else if (serviceEnabled === true && antivirusEnabled === true && realtimeEnabled === true) state = 'protected';
  else if (serviceEnabled !== null || antivirusEnabled !== null || realtimeEnabled !== null) state = 'degraded';

  const enabledProfiles = firewall.filter((profile) => asBoolean(profile.Enabled) === true).map((profile) => boundedText(profile.Name, 128));
  const disabledProfiles = firewall.filter((profile) => asBoolean(profile.Enabled) === false).map((profile) => boundedText(profile.Name, 128));
  let firewallState = 'unknown';
  if (firewall.length && disabledProfiles.length === 0) firewallState = 'enabled';
  else if (disabledProfiles.length) firewallState = 'degraded';

  const possibleThirdParty = passive || unavailable;
  return {
    state,
    defenderAvailable: state !== 'disabled' && state !== 'unknown',
    realTimeProtection: realtimeEnabled,
    runningMode: boundedText(defender.AMRunningMode, 128),
    possibleThirdPartyAntivirus: possibleThirdParty,
    thirdPartyAntivirusMessage: possibleThirdParty
      ? 'Defender 报告为停用或被动模式，其他杀毒软件可能正在接管；本模块不会枚举、卸载或修改其他杀毒软件。'
      : '未从 Defender 状态推断出第三方杀毒软件；这不是对其他杀毒软件存在与否的保证。',
    firewall: {
      state: firewallState,
      enabledProfiles,
      disabledProfiles
    }
  };
}

function normalizeDetection(detection) {
  if (!detection || typeof detection !== 'object') return null;
  const result = {};
  for (const [output, names] of Object.entries({
    actionSuccess: ['ActionSuccess', 'actionSuccess'],
    executionStatusId: ['CurrentThreatExecutionStatusID', 'currentThreatExecutionStatusId'],
    detectionId: ['DetectionID', 'DetectionId', 'detectionId'],
    detectionTime: ['DetectionTime', 'detectionTime'],
    initialDetectionTime: ['InitialDetectionTime', 'initialDetectionTime'],
    lastThreatStatusChangeTime: ['LastThreatStatusChangeTime', 'lastThreatStatusChangeTime'],
    path: ['Path', 'path'],
    processName: ['ProcessName', 'processName'],
    threatId: ['ThreatID', 'ThreatId', 'threatId'],
    threatStatusErrorCode: ['ThreatStatusErrorCode', 'threatStatusErrorCode'],
    threatStatusId: ['ThreatStatusID', 'ThreatStatusId', 'threatStatusId'],
    user: ['User', 'user']
  })) {
    const value = getField(detection, ...names);
    if (value !== undefined && value !== null) result[output] = typeof value === 'string' ? boundedText(value, 2048) : value;
  }
  if (Object.prototype.hasOwnProperty.call(detection, 'Resources') || Object.prototype.hasOwnProperty.call(detection, 'resources')) {
    result.resources = safeResources(getField(detection, 'Resources', 'resources'));
  }
  return result;
}

function publicOperation(operation) {
  if (!operation) return null;
  return {
    operationId: operation.operationId,
    action: operation.action,
    scriptKey: operation.scriptKey,
    state: operation.state,
    startedAt: operation.startedAt,
    finishedAt: operation.finishedAt || null,
    pid: operation.pid || null,
    result: operation.result || null
  };
}

class WindowsProtection {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.spawn = options.spawnImpl || defaultSpawn;
    this.clock = options.clock || (() => Date.now());
    this.commandTimeoutMs = Number.isFinite(options.commandTimeoutMs) ? Math.max(100, options.commandTimeoutMs) : DEFAULTS.commandTimeoutMs;
    this.scanTimeoutMs = Number.isFinite(options.scanTimeoutMs) ? Math.max(100, options.scanTimeoutMs) : DEFAULTS.scanTimeoutMs;
    this.remediateTimeoutMs = Number.isFinite(options.remediateTimeoutMs) ? Math.max(100, options.remediateTimeoutMs) : DEFAULTS.remediateTimeoutMs;
    this.elevatedTimeoutMs = Number.isFinite(options.elevatedTimeoutMs) ? Math.max(100, options.elevatedTimeoutMs) : DEFAULTS.elevatedTimeoutMs;
    this.outputLimitBytes = Number.isFinite(options.outputLimitBytes) ? Math.max(1024, options.outputLimitBytes) : DEFAULTS.outputLimitBytes;
    this.confirmationTtlMs = Number.isFinite(options.confirmationTtlMs) ? Math.max(1_000, options.confirmationTtlMs) : DEFAULTS.confirmationTtlMs;
    this.maxThreats = Number.isFinite(options.maxThreats) ? Math.max(1, Math.min(1000, options.maxThreats)) : DEFAULTS.maxThreats;
    this.maxDetections = Number.isFinite(options.maxDetections) ? Math.max(1, Math.min(2000, options.maxDetections)) : DEFAULTS.maxDetections;
    // Optional parent-owned UAC adapter. It receives only a frozen, fixed script
    // specification; it never receives renderer text or a user path.
    this.elevatedRunner = typeof options.elevatedRunner === 'function' ? options.elevatedRunner : null;
    this.operations = new Map();
    this.lastConfirmation = null;
  }

  _unsupported(action) {
    return {
      ok: false,
      supported: false,
      action,
      errorCode: 'UNSUPPORTED_PLATFORM',
      error: ERROR_MESSAGES.unsupported
    };
  }

  _newOperation(action, scriptKey) {
    const operationId = crypto.randomUUID();
    const operation = {
      operationId,
      action,
      scriptKey,
      state: 'starting',
      startedAt: nowIso(this.clock),
      finishedAt: null,
      pid: null,
      result: null
    };
    this.operations.set(operationId, operation);
    // Keep tracking bounded even if a parent forgets to query old results.
    if (this.operations.size > 100) {
      const first = this.operations.keys().next().value;
      this.operations.delete(first);
    }
    return operation;
  }

  _scriptArgs(scriptKey) {
    if (!Object.prototype.hasOwnProperty.call(SCRIPTS, scriptKey)) throw new Error('Unknown fixed PowerShell script');
    return [...POWERSHELL_BASE_ARGS, SCRIPTS[scriptKey]];
  }

  _commandFailure(operation, errorCode, error, extra = {}) {
    const result = { ok: false, supported: true, operationId: operation.operationId, errorCode, error: boundedText(error, 2000), ...extra };
    operation.state = errorCode === 'TIMEOUT' ? 'timed_out' : 'failed';
    operation.finishedAt = nowIso(this.clock);
    operation.result = result;
    return result;
  }

  _runElevated(operation, scriptKey, requestedTimeoutMs) {
    if (!this.elevatedRunner) {
      return Promise.resolve(this._commandFailure(operation, 'ELEVATION_UNAVAILABLE', ERROR_MESSAGES.elevationUnavailable, {
        requiresElevation: true,
        elevationRequired: true
      }));
    }
    // 用户需要时间阅读并确认 UAC 授权窗口，提权调用至少使用 elevatedTimeoutMs。
    const timeoutMs = Math.max(requestedTimeoutMs, this.elevatedTimeoutMs);
    const spec = Object.freeze({
      executable: POWERSHELL_EXE,
      args: Object.freeze(this._scriptArgs(scriptKey)),
      scriptKey,
      operationId: operation.operationId,
      timeoutMs
    });
    let timer;
    let settled = false;
    const settle = (result) => {
      if (settled) return result;
      settled = true;
      operation.state = result.ok ? 'completed' : (result.errorCode === 'TIMEOUT' ? 'timed_out' : 'failed');
      operation.finishedAt = nowIso(this.clock);
      operation.result = result;
      return result;
    };
    return Promise.race([
      Promise.resolve().then(() => this.elevatedRunner(spec)).then((value) => {
        if (settled) return operation.result;
        if (!value || typeof value !== 'object') return settle(this._commandFailure(operation, 'ELEVATION_FAILED', '受控 UAC 执行器返回格式无效。'));
        const result = { ...value, supported: true, operationId: operation.operationId, elevated: true };
        return settle(result);
      }).catch((error) => {
        if (settled) return operation.result;
        return settle(this._commandFailure(operation, 'ELEVATION_FAILED', error && error.message ? error.message : '受控 UAC 执行失败。', {
          requiresElevation: true,
          elevationRequired: true
        }));
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          if (settled) return resolve(operation.result);
          resolve(settle(this._commandFailure(operation, 'TIMEOUT', '受控 UAC 执行超时。', { timedOut: true })));
        }, timeoutMs);
      })
    ]).finally(() => clearTimeout(timer));
  }

  _runCommand(action, scriptKey, options = {}) {
    if (this.platform !== 'win32') return Promise.resolve(this._unsupported(action));
    const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(100, options.timeoutMs) : this.commandTimeoutMs;
    const operation = this._newOperation(action, scriptKey);
    if (options.elevated === true) return this._runElevated(operation, scriptKey, timeoutMs);

    const args = this._scriptArgs(scriptKey);
    return new Promise((resolve) => {
      let child;
      let settled = false;
      let timer = null;
      let stdout = '';
      let stderr = '';
      let outputBytes = 0;
      let truncated = false;

      const settle = (result, finalState = result.ok ? 'completed' : 'failed') => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        operation.state = finalState;
        operation.finishedAt = nowIso(this.clock);
        operation.result = result;
        resolve(result);
      };
      const fail = (code, message, extra = {}) => {
        const result = this._commandFailure(operation, code, message, extra);
        settle(result, code === 'TIMEOUT' ? 'timed_out' : 'failed');
      };
      const append = (target, chunk) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk == null ? '' : chunk);
        const bytes = Buffer.byteLength(text, 'utf8');
        if (outputBytes >= this.outputLimitBytes) { truncated = true; return target; }
        const remaining = this.outputLimitBytes - outputBytes;
        const accepted = bytes > remaining ? Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8') : text;
        outputBytes += Buffer.byteLength(accepted, 'utf8');
        if (bytes > remaining) truncated = true;
        return target + accepted;
      };
      const parseStdout = () => {
        const text = stdout.replace(/^\uFEFF/, '').trim();
        if (!text) throw new Error('PowerShell 没有返回 JSON。');
        return JSON.parse(text);
      };
      const finish = (code) => {
        if (settled) return;
        if (truncated) return fail('OUTPUT_LIMIT', 'PowerShell 输出超过安全上限。', { outputTruncated: true });
        if (code !== 0) {
          const unavailable = defenderFailure(stderr);
          if (unavailable) return fail(unavailable.errorCode, unavailable.message, {
            exitCode: code,
            stderr: boundedText(stderr),
            requiresElevation: false,
            elevationRequired: false
          });
          const permission = /access is denied|拒绝访问|administrator|管理员|permission|权限|elevation|提升|0x80070005|unauthorizedaccess|accessdenied/i.test(stderr);
          return fail(permission ? 'PERMISSION_DENIED' : 'PROCESS_FAILED', permission ? 'PowerShell/Defender 拒绝访问，可能需要管理员权限。' : `PowerShell 退出码为 ${code}。`, {
            exitCode: code,
            stderr: boundedText(stderr),
            requiresElevation: permission,
            elevationRequired: permission
          });
        }
        let payload;
        try { payload = parseStdout(); } catch (error) {
          return fail('INVALID_JSON', error.message, { stderr: boundedText(stderr), rawOutput: boundedText(stdout) });
        }
        const result = { ok: true, supported: true, operationId: operation.operationId, ...payload };
        settle(result, 'completed');
      };

      try {
        // `shell: false` is intentional. The executable and every argument are
        // fixed by this module; no caller-supplied path reaches spawn().
        child = this.spawn(POWERSHELL_EXE, args, {
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: false,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        operation.pid = Number.isInteger(child && child.pid) ? child.pid : null;
        operation.state = 'running';
      } catch (error) {
        const permission = error && (error.code === 'EACCES' || error.code === 'EPERM');
        return fail(permission ? 'PERMISSION_DENIED' : 'SPAWN_ERROR', error && error.message ? error.message : '无法启动 PowerShell。', {
          requiresElevation: Boolean(permission),
          elevationRequired: Boolean(permission)
        });
      }

      child.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk); });
      child.stderr?.on('data', (chunk) => { stderr = append(stderr, chunk); });
      child.once('error', (error) => {
        const permission = error && (error.code === 'EACCES' || error.code === 'EPERM');
        if (permission) fail('PERMISSION_DENIED', '无法启动 PowerShell，可能需要管理员权限。', { requiresElevation: true, elevationRequired: true });
        else fail('SPAWN_ERROR', error && error.message ? error.message : 'PowerShell 启动失败。');
      });
      child.once('close', (code) => finish(code));
      timer = setTimeout(() => {
        if (settled) return;
        try { child.kill(); } catch { /* best effort */ }
        fail('TIMEOUT', 'PowerShell 操作超时；扫描若已提交，后续请通过状态轮询确认。', { timedOut: true });
      }, timeoutMs);
    });
  }

  async status() {
    const result = await this._runCommand('status', 'status');
    if (!result.ok) {
      return {
        ...result,
        action: 'status',
        defender: null,
        firewall: [],
        activeThreats: [],
        threatDetections: [],
        protection: { state: 'unavailable', defenderAvailable: false, possibleThirdPartyAntivirus: false }
      };
    }

    const defender = normalizeDefender(result.defender);
    const firewall = normalizeFirewall(result.firewall);
    const activeThreats = asArray(result.activeThreats)
      .filter(threatIsActive)
      .slice(0, this.maxThreats)
      .map(normalizeThreat);
    const activeIds = new Set(activeThreats.map(threatIdentity));
    const threatDetections = asArray(result.threatDetections)
      .map(normalizeDetection)
      .filter(Boolean)
      .filter((detection) => activeIds.has(threatIdentity(detection)))
      .slice(0, this.maxDetections);
    // 同一批活动威胁在有效期内沿用同一个确认令牌：后台每 60 秒刷新状态、或处理前的复核读取，
    // 都不会让用户正在确认的令牌失效；威胁集合一旦变化就生成新令牌并要求重新确认。
    const identities = sortIdentities(activeThreats);
    const previous = this.lastConfirmation;
    const reuse = Boolean(activeThreats.length && previous && this.clock() <= previous.expiresAtMs && sameIdentities(identities, previous.identities));
    const confirmationToken = activeThreats.length ? (reuse ? previous.token : crypto.randomUUID()) : null;
    const observedAt = boundedText(result.checkedAt || nowIso(this.clock), 128);
    const expiresAtMs = reuse ? previous.expiresAtMs : this.clock() + this.confirmationTtlMs;
    const confirmationExpiresAt = confirmationToken ? new Date(expiresAtMs).toISOString() : null;
    this.lastConfirmation = confirmationToken ? {
      token: confirmationToken,
      identities,
      expiresAtMs,
      observedAt
    } : null;

    return {
      ok: true,
      supported: true,
      operationId: result.operationId,
      action: 'status',
      checkedAt: observedAt,
      defender,
      firewall,
      activeThreats,
      threatDetections,
      protection: deriveProtection(defender, firewall),
      remediation: confirmationToken ? {
        required: true,
        confirmationToken,
        confirmationExpiresAt,
        confirmedThreatIds: activeThreats.map(threatIdentity),
        warning: 'Microsoft Defender 的 Remove-MpThreat 会处理执行时全部活动威胁；请在父窗口展示这些证据并让用户确认全部项目。'
      } : { required: false }
    };
  }

  async startScan(scanType, options = {}) {
    const normalized = normalizedKey(scanType);
    const map = { quick: 'quickScan', quickscan: 'quickScan', full: 'fullScan', fullscan: 'fullScan' };
    const scriptKey = map[normalized];
    if (!scriptKey) {
      return { ok: false, supported: this.platform === 'win32', action: 'scan', errorCode: 'INVALID_SCAN_TYPE', error: '扫描类型只能是 quick 或 full。' };
    }
    const result = await this._runCommand('scan', scriptKey, { timeoutMs: this.scanTimeoutMs, elevated: options.elevated === true });
    if (!result.ok) return { ...result, action: 'scan', scanType: normalized === 'full' || normalized === 'fullscan' ? 'FullScan' : 'QuickScan' };
    return {
      ...result,
      action: 'scan',
      accepted: result.accepted !== false,
      scanType: result.scanType || (scriptKey === 'fullScan' ? 'FullScan' : 'QuickScan'),
      nonBlocking: true,
      message: '扫描启动请求已提交；完整扫描不会在此调用中等待结束，请由父任务按约定周期读取 status()。'
    };
  }

  startQuickScan(options = {}) { return this.startScan('quick', options); }

  startFullScan(options = {}) { return this.startScan('full', options); }

  async enableProtection(options = {}) {
    if (this.platform !== 'win32') return this._unsupported('enableProtection');
    if (options.confirmed !== true) {
      return { ok: false, supported: true, action: 'enableProtection', errorCode: 'CONFIRMATION_REQUIRED', requiresUserConfirmation: true, error: '必须由用户明确确认后才能请求管理员权限启用 Defender 防护。' };
    }
    const result = await this._runCommand('enableProtection', 'enableProtection', { timeoutMs: this.remediateTimeoutMs, elevated: options.elevated === true });
    if (result.ok && result.accepted === false) {
      const unavailable = defenderFailure(result.error);
      return { ...result, ok: false, action: 'enableProtection', errorCode: unavailable?.errorCode || result.errorCode || 'ENABLE_PARTIAL', error: unavailable?.message || result.error || '部分 Defender 防护步骤未能启用。', requiresElevation: false, elevationRequired: false };
    }
    return result.ok
      ? { ...result, action: 'enableProtection', enabled: true, message: '已请求启用 Defender 核心防护、云端与 PUA 防护、网络保护和 Windows 防火墙。请刷新真实状态确认。' }
      : { ...result, action: 'enableProtection' };
  }

  async remediate(options = {}) {
    if (this.platform !== 'win32') return this._unsupported('remediate');
    if (options.confirmed !== true || typeof options.confirmationToken !== 'string' || !options.confirmationToken) {
      return { ok: false, supported: true, action: 'remediate', errorCode: 'CONFIRMATION_REQUIRED', requiresUserConfirmation: true, error: ERROR_MESSAGES.confirmationRequired };
    }
    const snapshot = this.lastConfirmation;
    if (!snapshot || snapshot.token !== options.confirmationToken || this.clock() > snapshot.expiresAtMs) {
      return { ok: false, supported: true, action: 'remediate', errorCode: 'STALE_CONFIRMATION', requiresUserConfirmation: true, error: ERROR_MESSAGES.staleConfirmation };
    }
    if (!Array.isArray(options.confirmedThreatIds) || !sameIdentities(options.confirmedThreatIds, snapshot.identities)) {
      return { ok: false, supported: true, action: 'remediate', errorCode: 'THREAT_SET_MISMATCH', requiresUserConfirmation: true, error: ERROR_MESSAGES.staleConfirmation };
    }

    // Re-check before the destructive Defender action. This catches newly
    // active threats or a changed set while the confirmation dialog was open.
    const current = await this.status();
    if (!current.ok) {
      return { ok: false, supported: true, action: 'remediate', errorCode: 'STATUS_UNAVAILABLE', requiresUserConfirmation: true, error: '无法在处理前确认当前 Defender 威胁状态。', cause: current.error };
    }
    const currentIdentities = sortIdentities(current.activeThreats);
    if (!current.activeThreats.length) {
      return { ok: true, supported: true, action: 'remediate', remediated: false, alreadyResolved: true, message: ERROR_MESSAGES.noActiveThreats };
    }
    if (!sameIdentities(currentIdentities, snapshot.identities)) {
      return { ok: false, supported: true, action: 'remediate', errorCode: 'THREAT_SET_CHANGED', requiresUserConfirmation: true, error: ERROR_MESSAGES.staleConfirmation };
    }

    const result = await this._runCommand('remediate', 'remediate', { timeoutMs: this.remediateTimeoutMs, elevated: options.elevated === true });
    if (!result.ok) return { ...result, action: 'remediate', requiresUserConfirmation: false };
    this.lastConfirmation = null;
    return {
      ...result,
      action: 'remediate',
      remediated: true,
      method: 'Remove-MpThreat',
      message: '已请求 Microsoft Defender 处理已确认的活动威胁；如 Defender 报告需要重启，请告知用户并由用户决定。'
    };
  }

  getOperation(operationId) {
    return publicOperation(this.operations.get(String(operationId || '')));
  }
}

function createWindowsProtection(options = {}) {
  return new WindowsProtection(options);
}

module.exports = {
  DEFAULTS,
  ERROR_MESSAGES,
  POWERSHELL_EXE,
  POWERSHELL_BASE_ARGS,
  SCRIPTS,
  WindowsProtection,
  createWindowsProtection,
  // Exported for unit tests and parent integration diagnostics; these helpers
  // do not execute commands or accept paths.
  normalizeThreat,
  normalizeDetection,
  threatIsActive,
  deriveProtection
};
