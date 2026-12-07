'use strict';

/**
 * 更新包下载引擎。
 *
 * 设计目标（针对国内网络访问 GitHub 的常见故障）：
 * 1. 断点续传：使用 HTTP Range，重试时从已写入的字节继续，不再从 0 重来；
 * 2. 停滞自动恢复：连接长时间没有新数据时主动中断并按偏移续传；
 * 3. 多地址回退：GitHub 直连失败时自动切换镜像地址（完整性由主进程 SHA-256 校验）；
 * 4. 进度可信：进度只增不减，缺少 Content-Length 时也能上报已下载字节；
 * 5. 可取消：支持 AbortSignal，界面可以立即结束下载状态。
 */

const fs = require('fs');
const http = require('http');
const https = require('https');

const DEFAULT_IDLE_TIMEOUT_MS = 25000;
const DEFAULT_MAX_ATTEMPTS = 12;
const DEFAULT_OVERALL_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_REDIRECTS = 5;
const UPDATE_HOSTS = new Set(['github.com', 'api.github.com']);
// GitHub 直连在国内经常被限速或中断，允许通过公共加速镜像下载同一个 Release 资产。
// 镜像只作为传输通道，安装包最终仍以 GitHub Release 公布的 SHA-256 校验，篡改无法通过。
const UPDATE_MIRROR_HOSTS = new Set(['ghfast.top', 'gh-proxy.com', 'ghproxy.net']);
const UPDATE_MIRRORS = ['https://ghfast.top/', 'https://gh-proxy.com/', 'https://ghproxy.net/'];
const PROGRESS_INTERVAL_MS = 200;

function isAllowedUpdateUrl(value) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:') return false;
    if (UPDATE_HOSTS.has(parsed.hostname) || parsed.hostname.endsWith('.githubusercontent.com')) return true;
    // 镜像地址必须是「镜像域名 + 官方 GitHub Release 路径」，避免被当成任意代理使用。
    if (UPDATE_MIRROR_HOSTS.has(parsed.hostname)) return /^\/https:\/\/github\.com\//i.test(parsed.pathname);
    return false;
  } catch { return false; }
}

function buildUpdateUrls(officialUrl) {
  if (!isAllowedUpdateUrl(officialUrl)) return [];
  const urls = [officialUrl];
  for (const mirror of UPDATE_MIRRORS) {
    const candidate = `${mirror}${officialUrl}`;
    if (isAllowedUpdateUrl(candidate)) urls.push(candidate);
  }
  return urls;
}

function fileSize(filePath) {
  try { return fs.statSync(filePath).size; } catch { return 0; }
}

function parseTotal(headers, start) {
  const range = String(headers['content-range'] || '');
  const matched = /bytes\s+\d+-\d+\/(\d+)/i.exec(range);
  if (matched) return Number(matched[1]);
  const length = Number(headers['content-length']);
  if (Number.isFinite(length) && length > 0) return start + length;
  return 0;
}

function fetchToFile(url, partial, offset, context, redirects = 0) {
  const { idleTimeoutMs, onBytes, onTotal, abort } = context;
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) return reject(new Error('更新下载重定向次数过多'));
    let parsed;
    try { parsed = new URL(url); } catch { return reject(new Error('更新下载地址无效')); }
    const mod = parsed.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent': 'CloudTranslate-Updater',
      Accept: 'application/octet-stream',
      'Accept-Encoding': 'identity'
    };
    if (offset > 0) headers.Range = `bytes=${offset}-`;

    let settled = false;
    let stream = null;
    let response = null;
    let request = null;
    let watchdog = null;
    let bytes = offset;
    let lastByteAt = Date.now();

    const stopWatchdog = () => { if (watchdog) { clearInterval(watchdog); watchdog = null; } };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      stopWatchdog();
      try { response?.removeAllListeners(); } catch { /* ignore */ }
      try { response?.destroy(); } catch { /* ignore */ }
      try { request?.destroy(); } catch { /* ignore */ }
      if (!stream) return reject(error);
      let done = false;
      const finish = () => { if (done) return; done = true; reject(error); };
      stream.once('close', finish);
      try { stream.destroy(); } catch { /* ignore */ }
      setTimeout(finish, 1200);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      stopWatchdog();
      resolve({ bytes });
    };

    try {
      request = mod.get(url, { headers }, (res) => {
        response = res;
        const status = Number(res.statusCode) || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          settled = true;
          stopWatchdog();
          const next = new URL(res.headers.location, url).toString();
          return fetchToFile(next, partial, offset, context, redirects + 1).then(resolve, reject);
        }
        if (status === 416) { res.resume(); return fail(new Error('更新包续传范围被拒绝')); }
        if (status !== 200 && status !== 206) {
          res.resume();
          return fail(new Error(`更新包下载失败 ${status}`));
        }
        const append = status === 206 && offset > 0;
        const start = append ? offset : 0;
        bytes = start;
        lastByteAt = Date.now();
        onTotal?.(parseTotal(res.headers, start));
        stream = fs.createWriteStream(partial, { flags: append ? 'a' : 'w' });
        stream.on('error', fail);
        stream.on('finish', () => {
          if (settled) return;
          stream.once('close', succeed);
        });
        res.on('data', (chunk) => {
          lastByteAt = Date.now();
          bytes += chunk.length;
          onBytes?.(bytes);
        });
        res.on('aborted', () => fail(new Error('更新下载连接被中止')));
        res.on('error', fail);
        res.pipe(stream);
      });
    } catch (error) {
      return fail(error);
    }

    if (abort) {
      abort.handler = () => fail(new Error('更新下载已取消'));
      if (abort.aborted) abort.handler();
    }
    watchdog = setInterval(() => {
      if (settled) return;
      if (Date.now() - lastByteAt > idleTimeoutMs) {
        fail(new Error('更新下载停滞，正在自动续传'));
      }
    }, 1000);
    request.setTimeout(idleTimeoutMs, () => {
      fail(new Error('更新下载连接超时，正在自动续传'));
    });
    request.on('error', fail);
  });
}

