'use strict';
// 白天模式对比度审计：加载真实界面，逐个页面计算文字与背景的对比度。
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.disableHardwareAcceleration();

const AUDIT = String.raw`(() => {
  const parse = (c) => {
    const m = String(c).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(',').map((v) => parseFloat(v));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); const hi = Math.max(l1, l2), lo = Math.min(l1, l2); return (hi + 0.05) / (lo + 0.05); };
  const bgOf = (el) => {
    let node = el;
    while (node) {
      const s = getComputedStyle(node);
      const c = parse(s.backgroundColor);
      if (c && c.a > 0.55) return c;
      node = node.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const hasGradient = (el) => {
    let node = el;
    while (node) {
      const s = getComputedStyle(node);
      if (s.backgroundImage && s.backgroundImage !== 'none') return true;
      const c = parse(s.backgroundColor);
      if (c && c.a > 0.55) return false;
      node = node.parentElement;
    }
    return false;
  };
  const issues = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) continue;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) < 0.55) continue;
    const text = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join('').trim();
    if (!text) continue;
    if (hasGradient(el)) continue;
    if (String(s.webkitTextFillColor || '').includes('rgba(0, 0, 0, 0)')) continue;
    const fg = parse(s.color); if (!fg || fg.a < 0.5) continue;
    const bg = bgOf(el);
    const size = parseFloat(s.fontSize) || 14;
    const bold = Number(s.fontWeight) >= 600;
    const large = size >= 24 || (size >= 18.66 && bold);
    const r = ratio(fg, bg);
    if (r >= (large ? 3 : 4.5)) continue;
    const key = String(el.className || el.tagName) + '|' + s.color + '|' + Math.round(r * 10);
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ cls: String(el.className || el.tagName).slice(0, 70), text: text.slice(0, 32), fg: s.color, bg: 'rgb(' + bg.r + ',' + bg.g + ',' + bg.b + ')', ratio: Math.round(r * 100) / 100, size });
  }
  return issues;
})()`;

const VIEWS = ['home', 'appcenter', 'quota', 'settings', 'security', 'about'];

async function run(win, label, script) {
  try { return await win.webContents.executeJavaScript(script); }
  catch (error) { console.log('STEP_FAILED', label, error.message); return null; }
}

async function auditPage(win, label) {
  const issues = await run(win, 'audit:' + label, AUDIT);
  if (!Array.isArray(issues)) return [];
  return issues.map((item) => ({ view: label, ...item }));
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1280, height: 860, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, offscreen: true }
  });
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) console.log('[renderer]', String(message).slice(0, 300)); });
  await win.loadFile(path.join(__dirname, '..', '..', 'src', 'index.html'));
  await new Promise((resolve) => setTimeout(resolve, 1800));
  await run(win, 'theme', `(() => {
    document.documentElement.dataset.theme = 'light';
    const gate = document.getElementById('authGate'); if (gate) gate.hidden = true;
    document.body.classList.remove('auth-locked');
    const ack = document.getElementById('btnReleaseAck'); if (ack) ack.click();
    const modal = document.getElementById('releaseNotes') || document.querySelector('.release-overlay');
    if (modal) modal.hidden = true;
    document.querySelectorAll('.release-overlay, .modal-overlay').forEach((el) => { el.hidden = true; });
    return 'ok';
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 400));

  const all = [];
  for (const view of VIEWS) {
    await run(win, 'goto:' + view, `window.goTo && window.goTo(${JSON.stringify(view)})`);
    await new Promise((resolve) => setTimeout(resolve, 450));
    all.push(...await auditPage(win, view));
    fs.writeFileSync(path.join(__dirname, 'view-' + view + '.png'), (await win.webContents.capturePage()).toPNG());
  }

  // 应用中心内的“全部账号”面板与翻译设置面板
  await run(win, 'accounts', `
    window.goTo && window.goTo('appcenter');
    const panel = document.getElementById('embeddedAppPanel');
    if (panel) { panel.hidden = false; panel.classList.add('app-center-mode'); }
    const sw = document.getElementById('embeddedSwitcher');
    if (sw) {
      sw.hidden = false;
      const list = document.getElementById('embeddedSwitcherList');
      if (list && !list.children.length) {
        list.innerHTML = '<div class="sw-group"><div class="sw-group-head"><b>WhatsApp</b><span>1 个账号</span></div><div class="sw-row is-current"><i class="sw-dot online"></i><span class="sw-name">主账号</span><span class="sw-current">当前</span><span class="sw-state online">在线</span><span class="sw-close">×</span></div></div>';
      }
    }
  `);
  await new Promise((resolve) => setTimeout(resolve, 450));
  all.push(...await auditPage(win, 'accounts-panel'));
  fs.writeFileSync(path.join(__dirname, 'view-accounts.png'), (await win.webContents.capturePage()).toPNG());

  await run(win, 'translation', `(() => {
    const switcher = document.getElementById('embeddedSwitcher'); if (switcher) switcher.hidden = true;
    const panel = document.getElementById('embeddedAppPanel');
    if (panel) { panel.hidden = false; panel.classList.add('translation-open'); }
    try { if (window.renderEmbeddedTranslationSettings) window.renderEmbeddedTranslationSettings(); } catch (error) { return String(error.message); }
    return 'ok';
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  all.push(...await auditPage(win, 'translation-settings'));
  fs.writeFileSync(path.join(__dirname, 'view-translation.png'), (await win.webContents.capturePage()).toPNG());

  const out = path.join(__dirname, 'report.json');
  fs.writeFileSync(out, JSON.stringify(all, null, 2));
  fs.writeFileSync(path.join(__dirname, 'audit-summary.txt'), all.map((i) => `${i.view}\t${i.ratio}\t${i.fg}\t${i.bg}\t${i.cls}\t${i.text}`).join('\n'));
  console.log(`AUDIT_ISSUES=${all.length}`);
  app.quit();
});
