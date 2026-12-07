'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { downloadUpdateFile } = require('./update-download');

const PAYLOAD = Buffer.alloc(512 * 1024);
for (let i = 0; i < PAYLOAD.length; i += 1) PAYLOAD[i] = i % 251;

function tempTarget(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-update-'));
  return { dir, file: path.join(dir, name || 'setup.exe') };
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('普通 200 下载：进度单调递增并写满文件', async () => {
  const { server, base } = await listen((req, res) => {
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  });
  const { file } = tempTarget();
  const seen = [];
  const result = await downloadUpdateFile({
    urls: [`${base}/a.exe`],
    destination: file,
    onProgress: (progress) => seen.push(progress.percent)
  });
  await close(server);
  assert.equal(result.bytes, PAYLOAD.length);
  assert.equal(fs.readFileSync(file).length, PAYLOAD.length);
  assert.ok(fs.readFileSync(file).equals(PAYLOAD));
  assert.ok(seen.length >= 1);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b), '进度不允许回退');
});

test('连接停滞：自动中断并按 Range 续传，不再从 0 开始', async () => {
  let requests = 0;
  const ranges = [];
  const { server, base } = await listen((req, res) => {
    requests += 1;
    ranges.push(req.headers.range || '');
    if (requests === 1) {
      res.writeHead(200, { 'Content-Length': PAYLOAD.length });
      res.write(PAYLOAD.subarray(0, 200 * 1024));
      return; // 故意不结束：模拟网络卡死
    }
    const matched = /bytes=(\d+)-/.exec(req.headers.range || '');
    const start = matched ? Number(matched[1]) : 0;
    const rest = PAYLOAD.subarray(start);
    res.writeHead(206, {
      'Content-Length': rest.length,
      'Content-Range': `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`
    });
    res.end(rest);
  });
  const { file } = tempTarget();
  const percents = [];
  const result = await downloadUpdateFile({
    urls: [`${base}/a.exe`],
    destination: file,
    idleTimeoutMs: 1200,
    onProgress: (progress) => percents.push(progress.percent)
  });
  await close(server);
  assert.ok(requests >= 2, '停滞应触发重试');
  assert.match(ranges[1] || '', /^bytes=\d+-$/, '第二次请求应带 Range');
  assert.equal(result.bytes, PAYLOAD.length);
  assert.ok(fs.readFileSync(file).equals(PAYLOAD));
  assert.deepEqual(percents, [...percents].sort((a, b) => a - b), '续传后进度不能倒退');
});

test('服务器忽略 Range 返回 200：整包重下也能完成', async () => {
  let requests = 0;
  const { server, base } = await listen((req, res) => {
    requests += 1;
    if (requests === 1) {
      res.writeHead(200, { 'Content-Length': PAYLOAD.length });
      res.write(PAYLOAD.subarray(0, 64 * 1024));
      return;
    }
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  });
  const { file } = tempTarget();
  const result = await downloadUpdateFile({
    urls: [`${base}/a.exe`],
    destination: file,
    idleTimeoutMs: 1000
  });
  await close(server);
  assert.equal(result.bytes, PAYLOAD.length);
  assert.ok(fs.readFileSync(file).equals(PAYLOAD));
});

test('没有 Content-Length 时分块下载也能完成并上报字节', async () => {
  const { server, base } = await listen((req, res) => {
    res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
    let offset = 0;
    const timer = setInterval(() => {
      if (offset >= PAYLOAD.length) { clearInterval(timer); res.end(); return; }
      res.write(PAYLOAD.subarray(offset, offset + 32 * 1024));
      offset += 32 * 1024;
    }, 5);
    res.on('close', () => clearInterval(timer));
  });
  const { file } = tempTarget();
  let last = null;
  const result = await downloadUpdateFile({
    urls: [`${base}/a.exe`],
    destination: file,
    idleTimeoutMs: 3000,
    onProgress: (progress) => { last = progress; }
  });
  await close(server);
  assert.equal(result.bytes, PAYLOAD.length);
  assert.ok(fs.readFileSync(file).equals(PAYLOAD));
  assert.equal(last.indeterminate, true);
  assert.ok(last.received > 0);
});

