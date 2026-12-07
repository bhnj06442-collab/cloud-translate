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

test('Signal 页面注入链路', async (t) => {
  if (!fs.existsSync(ELECTRON)) { t.skip('当前环境没有 Electron 运行时'); return; }
  const port = await freePort();
  const child = spawn('xvfb-run', ['-a', ELECTRON, '.', `--remote-debugging-port=${port}`, '--no-sandbox', '--disable-gpu'], {
    cwd: path.join(ROOT, 'test', 'mock-signal'), stdio: 'ignore', detached: true
  });
  let session = null;
  try {
    const opened = await signalCdp.openChatSession(port, { timeoutMs: 30000 });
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
    });

    await t.test('扫描消息并回传', async () => {
      const scan = await waitFor(() => events.find((item) => item.type === 'messages'), 8000, 'messages 事件');
      assert.strictEqual(scan.items.length, 3);
      assert.ok(scan.items.every((item) => item.id && item.text));
    });

    await t.test('插入译文到消息下方', async () => {
      const items = events.find((item) => item.type === 'messages').items;
      const payload = items.map((item) => ({ id: item.id, translated: `译文：${item.text}` }));
      const applied = await session.evaluate(`window.__ctSignal.applyTranslations(${JSON.stringify(payload)})`);
      assert.strictEqual(applied, 3);
      const count = await session.evaluate('document.querySelectorAll(".ct-signal-tr").length');
      assert.strictEqual(count, 3);
      const text = await session.evaluate('document.querySelector(".ct-signal-tr").textContent');
      assert.match(String(text), /^译文：/);
    });

    await t.test('写入输入框并读取', async () => {
      await session.evaluate('window.__ctSignal.selectAllComposer()');
      await session.insertText('hello world');
      const value = await session.evaluate('window.__ctSignal.readComposer()');
      assert.strictEqual(value, 'hello world');
    });

    await t.test('回车拦截产生 compose 事件', async () => {
      events.length = 0;
      await session.pressEnter();
      const compose = await waitFor(() => events.find((item) => item.type === 'compose'), 5000, 'compose 事件');
      assert.strictEqual(compose.text, 'hello world');
    });

    await t.test('应用草稿后显示确认条', async () => {
      await session.evaluate(`window.__ctSignal.applyDraft(${JSON.stringify({ original: 'hello world', translated: '你好世界', back: 'hello world' })})`);
      const chip = await session.evaluate('document.querySelector(".ct-signal-chip") ? document.querySelector(".ct-signal-chip").textContent : ""');
      assert.match(String(chip), /回车再次确认发送/);
    });

    await t.test('再次回车产生 commit 并真实发送', async () => {
      events.length = 0;
      await session.pressEnter();
      await waitFor(() => events.find((item) => item.type === 'commit'), 5000, 'commit 事件');
      // 主进程收到 commit 后会补发一次真实回车，这一次页面放行给 Signal 自己发送。
      await session.pressEnter();
      const cleared = await waitFor(async () => {
        const value = await session.evaluate('window.__ctSignal.readComposer()');
        return String(value || '') === '' ? 'empty' : '';
      }, 5000, '输入框清空');
      assert.strictEqual(cleared, 'empty');
      const last = await session.evaluate('Array.from(document.querySelectorAll(".module-message__container--outgoing .module-message__text")).pop().textContent');
      assert.strictEqual(last, '你好世界');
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
