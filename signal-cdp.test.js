'use strict';
/* Signal 页面注入端到端测试：
   用真实 Electron 启动一个与 Signal 结构相近的聊天窗口，验证
   连接 → 注入 → 消息扫描 → 译文插入 → 输入框写入 → 回车确认 → 真实发送 全链路。 */

const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const signalCdp = require('./signal-cdp.js');

const ROOT = __dirname;
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron');
const PAGE_SOURCE = fs.readFileSync(path.join(ROOT, 'src', 'signal-page.js'), 'utf8');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await wait(150);
  }
  throw new Error(`等待超时：${label}`);
}

test('只选择当前安装的本地聊天页，不向辅助窗或别的服务发送翻译', () => {
  const expectedPageUrl = 'file:///Signal/resources/app.asar/background.html', port = 9424;
  const opts = { expectedPageUrl, port };
  const main = { type: 'page', title: 'Signal', url: expectedPageUrl + '?theme=dark', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` };
  const other = [{ ...main, url: 'https://example.invalid/Signal/background.html' }, { ...main, url: expectedPageUrl.replace('background','screenShare') }, { ...main, url: expectedPageUrl.replace('/Signal/','/Other/') }, { ...main, webSocketDebuggerUrl: 'ws://127.0.0.1:9999/devtools/page/1' }];
  assert.strictEqual(signalCdp.pickChatTarget([...other, main], opts), main);
  assert.strictEqual(signalCdp.pickChatTarget(other, opts), null);
  assert.strictEqual(signalCdp.pickChatTarget([main, { ...main }], opts), null);
});

test('Signal 页面注入链路', async (t) => {
  if (!fs.existsSync(ELECTRON)) { t.skip('当前环境没有 Electron 运行时'); return; }
  const port = await freePort();
  const child = spawn('xvfb-run', ['-a', ELECTRON, '.', `--remote-debugging-port=${port}`, '--no-sandbox', '--disable-gpu'], {
    cwd: path.join(ROOT, 'test', 'mock-signal'), stdio: 'ignore', detached: true
  });
  let session = null;
  try {
    const opened = await signalCdp.openChatSession(port, { timeoutMs: 30000, expectedPageUrl: pathToFileURL(path.join(ROOT, 'test/mock-signal/mock.html')).href });
    session = opened.session;
    const events = [];
    session.on('Runtime.bindingCalled', (params) => {
      if (params?.name !== '__ctBridge') return;
      try { events.push(JSON.parse(params.payload)); } catch { /* ignore */ }
    });

    await t.test('注入页面脚本', async () => {
      await session.evaluate(PAGE_SOURCE);
      const status = await session.evaluate('window.__ctSignal.status()');
      assert.match(String(status), /"version"/);
      assert.strictEqual(await session.evaluate('window.__ctSignal.applyConfig({autoTranslate:true,history:true,ownMessage:true,confirm:true})'), 'ok');
    });

    await t.test('扫描消息并回传', async () => {
      const scan = await waitFor(() => events.find((item) => item.type === 'messages'), 8000, 'messages 事件');
      assert.strictEqual(scan.items.length, 3);
      assert.ok(scan.items.every((item) => item.id && item.text));
    });

    await t.test('插入译文到消息下方', async () => {
      const items = events.find((item) => item.type === 'messages').items;
      const payload = items.map((item) => ({ id: item.id, sourceText: item.text, translated: `译文：${item.text}` }));
      const applied = await session.evaluate(`window.__ctSignal.applyTranslations(${JSON.stringify(payload)})`);
      assert.strictEqual(applied, 3);
      const count = await session.evaluate('document.querySelectorAll(".ct-signal-tr").length');
      assert.strictEqual(count, 3);
      const text = await session.evaluate('document.querySelector(".ct-signal-tr").textContent');
      assert.match(String(text), /^译文：/);
    });

    await t.test('写入输入框并读取', async () => {
      await session.evaluate('window.__ctSignal.selectAllComposer()');
      await session.insertText('你好，世界');
      const value = await session.evaluate('window.__ctSignal.readComposer()');
      assert.strictEqual(value, '你好，世界');
    });

    await t.test('回车拦截产生 compose 事件', async () => {
      events.length = 0;
      await session.pressEnter();
      const compose = await waitFor(() => events.find((item) => item.type === 'compose'), 5000, 'compose 事件');
      assert.strictEqual(compose.text, '你好，世界');
    });

    let requestId;
    await t.test('应用草稿后显示确认条', async () => {
      requestId = events.find(item => item.type === 'compose').requestId;
      assert.ok(requestId);
      await session.evaluate(`window.__ctSignal.applyDraft(${JSON.stringify({ requestId, original: '你好，世界', translated: 'Hello world', back: '你好，世界' })})`);
      const chip = await session.evaluate('document.querySelector(".ct-signal-chip") ? document.querySelector(".ct-signal-chip").textContent : ""');
      assert.match(String(chip), /Hello world/);
    });

    await t.test('再次回车产生 commit 并真实发送', async () => {
      events.length = 0;
      await session.pressEnter();
      await waitFor(() => events.find((item) => item.type === 'commit'), 5000, 'commit 事件');
      const id = JSON.stringify(requestId);
      assert.strictEqual(await session.evaluate(`window.__ctSignal.prepareCommit(${id})`), true);
      await session.insertText('Hello world');
      assert.strictEqual(await session.evaluate(`window.__ctSignal.armSend(${id})`), true);
      await session.pressEnter();
      const cleared = await waitFor(async () => {
        const value = await session.evaluate('window.__ctSignal.readComposer()');
        return String(value || '') === '' ? 'empty' : '';
      }, 5000, '输入框清空');
      assert.strictEqual(cleared, 'empty');
      const last = await session.evaluate('Array.from(document.querySelectorAll(".module-message__container--outgoing .module-message__text")).pop().textContent');
      assert.strictEqual(last, 'Hello world');
      assert.strictEqual(await session.evaluate(`window.__ctSignal.sentEvidence(${id})`), true);
    });

    await t.test('页面重载后可以重新注入', async () => {
      await session.evaluate('location.reload()').catch(() => null);
      await wait(1600);
      const before = await session.evaluate('window.__ctSignal ? window.__ctSignal.version : ""').catch(() => '');
      assert.strictEqual(String(before || ''), '');
      await session.evaluate(PAGE_SOURCE);
      const after = await session.evaluate('window.__ctSignal ? window.__ctSignal.version : ""');
      assert.match(String(after), /^1\./);
    });

  } finally {
    try { session?.close(); } catch { /* ignore */ }
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }
});