test('重定向会跟随并保持同一偏移', async () => {
  const { server, base } = await listen((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/real.exe' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  });
  const { file } = tempTarget();
  const result = await downloadUpdateFile({ urls: [`${base}/redirect`], destination: file });
  await close(server);
  assert.equal(result.bytes, PAYLOAD.length);
  assert.ok(fs.readFileSync(file).equals(PAYLOAD));
});

test('镜像回退：首个地址失败后自动换下一个地址', async () => {
  const { server, base } = await listen((req, res) => {
    if (req.url === '/bad') { res.writeHead(503); return res.end('busy'); }
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  });
  const { file } = tempTarget();
  const result = await downloadUpdateFile({
    urls: [`${base}/bad`, `${base}/good.exe`],
    destination: file,
    maxAttempts: 3
  });
  await close(server);
  assert.match(result.url, /good\.exe$/);
  assert.ok(fs.readFileSync(file).equals(PAYLOAD));
});

test('取消下载会立刻结束并抛出取消错误', async () => {
  const { server, base } = await listen((req, res) => {
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.write(PAYLOAD.subarray(0, 1024));
    // 保持连接不结束，等待取消
  });
  const { file } = tempTarget();
  const controller = new AbortController();
  const pending = downloadUpdateFile({
    urls: [`${base}/a.exe`],
    destination: file,
    idleTimeoutMs: 5000,
    signal: controller.signal
  });
  setTimeout(() => controller.abort(), 120);
  await assert.rejects(pending, /已取消/);
  await close(server);
});

test('全部地址不可用时报错并保留可读原因', async () => {
  const { server, base } = await listen((req, res) => { res.writeHead(500); res.end('error'); });
  const { file } = tempTarget();
  await assert.rejects(
    downloadUpdateFile({ urls: [`${base}/a.exe`], destination: file, maxAttempts: 2 }),
    /更新下载失败/
  );
  await close(server);
});

test('已有残片时从断点继续，不重复下载已完成字节', async () => {
  const { server, base } = await listen((req, res) => {
    const matched = /bytes=(\d+)-/.exec(req.headers.range || '');
    assert.ok(matched, '续传必须带 Range');
    const start = Number(matched[1]);
    const rest = PAYLOAD.subarray(start);
    res.writeHead(206, {
      'Content-Length': rest.length,
      'Content-Range': `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`
    });
    res.end(rest);
  });
  const { file } = tempTarget();
  const keep = 300 * 1024;
  fs.writeFileSync(`${file}.part`, PAYLOAD.subarray(0, keep));
  const result = await downloadUpdateFile({ urls: [`${base}/a.exe`], destination: file, totalBytes: PAYLOAD.length });
  await close(server);
  assert.equal(result.resumed, true);
  assert.equal(result.attempts, 1);
  assert.ok(fs.readFileSync(file).equals(PAYLOAD));
});

test('下载地址白名单：只允许 GitHub 官方与镜像的 GitHub 路径', () => {
  const { isAllowedUpdateUrl, buildUpdateUrls } = require('./update-download');
  const official = 'https://github.com/bhnj06442-collab/cloud-translate/releases/download/v1.0.69/CloudTranslate-Setup-1.0.69.exe';
  assert.equal(isAllowedUpdateUrl(official), true);
  assert.equal(isAllowedUpdateUrl('https://objects.githubusercontent.com/a.exe'), true);
  assert.equal(isAllowedUpdateUrl('https://ghfast.top/' + official), true);
  assert.equal(isAllowedUpdateUrl('http://github.com/a.exe'), false);
  assert.equal(isAllowedUpdateUrl('https://ghfast.top/https://evil.example/a.exe'), false);
  assert.equal(isAllowedUpdateUrl('https://evil.example/a.exe'), false);
  const urls = buildUpdateUrls(official);
  assert.equal(urls.length, 4);
  assert.ok(urls.every((item) => isAllowedUpdateUrl(item)));
});
