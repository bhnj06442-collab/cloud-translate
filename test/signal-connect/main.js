'use strict';
/*
 * Signal 连接自愈专项测试（纯 Node，不需要 Electron、不需要 Windows、不联网）。
 *
 * 覆盖这次「Signal 翻译无法使用」的真实断点：
 *  1. 从进程命令行解析 --remote-debugging-port；
 *  2. 接管已运行 Signal 之前的判定（端口缺失/不一致/不监听都必须重启，而不是硬接管）；
 *  3. 调试端口探测（端口在但没开 CDP 时必须判定不可用）；
 *  4. Signal 聊天页目标选择：严格路径 + 宽松回退（只认 Signal 自己的页面）；
 *  5. waitForChatTarget 在路径变化后仍能通过宽松回退连上。
 */

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const { parseSignalDebugPort, decideSignalReuse } = require(path.join(ROOT, 'signal-lifecycle.js'));
const { pickSignalPage, probeDebugPort, waitForChatTarget, listTargets } = require(path.join(ROOT, 'signal-cdp.js'));

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}

const PORT = 39222;
const EXPECTED = 'file:///C:/Users/demo/AppData/Local/Programs/signal/resources/app.asar/background.html';
const WS = `ws://127.0.0.1:${PORT}/devtools/page/1`;

function pageTarget(url, overrides = {}) {
  return { type: 'page', url, webSocketDebuggerUrl: WS, ...overrides };
}

