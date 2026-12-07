'use strict';
/* 验证 Signal 页面注入脚本：绑定缺失时不吞回车、输入法不误伤、提示条不挡点击、附件文案框可识别。 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const SCRIPT = fs.readFileSync(path.join(__dirname, '../../src/signal-page.js'), 'utf8');
const failures = [];
const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, condition, detail = '') {
  if (condition) { results.push(`ok   ${name}`); return true; }
  results.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  failures.push(name);
  return false;
}

let win;
const run = (code) => win.webContents.executeJavaScript(code, true);

async function inject() {
  await run(`(function(){
    window.__bridgeCalls = [];
    window.__ctBridge = function (payload) { try { window.__bridgeCalls.push(JSON.parse(payload)); } catch (e) {} };
    return true;
  })()`);
  return run(SCRIPT);
}

async function dispatchEnter(selector, options = '{}') {
  return run(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'missing';
    const extra = ${options};
    const event = new KeyboardEvent('keydown', Object.assign({ key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }, extra));
    const notCancelled = el.dispatchEvent(event);
    return notCancelled ? 'passed' : 'blocked';
  })()`);
}

async function main() {
  win = new BrowserWindow({
    width: 1100, height: 800, show: false,
    webPreferences: { contextIsolation: false, nodeIntegration: false, sandbox: false }
  });
  await win.loadFile(path.join(__dirname, 'page.html'));
  await wait(150);

  await inject();
  await wait(100);

  const version = await run('window.__ctSignal && window.__ctSignal.version');
  check('注入脚本加载成功', Boolean(version), String(version));

  const diag = JSON.parse(await run('window.__ctSignal.diagnose()') || '{}');
  check('能识别聊天输入框', Boolean(diag.composer) && /module-composer__input/.test(diag.composer.cls || ''), JSON.stringify(diag.composer));
  check('能识别聊天消息节点', diag.messages >= 2, String(diag.messages));
  check('绑定状态正常', diag.bridge === true);

  // 第一次回车：应被拦截并请求翻译
  await run("(function(){const c=document.getElementById('signal-composer');c.focus();c.textContent='你好，很高兴认识你';return true;})()");
  const first = await dispatchEnter('#signal-composer');
  await wait(150);
  const composeCall = await run("window.__bridgeCalls.filter((item) => item.type === 'compose').length");
  check('回车被拦截并请求翻译', first === 'blocked', first);
  check('主进程收到 compose 请求', composeCall === 1, String(composeCall));

  // 输入法组合中的回车不能被拦截
  const ime = await dispatchEnter('#signal-composer', '{ isComposing: true }');
  check('输入法组合回车不拦截', ime === 'passed', ime);

  // 提示条不能挡住鼠标
  await run("window.__ctSignal.applyDraft({ original: '你好', translated: 'Hello', back: '你好' })");
  const chipPointer = await run("(function(){const chip=document.querySelector('.ct-signal-chip');if(!chip)return 'none';return getComputedStyle(chip).pointerEvents;})()");
  check('确认提示条不拦截点击', chipPointer === 'none', chipPointer);

  // 绑定丢失时不能吞回车，否则用户会觉得输入框坏了
  await run('delete window.__ctBridge');
  const noBridge = await dispatchEnter('#signal-composer');
  check('绑定丢失时回车完全放行', noBridge === 'passed', noBridge);
  const sent = await run('window.__sent.length');
  check('绑定丢失时消息仍可正常发出', sent >= 1, String(sent));

  // 恢复绑定后附件预览里的文案框要被识别
  await run("window.__ctBridge = function (payload) { window.__bridgeCalls.push(JSON.parse(payload)); }; window.openAttachmentPreview();");
  await wait(80);
  const captionDiag = JSON.parse(await run('window.__ctSignal.diagnose()') || '{}');
  check('能识别 GIF/图片文案框', /module-attachment-preview__caption/.test(captionDiag.composer?.cls || ''), JSON.stringify(captionDiag.composer));

  await run("(function(){window.__ctSignal.clearDraft();const c=document.getElementById('attachment-caption');c.focus();c.textContent='这个表情包送给你';return true;})()");
  await wait(60);
  const captionEnter = await dispatchEnter('#attachment-caption');
  await wait(120);
  const captionCompose = await run("window.__bridgeCalls.filter((item) => item.type === 'compose').length");
  check('附件文案框回车同样走翻译', captionEnter === 'blocked' && captionCompose >= 2, `${captionEnter}/${captionCompose}`);

  console.log(results.join('\n'));
  console.log(`# pass ${results.length - failures.length}`);
  console.log(`# fail ${failures.length}`);
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(main).catch((error) => {
  console.log('测试异常：', error?.message || error);
  app.exit(1);
});
