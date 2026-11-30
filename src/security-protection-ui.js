'use strict';

/*
 * Windows Defender UI only. The module deliberately keeps the existing
 * application self-check separate: Defender status is the operating-system
 * protection view, while securityScan remains the Cloud Translate view.
 */
(() => {
  const defenderApi = window.hello || {};
  const q = (selector, root = document) => root.querySelector(selector);
  const qq = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const state = {
    status: null,
    refreshBusy: false,
    scanBusy: false,
    pollTimer: null,
    alertBusy: false,
    scanStartedAt: 0,
    scanType: '',
    scanPollTimer: null
  };

  function escapeText(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
  }
  function asArray(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
  }
  function boolValue(value) {
    if (value === true || value === false) return value;
    if (typeof value === 'string') {
      if (value.toLowerCase() === 'true') return true;
      if (value.toLowerCase() === 'false') return false;
    }
    return null;
  }
  function text(value, fallback = '未提供') {
    const result = String(value == null ? '' : value).trim();
    return result || fallback;
  }
  function time(value) {
    if (!value) return '未记录';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? text(value) : parsed.toLocaleString('zh-CN');
  }
  function notify(message, kind = 'warn') {
    if (typeof window.toast === 'function') window.toast(message, kind);
  }
  function stateLabel(value) {
    return ({
      protected: '防护正常', degraded: '防护降级', disabled: 'Defender 已停用', passive: '被动模式',
      unknown: '状态未知', unavailable: '状态不可用', enabled: '已启用', disabledProfile: '未启用'
    }[String(value || '')] || text(value, '未知'));
  }
  function setText(selector, value) {
    const node = q(selector);
    if (node) node.textContent = value;
    return node;
  }
  function setClass(selector, className) {
    const node = q(selector);
    if (node) node.className = className;
    return node;
  }
  function setTag(selector, value, tone = 'muted') {
    const node = q(selector);
    if (!node) return;
    node.textContent = value;
    node.className = `tag tag-${tone}`;
  }
  function toneForBool(value) {
    return value === true ? 'security-pass' : value === false ? 'security-warn' : 'security-info';
  }
  function boolLabel(value) {
    if (value === true) return '已启用';
    if (value === false) return '未启用';
    return '未报告';
  }
  function currentDetections(status, threat) {
    const id = String(threat?.threatId ?? '');
    return asArray(status?.threatDetections).filter((detection) => String(detection?.threatId ?? '') === id);
  }
  function resourceLines(resources) {
    return asArray(resources).map((resource) => {
      if (resource && typeof resource === 'object') {
        return Object.entries(resource).map(([key, value]) => `${key}: ${value}`).join(' · ');
      }
      return String(resource);
    }).filter(Boolean);
  }
  function evidenceHtml(status, threat) {
    const detections = currentDetections(status, threat);
    const resources = resourceLines(threat?.resources);
    const detectionEvidence = detections.flatMap((detection) => [
      detection.path ? `路径：${detection.path}` : '',
      detection.processName ? `进程：${detection.processName}` : '',
      detection.user ? `用户：${detection.user}` : '',
      detection.detectionTime ? `检测时间：${time(detection.detectionTime)}` : '',
      detection.actionSuccess != null ? `处理动作成功：${boolLabel(boolValue(detection.actionSuccess))}` : '',
      ...resourceLines(detection.resources).map((item) => `资源：${item}`)
    ]).filter(Boolean);
    const lines = [
      `ThreatID：${text(threat?.threatId)}`,
      `严重级别：${text(threat?.severityId)}`,
      `类别：${text(threat?.categoryId)}`,
      `是否执行：${boolLabel(boolValue(threat?.didThreatExecute))}`,
      `汇总状态：${text(threat?.rollupStatus)}`,
      ...resources.map((item) => `资源：${item}`),
      ...detectionEvidence
    ];
    return lines.map((line) => `<li>${escapeText(line)}</li>`).join('');
  }
  function threatSummary(status) {
    return asArray(status?.activeThreats).map((threat) => {
      const name = text(threat?.threatName, '未命名威胁');
      const evidence = evidenceHtml(status, threat);
      return `<article class="defender-threat-card"><div class="defender-threat-head"><div><strong>${escapeText(name)}</strong><span>活动威胁 · ThreatID ${escapeText(text(threat?.threatId))}</span></div><span class="tag tag-danger">需处理</span></div><ul class="defender-evidence">${evidence || '<li>Defender 未返回可展示证据</li>'}</ul></article>`;
    }).join('');
  }
  function renderFirewall(status) {
    const node = q('#defenderFirewallProfiles');
    if (!node) return;
    const profiles = asArray(status?.firewall);
    if (!profiles.length) {
      node.innerHTML = '<p class="defender-empty">没有返回防火墙配置，不能据此判断已启用。</p>';
      return;
    }
    node.innerHTML = profiles.map((profile) => {
      const enabled = boolValue(profile?.Enabled);
      const inbound = text(profile?.DefaultInboundAction, '未报告');
      const outbound = text(profile?.DefaultOutboundAction, '未报告');
      return `<div class="defender-firewall-row"><div><strong>${escapeText(text(profile?.Name, '未知配置'))}</strong><small>入站：${escapeText(inbound)} · 出站：${escapeText(outbound)}</small></div><span class="${toneForBool(enabled)}">${escapeText(boolLabel(enabled))}</span></div>`;
    }).join('');
  }
  function renderScanInfo(status) {
    const node = q('#defenderScanInfo');
    if (!node) return;
    const d = status?.defender || {};
    const operation = status?.operationId ? `状态请求：${status.operationId}` : '';
    node.innerHTML = [
      `<div><span>快速扫描</span><strong>${escapeText(time(d.QuickScanEndTime || d.QuickScanStartTime))}</strong></div>`,
      `<div><span>完整扫描</span><strong>${escapeText(time(d.FullScanEndTime || d.FullScanStartTime))}</strong></div>`,
      `<div><span>检查时间</span><strong>${escapeText(time(status?.checkedAt))}</strong></div>`,
      operation ? `<small class="mono-label">${escapeText(operation)}</small>` : ''
    ].join('');
  }
  function scanFinishedAt(status) {
    const d = status?.defender || {};
    const value = state.scanType === 'FullScan' ? (d.FullScanEndTime || d.FullScanStartTime) : (d.QuickScanEndTime || d.QuickScanStartTime);
    const parsed = value ? new Date(value).getTime() : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  }
  function scanReport(status) {
    const count = asArray(status?.activeThreats).length;
    setText('#defenderScanNotice', count ? `扫描已完成：Defender 报告 ${count} 个活动威胁，请查看下方报告并确认是否处理。` : '扫描已完成：Defender 未报告活动威胁。');
    notify(count ? `扫描完成，发现 ${count} 个活动威胁` : '扫描完成，未发现活动威胁', count ? 'warn' : 'success');
  }
  function pollScanResult(startedAt, scanType) {
    clearInterval(state.scanPollTimer);
    state.scanStartedAt = startedAt;
    state.scanType = scanType;
    let attempts = 0;
    state.scanPollTimer = setInterval(async () => {
      attempts += 1;
      const result = await refreshDefenderStatus({ silent: true });
      const finishedAt = scanFinishedAt(result);
      if (result?.ok && finishedAt >= startedAt && finishedAt > 0) {
        clearInterval(state.scanPollTimer); state.scanPollTimer = null;
        scanReport(result);
      } else if (attempts >= 40) {
        clearInterval(state.scanPollTimer); state.scanPollTimer = null;
        setText('#defenderScanNotice', '扫描仍可能在 Windows 后台运行；已停止频繁查询，请点击“刷新真实状态”查看最终报告。');
      }
    }, 3000);
  }
  function renderError(result) {
    const box = q('#defenderError');
    if (!box) return;
    if (result?.ok && result?.supported !== false) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    const code = result?.errorCode ? `错误码：${result.errorCode}` : '错误码：未提供';
    const permission = result?.requiresElevation || result?.elevationRequired ? '此操作需要管理员权限；处理威胁时会弹出 Windows 授权窗口，由你确认后执行，应用不会静默提权。' : '';
    box.hidden = false;
    box.innerHTML = `<strong>${escapeText(result?.supported === false ? '当前平台不支持 Windows Defender 集成' : '无法读取 Microsoft Defender 状态')}</strong><p>${escapeText([code, text(result?.error, '父进程未返回详细错误'), permission].filter(Boolean).join(' · '))}</p>`;
  }
  function renderDefenderStatus(result) {
    state.status = result || null;
    const card = q('#defenderProtectionCard');
    if (!card) return;
    renderError(result);
    if (!result) {
      setTag('#defenderProtectionMeta', '尚未检查', 'muted');
      setText('#defenderProtectionState', '待检查');
      setClass('#defenderProtectionState', 'security-info');
      setText('#defenderProtectionStateDetail', '点击“刷新真实状态”读取系统级 Defender 状态。');
      return;
    }
    if (result.supported === false) {
      setTag('#defenderProtectionMeta', 'Linux / 非 Windows', 'warning');
      setText('#defenderProtectionState', '不支持');
      setClass('#defenderProtectionState', 'security-warn');
      setText('#defenderProtectionStateDetail', '当前平台没有 Windows Defender 集成；这不是应用自检结果。');
      setText('#defenderThreatCount', '未读取');
      q('#defenderThreats')?.replaceChildren?.();
      if (q('#defenderThreats')) q('#defenderThreats').innerHTML = '<div class="defender-empty">当前平台不支持 Windows Defender 集成。</div>';
      return;
    }
    if (!result.ok) {
      setTag('#defenderProtectionMeta', '读取失败', 'danger');
      setText('#defenderProtectionState', '状态不可用');
      setClass('#defenderProtectionState', 'security-warn');
      setText('#defenderProtectionStateDetail', '不能把读取失败显示为“已保护”。');
      setText('#defenderThreatCount', '未确认');
      return;
    }
    const d = result.defender || {};
    const protection = result.protection || {};
    const stateValue = protection.state || 'unknown';
    const tone = stateValue === 'protected' ? 'success' : stateValue === 'unknown' ? 'muted' : 'warning';
    setTag('#defenderProtectionMeta', `已读取 · ${time(result.checkedAt)}`, tone);
    setText('#defenderProtectionState', stateLabel(stateValue));
    setClass('#defenderProtectionState', stateValue === 'protected' ? 'security-pass' : 'security-warn');
    setText('#defenderProtectionStateDetail', protection.thirdPartyAntivirusMessage || '状态来自 Microsoft Defender cmdlet，不代表第三方杀毒软件的安全保证。');
    const realtime = boolValue(d.RealTimeProtectionEnabled);
    const behavior = boolValue(d.BehaviorMonitorEnabled);
    const onAccess = boolValue(d.OnAccessProtectionEnabled);
    setText('#defenderRealtime', boolLabel(realtime));
    setClass('#defenderRealtime', toneForBool(realtime));
    setText('#defenderBehavior', boolLabel(behavior));
    setClass('#defenderBehavior', toneForBool(behavior));
    setText('#defenderOnAccess', boolLabel(onAccess));
    setClass('#defenderOnAccess', toneForBool(onAccess));
    setText('#defenderSignature', text(d.AntivirusSignatureVersion));
    setClass('#defenderSignature', d.AntivirusSignatureVersion ? 'security-pass' : 'security-warn');
    setText('#defenderSignatureUpdated', `更新时间：${time(d.AntivirusSignatureLastUpdated)}`);
    setText('#defenderThreatCount', `${asArray(result.activeThreats).length} 个活动威胁`);
    renderFirewall(result);
    renderScanInfo(result);
    const threats = q('#defenderThreats');
    if (threats) threats.innerHTML = threatSummary(result) || '<div class="defender-empty">当前没有 Microsoft Defender 报告的活动威胁。</div>';
    const remediation = q('#btnDefenderRemediate');
    if (remediation) remediation.hidden = !asArray(result.activeThreats).length || result.remediation?.required !== true;
    if (asArray(result.activeThreats).length) {
      setTag('#defenderThreatMeta', '发现活动威胁', 'danger');
    } else {
      setTag('#defenderThreatMeta', '当前无活动威胁', 'success');
    }
  }
  function detailForThreats(status) {
    const threats = asArray(status?.activeThreats);
    const details = threats.map((threat, index) => {
      const evidence = [
        `ThreatID：${text(threat?.threatId)}`,
        `名称：${text(threat?.threatName, '未命名威胁')}`,
        `严重级别：${text(threat?.severityId)}`,
        ...resourceLines(threat?.resources).map((item) => `资源：${item}`),
        ...currentDetections(status, threat).flatMap((detection) => [
          detection.path ? `路径：${detection.path}` : '',
          detection.processName ? `进程：${detection.processName}` : '',
          detection.detectionTime ? `检测时间：${time(detection.detectionTime)}` : ''
        ]).filter(Boolean)
      ].filter(Boolean);
      return `${index + 1}. ${evidence.join('；')}`;
    });
    return `Microsoft Defender 当前报告 ${threats.length} 个活动威胁。\n\n${details.join('\n\n')}\n\n确认后将请求 Defender 处理（清除或隔离）当前快照中的全部活动威胁，不会传入任意文件路径，也不会由云端翻译任意删除文件。\n\n如果 Windows 弹出“用户账户控制”管理员授权窗口，请点击“是”以完成处理。`;
  }
  async function askThreatConfirmation(status) {
    if (typeof window.askConfirmation === 'function') {
      const cancel = q('#confirmCancel');
      const previous = cancel?.textContent || '取消';
      if (cancel) cancel.textContent = '稍后';
      try {
        return await window.askConfirmation('发现新的活动威胁', detailForThreats(status), '处理当前全部威胁');
      } finally {
        if (cancel) cancel.textContent = previous;
      }
    }
    return window.confirm(detailForThreats(status));
  }
  async function remediate(status = state.status) {
    const threats = asArray(status?.activeThreats);
    const remediation = status?.remediation || {};
    if (!threats.length || remediation.required !== true) {
      notify('当前没有可由 Microsoft Defender 处理的已确认活动威胁', 'warn');
      return null;
    }
    if (!await askThreatConfirmation(status)) {
      notify('已稍后处理，活动威胁仍由 Microsoft Defender 报告', 'warn');
      return { ok: false, cancelled: true };
    }
    const button = q('#btnDefenderRemediate');
    if (button) { button.disabled = true; button.textContent = '提交处理请求…'; }
    const result = await Promise.resolve(defenderApi.defenderRemediate?.({
      confirmed: true,
      confirmationToken: remediation.confirmationToken,
      confirmedThreatIds: Array.isArray(remediation.confirmedThreatIds) ? remediation.confirmedThreatIds.slice() : []
    })).catch((error) => ({ ok: false, error: error?.message || '处理调用失败' }));
    if (result?.ok) {
      notify(result.alreadyResolved ? '威胁已不再活动，无需处理' : (result.elevated ? '已获得管理员授权，Microsoft Defender 正在处理活动威胁，请等待状态刷新' : (result.message || '已请求 Microsoft Defender 处理活动威胁，请等待状态刷新')), 'success');
      await refreshDefenderStatus({ silent: true });
    } else if (result?.errorCode === 'ELEVATION_CANCELLED') {
      notify('你取消了管理员授权，威胁尚未处理。可随时点击“确认处理当前全部活动威胁”重新处理。', 'warn');
    } else {
      notify(`${result?.errorCode || '处理失败'}：${result?.error || '请重新读取状态后再确认'}`, 'warn');
      if (['THREAT_SET_CHANGED', 'STALE_CONFIRMATION', 'STATUS_UNAVAILABLE'].includes(result?.errorCode)) await refreshDefenderStatus({ silent: true });
    }
    if (button) { button.disabled = false; button.textContent = '确认处理当前全部活动威胁'; }
    return result;
  }
  async function refreshDefenderStatus(options = {}) {
    if (state.refreshBusy || typeof defenderApi.defenderStatus !== 'function') return state.status;
    state.refreshBusy = true;
    const button = q('#btnDefenderRefresh');
    if (button && !options.silent) { button.disabled = true; button.textContent = '读取中…'; }
    const result = await Promise.resolve(defenderApi.defenderStatus()).catch((error) => ({ ok: false, supported: true, errorCode: 'IPC_ERROR', error: error?.message || 'Defender 状态调用失败' }));
    renderDefenderStatus(result);
    if (!result?.ok && result?.supported !== false && !options.silent) notify(result?.error || 'Windows Defender 状态暂不可用', 'warn');
    state.refreshBusy = false;
    if (button && !options.silent) { button.disabled = false; button.textContent = '刷新真实状态'; }
    return result;
  }
  async function startDefenderScan(scanType) {
    if (state.scanBusy || typeof defenderApi.defenderScan !== 'function') return null;
    state.scanBusy = true;
    const button = q(`#btnDefender${scanType === 'quick' ? 'Quick' : 'Full'}Scan`);
    if (button) { button.disabled = true; button.textContent = '提交中…'; }
    setText('#defenderScanNotice', `${scanType === 'quick' ? '快速' : '完整'}扫描请求正在后台提交；此页面不会等待扫描结束，也不会因本次调用超时而声称电脑安全。`);
    const result = await Promise.resolve(defenderApi.defenderScan(scanType)).catch((error) => ({ ok: false, errorCode: 'IPC_ERROR', error: error?.message || '扫描调用失败' }));
    if (result?.ok) {
      const scanTypeName = result.scanType === 'FullScan' ? 'FullScan' : 'QuickScan';
      setText('#defenderScanNotice', `${result.scanType === 'FullScan' ? '完整' : '快速'}扫描已提交，operationId：${result.operationId || '未提供'}。请稍后刷新真实状态查看 Defender 时间和活动威胁。`);
      notify('扫描请求已提交，扫描在后台进行', 'success');
      if (result.operationId && typeof defenderApi.defenderOperation === 'function') {
        setTimeout(() => Promise.resolve(defenderApi.defenderOperation(result.operationId)).then((operation) => {
          if (operation?.state) setText('#defenderScanOperation', `后台操作：${operation.state} · ${operation.operationId || result.operationId}`);
        }).catch(() => null), 400);
      }
      pollScanResult(Date.now(), scanTypeName);
    } else {
      setText('#defenderScanNotice', `${result?.errorCode || '扫描失败'}：${result?.error || '扫描请求未提交'}${result?.requiresElevation ? '；可能需要管理员权限。' : ''}`);
      notify(result?.error || '扫描请求失败', 'warn');
    }
    state.scanBusy = false;
    if (button) { button.disabled = false; button.textContent = scanType === 'quick' ? '快速扫描' : '完整扫描'; }
    return result;
  }
  async function enableDefenderProtection() {
    if (typeof defenderApi.defenderEnableProtection !== 'function') return null;
    const current = state.status?.ok ? state.status : await refreshDefenderStatus({ silent: true });
    const d = current?.defender || {};
    const disabled = [d.RealTimeProtectionEnabled, d.BehaviorMonitorEnabled, d.OnAccessProtectionEnabled].filter((value) => boolValue(value) === false).length;
    if (!disabled) {
      notify('当前读取到的 Defender 防护项目已启用，无需修改', 'success');
      return { ok: true, unchanged: true };
    }
    const detail = '将请求 Windows Defender 启用实时防护、行为监控、访问防护和脚本扫描。Windows 会弹出管理员授权窗口，只有点击“是”才会修改系统设置；不会关闭第三方杀毒软件，也不会修改排除项。';
    const confirmed = typeof window.askConfirmation === 'function'
      ? await window.askConfirmation('启用未启用的 Defender 防护', detail, '请求启用')
      : window.confirm(detail);
    if (!confirmed) { notify('已取消，系统防护未修改', 'warn'); return { ok: false, cancelled: true }; }
    const button = q('#btnDefenderEnableProtection');
    if (button) { button.disabled = true; button.textContent = '请求管理员授权…'; }
    const result = await Promise.resolve(defenderApi.defenderEnableProtection({ confirmed: true })).catch((error) => ({ ok: false, error: error?.message || '启用防护调用失败' }));
    if (result?.ok) {
      notify('已请求启用 Defender 防护，正在读取真实状态', 'success');
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await refreshDefenderStatus({ silent: true });
    } else if (result?.errorCode === 'ELEVATION_CANCELLED') notify('你取消了管理员授权，防护未修改', 'warn');
    else if (result?.errorCode === 'DEFENDER_UNAVAILABLE') notify('Microsoft Defender 防病毒引擎当前不可用，未重复请求 UAC。请先打开 Windows 安全中心，确认 Defender 服务未被停用或由其他安全软件接管。', 'warn');
    else notify(`${result?.errorCode || '启用失败'}：${result?.error || '请打开 Windows 安全中心处理'}`, 'warn');
    if (button) { button.disabled = false; button.textContent = '启用未启用的防护'; }
    return result;
  }
  async function handleDefenderAlert(payload) {
    if (state.alertBusy) return;
    const candidate = payload?.status || payload?.result || payload;
    const status = candidate?.activeThreats ? candidate : await refreshDefenderStatus({ silent: true });
    if (!status?.ok || !asArray(status.activeThreats).length) return;
    state.alertBusy = true;
    renderDefenderStatus(status);
    if (typeof window.goTo === 'function') window.goTo('security');
    const result = await remediate(status);
    state.alertBusy = false;
    return result;
  }
  function beginPagePolling(page) {
    if (page === 'security') {
      if (!state.status) refreshDefenderStatus({ silent: true });
      if (!state.pollTimer) state.pollTimer = setInterval(() => {
        if (document.visibilityState !== 'hidden' && q('#page-security.is-active')) refreshDefenderStatus({ silent: true });
      }, 60000);
    } else if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }
  function bind() {
    q('#btnDefenderRefresh')?.addEventListener('click', () => refreshDefenderStatus());
    q('#btnDefenderEnableProtection')?.addEventListener('click', () => enableDefenderProtection());
    q('#btnDefenderQuickScan')?.addEventListener('click', () => startDefenderScan('quick'));
    q('#btnDefenderFullScan')?.addEventListener('click', () => startDefenderScan('full'));
    q('#btnDefenderRemediate')?.addEventListener('click', () => remediate());
    defenderApi.onDefenderAlert?.(handleDefenderAlert);
    window.SecurityProtectionUI = Object.freeze({ refresh: refreshDefenderStatus, scan: startDefenderScan, remediate, render: renderDefenderStatus, handleAlert: handleDefenderAlert, state });
    window.securityProtectionOnPage = beginPagePolling;
    refreshDefenderStatus({ silent: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, { once: true });
  else bind();
})();