/**
 * @param {object} options
 * @param {string[]} options.urls 候选下载地址（第一个为官方地址，其余为镜像）
 * @param {string} options.destination 目标文件
 * @param {(progress: {percent:number, received:number, total:number, indeterminate:boolean, attempt:number, url:string}) => void} [options.onProgress]
 * @param {number} [options.totalBytes] 已知总大小，用于在没有 Content-Length 时显示百分比
 * @param {number} [options.idleTimeoutMs]
 * @param {number} [options.maxAttempts]
 * @param {number} [options.overallTimeoutMs]
 * @param {AbortSignal} [options.signal]
 */
async function downloadUpdateFile(options = {}) {
  const urls = (Array.isArray(options.urls) ? options.urls : []).filter((item) => typeof item === 'string' && item);
  if (!urls.length) throw new Error('没有可用的更新下载地址');
  const destination = options.destination;
  if (!destination) throw new Error('缺少更新包保存路径');
  const partial = `${destination}.part`;
  const idleTimeoutMs = Number(options.idleTimeoutMs) > 0 ? Number(options.idleTimeoutMs) : DEFAULT_IDLE_TIMEOUT_MS;
  const maxAttempts = Number(options.maxAttempts) > 0 ? Number(options.maxAttempts) : DEFAULT_MAX_ATTEMPTS;
  const deadline = Date.now() + (Number(options.overallTimeoutMs) > 0 ? Number(options.overallTimeoutMs) : DEFAULT_OVERALL_TIMEOUT_MS);
  const signal = options.signal;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  let total = Number(options.totalBytes) || 0;
  let lastPercent = 0;
  let lastEmitAt = 0;
  let attempts = 0;
  let resumed = false;
  let lastError = null;

  const abort = { aborted: Boolean(signal?.aborted), handler: null };
  const onAbort = () => { abort.aborted = true; abort.handler?.(); };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const aborted = () => abort.aborted;
  const emit = (received, attempt, url, force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmitAt < PROGRESS_INTERVAL_MS) return;
    lastEmitAt = now;
    const indeterminate = !total;
    const percent = indeterminate ? 0 : Math.max(lastPercent, Math.min(99, Math.floor((received / total) * 100)));
    lastPercent = percent;
    onProgress({ percent, received, total, indeterminate, attempt, url: url || '' });
  };

  const existing = fileSize(partial);
  if (existing > 0) {
    resumed = true;
    emit(existing, 0, urls[0], true);
  }

  while (attempts < maxAttempts) {
    if (aborted()) throw new Error('更新下载已取消');
    if (Date.now() > deadline) throw new Error('更新下载超时，请稍后重试');
    attempts += 1;
    const url = urls[(attempts - 1) % urls.length];
    let offset = fileSize(partial);
    if (total && offset > total) { fs.rmSync(partial, { force: true }); offset = 0; }
    if (total && offset === total && total > 0) break;
    if (offset > 0) resumed = true;
    try {
      const result = await fetchToFile(url, partial, offset, {
        idleTimeoutMs,
        abort,
        onTotal: (value) => { if (value > 0) total = value; },
        onBytes: (written) => emit(written, attempts, url)
      });
      const size = fileSize(partial);
      if (total && size !== total) throw new Error('更新包长度不完整');
      if (!total && size <= 0) throw new Error('更新包为空');
      emit(size, attempts, url, true);
      if (signal) signal.removeEventListener('abort', onAbort);
      try { fs.rmSync(destination, { force: true }); } catch { /* ignore */ }
      fs.renameSync(partial, destination);
      return { bytes: size, url, attempts, resumed, total: total || size, partial };
    } catch (error) {
      lastError = error;
      if (aborted()) throw new Error('更新下载已取消');
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(3000, 400 * attempts)));
    }
  }
  if (signal) signal.removeEventListener('abort', onAbort);
  if (aborted()) throw new Error('更新下载已取消');
  throw new Error(`更新下载失败：${lastError?.message || '网络不可用'}`);
}

module.exports = {
  downloadUpdateFile,
  isAllowedUpdateUrl,
  buildUpdateUrls,
  UPDATE_MIRRORS,
  parseTotal,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_ATTEMPTS
};
