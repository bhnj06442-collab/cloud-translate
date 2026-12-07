/* ============================================================
   云端翻译 · Signal 页面注入脚本
   由主进程通过 Chrome DevTools Protocol 注入到官方 Signal Desktop 的聊天页面。
   注入后与 WhatsApp / Telegram 使用同一套体验：
   - 收到的新消息自动在原文下方显示译文（实线分隔）
   - 在输入框按回车先翻译并显示回翻，再按一次回车才真正发送
   - 译文样式跟随统一翻译设置（字体、字号、颜色、加粗、分隔线）
   ============================================================ */
(function () {
  'use strict';
  var VERSION = '1.0.73';
  var existing = window.__ctSignal;
  if (existing && existing.version === VERSION) { return 'already'; }

  var bridge = function (payload) {
    try {
      if (typeof window.__ctBridge !== 'function') return false;
      window.__ctBridge(JSON.stringify(payload));
      return true;
    } catch (error) { return false; }
  };
  // 页面重载或 Signal 升级后 CDP 绑定可能失效。绑定不可用时绝不拦截回车，
  // 否则用户会感觉「输入框发不出去」，这里改为完全放行，由主进程健康检查重新挂接。
  var bridgeReady = function () { return typeof window.__ctBridge === 'function'; };

  // 中文输入法提交候选词时也会发 Enter，必须避开，否则会吞掉用户正在输入的内容。
  var lastCompositionAt = 0;
  document.addEventListener('compositionend', function () { lastCompositionAt = Date.now(); }, true);

  var state = {
    version: VERSION,
    config: {
      autoTranslate: true, ownMessage: true, divider: true,
      fontFamily: '', fontSize: 15, color: '#7cc7ff', bold: false,
      sendEnterTranslate: true, confirm: true
    },
    draft: null,          // { original, translated, back }
    translated: Object.create(null),
    requested: Object.create(null),
    nodes: Object.create(null),
    chip: null,
    observer: null,
    timer: null
  };

  /* ---------------------------- 样式 ---------------------------- */
  function ensureStyle() {
    var id = 'ct-signal-style';
    var style = document.getElementById(id);
    if (!style) { style = document.createElement('style'); style.id = id; (document.head || document.documentElement).appendChild(style); }
    var c = state.config;
    var family = c.fontFamily ? c.fontFamily + ',' : '';
    style.textContent = [
      '.ct-signal-tr{display:block!important;margin:4px 0 2px!important;padding:5px 0 0!important;',
      c.divider ? 'border-top:1px solid rgba(127,127,127,.45)!important;' : '',
      'font-family:' + family + 'system-ui,"Microsoft YaHei",sans-serif!important;',
      'font-size:' + (Number(c.fontSize) || 15) + 'px!important;line-height:1.55!important;',
      'color:' + (c.color || '#7cc7ff') + '!important;',
      c.bold ? 'font-weight:700!important;' : 'font-weight:500!important;',
      'white-space:pre-wrap!important;word-break:break-word!important;letter-spacing:0!important;}',
      '.ct-signal-chip{position:fixed!important;z-index:2147483000!important;display:flex!important;flex-direction:column!important;gap:3px!important;',
      'max-width:min(560px,72vw)!important;padding:7px 10px!important;border-radius:10px!important;',
      'background:rgba(8,20,38,.96)!important;border:1px solid rgba(64,170,255,.55)!important;',
      'box-shadow:0 8px 24px rgba(0,0,0,.45)!important;color:#e8f4ff!important;pointer-events:none!important;',
      'font-family:system-ui,"Microsoft YaHei",sans-serif!important;font-size:12.5px!important;line-height:1.5!important;}',
      '.ct-signal-chip b{color:#7cc7ff!important;font-weight:700!important;font-size:13px!important;}',
      '.ct-signal-chip i{font-style:normal!important;color:#9fb4cc!important;font-size:11.5px!important;}',
      '.ct-signal-chip .ct-signal-back{color:#b9c7d8!important;font-size:12px!important;}'
    ].join('');
  }

  /* ---------------------------- 输入框 ---------------------------- */
  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 20 && rect.height > 8 && rect.bottom > 0 && rect.top < window.innerHeight + 200;
  }

  /** 发送图片 / GIF 时 Signal 会打开附件预览，文案框是另一个编辑框，优先识别它。 */
  function mediaCaptionComposer() {
    var scopes = Array.prototype.slice.call(document.querySelectorAll(
      '[class*="attachment" i], [class*="media-editor" i], [class*="MediaEditor" i], [class*="media-preview" i], [role="dialog"]'
    ));
    for (var i = 0; i < scopes.length; i += 1) {
      var scope = scopes[i];
      if (!scope || scope.closest('.ct-signal-tr, .ct-signal-chip')) continue;
      var rect = scope.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 80) continue;
      var boxes = Array.prototype.slice.call(scope.querySelectorAll('[contenteditable="true"], textarea'));
      for (var j = boxes.length - 1; j >= 0; j -= 1) {
        var box = boxes[j];
        if (!visible(box)) continue;
        if (box.disabled || box.readOnly) continue;
        return box;
      }
    }
    return null;
  }

  function findComposer() {
    var caption = mediaCaptionComposer();
    if (caption) return caption;
    var nodes = Array.prototype.slice.call(document.querySelectorAll('[contenteditable="true"], textarea'));
    var candidates = nodes.filter(function (el) {
      if (!visible(el)) return false;
      if (el.disabled || el.readOnly) return false;
      var rect = el.getBoundingClientRect();
      return rect.top > window.innerHeight * 0.35;
    });
    if (!candidates.length) return null;
    candidates.sort(function (a, b) { return b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom; });
    return candidates[0];
  }

  // Signal 若把表情渲染成带 alt 的图片，innerText 会漏字，这里统一按文本节点 + 图片 alt 读取。
  function readText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return String(el.value || '');
    var output = '';
    var walk = function (node) {
      for (var i = 0; i < node.childNodes.length; i += 1) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) output += child.nodeValue;
        else if (child.nodeType === 1) {
          if (child.tagName === 'IMG') output += child.getAttribute('alt') || child.getAttribute('data-plain-text') || '';
          else if (child.tagName === 'BR') output += '\n';
          else walk(child);
        }
      }
    };
    walk(el);
    return String(output || el.innerText || el.textContent || '');
  }

  function readComposer() {
    var composer = findComposer();
    if (!composer) return '';
    if (composer.tagName === 'TEXTAREA') return String(composer.value || '').trim();
    return String(readText(composer) || '').replace(/\u200b/g, '').trim();
  }

  function focusComposer() {
    var composer = findComposer();
    if (!composer) return false;
    try { composer.focus(); } catch (error) { return false; }
    return true;
  }

  function selectAllComposer() {
    var composer = findComposer();
    if (!composer) return false;
    composer.focus();
    if (composer.tagName === 'TEXTAREA') { composer.select(); return true; }
    try {
      var range = document.createRange();
      range.selectNodeContents(composer);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    } catch (error) { return false; }
  }

  /* ---------------------------- 确认提示条 ---------------------------- */
  function removeChip() {
    if (state.chip && state.chip.parentNode) state.chip.parentNode.removeChild(state.chip);
    state.chip = null;
  }

  function positionChip() {
    if (!state.chip) return;
    var composer = findComposer();
    if (!composer) { removeChip(); return; }
    var rect = composer.getBoundingClientRect();
    var width = Math.min(560, Math.max(320, rect.width));
    state.chip.style.left = Math.max(8, rect.left) + 'px';
    state.chip.style.width = width + 'px';
    state.chip.style.bottom = Math.max(8, window.innerHeight - rect.top + 8) + 'px';
  }

  function showChip() {
    if (!state.draft) { removeChip(); return; }
    if (!state.chip) {
      state.chip = document.createElement('div');
      state.chip.className = 'ct-signal-chip';
      state.chip.setAttribute('data-ct-signal', 'chip');
      document.body.appendChild(state.chip);
    }
    var back = state.draft.back ? '<span class="ct-signal-back">回翻：' + escapeHtml(state.draft.back) + '</span>' : '';
    state.chip.innerHTML = '<b>译文已填入 · 回车再次确认发送</b>' + back + '<i>Esc 取消并恢复原文 · 也可以直接点发送按钮</i>';
    positionChip();
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function normalize(value) { return String(value == null ? '' : value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(); }

  /* ---------------------------- 消息扫描 ---------------------------- */
  function messageNodes() {
    var selector = [
      '[class*="module-message__text"]',
      '[class*="module-message__container"] [dir="auto"]',
      '[data-testid="message-content"]',
      '[class*="message-body"]',
      '[class*="MessageBody"]',
      '[class*="message"] [dir="auto"]',
      '[class*="Message"] [dir="auto"]'
    ].join(',');
    var all = Array.prototype.slice.call(document.querySelectorAll(selector));
    var picked = [];
    all.forEach(function (el) {
      if (!visible(el)) return;
      var text = String(readText(el) || '').trim();
      if (!text || text.length > 4000) return;
      if (el.closest('.ct-signal-tr')) return;
      // 左侧会话列表、搜索框、输入框里的文字不是消息。
      if (el.closest('[class*="left-pane"], [class*="conversation-list"], [class*="search"], footer, form')) return;
      if (el.isContentEditable || el.closest('[contenteditable="true"]')) return;
      // 过滤嵌套：父级已被选中的节点跳过，避免同一条消息重复翻译。
      for (var i = 0; i < picked.length; i += 1) { if (picked[i].contains(el)) return; }
      picked.push(el);
    });
    return picked;
  }

  function directionOf(el) {
    var container = el.closest('[class*="module-message__container"]') || el.closest('[class*="module-message"]');
    var className = container ? String(container.className || '') : '';
    if (/outgoing|outbound|sent/i.test(className)) return 'out';
    if (/incoming|inbound|received/i.test(className)) return 'in';
    var rect = el.getBoundingClientRect();
    return rect.left + rect.width / 2 > window.innerWidth / 2 ? 'out' : 'in';
  }

  function hash(value) {
    var result = 5381;
    var text = String(value);
    for (var i = 0; i < text.length; i += 1) result = ((result << 5) + result + text.charCodeAt(i)) >>> 0;
    return result.toString(36);
  }

  function scan() {
    if (!state.config.autoTranslate) return;
    var items = [];
    var nodes = messageNodes();
    state.nodes = Object.create(null);
    nodes.forEach(function (el) {
      var text = String(readText(el) || '').trim();
      var direction = directionOf(el);
      if (direction === 'out' && !state.config.ownMessage) return;
      var id = direction + '-' + hash(text);
      state.nodes[id] = el;
      if (state.translated[id] || state.requested[id]) return;
      state.requested[id] = true;
      items.push({ id: id, text: text.slice(0, 4000), outbound: direction === 'out' });
    });
    if (items.length) bridge({ type: 'messages', items: items.slice(0, 12) });
  }

  function scheduleScan() {
    clearTimeout(state.timer);
    state.timer = setTimeout(scan, 420);
  }

  function applyTranslations(list) {
    var applied = 0;
    (list || []).forEach(function (item) {
      if (!item || !item.id || !item.translated) return;
      var el = state.nodes[item.id];
      if (!el || !el.isConnected) return;
      state.translated[item.id] = item.translated;
      var holder = el.closest('[class*="module-message__container"]') || el;
      var box = holder.querySelector(':scope > .ct-signal-tr');
      if (!box) {
        box = document.createElement('div');
        box.className = 'ct-signal-tr';
        box.setAttribute('data-ct-signal', 'translation');
        holder.appendChild(box);
      }
      box.textContent = String(item.translated);
      applied += 1;
    });
    ensureStyle();
    return applied;
  }

  /* ---------------------------- 键盘拦截 ---------------------------- */
  function isComposerEvent(event) {
    var composer = findComposer();
    if (!composer || !event.target) return false;
    return event.target === composer || composer.contains(event.target);
  }

  function onKeyDown(event) {
    try { handleKeyDown(event); } catch (error) { /* 注入脚本异常绝不能影响页面输入 */ }
  }

  function handleKeyDown(event) {
    if (!bridgeReady()) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && Date.now() - lastCompositionAt < 260) return;
    if (event.key === 'Escape' && state.draft) {
      event.preventDefault(); event.stopPropagation();
      bridge({ type: 'cancel' });
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    if (!isComposerEvent(event)) return;
    if (state.draft && state.draft.filled) {
      // 主进程收到 commit 后会再发一次真实回车；这一次必须放行给 Signal 自己发送。
      if (state.allowSend) {
        state.allowSend = false;
        clearTimeout(state.allowSendTimer);
        return;
      }
      // 第二次回车：交给主进程确认，再由主进程发真实回车。
      event.preventDefault(); event.stopPropagation();
      state.allowSend = true;
      clearTimeout(state.allowSendTimer);
      state.allowSendTimer = setTimeout(function () { state.allowSend = false; }, 4000);
      bridge({ type: 'commit' });
      return;
    }
    var text = readComposer();
    if (!text) return;
    event.preventDefault(); event.stopPropagation();
    bridge({ type: 'compose', text: text });
  }

  function onClick(event) {
    try { handleClick(event); } catch (error) { /* 忽略注入脚本异常 */ }
  }

  function handleClick(event) {
    if (!bridgeReady()) return;
    if (!state.draft || !state.draft.filled) return;
    var target = event.target && event.target.closest ? event.target.closest('button, [class*="module-composer__send"], [class*="send"]') : null;
    if (!target) return;
    // 用户直接点发送按钮：通知主进程按“已发出”结算。
    bridge({ type: 'commit-click' });
  }

  /* ---------------------------- 对外接口 ---------------------------- */
  var api = {
    version: VERSION,
    readComposer: readComposer,
    focusComposer: focusComposer,
    selectAllComposer: selectAllComposer,
    removeChip: removeChip,
    scan: scan,
    status: function () {
      return JSON.stringify({ version: VERSION, draft: Boolean(state.draft), translated: Object.keys(state.translated).length, composer: Boolean(findComposer()) });
    },
    applyConfig: function (config) {
      state.config = Object.assign({}, state.config, config || {});
      ensureStyle();
      if (!state.config.autoTranslate) { state.requested = Object.create(null); }
      scheduleScan();
      return 'ok';
    },
    applyDraft: function (payload) {
      var original = String(payload && payload.original || '');
      var translated = String(payload && payload.translated || '');
      state.draft = { original: original, translated: translated, back: String(payload && payload.back || ''), filled: false };
      // 主进程通常已经通过 CDP 写入译文；这里再校验一次，避免编辑框被重新渲染后内容回退成原文。
      if (normalize(readComposer()) !== normalize(translated)) {
        var composer = findComposer();
        if (composer) {
          composer.focus();
          try { document.execCommand('selectAll'); document.execCommand('insertText', false, translated); } catch (error) { /* 保底由主进程重试 */ }
        }
      }
      state.draft.filled = true;
      showChip();
      return 'ok';
    },
    clearDraft: function () {
      state.draft = null;
      removeChip();
      return 'ok';
    },
    applyTranslations: applyTranslations,
    diagnose: function () {
      var composer = findComposer();
      return JSON.stringify({
        version: VERSION,
        bridge: bridgeReady(),
        composer: composer ? { tag: composer.tagName, cls: String(composer.className || '').slice(0, 120), editable: Boolean(composer.isContentEditable) } : null,
        messages: messageNodes().length,
        translated: Object.keys(state.translated).length,
        draft: Boolean(state.draft)
      });
    },
    restore: function (text) {
      var composer = findComposer();
      if (!composer) return 'no-composer';
      composer.focus();
      try {
        document.execCommand('selectAll');
        document.execCommand('insertText', false, String(text == null ? '' : text));
      } catch (error) { /* 恢复失败时保持原样，不阻塞后续操作 */ }
      removeChip();
      return 'ok';
    },
    destroy: function () {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('click', onClick, true);
      if (state.observer) state.observer.disconnect();
      removeChip();
      state.observer = null;
      return 'ok';
    }
  };

  ensureStyle();
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('click', onClick, true);
  window.addEventListener('resize', positionChip);
  window.addEventListener('scroll', positionChip, true);
  if (state.observer) state.observer.disconnect();
  state.observer = new MutationObserver(scheduleScan);
  state.observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
  window.__ctSignal = api;
  setTimeout(scan, 600);
  bridge({ type: 'ready', version: VERSION });
  return 'ok';
})();
