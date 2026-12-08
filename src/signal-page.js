/* ============================================================
   云端翻译 · Signal 页面逻辑 v1.0.79
   只使用已有 CDP 页面绑定 __ctBridge，不增加注入或调试通道。

   页面与主进程的约定：
   - 首次 Enter / 顶栏 beginCompose() 建立 requestId + 原文 + 编辑框 + 会话快照，发送 compose。
   - applyDraft 只接受当前 requestId；页面不在首次翻译时改写编辑框，只显示页内确认卡片。
   - 二次 Enter / 发送按钮发送 commit；主进程 prepareCommit → insertText 一次 → armSend → pressEnter 一次。
   - sentEvidence 只认可同一会话中新出现、且确实为出站的对应气泡。
   - clearDraft 只清理匹配 requestId，不覆盖用户已经输入的新内容。
   ============================================================ */
(function () {
  'use strict';

  var VERSION = '1.0.79';
  var existing = window.__ctSignal;
  if (existing && existing.version === VERSION) return 'already';
  if (existing && typeof existing.destroy === 'function') {
    try { existing.destroy(); } catch (error) { /* 旧脚本清理失败不影响重新挂载 */ }
  }

  var defaults = {
    autoTranslate: true,
    ownMessage: true,
    history: true,
    receiveTarget: 'zh-CN',
    sendEnterTranslate: true,
    confirm: true,
    blockChinese: false,
    boxStyle: 'simple',
    showActions: true,
    divider: true,
    fontFamily: '',
    fontSize: 15,
    color: '#7cc7ff',
    bold: false
  };

  var bridge = function (payload) {
    try {
      if (typeof window.__ctBridge !== 'function') return false;
      window.__ctBridge(JSON.stringify(payload));
      return true;
    } catch (error) { return false; }
  };
  var bridgeReady = function () { return typeof window.__ctBridge === 'function'; };

  var state = {
    version: VERSION,
    config: Object.assign({}, defaults),
    configApplied: false,
    pending: null,
    records: Object.create(null),
    requested: Object.create(null),
    nodes: Object.create(null),
    nodeToId: typeof WeakMap === 'function' ? new WeakMap() : null,
    objectIds: typeof WeakMap === 'function' ? new WeakMap() : null,
    objectIdSeed: 0,
    translated: Object.create(null),
    chip: null,
    notice: null,
    observer: null,
    scanTimer: null,
    evidenceTimer: null,
    bootstrapped: false,
    scanSessionKey: '',
    translationGeneration: 0,
    composing: false,
    lastCompositionAt: 0,
    internalWrite: false,
    requestSeed: 0,
    destroyed: false
  };

  /* ---------------------------- 基础工具 ---------------------------- */
  function text(value) { return String(value == null ? '' : value); }
  function normalize(value) { return text(value).replace(/\u00a0/g, ' ').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim(); }
  function hasChinese(value) { return /[\u3400-\u9fff\uf900-\ufaff]/.test(text(value)); }
  function safeClass(value) { return text(value).replace(/[^a-z0-9_-]/gi, '-').toLowerCase(); }
  function nextObjectId(object, prefix) {
    if (!object || !state.objectIds) return prefix + '-root';
    var found = state.objectIds.get(object);
    if (!found) { found = prefix + '-' + (++state.objectIdSeed); state.objectIds.set(object, found); }
    return found;
  }
  function nextRequestId() {
    state.requestSeed += 1;
    return 'signal-compose-' + Date.now().toString(36) + '-' + state.requestSeed.toString(36);
  }
  function arrayContains(array, value) { return Array.prototype.indexOf.call(array, value) >= 0; }
  function attr(el, names) {
    if (!el || !el.getAttribute) return '';
    for (var i = 0; i < names.length; i += 1) {
      var value = el.getAttribute(names[i]);
      if (value) return text(value);
    }
    return '';
  }
  function visible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width > 1 && rect.height > 1 && rect.bottom > -40 && rect.top < window.innerHeight + 240) return true;
    return Boolean(el.getClientRects && el.getClientRects().length && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
  }

  function classNameOf(el) { return text((el && el.className) || ''); }
  function isHiddenTextRegion(el) {
    var cursor = el;
    while (cursor && cursor.nodeType === 1) {
      var cls = classNameOf(cursor);
      if (attr(cursor, ['aria-hidden']) === 'true' || cursor.hidden || /(^|[\s_-])(sr-only|screen-reader|visually-hidden|offscreen|hidden)([\s_-]|$)/i.test(cls) || /alt-accessibility-tree/i.test(cls)) return true;
      cursor = cursor.parentElement;
    }
    return false;
  }
  function isMessageBodyElement(el) {
    if (!el || el.nodeType !== 1) return false;
    var cls = classNameOf(el);
    return /module-message__text|message-body|message-content/i.test(cls) || attr(el, ['data-testid']) === 'message-content';
  }
  function isDecorativeMessageElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isHiddenTextRegion(el)) return true;
    var cls = classNameOf(el);
    var testId = attr(el, ['data-testid', 'data-testid-old']);
    if (/^(SCRIPT|STYLE|BUTTON|TIME)$/.test(el.tagName)) return true;
    if (/metadata|timestamp|message-status|status-icon|reaction|text-metadata-spacer|metadata-spacer/i.test(cls)) return true;
    if (/metadata|timestamp|message-status|status/i.test(testId)) return true;
    if (attr(el, ['data-message-metadata', 'data-is-metadata', 'data-metadata']) === 'true') return true;
    return false;
  }

  // 文本节点 + Signal emoji 图片 alt + Quill 换行，避免 emoji 在翻译请求中丢失。
  // 消息正文另外排除 inline metadata、时间、状态图标和 sr-only 的重复 renderText。
  function readText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return text(el.value || '');
    if (isHiddenTextRegion(el)) return '';
    if (isDecorativeMessageElement(el) && isMessageBodyElement(el) === false) return '';
    var output = '';
    function walk(node) {
      for (var i = 0; i < node.childNodes.length; i += 1) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) output += child.nodeValue || '';
        else if (child.nodeType === 1) {
          if (isDecorativeMessageElement(child) || (child.getAttribute && child.getAttribute('role') === 'button') || (child.closest && child.closest('.ct-signal-actions'))) continue;
          if (child.tagName === 'IMG') output += child.getAttribute('alt') || child.getAttribute('aria-label') || child.getAttribute('data-plain-text') || '';
          else if (child.tagName === 'BR') output += '\n';
          else if (child.getAttribute && child.getAttribute('role') === 'img' && child.getAttribute('aria-label')) output += child.getAttribute('aria-label');
          else {
            var block = /^(P|DIV|LI|PRE|BLOCKQUOTE)$/.test(child.tagName);
            if (block && output && !/\n$/.test(output)) output += '\n';
            walk(child);
            if (block && !/\n$/.test(output)) output += '\n';
          }
        }
      }
    }
    walk(el);
    var fallback = text(el.innerText || el.textContent || '');
    return output || (isMessageBodyElement(el) ? '' : fallback);
  }
  function readComposerElement(composer) {
    if (!composer) return '';
    return text(readText(composer)).replace(/\u200b/g, '').trim();
  }
  function readComposer() { return readComposerElement(findComposer()); }

  function composerCandidates(scope) {
    if (!scope || !scope.querySelectorAll) return [];
    var selectors = [
      '[data-testid="CompositionInput"] .ql-editor',
      '[data-testid="CompositionInput"].ql-editor',
      '[data-testid="CompositionInput"] [contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      '.module-composer__input[contenteditable="true"]',
      '.module-composer__input',
      '[contenteditable="true"]',
      'textarea',
      '[role="textbox"]'
    ].join(',');
    var result = [];
    Array.prototype.forEach.call(scope.querySelectorAll(selectors), function (el) {
      if (arrayContains(result, el)) return;
      if (!visible(el) || el.disabled || el.readOnly) return;
      if (el.closest && el.closest('.ct-signal-tr, .ct-signal-chip')) return;
      if (el.getAttribute && el.getAttribute('contenteditable') === 'false') return;
      result.push(el);
    });
    return result;
  }
  function mediaCaptionComposer() {
    var scopes = Array.prototype.slice.call(document.querySelectorAll('[class*="attachment" i], [class*="media-editor" i], [class*="MediaEditor" i], [class*="media-preview" i], [role="dialog"]'));
    for (var i = 0; i < scopes.length; i += 1) {
      var scope = scopes[i];
      if (!scope || (scope.closest && scope.closest('.ct-signal-tr, .ct-signal-chip'))) continue;
      var boxes = composerCandidates(scope);
      for (var j = boxes.length - 1; j >= 0; j -= 1) {
        if (visible(boxes[j])) return boxes[j];
      }
    }
    return null;
  }
  function composerScore(el) {
    var score = 0;
    var testId = attr(el, ['data-testid']);
    var cls = text(el.className || '');
    if (/CompositionInput/i.test(testId)) score += 120;
    if (/ql-editor/i.test(cls)) score += 100;
    if (/module-composer__input/i.test(cls)) score += 90;
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') score += 40;
    if (el.tagName === 'TEXTAREA') score += 20;
    var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { top: 0, bottom: 0 };
    if (rect.top > window.innerHeight * 0.25) score += 20;
    return score + (Number(rect.bottom) || 0) / 100000;
  }
  function findComposer() {
    var caption = mediaCaptionComposer();
    if (caption) return caption;
    var candidates = composerCandidates(document);
    if (!candidates.length) return null;
    candidates.sort(function (a, b) { return composerScore(b) - composerScore(a); });
    return candidates[0] || null;
  }
  function focusComposer(composer) {
    var target = composer || findComposer();
    if (!target) return false;
    try { target.focus(); return true; } catch (error) { return false; }
  }
  function selectAllComposer(composer) {
    var target = composer || findComposer();
    if (!target) return false;
    try { target.focus(); } catch (error) { return false; }
    if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') {
      try { target.select(); return true; } catch (error2) { return false; }
    }
    try {
      var range = document.createRange();
      range.selectNodeContents(target);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    } catch (error3) { return false; }
  }
  function writeComposer(composer, value) {
    var target = composer || findComposer();
    if (!target) return false;
    var next = text(value);
    state.internalWrite = true;
    try {
      target.focus();
      if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') target.value = next;
      else {
        document.execCommand('selectAll');
        if (!document.execCommand('insertText', false, next)) target.textContent = next;
      }
    } catch (error) {
      try { if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') target.value = next; else target.textContent = next; } catch (error2) { /* ignore */ }
    }
    state.internalWrite = false;
    return normalize(readComposerElement(target)) === normalize(next);
  }

  /* ---------------------------- 会话与消息结构 ---------------------------- */
  function sessionKeyForElement(el) {
    if (!el) return '';
    var markerNames = ['data-conversation-id', 'data-chat-id', 'data-thread-id', 'data-conversation-key'];
    function markerValue(node) { return attr(node, markerNames); }
    function markerKey(node) {
      var value = markerValue(node);
      return value ? 'conversation:' + value : '';
    }
    var cursor = el;
    while (cursor && cursor.nodeType === 1) {
      var marked = markerKey(cursor);
      if (marked) return marked;
      cursor = cursor.parentElement;
    }

    // v8 的时间线与编辑器在不同的 ConversationView__* 子树中，但同属一个 ConversationPanel。
    // 绝不能把各自最近的子树认作整个会话，否则实际发出的译文永远无法核对。
    var panel = el.closest && el.closest('.ConversationPanel, .ConversationView__pane');
    if (panel) {
      var parentPanel = panel.closest('.ConversationPanel') || panel;
      var title = parentPanel.querySelector('.module-ConversationHeader__header__info__title');
      return 'signal-panel:' + nextObjectId(parentPanel, 'session') + ':' + text(title && title.textContent).trim();
    }

    var timelineSelector = [
      '[class*="ConversationPanel" i]',
      '[class*="ConversationView" i]',
      '[class*="conversation-view" i]',
      '[class*="conversation" i]',
      '[class*="timeline" i]',
      '[data-testid*="conversation" i]',
      '[data-testid*="timeline" i]',
      '[aria-label*="conversation" i]',
      '[aria-label*="timeline" i]'
    ].join(',');
    function usableTimeline(node) {
      if (!node || !node.matches || !node.matches(timelineSelector)) return false;
      var cls = text(node.className || '') + ' ' + attr(node, ['data-testid', 'aria-label']);
      if (/left-pane|conversation-list|search/i.test(cls)) return false;
      if (attr(node, ['aria-hidden']) === 'true') return false;
      return true;
    }
    function timelineKey(node) { return markerKey(node) || 'timeline-root:' + nextObjectId(node, 'session'); }

    var nearest = el.closest && el.closest(timelineSelector);
    if (usableTimeline(nearest)) return timelineKey(nearest);

    // In Signal the active timeline and composer can be sibling nodes. Reuse a
    // unique/current timeline only when it is unambiguous; otherwise stay
    // element-scoped so an unknown session can never become evidence.
    var candidates = [];
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      Array.prototype.forEach.call(document.querySelectorAll(timelineSelector), function (node) {
        if (!usableTimeline(node) || candidates.indexOf(node) >= 0) return;
        candidates.push(node);
      });
    }
    var active = candidates.filter(function (node) {
      var stateValue = attr(node, ['aria-current', 'data-active', 'data-state']);
      return /^(true|page|active|selected|current)$/i.test(stateValue) || /(^|[ _-])(active|selected|current)([ _-]|$)/i.test(text(node.className || ''));
    });
    if (active.length === 1) return timelineKey(active[0]);
    if (candidates.length === 1) return timelineKey(candidates[0]);

    var wrapper = el.closest && el.closest('[class*="composer" i], [class*="composition" i], [data-testid="CompositionInput"]');
    return 'unknown-session:' + nextObjectId(wrapper || el, 'session');
  }
  function samePendingContext(pending) {
    if (!pending) return false;
    var composer = findComposer();
    if (!composer || !pending.composer || composer !== pending.composer) return false;
    var currentKey = sessionKeyForElement(composer);
    return Boolean(currentKey && pending.sessionKey && currentKey === pending.sessionKey);
  }
  function samePendingSession(pending) {
    if (!pending) return false;
    var composer = findComposer();
    var currentKey = composer && sessionKeyForElement(composer);
    return Boolean(currentKey && pending.sessionKey && currentKey === pending.sessionKey);
  }
  function messageOuter(el) {
    if (!el || !el.closest) return el;
    return el.closest('.module-message__container-outer') || el.closest('[data-testid]:not([data-testid="message-content"])') || el.closest('[class*="message" i]') || el;
  }
  function messageHolder(el) {
    if (!el) return null;
    if (el.classList && el.classList.contains('module-message__container')) return el;
    return (el.closest && (el.closest('.module-message__container') || el.closest('[class*="message-body" i]') || el.closest('[class*="message-container" i]'))) || el.parentElement || el;
  }
  function directionOf(el) {
    var holder = messageHolder(el);
    var outer = messageOuter(el);
    var cls = text((el && el.className) || '') + ' ' + text((holder && holder.className) || '') + ' ' + text((outer && outer.className) || '');
    var dataDirection = attr(el, ['data-direction']) || attr(holder, ['data-direction']) || attr(outer, ['data-direction']);
    var outgoing = attr(el, ['data-outgoing']) || attr(holder, ['data-outgoing']) || attr(outer, ['data-outgoing']);
    if (/outgoing|outbound|sent/i.test(dataDirection) || /^(true|1)$/i.test(outgoing) || /outgoing|outbound/i.test(cls)) return 'out';
    if (/incoming|inbound|received/i.test(dataDirection) || /^(false|0)$/i.test(outgoing) || /incoming|inbound/i.test(cls)) return 'in';
    var rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, width: 0 };
    return rect.left + rect.width / 2 > window.innerWidth / 2 ? 'out' : 'in';
  }
  function semanticDirectionOf(el) {
    var holder = messageHolder(el);
    var outer = messageOuter(el);
    var cls = text((el && el.className) || '') + ' ' + text((holder && holder.className) || '') + ' ' + text((outer && outer.className) || '');
    var dataDirection = attr(el, ['data-direction']) || attr(holder, ['data-direction']) || attr(outer, ['data-direction']);
    var outgoing = attr(el, ['data-outgoing']) || attr(holder, ['data-outgoing']) || attr(outer, ['data-outgoing']);
    if (/outgoing|outbound|sent/i.test(dataDirection) || /^(true|1)$/i.test(outgoing) || /outgoing|outbound/i.test(cls)) return 'out';
    if (/incoming|inbound|received/i.test(dataDirection) || /^(false|0)$/i.test(outgoing) || /incoming|inbound/i.test(cls)) return 'in';
    return '';
  }
  function hash(value) {
    var result = 5381;
    var source = text(value);
    for (var i = 0; i < source.length; i += 1) result = ((result << 5) + result + source.charCodeAt(i)) >>> 0;
    return result.toString(36);
  }
  function messageStablePart(el) {
    var holder = messageHolder(el);
    var outer = messageOuter(el);
    // Signal 的真实 message id 在 message-accessibility-contents:${id} 气泡上；
    // outer 的 data-testid 可能只是时间戳，不能优先拿来做发送证据。
    var holderId = holder && text(holder.id || '');
    if (holderId && /^message-accessibility-contents:/i.test(holderId)) return holderId;
    var candidate = attr(holder, ['data-message-id', 'data-id']) || attr(el, ['data-message-id', 'data-id']);
    if (candidate && !/message-content|compositioninput/i.test(candidate)) return candidate;
    if (holder && holder.id) return holder.id;
    candidate = attr(outer, ['data-message-id', 'data-id']);
    if (candidate && !/message-content|compositioninput/i.test(candidate)) return candidate;
    if (outer && outer.id) return outer.id;
    candidate = attr(outer, ['data-testid']);
    if (candidate && !/message-content|compositioninput/i.test(candidate)) return candidate;
    if (state.objectIds) return nextObjectId(el, 'message');
    return hash(readText(el));
  }
  function messageId(el, direction, source) { return direction + '-' + messageStablePart(el) + '-' + hash(source); }
  function messageMetadata(el) {
    var holder = messageHolder(el);
    var outer = messageOuter(el);
    var nodes = [holder, outer, el];
    var timestamp = '';
    var order = '';
    for (var i = 0; i < nodes.length && (!timestamp || !order); i += 1) {
      timestamp = timestamp || attr(nodes[i], ['data-timestamp', 'data-timestamp-ms', 'data-message-timestamp', 'data-sent-at', 'data-created-at', 'datetime']);
      order = order || attr(nodes[i], ['data-sequence', 'data-order', 'data-index']);
    }
    if (!timestamp && holder && holder.querySelector) {
      var timeNode = holder.querySelector('time[datetime], [data-timestamp], [data-timestamp-ms], [data-message-timestamp]');
      timestamp = attr(timeNode, ['datetime', 'data-timestamp', 'data-timestamp-ms', 'data-message-timestamp']);
    }
    // v8 TimelineItem 的 outer data-testid 是时间戳，不是 message id；只在数值形态下作为时间兜底。
    if (!timestamp) {
      var testId = attr(outer, ['data-testid']);
      if (/^\d{10,}$/.test(testId)) timestamp = testId;
    }
    var timelineRow = el.closest && el.closest('[data-item-index][data-message-id]');
    if (!order && timelineRow) order = attr(timelineRow, ['data-item-index']);
    var stampRow = el.closest && el.closest('[aria-labelledby^="message-accessibility-contents:"][data-testid]');
    var rowTestId = attr(stampRow, ['data-testid']);
    if (!timestamp && /^\d{10,}$/.test(rowTestId)) timestamp = rowTestId;
    return { timestamp: timestamp, order: order };
  }

  function messageNodes() {
    var selector = [
      '.module-message__text--incoming',
      '.module-message__text--outgoing',
      '[class*="module-message__text"]',
      '[data-testid="message-content"]',
      '[class*="message-body"]',
      '[class*="MessageBody"]',
      '[class*="message"] [dir="auto"]'
    ].join(',');
    var all = Array.prototype.slice.call(document.querySelectorAll(selector));
    var picked = [];
    var depth = function (node) { var count = 0; while (node && node.parentElement) { count += 1; node = node.parentElement; } return count; };
    var priority = function (node) {
      var cls = text(node.className || '');
      if (/module-message__text--(incoming|outgoing)/i.test(cls)) return 100;
      if (/module-message__text/i.test(cls)) return 95;
      if (node.getAttribute && node.getAttribute('data-testid') === 'message-content') return 90;
      if (/message-body|MessageBody/i.test(cls)) return 80;
      return 10;
    };
    all.sort(function (a, b) {
      var byPriority = priority(b) - priority(a);
      return byPriority || depth(a) - depth(b);
    });
    all.forEach(function (el) {
      if (isHiddenTextRegion(el) || !visible(el) || !readText(el).trim() || readText(el).length > 8000) return;
      if (el.closest && el.closest('.ct-signal-tr, .ct-signal-chip, footer, form, [class*="left-pane" i], [class*="conversation-list" i], [class*="search" i]')) return;
      if (el.isContentEditable || (el.closest && el.closest('[contenteditable="true"]'))) return;
      for (var i = 0; i < picked.length; i += 1) {
        if (picked[i] === el || picked[i].contains(el) || el.contains(picked[i])) return;
      }
      picked.push(el);
    });
    // 上面的优先级仅用于挑出每条消息的完整正文，时间线必须恢复为 DOM 原序。
    picked.sort(function (a, b) { return a === b ? 0 : (a.compareDocumentPosition(b) & 4 ? -1 : 1); });
    return picked;
  }
  function removeBox(record) {
    if (!record) return;
    if (record.box && record.box.parentNode) record.box.parentNode.removeChild(record.box);
    record.box = null;
  }
  function directTranslationBox(holder) {
    if (!holder || !holder.children) return null;
    for (var i = 0; i < holder.children.length; i += 1) {
      if (holder.children[i].classList && holder.children[i].classList.contains('ct-signal-tr')) return holder.children[i];
    }
    return null;
  }
  function translationBoxFor(record) { return directTranslationBox(messageHolder(record.node)); }

  /* ---------------------------- 消息译文与设置 ---------------------------- */
  function ensureStyle() {
    var id = 'ct-signal-style';
    var style = document.getElementById(id);
    if (!style) { style = document.createElement('style'); style.id = id; (document.head || document.documentElement).appendChild(style); }
    var c = state.config;
    var family = c.fontFamily ? c.fontFamily + ',' : '';
    style.textContent = [
      '.ct-signal-tr{display:block!important;margin:4px 0 2px!important;padding:5px 0 0!important;',
      c.divider ? 'border-top:1px solid rgba(127,127,127,.45)!important;' : 'border-top:0!important;',
      'font-family:' + family + 'system-ui,"Microsoft YaHei",sans-serif!important;',
      'font-size:' + (Number(c.fontSize) || 15) + 'px!important;line-height:1.55!important;',
      'color:' + (c.color || '#7cc7ff') + '!important;',
      c.bold ? 'font-weight:700!important;' : 'font-weight:500!important;',
      'white-space:pre-wrap!important;word-break:break-word!important;letter-spacing:0!important;',
      'pointer-events:auto!important;}',
      '.ct-signal-tr[data-error="1"]{color:#ffadad!important;}',
      '.ct-signal-tr .ct-signal-source{display:block!important;opacity:.72!important;font-size:.86em!important;margin-bottom:2px!important;}',
      '.ct-signal-tr .ct-signal-translation{display:block!important;}',
      '.ct-signal-actions{display:flex!important;gap:8px!important;margin-top:4px!important;}',
      '.ct-signal-actions button{appearance:none!important;border:0!important;background:transparent!important;color:inherit!important;opacity:.72!important;padding:0!important;font:inherit!important;font-size:.78em!important;cursor:pointer!important;}',
      '.ct-signal-actions button:hover{opacity:1!important;text-decoration:underline!important;}',
      '.ct-signal-chip{position:fixed!important;z-index:2147483000!important;display:flex!important;flex-direction:column!important;gap:4px!important;',
      'max-width:min(560px,72vw)!important;padding:9px 11px!important;border-radius:10px!important;',
      'background:rgba(8,20,38,.96)!important;border:1px solid rgba(64,170,255,.55)!important;',
      'box-shadow:0 8px 24px rgba(0,0,0,.45)!important;color:#e8f4ff!important;pointer-events:none!important;',
      'font-family:system-ui,"Microsoft YaHei",sans-serif!important;font-size:12.5px!important;line-height:1.5!important;}',
      '.ct-signal-chip[data-error="1"]{pointer-events:auto!important;border-color:rgba(255,112,112,.65)!important;} .ct-signal-chip[data-error="1"] b{color:#ffadad!important;} .ct-signal-notice-close{align-self:flex-end!important;border:0!important;background:transparent!important;color:#ffbaba!important;padding:0 2px!important;font:inherit!important;font-size:11px!important;cursor:pointer!important;} .ct-signal-notice-close:hover{text-decoration:underline!important;}',
      '.ct-signal-chip b{color:#7cc7ff!important;font-weight:700!important;font-size:13px!important;}',
      '.ct-signal-chip .ct-signal-row{display:block!important;white-space:pre-wrap!important;word-break:break-word!important;}',
      '.ct-signal-chip .ct-signal-label{color:#9fb4cc!important;font-size:11.5px!important;margin-right:4px!important;}',
      '.ct-signal-chip .ct-signal-target{color:#f2f7ff!important;}',
      '.ct-signal-chip .ct-signal-back{color:#b9c7d8!important;}',
      '.ct-signal-chip .ct-signal-error{color:#ffadad!important;}'
    ].join('');
  }
  function renderTranslation(record) {
    if (!record || !record.node || !record.node.isConnected) return false;
    var holder = messageHolder(record.node);
    if (!holder) return false;
    var box = directTranslationBox(holder);
    if (!box) { box = document.createElement('div'); box.className = 'ct-signal-tr'; box.setAttribute('data-ct-signal', 'translation'); holder.appendChild(box); }
    record.box = box;
    box.setAttribute('data-message-id', record.id);
    box.setAttribute('data-source-text', record.sourceText);
    box.setAttribute('data-direction', record.outbound ? 'out' : 'in');
    box.className = 'ct-signal-tr ct-signal-box-' + safeClass(state.config.boxStyle || 'simple');
    while (box.firstChild) box.removeChild(box.firstChild);
    if (record.error) {
      box.setAttribute('data-error', '1');
      var errorText = document.createElement('span'); errorText.className = 'ct-signal-translation'; errorText.textContent = '翻译失败：' + record.error; box.appendChild(errorText);
    } else {
      box.removeAttribute('data-error');
      if (String(state.config.boxStyle || '').toLowerCase() === 'detail' && !record.outbound) {
        var source = document.createElement('span'); source.className = 'ct-signal-source'; source.textContent = '原文：' + record.sourceText; box.appendChild(source);
      }
      var translated = document.createElement('span'); translated.className = 'ct-signal-translation'; translated.textContent = record.translated || ''; box.appendChild(translated);
    }
    if (state.config.showActions !== false && String(state.config.boxStyle || '').toLowerCase() !== 'minimal') {
      var actions = document.createElement('span'); actions.className = 'ct-signal-actions';
      var refresh = document.createElement('button'); refresh.type = 'button'; refresh.textContent = '刷新'; refresh.setAttribute('data-ct-action', 'refresh');
      refresh.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); requestMessage(record.id, true); });
      var copy = document.createElement('button'); copy.type = 'button'; copy.textContent = '复制'; copy.setAttribute('data-ct-action', 'copy');
      copy.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); if (record.translated) bridge({ type: 'copy', text: record.translated }); });
      actions.appendChild(refresh); actions.appendChild(copy); box.appendChild(actions);
    }
    return true;
  }
  function requestMessage(id, force) {
    var record = state.records[id];
    if (!record || !record.sourceText || (state.requested[id] && !force)) return false;
    if (force && record.evidenceBound && record.translated) return renderTranslation(record);
    if (force) { state.requested[id] = null; record.error = ''; record.translated = ''; delete state.translated[id]; removeBox(record); }
    state.requested[id] = record.sourceText;
    clearTimeout(record.requestTimer);
    var item = { id: id, text: record.sourceText, outbound: Boolean(record.outbound), kind: record.kind || 'receive' };
    if (force) item.force = true;
    if (!bridge({ type: 'messages', items: [item] })) { delete state.requested[id]; return false; }
    record.requestTimer = setTimeout(function () {
      if (state.requested[id] !== record.sourceText) return;
      delete state.requested[id];
      record.error = '翻译超时，请点击刷新重试';
      renderTranslation(record);
    }, 8000);
    return true;
  }
  function applyTranslations(list) {
    var applied = 0;
    (Array.isArray(list) ? list : []).forEach(function (item) {
      if (!item || !item.id) return;
      var record = state.records[String(item.id)];
      if (!record || !record.node || !record.node.isConnected) return;
      if (record.languageGeneration !== (Number(state.translationGeneration) || 0)) return;
      var sourceText = item.sourceText == null ? record.sourceText : text(item.sourceText);
      if (sourceText && normalize(sourceText) !== normalize(record.sourceText)) return;
      // 同一新出站气泡已经由本次发送的回翻/原稿绑定时，迟到的接收翻译不得覆盖它。
      if (record.evidenceBound) return;
      if (item.error) {
        clearTimeout(record.requestTimer);
        delete state.requested[record.id];
        record.error = text(item.error).slice(0, 240);
        renderTranslation(record);
        return;
      }
      var translated = text(item.translated || '').trim();
      if (!translated) return;
      clearTimeout(record.requestTimer);
      record.error = '';
      record.translated = translated;
      state.translated[record.id] = translated;
      delete state.requested[record.id];
      if (renderTranslation(record)) applied += 1;
    });
    ensureStyle();
    return applied;
  }
  function syncMessageRecord(el, direction, source) {
    var id = messageId(el, direction, source) + '-g' + (Number(state.translationGeneration) || 0).toString(36);
    var oldId = state.nodeToId && state.nodeToId.get(el);
    if (oldId && oldId !== id && state.records[oldId] && state.records[oldId].node === el) {
      clearTimeout(state.records[oldId].requestTimer);
      removeBox(state.records[oldId]);
      delete state.requested[oldId];
      delete state.translated[oldId];
      delete state.records[oldId];
    }
    if (state.nodeToId) state.nodeToId.set(el, id);
    var record = state.records[id];
    if (!record) record = state.records[id] = { id: id, node: el, sourceText: source, outbound: direction === 'out', translated: '', error: '', box: null, kind: '', sessionKey: '', languageGeneration: Number(state.translationGeneration) || 0, evidenceBound: false };
    if (record.sourceText !== source || record.node !== el) {
      if (record.sourceText !== source) { removeBox(record); delete state.translated[id]; delete state.requested[id]; record.translated = ''; record.error = ''; }
      record.node = el; record.sourceText = source; record.outbound = direction === 'out';
    }
    record.sessionKey = sessionKeyForElement(el);
    record.lastSeen = Date.now();
    state.nodes[id] = el;
    if (record.translated && !record.box?.isConnected) renderTranslation(record);
    return record;
  }
  function scan() {
    state.scanTimer = null;
    if (state.destroyed || !state.configApplied || !bridgeReady()) return;
    var nodes = messageNodes();
    var sessionNode = findComposer() || nodes[0] || null;
    var sessionKey = sessionNode ? sessionKeyForElement(sessionNode) : '';
    var clearRecords = function () {
      Object.keys(state.records).forEach(function (id) {
        var record = state.records[id];
        if (!record) return;
        clearTimeout(record.requestTimer);
        removeBox(record);
        delete state.requested[id];
        delete state.translated[id];
      });
      state.records = Object.create(null);
      state.nodes = Object.create(null);
      state.requested = Object.create(null);
      state.translated = Object.create(null);
    };
    if (sessionKey && state.scanSessionKey && sessionKey !== state.scanSessionKey) {
      clearRecords();
      state.bootstrapped = false;
    }
    if (sessionKey) state.scanSessionKey = sessionKey;
    state.nodes = Object.create(null);
    var initial = !state.bootstrapped;
    var pendingItems = [];
    var liveIds = Object.create(null);
    nodes.forEach(function (el) {
      var source = text(readText(el)).trim();
      var direction = directionOf(el);
      var record = syncMessageRecord(el, direction, source);
      liveIds[record.id] = true;
      if (!record.kind) record.kind = initial ? 'history' : 'receive';
      if (direction === 'out' && state.config.ownMessage === false) return;
      if (!state.config.autoTranslate) return;
      if (record.kind === 'history' && state.config.history === false) return;
      if (record.translated || record.error || state.requested[record.id]) return;
      pendingItems.push({ id: record.id, text: record.sourceText, outbound: record.outbound, kind: record.kind });
    });
    Object.keys(state.records).forEach(function (id) {
      if (liveIds[id]) return;
      var record = state.records[id];
      if (!record || (record.node && record.node.isConnected)) return;
      clearTimeout(record.requestTimer);
      removeBox(record);
      delete state.requested[id];
      delete state.translated[id];
      delete state.records[id];
    });
    state.bootstrapped = true;
    checkPendingContext();
    if (pendingItems.length) {
      var batch = pendingItems.slice(0, 8);
      if (bridge({ type: 'messages', items: batch })) batch.forEach(function (item) {
        state.requested[item.id] = item.text;
        var record = state.records[item.id];
        if (!record) return;
        clearTimeout(record.requestTimer);
        record.requestTimer = setTimeout(function () {
          if (state.requested[item.id] !== item.text) return;
          delete state.requested[item.id];
          record.error = '翻译超时，请点击刷新重试';
          renderTranslation(record);
        }, 8000);
      });
      if (pendingItems.length > 8) scheduleScan(50);
    }
    detectEvidence();
  }
  function scheduleScan(delay) {
    clearTimeout(state.scanTimer);
    state.scanTimer = setTimeout(scan, Number(delay) || 420);
  }

  /* ---------------------------- 页内确认卡片 ---------------------------- */
  function removeChip() {
    if (state.notice && state.notice.timer) clearTimeout(state.notice.timer);
    state.notice = null;
    if (state.chip && state.chip.parentNode) state.chip.parentNode.removeChild(state.chip);
    state.chip = null;
  }
  function positionChip() {
    if (!state.chip) return;
    var composer = findComposer();
    if (!composer) { removeChip(); return; }
    var rect = composer.getBoundingClientRect();
    state.chip.style.left = Math.max(8, rect.left) + 'px';
    state.chip.style.width = Math.min(560, Math.max(320, rect.width || 320)) + 'px';
    state.chip.style.bottom = Math.max(8, window.innerHeight - rect.top + 8) + 'px';
  }
  function addChipRow(parent, label, value, className) {
    var row = document.createElement('span'); row.className = 'ct-signal-row ' + (className || '');
    var labelNode = document.createElement('span'); labelNode.className = 'ct-signal-label'; labelNode.textContent = label;
    var valueNode = document.createElement('span'); valueNode.textContent = text(value);
    row.appendChild(labelNode); row.appendChild(valueNode); parent.appendChild(row);
  }
  function showChip() {
    var pending = state.pending || state.notice;
    if (!pending) { removeChip(); return; }
    if (!state.chip) {
      state.chip = document.createElement('div');
      state.chip.className = 'ct-signal-chip';
      state.chip.setAttribute('data-ct-signal', 'chip');
      document.body.appendChild(state.chip);
    }
    state.chip.setAttribute('data-request-id', pending.requestId);
    state.chip.setAttribute('data-error', pending.error ? '1' : '0');
    while (state.chip.firstChild) state.chip.removeChild(state.chip.firstChild);
    var title = document.createElement('b');
    title.textContent = pending.error || (pending.phase === 'composing' ? '正在翻译…' : pending.phase === 'commit-requested' || pending.phase === 'prepared' || pending.phase === 'armed' || pending.phase === 'await-evidence' ? '正在准备发送译文…' : '译文已准备 · 回车再次确认发送');
    state.chip.appendChild(title);
    if (!pending.notice) {
      addChipRow(state.chip, '原文：', pending.original, 'ct-signal-original');
      if (pending.translated) addChipRow(state.chip, '译文：', pending.translated, 'ct-signal-target');
      if (pending.back || (state.config.boxStyle !== 'compact' && state.config.boxStyle !== 'minimal')) addChipRow(state.chip, '回翻：', pending.back || '（未提供回翻）', 'ct-signal-back');
      var hint = document.createElement('i'); hint.className = pending.error ? 'ct-signal-error' : ''; hint.textContent = pending.error || 'Esc 取消；确认前可以继续编辑'; state.chip.appendChild(hint);
    } else {
      var close = document.createElement('button');
      close.type = 'button'; close.className = 'ct-signal-notice-close'; close.setAttribute('data-ct-action', 'dismiss'); close.textContent = '关闭';
      close.addEventListener('click', function (event) {
        event.preventDefault(); event.stopPropagation();
        if (state.notice === pending) { if (pending.timer) clearTimeout(pending.timer); state.notice = null; removeChip(); }
      });
      state.chip.appendChild(close);
    }
    positionChip();
  }

  /* ---------------------------- 草稿协议 ---------------------------- */
  function shouldTranslate(textValue, forced) {
    if (forced) return true;
    if (state.config.sendEnterTranslate !== false) return true;
    return Boolean(state.config.blockChinese && hasChinese(textValue));
  }
  function cancelPending(reason, notify) {
    var pending = state.pending;
    if (!pending) return false;
    if (notify !== false && !pending.cancelSent && bridgeReady()) {
      pending.cancelSent = bridge({ type: 'cancel', requestId: pending.requestId, reason: text(reason || 'cancel') });
    }
    state.pending = null;
    removeChip();
    return true;
  }
  function beginCompose(forced) {
    if (!bridgeReady()) return false;
    var composer = findComposer();
    var original = readComposerElement(composer);
    if (!composer || !original || !shouldTranslate(original, forced)) return false;
    if (state.pending) {
      if (samePendingContext(state.pending) && normalize(readComposer()) === normalize(state.pending.original) && !state.pending.commitSent) return state.pending.requestId;
      cancelPending('superseded', true);
    }
    var pending = {
      requestId: nextRequestId(), original: original, composer: composer,
      sessionKey: sessionKeyForElement(composer), translated: '', back: '', readTarget: '', phase: 'composing',
      commitSent: false, cancelSent: false, baseline: null, evidence: false, error: '', wroteTranslated: false
    };
    state.pending = pending;
    showChip();
    if (!bridge({ type: 'compose', text: original, requestId: pending.requestId })) { state.pending = null; removeChip(); return false; }
    return pending.requestId;
  }
  function requestCommit() {
    var pending = state.pending;
    if (!pending || pending.commitSent || !bridgeReady()) return Boolean(pending);
    if (!samePendingContext(pending)) { cancelPending('session-switch', true); return false; }
    var current = readComposerElement(pending.composer);
    if (normalize(current) !== normalize(pending.original)) { cancelPending('edit', true); return false; }
    if (!pending.translated) return false;
    pending.commitSent = bridge({ type: 'commit', requestId: pending.requestId });
    if (!pending.commitSent) return false;
    pending.phase = 'commit-requested';
    showChip();
    return true;
  }
  function applyDraft(payload) {
    payload = payload || {};
    var requestId = text(payload.requestId || '');
    var original = text(payload.original || '');
    var translated = text(payload.translated || '').trim();
    var readTarget = text(payload.readTarget || payload.readingTarget || '').trim();
    if (!translated) return false;
    var pending = state.pending;
    if (!pending) return false;
    if (!requestId || requestId !== pending.requestId) return false;
    if (original && normalize(original) !== normalize(pending.original)) return false;
    if (!samePendingContext(pending)) return false;
    var current = readComposerElement(pending.composer);
    if (normalize(current) !== normalize(pending.original)) return false;
    pending.translated = translated;
    pending.back = text(payload.back || '');
    pending.readTarget = readTarget;
    pending.error = '';
    pending.phase = 'ready';
    showChip();
    if (state.config.confirm === false) {
      setTimeout(function () { if (state.pending === pending && pending.phase === 'ready') requestCommit(); }, 0);
    }
    return true;
  }
  function captureOutboundSnapshot(pending) {
    if (!pending) return;
    var scopeKey = sessionKeyForElement(pending.composer);
    pending.baseline = [];
    pending.baselineSessionKey = scopeKey;
    pending.baselineCount = 0;
    pending.baselineTailKey = '';
    if (!scopeKey || scopeKey !== pending.sessionKey) return;
    var current = messageNodes();
    var position = 0;
    current.forEach(function (el) {
      if (semanticDirectionOf(el) !== 'out') return;
      if (sessionKeyForElement(el) !== scopeKey) return;
      var meta = messageMetadata(el);
      pending.baseline.push({ key: messageStablePart(el), text: normalize(readText(el)), node: el, position: position, timestamp: meta.timestamp, order: meta.order });
      position += 1;
    });
    pending.baselineCount = pending.baseline.length;
    if (pending.baseline.length) pending.baselineTailKey = pending.baseline[pending.baseline.length - 1].key;
  }
  function prepareCommit(requestId) {
    var pending = state.pending;
    if (!pending || text(requestId) !== pending.requestId || !pending.translated) return false;
    if (!samePendingContext(pending)) return false;
    if (normalize(readComposerElement(pending.composer)) !== normalize(pending.original)) return false;
    captureOutboundSnapshot(pending);
    if (!focusComposer(pending.composer) || !selectAllComposer(pending.composer)) return false;
    pending.phase = 'prepared';
    pending.error = '';
    return true;
  }
  function armSend(requestId) {
    var pending = state.pending;
    if (!pending || text(requestId) !== pending.requestId || !pending.translated) return false;
    if (!samePendingContext(pending)) return false;
    if (normalize(readComposerElement(pending.composer)) !== normalize(pending.translated)) return false;
    pending.phase = 'armed';
    pending.enterSeen = false;
    pending.wroteTranslated = true;
    return true;
  }
  function collectOutgoing(pending) {
    var result = [];
    var scopeKey = pending && text(pending.sessionKey);
    if (!scopeKey) return result;
    messageNodes().forEach(function (el) {
      if (semanticDirectionOf(el) !== 'out' || sessionKeyForElement(el) !== scopeKey) return;
      var meta = messageMetadata(el);
      result.push({ key: messageStablePart(el), text: normalize(readText(el)), node: el, position: result.length, timestamp: meta.timestamp, order: meta.order });
    });
    result.forEach(function (item, index) { item.isTail = index === result.length - 1; });
    return result;
  }
  function languageKey(value) {
    var key = normalize(value).toLowerCase().replace(/_/g, '-');
    if (/^zh(?:-|$)/.test(key)) {
      if (/zh-(?:tw|hk|mo|hant)/.test(key)) return 'zh-hant';
      return 'zh-hans';
    }
    return key;
  }
  function sameLanguage(a, b) {
    var left = languageKey(a);
    var right = languageKey(b);
    return Boolean(left && right && left === right);
  }
  function isSimplifiedChineseText(value) {
    var source = text(value).replace(/[\s\p{P}\p{S}]/gu, '');
    var chinese = (source.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    if (chinese < 2 || chinese / Math.max(1, source.length) < 0.45) return false;
    // 不把日文假名或主要外文误判为中文草稿；常规中文→外文→中文路径足够覆盖。
    return !/[\u3040-\u30ff\u31f0-\u31ff]/.test(source);
  }
  function evidenceTranslation(pending) {
    if (!pending || state.config.ownMessage === false || state.config.autoTranslate === false) return '';
    var readTarget = pending.readTarget || state.config.receiveTarget || state.config.target || '';
    var configuredTarget = state.config.receiveTarget || state.config.target || '';
    if (!sameLanguage(readTarget, configuredTarget)) return '';
    if (isSimplifiedChineseText(pending.original) && languageKey(readTarget) === 'zh-hans') return pending.original;
    if (pending.back && pending.readTarget && sameLanguage(pending.readTarget, configuredTarget)) return pending.back;
    return '';
  }
  function bindEvidenceTranslation(pending, candidate) {
    var translated = evidenceTranslation(pending);
    if (!translated || !candidate || !candidate.node || !candidate.node.isConnected) return false;
    var record = syncMessageRecord(candidate.node, 'out', candidate.text);
    if (!record) return false;
    clearTimeout(record.requestTimer);
    delete state.requested[record.id];
    record.error = '';
    record.translated = text(translated).trim();
    record.evidenceBound = true;
    state.translated[record.id] = record.translated;
    renderTranslation(record);
    return true;
  }
  function acceptEvidence(pending, candidate) {
    var alreadyBound = pending.evidence && pending.evidenceItem && pending.evidenceItem.key === candidate.key && pending.evidenceItem.node === candidate.node;
    pending.evidence = true;
    pending.evidenceItem = candidate;
    if (!alreadyBound) bindEvidenceTranslation(pending, candidate);
    return true;
  }
  function detectEvidence() {
    var pending = state.pending;
    if (!pending || pending.phase !== 'await-evidence' || !pending.baseline || !pending.translated || !samePendingSession(pending)) return false;
    if (!pending.baselineSessionKey || pending.baselineSessionKey !== pending.sessionKey) return false;
    var expected = normalize(pending.translated);
    var current = collectOutgoing(pending);
    var baselineCount = Number(pending.baselineCount);
    if (!isFinite(baselineCount) || baselineCount < 0) baselineCount = pending.baseline.length;
    function serial(value) {
      if (value == null || value === '') return null;
      var n = Number(value); return isFinite(n) ? n : null;
    }
    var last = pending.baseline[pending.baseline.length - 1];
    for (var i = 0; i < current.length; i += 1) {
      var candidate = current[i];
      if (candidate.text !== expected || !candidate.isTail) continue;
      var envelope = candidate.node.closest('[aria-labelledby^="message-accessibility-contents:"], [role="listitem"]') || messageOuter(candidate.node);
      if (envelope && envelope.querySelector('.module-message__error--outgoing, .module-message__error--paused, [data-send-status="failed"], [data-send-status="pending"]')) continue;
      // 稳定消息 ID 没变就不是新消息，送达时间/状态变化也不算新发一条。
      if (pending.baseline.some(function (item) { return item.key === candidate.key; })) continue;
      var reused = pending.baseline.some(function (item) { return item.node === candidate.node; });
      var stamp = serial(candidate.timestamp), previousStamp = last && serial(last.timestamp);
      var order = serial(candidate.order), previousOrder = last && serial(last.order);
      var newer = (stamp != null && previousStamp != null && stamp > previousStamp) ||
        (order != null && previousOrder != null && order > previousOrder);
      if (last && ((stamp != null && previousStamp != null && stamp < previousStamp) ||
                   (order != null && previousOrder != null && order < previousOrder))) continue;
      // 虚拟时间线可能在插入新行时移除最旧一行，数组长度不增长。
      // 要有明确靠后的时间/序号，或仍可见的旧尾在该条之前；否则只信正常追加。
      var afterOldTail = last && current.slice(0, i).some(function (item) { return item.key === last.key; });
      if (newer || afterOldTail || (!reused && candidate.position >= baselineCount)) return acceptEvidence(pending, candidate);
    }
    return Boolean(pending.evidence);
  }
  function sentEvidence(requestId) {
    var pending = state.pending;
    if (!pending || text(requestId) !== pending.requestId || !samePendingSession(pending)) return false;
    if (pending.phase !== 'await-evidence') return false;
    return detectEvidence();
  }
  function clearDraft(requestId, errorString) {
    var pending = state.pending;
    if (!pending || !requestId || text(requestId) !== pending.requestId) return false;
    state.pending = null;
    removeChip();
    if (errorString) {
      var notice = { notice: true, requestId: text(requestId), original: '', translated: '', back: '', phase: 'error', error: text(errorString).slice(0, 240), timer: null };
      state.notice = notice;
      showChip();
      notice.timer = setTimeout(function () {
        if (state.notice === notice) { state.notice = null; if (state.chip && state.chip.getAttribute('data-request-id') === notice.requestId) removeChip(); }
      }, 4800);
    }
    return 'ok';
  }
  function restore(value) { return writeComposer(findComposer(), text(value == null ? '' : value)) ? 'ok' : 'no-composer'; }

  /* ---------------------------- 键盘 / 点击 / 输入事件 ---------------------------- */
  function isComposerEvent(event) {
    var composer = findComposer();
    return Boolean(composer && event && event.target && (event.target === composer || composer.contains(event.target)));
  }
  function isSendButton(target) {
    if (!target || !target.closest) return null;
    var button = target.closest('button, [role="button"], [class*="send" i]');
    if (!button || (button.closest && button.closest('.ct-signal-tr, .ct-signal-chip'))) return null;
    var label = attr(button, ['aria-label', 'data-testid', 'data-action']) + ' ' + text(button.className || '') + ' ' + text(button.textContent || '');
    return /send|发送|submit/i.test(label) ? button : null;
  }
  function onKeyDown(event) {
    try { handleKeyDown(event); } catch (error) { /* 注入脚本不得影响 Signal 原生输入 */ }
  }
  /* 调试通道断开（页面重载、Signal 自己重启）时，注入脚本收不到主进程的译文。
   * 这种情况下绝不能让中文直接发出去：拦住回车并提示刷新，避免“发出的是中文原文”。 */
  function bridgeNotice(message) {
    var notice = { notice: true, requestId: 'bridge-' + Date.now(), original: '', translated: '', back: '', phase: 'error', error: text(message).slice(0, 240), timer: null };
    if (state.notice && state.notice.timer) clearTimeout(state.notice.timer);
    state.notice = notice;
    showChip();
    notice.timer = setTimeout(function () {
      if (state.notice === notice) { state.notice = null; if (!state.pending) removeChip(); }
    }, 6000);
  }
  function blockChineseWithoutBridge(event) {
    if (!isComposerEvent(event)) return false;
    var value = readComposer();
    if (!value || !shouldTranslate(value, false)) return false;
    event.preventDefault(); event.stopPropagation();
    bridgeNotice('翻译通道未连接，已阻止中文直接发出。请点标签栏的刷新按钮，或稍等几秒后重试。');
    return true;
  }
  function handleKeyDown(event) {
    if (!bridgeReady()) {
      if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) blockChineseWithoutBridge(event);
      return;
    }
    if (event.isComposing || event.keyCode === 229 || state.composing) return;
    if (event.key === 'Enter' && Date.now() - state.lastCompositionAt < 260) return;
    var pending = state.pending;
    if (event.key === 'Escape' && pending) {
      event.preventDefault(); event.stopPropagation();
      cancelPending('escape', true);
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || !isComposerEvent(event)) return;
    if (pending) {
      if (!samePendingContext(pending)) { event.preventDefault(); event.stopPropagation(); cancelPending('session-switch', true); return; }
      if (pending.phase === 'armed' || pending.phase === 'await-evidence') {
        if (normalize(readComposerElement(pending.composer)) === normalize(pending.translated) && pending.phase === 'armed') {
          pending.phase = 'await-evidence'; pending.enterSeen = true;
          return; // 仅这一回放行给 Signal 原生发送
        }
        event.preventDefault(); event.stopPropagation();
        return;
      }
      event.preventDefault(); event.stopPropagation();
      if (pending.phase === 'ready' || pending.phase === 'composing') requestCommit();
      return;
    }
    var value = readComposer();
    if (!value || !shouldTranslate(value, false)) return;
    event.preventDefault(); event.stopPropagation();
    beginCompose(false);
  }
  function onClick(event) {
    try { handleClick(event); } catch (error) { /* ignore */ }
  }
  function handleClick(event) {
    var button = isSendButton(event.target);
    if (!button) return;
    var pending = state.pending;
    if (pending) {
      if (!bridgeReady()) return;
      event.preventDefault(); event.stopPropagation();
      if (pending.phase === 'ready' || pending.phase === 'composing') requestCommit();
      return;
    }
    if (pending) return;
    var value = readComposer();
    if (!value || !shouldTranslate(value, false)) return;
    if (!bridgeReady()) {
      event.preventDefault(); event.stopPropagation();
      bridgeNotice('翻译通道未连接，已阻止中文直接发出。请点标签栏的刷新按钮，或稍等几秒后重试。');
      return;
    }
    event.preventDefault(); event.stopPropagation();
    beginCompose(false);
  }
  function onInput(event) {
    if (state.internalWrite || !state.pending || !isComposerEvent(event)) return;
    var pending = state.pending;
    var value = readComposerElement(pending.composer);
    // Signal 原生发送后通常会先清空 Quill，再异步插入出站气泡；在证据窗口内
    // 空值是发送过程，不是用户编辑，不能提前清掉 pending。
    if (pending.phase === 'await-evidence' && !value) return;
    if ((pending.phase === 'prepared' || pending.phase === 'armed' || pending.phase === 'await-evidence') && normalize(value) === normalize(pending.translated)) return;
    if (pending.phase === 'composing' && normalize(value) === normalize(pending.original)) return;
    cancelPending('edit', true);
  }
  function onCompositionStart() { state.composing = true; }
  function onCompositionEnd() { state.composing = false; state.lastCompositionAt = Date.now(); }
  function checkPendingContext() {
    var pending = state.pending;
    if (!pending) return;
    var composer = findComposer();
    if (!composer || !pending.composer || !pending.composer.isConnected) return;
    if (composer !== pending.composer || sessionKeyForElement(composer) !== pending.sessionKey) cancelPending('session-switch', true);
  }

  /* ---------------------------- 对外接口与生命周期 ---------------------------- */
  var api = {
    version: VERSION,
    readComposer: readComposer,
    focusComposer: function () { return focusComposer(); },
    selectAllComposer: function () { return selectAllComposer(); },
    removeChip: removeChip,
    scan: scan,
    beginCompose: function () { return beginCompose(true); },
    prepareCommit: prepareCommit,
    armSend: armSend,
    sentEvidence: sentEvidence,
    status: function () { return JSON.stringify({ version: VERSION, requestId: state.pending ? state.pending.requestId : '', phase: state.pending ? state.pending.phase : '', translated: Object.keys(state.translated).length, composer: Boolean(findComposer()) }); },
    applyConfig: function (config) {
      var previousOwn = state.config.ownMessage;
      var previousTarget = state.config.receiveTarget || state.config.target || '';
      var previousSource = state.config.receiveSource || state.config.source || '';
      var previousHistory = state.config.history;
      state.config = Object.assign({}, state.config, config || {});
      var nextTarget = state.config.receiveTarget || state.config.target || '';
      var nextSource = state.config.receiveSource || state.config.source || '';
      var languageChanged = previousTarget !== nextTarget || previousSource !== nextSource;
      state.configApplied = true;
      ensureStyle();
      if (languageChanged) {
        state.translationGeneration = (Number(state.translationGeneration) || 0) + 1;
        Object.keys(state.records).forEach(function (id) {
          var record = state.records[id];
          if (!record) return;
          clearTimeout(record.requestTimer);
          removeBox(record);
          delete state.requested[id];
          delete state.translated[id];
        });
        state.records = Object.create(null);
        state.nodes = Object.create(null);
        state.requested = Object.create(null);
        state.translated = Object.create(null);
        state.bootstrapped = false;
      }
      if (previousOwn !== state.config.ownMessage) {
        state.requested = Object.create(null);
        if (state.config.ownMessage === false) {
          Object.keys(state.records).forEach(function (id) {
            var record = state.records[id];
            if (!record || !record.outbound) return;
            clearTimeout(record.requestTimer);
            record.translated = ''; record.error = '';
            delete state.translated[id];
            removeBox(record);
          });
        }
      }
      if (previousTarget !== nextTarget) {
        Object.keys(state.records).forEach(function (id) {
          var record = state.records[id];
          if (!record || record.outbound) return;
          clearTimeout(record.requestTimer);
          record.translated = ''; record.error = '';
          delete state.translated[id]; delete state.requested[id];
          removeBox(record);
        });
      }
      if (previousHistory !== state.config.history && state.config.history === false) {
        Object.keys(state.records).forEach(function (id) {
          var record = state.records[id];
          if (!record || record.kind !== 'history') return;
          clearTimeout(record.requestTimer);
          delete state.requested[id];
        });
      }
      Object.keys(state.records).forEach(function (id) {
        var record = state.records[id];
        if (record && record.translated) renderTranslation(record);
      });
      scheduleScan(0);
      return 'ok';
    },
    applyDraft: applyDraft,
    clearDraft: clearDraft,
    applyTranslations: applyTranslations,
    diagnose: function () {
      var composer = findComposer();
      return JSON.stringify({
        version: VERSION,
        bridge: bridgeReady(),
        config: Boolean(state.configApplied && state.config && state.config.enabled !== false),
        composer: composer ? { tag: composer.tagName, cls: text(composer.className || '').slice(0, 160), editable: Boolean(composer.isContentEditable), testId: attr(composer, ['data-testid']) } : null,
        messages: messageNodes().length,
        translated: Object.keys(state.translated).length,
        requestId: state.pending ? state.pending.requestId : '',
        phase: state.pending ? state.pending.phase : ''
      });
    },
    restore: restore,
    destroy: function () {
      if (state.destroyed) return 'ok';
      state.destroyed = true;
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('input', onInput, true);
      document.removeEventListener('compositionstart', onCompositionStart, true);
      document.removeEventListener('compositionend', onCompositionEnd, true);
      window.removeEventListener('resize', positionChip);
      window.removeEventListener('scroll', positionChip, true);
      if (state.observer) state.observer.disconnect();
      clearTimeout(state.scanTimer); clearTimeout(state.evidenceTimer);
      removeChip();
      state.observer = null;
      return 'ok';
    }
  };

  ensureStyle();
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('input', onInput, true);
  document.addEventListener('compositionstart', onCompositionStart, true);
  document.addEventListener('compositionend', onCompositionEnd, true);
  window.addEventListener('resize', positionChip);
  window.addEventListener('scroll', positionChip, true);
  state.observer = new MutationObserver(function () {
    scheduleScan();
    if (state.pending && state.pending.phase === 'await-evidence') detectEvidence();
  });
  state.observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'data-testid', 'data-message-id', 'data-id'] });
  window.__ctSignal = api;
  scheduleScan(600);
  bridge({ type: 'ready', version: VERSION });
  return 'ok';
})();