(async () => {
  console.log('\n[1] 解析进程命令行里的调试端口');
  await test('标准 --remote-debugging-port=9222', () => assert.equal(parseSignalDebugPort('"Signal.exe" --user-data-dir=C:\\a --enable-dev-tools --remote-debugging-port=9222'), 9222));
  await test('带引号的端口参数', () => assert.equal(parseSignalDebugPort('Signal.exe --remote-debugging-port="9333"'), 9333));
  await test('空格分隔形式', () => assert.equal(parseSignalDebugPort('Signal.exe --remote-debugging-port 9444'), 9444));
  await test('Signal 自动更新/手动启动：没有端口参数', () => assert.equal(parseSignalDebugPort('"Signal.exe" --user-data-dir=C:\\a'), 0));
  await test('空命令行', () => assert.equal(parseSignalDebugPort(''), 0));
  await test('undefined 不抛错', () => assert.equal(parseSignalDebugPort(undefined), 0));
  await test('端口 0 视为未开启', () => assert.equal(parseSignalDebugPort('--remote-debugging-port=0'), 0));
  await test('特权端口 80 不采用', () => assert.equal(parseSignalDebugPort('--remote-debugging-port=80'), 0));
  await test('越界端口 70000 不采用', () => assert.equal(parseSignalDebugPort('--remote-debugging-port=70000'), 0));
  await test('无关参数不误判', () => assert.equal(parseSignalDebugPort('--user-data-dir=C:\\remote-debugging-port=9222'), 0));

  console.log('\n[2] 接管已运行 Signal 的判定');
  await test('端口一致且监听 → 接管', () => assert.equal(decideSignalReuse({ processPort: PORT, wantedPort: PORT, portAlive: true }), 'adopt'));
  await test('进程没有调试端口 → 重启（旧版本的真实故障）', () => assert.equal(decideSignalReuse({ processPort: 0, wantedPort: PORT, portAlive: false }), 'restart'));
  await test('端口与期望不一致 → 重启', () => assert.equal(decideSignalReuse({ processPort: 9333, wantedPort: PORT, portAlive: true }), 'restart'));
  await test('端口一致但没在监听 → 重启', () => assert.equal(decideSignalReuse({ processPort: PORT, wantedPort: PORT, portAlive: false }), 'restart'));
  await test('没有期望端口 → 重启（不能盲目接管）', () => assert.equal(decideSignalReuse({ processPort: PORT, wantedPort: 0, portAlive: true }), 'restart'));
  await test('缺省参数不接管', () => assert.equal(decideSignalReuse(), 'restart'));

  console.log('\n[3] 调试端口探测');
  const cdpServer = http.createServer((request, response) => {
    if (request.url === '/json/version') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ Browser: 'Chrome/130', webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/browser/x` }));
      return;
    }
    if (request.url === '/json/list') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify([pageTarget('file:///D:/Signal/resources/app.asar.unpacked/background.html')]));
      return;
    }
    response.writeHead(404);
    response.end('nope');
  });
  const plainServer = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<html>not cdp</html>'); });
  await new Promise((resolve) => cdpServer.listen(PORT, '127.0.0.1', resolve));
  await new Promise((resolve) => plainServer.listen(PORT + 1, '127.0.0.1', resolve));
  const closedPort = PORT + 2;

  await test('CDP 端口在监听 → true', async () => assert.equal(await probeDebugPort(PORT), true));
  await test('普通 HTTP 端口（不是 CDP）→ false', async () => assert.equal(await probeDebugPort(PORT + 1), false));
  await test('没有进程监听 → false', async () => assert.equal(await probeDebugPort(closedPort, 600), false));
  await test('非法端口直接 false', async () => assert.equal(await probeDebugPort(0), false));
  await test('listTargets 能读到目标', async () => {
    const targets = await listTargets(PORT);
    assert.equal(targets.length, 1);
    assert.match(targets[0].url, /app\.asar\.unpacked\/background\.html$/);
  });

  console.log('\n[4] Signal 聊天页目标选择');
  const expectedOther = 'file:///C:/Program%20Files/Signal/resources/app.asar/background.html';
  await test('严格模式命中同一路径', () => {
    const target = pickSignalPage([pageTarget(EXPECTED)], { expectedPageUrl: EXPECTED, port: PORT });
    assert.equal(target?.url, EXPECTED);
  });
  await test('严格模式不认换了安装目录的 Signal（旧行为，会永久连不上）', () => {
    assert.equal(pickSignalPage([pageTarget('file:///D:/Signal/resources/app.asar/background.html')], { expectedPageUrl: EXPECTED, port: PORT }), null);
  });
  await test('宽松模式接受换目录后的 background.html', () => {
    const target = pickSignalPage([pageTarget('file:///D:/Signal/resources/app.asar/background.html')], { expectedPageUrl: EXPECTED, port: PORT, relaxed: true });
    assert.equal(target?.url, 'file:///D:/Signal/resources/app.asar/background.html');
  });
  await test('宽松模式接受 app.asar.unpacked', () => {
    const target = pickSignalPage([pageTarget('file:///D:/Signal/resources/app.asar.unpacked/background.html')], { expectedPageUrl: EXPECTED, port: PORT, relaxed: true });
    assert.ok(target);
  });
  await test('宽松模式拒绝普通网页文件（防止把脚本注入到别的页面）', () => {
    assert.equal(pickSignalPage([pageTarget('file:///D:/docs/index.html')], { expectedPageUrl: EXPECTED, port: PORT, relaxed: true }), null);
  });
  await test('宽松模式拒绝 http 页面', () => {
    assert.equal(pickSignalPage([pageTarget(`http://127.0.0.1:${PORT}/app.asar/background.html`)], { expectedPageUrl: EXPECTED, port: PORT, relaxed: true }), null);
  });
  await test('宽松模式拒绝带账号密码或其它端口的 ws 地址', () => {
    assert.equal(pickSignalPage([pageTarget(EXPECTED, { webSocketDebuggerUrl: 'ws://user:pass@127.0.0.1:' + PORT + '/devtools/page/1' })], { expectedPageUrl: EXPECTED, port: PORT, relaxed: true }), null);
    assert.equal(pickSignalPage([pageTarget(EXPECTED, { webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/1' })], { expectedPageUrl: EXPECTED, port: PORT, relaxed: true }), null);
  });
  await test('宽松模式遇到多个候选页时不猜（返回 null）', () => {
    const targets = [pageTarget('file:///D:/Signal/resources/app.asar/background.html'), pageTarget('file:///E:/Signal/resources/app.asar/background.html', { webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/page/2` })];
    assert.equal(pickSignalPage(targets, { expectedPageUrl: EXPECTED, port: PORT, relaxed: true }), null);
  });
  await test('非 page 类型被忽略', () => {
    assert.equal(pickSignalPage([pageTarget(EXPECTED, { type: 'service_worker' })], { expectedPageUrl: EXPECTED, port: PORT }), null);
  });
  await test('非法 URL 不抛错', () => {
    assert.equal(pickSignalPage([{ type: 'page', url: 'not a url', webSocketDebuggerUrl: WS }], { expectedPageUrl: EXPECTED, port: PORT, relaxed: true }), null);
  });

  console.log('\n[5] 路径变化后仍能连上（宽松回退生效）');
  await test('严格路径不存在时，回退到 Signal 页面并返回目标', async () => {
    const target = await waitForChatTarget(PORT, { timeoutMs: 4000, intervalMs: 100, expectedPageUrl: expectedOther, relaxedAfterMs: 200 });
    assert.match(target.url, /background\.html$/);
    assert.equal(target.webSocketDebuggerUrl, WS);
  });
  await test('完全没有 Signal 页面时超时报错（不会乱注入）', async () => {
    const emptyServer = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify([pageTarget('file:///D:/docs/index.html')]));
    });
    await new Promise((resolve) => emptyServer.listen(PORT + 3, '127.0.0.1', resolve));
    let message = '';
    try { await waitForChatTarget(PORT + 3, { timeoutMs: 900, intervalMs: 100, expectedPageUrl: EXPECTED, relaxedAfterMs: 0 }); }
    catch (error) { message = error.message; }
    await new Promise((resolve) => emptyServer.close(resolve));
    assert.match(message, /未找到 Signal 聊天页面调试目标/);
  });

  await new Promise((resolve) => cdpServer.close(resolve));
  await new Promise((resolve) => plainServer.close(resolve));

  console.log(`\n结果：${passed} 项通过，${failures.length} 项失败`);
  if (failures.length) {
    for (const item of failures) console.log(`\n--- ${item.name}\n${item.error.stack}`);
    process.exitCode = 1;
  }
})();
