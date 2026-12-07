'use strict';

/* ============================================================
   云端翻译 · 主进程翻译引擎
   - 智能高速通道：Google 神经网络翻译（主线路 + 备用线路自动切换）
   - 自定义 AI 大模型：OpenAI 兼容接口（密钥仅保存在主进程，使用系统加密）
   - 所有请求通过 Electron net.fetch 发出，自动跟随 Windows 系统代理
   ============================================================ */

const fs = require('fs');
const path = require('path');

const LANGUAGES = [
  { id: 'auto', name: '自动检测', code: 'auto', ai: 'the detected source language' },
  { id: 'zh-CN', name: '中文（简体）', code: 'zh-CN', ai: 'Simplified Chinese' },
  { id: 'zh-TW', name: '中文（繁体）', code: 'zh-TW', ai: 'Traditional Chinese' },
  { id: 'en-US', name: '英语（美式）', code: 'en', variant: 'us', ai: 'American English (US spelling and natural US expressions)' },
  { id: 'en-GB', name: '英语（英式）', code: 'en', variant: 'gb', ai: 'British English (UK spelling and natural UK expressions)' },
  { id: 'en', name: '英语（通用）', code: 'en', ai: 'standard international English' },
  { id: 'ja', name: '日语', code: 'ja', ai: 'Japanese' },
  { id: 'ko', name: '韩语', code: 'ko', ai: 'Korean' },
  { id: 'es', name: '西班牙语', code: 'es', ai: 'Spanish' },
  { id: 'pt', name: '葡萄牙语', code: 'pt', ai: 'Portuguese' },
  { id: 'fr', name: '法语', code: 'fr', ai: 'French' },
  { id: 'de', name: '德语', code: 'de', ai: 'German' },
  { id: 'it', name: '意大利语', code: 'it', ai: 'Italian' },
  { id: 'ru', name: '俄语', code: 'ru', ai: 'Russian' },
  { id: 'ar', name: '阿拉伯语', code: 'ar', ai: 'Arabic' },
  { id: 'th', name: '泰语', code: 'th', ai: 'Thai' },
  { id: 'vi', name: '越南语', code: 'vi', ai: 'Vietnamese' },
  { id: 'id', name: '印尼语', code: 'id', ai: 'Indonesian' },
  { id: 'ms', name: '马来语', code: 'ms', ai: 'Malay' },
  { id: 'tl', name: '菲律宾语', code: 'tl', ai: 'Filipino' },
  { id: 'hi', name: '印地语', code: 'hi', ai: 'Hindi' },
  { id: 'tr', name: '土耳其语', code: 'tr', ai: 'Turkish' },
  { id: 'nl', name: '荷兰语', code: 'nl', ai: 'Dutch' },
  { id: 'pl', name: '波兰语', code: 'pl', ai: 'Polish' },
  { id: 'uk', name: '乌克兰语', code: 'uk', ai: 'Ukrainian' },
  { id: 'fa', name: '波斯语', code: 'fa', ai: 'Persian' },
  { id: 'he', name: '希伯来语', code: 'iw', ai: 'Hebrew' },
  { id: 'bn', name: '孟加拉语', code: 'bn', ai: 'Bengali' },
  { id: 'ur', name: '乌尔都语', code: 'ur', ai: 'Urdu' },
  { id: 'km', name: '高棉语', code: 'km', ai: 'Khmer' },
  { id: 'my', name: '缅甸语', code: 'my', ai: 'Burmese' },
  { id: 'lo', name: '老挝语', code: 'lo', ai: 'Lao' }
];
const LANGUAGE_MAP = new Map(LANGUAGES.map((item) => [item.id, item]));

const CHANNELS = [
  { id: 'ai', name: 'AI 大模型翻译', detail: '默认通道 · OpenAI 兼容接口，未配置或不可用时自动使用智能高速通道' },
  { id: 'smart', name: '智能高速通道', detail: 'Google 神经网络翻译 · 主备线路自动切换' },
  { id: 'google', name: 'Google 神经网络翻译', detail: '固定使用 Google 翻译主线路' }
];

/* ---------------------------- 英式 / 美式拼写 ---------------------------- */
const UK_US_PAIRS = [
  ['colour', 'color'], ['colours', 'colors'], ['coloured', 'colored'], ['colourful', 'colorful'], ['favour', 'favor'], ['favours', 'favors'], ['favourite', 'favorite'], ['favourites', 'favorites'], ['favourable', 'favorable'],
  ['honour', 'honor'], ['honoured', 'honored'], ['humour', 'humor'], ['labour', 'labor'], ['neighbour', 'neighbor'], ['neighbours', 'neighbors'], ['neighbourhood', 'neighborhood'], ['behaviour', 'behavior'], ['behaviours', 'behaviors'],
  ['flavour', 'flavor'], ['flavours', 'flavors'], ['harbour', 'harbor'], ['rumour', 'rumor'], ['rumours', 'rumors'], ['endeavour', 'endeavor'], ['savour', 'savor'], ['vapour', 'vapor'], ['armour', 'armor'], ['glamour', 'glamor'],
  ['centre', 'center'], ['centres', 'centers'], ['metre', 'meter'], ['metres', 'meters'], ['kilometre', 'kilometer'], ['kilometres', 'kilometers'], ['litre', 'liter'], ['litres', 'liters'], ['theatre', 'theater'], ['fibre', 'fiber'],
  ['organise', 'organize'], ['organised', 'organized'], ['organising', 'organizing'], ['organisation', 'organization'], ['organisations', 'organizations'], ['realise', 'realize'], ['realised', 'realized'], ['realising', 'realizing'],
  ['recognise', 'recognize'], ['recognised', 'recognized'], ['apologise', 'apologize'], ['apologised', 'apologized'], ['analyse', 'analyze'], ['analysed', 'analyzed'], ['criticise', 'criticize'], ['emphasise', 'emphasize'],
  ['prioritise', 'prioritize'], ['minimise', 'minimize'], ['maximise', 'maximize'], ['summarise', 'summarize'], ['customise', 'customize'], ['customised', 'customized'], ['finalise', 'finalize'], ['finalised', 'finalized'],
  ['memorise', 'memorize'], ['specialise', 'specialize'], ['specialised', 'specialized'], ['utilise', 'utilize'], ['optimise', 'optimize'], ['optimised', 'optimized'], ['authorise', 'authorize'], ['authorised', 'authorized'],
  ['travelled', 'traveled'], ['travelling', 'traveling'], ['traveller', 'traveler'], ['travellers', 'travelers'], ['cancelled', 'canceled'], ['cancelling', 'canceling'], ['labelled', 'labeled'], ['modelling', 'modeling'],
  ['defence', 'defense'], ['offence', 'offense'], ['licence', 'license'], ['catalogue', 'catalog'], ['programme', 'program'], ['programmes', 'programs'], ['grey', 'gray'], ['jewellery', 'jewelry'], ['aluminium', 'aluminum'],
  ['enrol', 'enroll'], ['fulfil', 'fulfill'], ['skilful', 'skillful'], ['ageing', 'aging'], ['judgement', 'judgment'], ['manoeuvre', 'maneuver'], ['pyjamas', 'pajamas'], ['sceptical', 'skeptical'], ['mould', 'mold'], ['moustache', 'mustache']
];
const UK_TO_US = new Map(UK_US_PAIRS);
const US_TO_UK = new Map(UK_US_PAIRS.map(([uk, us]) => [us, uk]));
function keepCase(source, replacement) {
  if (source === source.toUpperCase()) return replacement.toUpperCase();
  if (source[0] === source[0].toUpperCase()) return replacement[0].toUpperCase() + replacement.slice(1);
  return replacement;
}
function applyEnglishVariant(text, variant) {
  const map = variant === 'us' ? UK_TO_US : variant === 'gb' ? US_TO_UK : null;
  if (!map) return text;
  return String(text).replace(/[A-Za-z]+/g, (word) => { const hit = map.get(word.toLowerCase()); return hit ? keepCase(word, hit) : word; });
}

/* ---------------------------- 标点规则（仅发送译文） ---------------------------- */
function applyPunctuationRules(text, options = {}) {
  let output = String(text);
  if (options.noPunctuation) {
    output = output
      .replace(/[.,!?;:…"“”()（）[\]{}<>《》【】，。！？；：、·~～]/g, ' ')
      .replace(/(^|\s)['‘’]+|['‘’]+(?=\s|$)/g, '$1')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim();
  } else if (options.stripPeriod) {
    output = output.replace(/(?<![.。])[.。]\s*$/u, '').trimEnd();
  }
  return output;
}

/* ---------------------------- 工具函数 ---------------------------- */
function countChars(text) { return Array.from(String(text || '').replace(/\s+/g, ' ').trim()).length; }
const EMOJI_ONLY_RE = /[\p{Extended_Pictographic}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]/gu;
function emojiOf(text) {
  const value = String(text || '');
  // 组合表情（肤色、ZWJ 家庭表情）按字素簇整体处理，避免补回时被拆散。
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const out = [];
    for (const { segment } of new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(value)) {
      if (/[\p{Extended_Pictographic}]/u.test(segment)) out.push(segment);
    }
    return out;
  }
  return value.match(EMOJI_ONLY_RE) || [];
}
/* 部分翻译线路会把表情符号直接丢掉：译文里一个表情都没有、原文有时，把原文表情补回末尾。 */
function keepEmoji(source, output) {
  const wanted = emojiOf(source);
  if (!wanted.length || !String(output || '').trim()) return output;
  if (emojiOf(output).length) return output;
  return `${String(output).trimEnd()} ${wanted.join('')}`.trim();
}
function baseCode(code) { return String(code || '').toLowerCase().split('-')[0].replace('iw', 'he'); }
function splitForTranslation(text, limit = 1800) {
  const source = String(text);
  if (source.length <= limit) return [source];
  const parts = []; let buffer = '';
  for (const piece of source.split(/(?<=[\n.!?。！？])/u)) {
    if ((buffer + piece).length > limit && buffer) { parts.push(buffer); buffer = ''; }
    if (piece.length > limit) { for (let index = 0; index < piece.length; index += limit) parts.push(piece.slice(index, index + limit)); }
    else buffer += piece;
  }
  if (buffer) parts.push(buffer);
  return parts;
}

class TranslatorEngine {
  constructor({ net, safeStorage, userDataDir }) {
    this.net = net;
    this.safeStorage = safeStorage;
    this.configFile = path.join(userDataDir, 'translator-config.json');
    this.cacheFile = path.join(userDataDir, 'translation-cache.json');
    this.cache = new Map();
    this.cacheLimit = 6000;
    this.cacheTimer = null;
    this.active = 0;
    this.queue = [];
    this.maxConcurrent = 8;
    this.inflight = new Map();
    this.timeouts = { google: 8000, backup: 8000, ai: 15000, hedgeMs: 1800 };
    this.stats = { requests: 0, failures: 0, lastLatencyMs: 0, lastChannel: '' };
    this.config = this.loadConfig();
    if (this.pendingConfigSave) { this.pendingConfigSave = false; this.saveConfig(); }
    this.loadCache();
  }

  /* ---------- 配置 ---------- */
  loadConfig() {
    const fallback = { channel: 'ai', channelPolicy: 2, ai: { endpoint: '', model: '', apiKeyEncrypted: '', apiKeyPlain: '' } };
    try {
      const raw = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
      const merged = { ...fallback, ...raw, ai: { ...fallback.ai, ...(raw.ai || {}) } };
      // 默认通道统一改为 AI 大模型翻译（v1.0.48 起），旧配置迁移一次。
      if (raw.channelPolicy !== 2) { merged.channel = 'ai'; merged.channelPolicy = 2; this.pendingConfigSave = true; }
      return merged;
    } catch { return fallback; }
  }
  saveConfig() {
    try {
      fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
      const temp = `${this.configFile}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.config, null, 2), { mode: 0o600 });
      fs.renameSync(temp, this.configFile);
    } catch { /* 配置写入失败时继续使用内存配置 */ }
  }
  aiApiKey() {
    const ai = this.config.ai || {};
    if (ai.apiKeyEncrypted && this.safeStorage?.isEncryptionAvailable?.()) {
      try { return this.safeStorage.decryptString(Buffer.from(ai.apiKeyEncrypted, 'base64')); } catch { return ''; }
    }
    return ai.apiKeyPlain || '';
  }
  publicConfig() {
    const ai = this.config.ai || {};
    return {
      channel: CHANNELS.some((item) => item.id === this.config.channel) ? this.config.channel : 'ai',
      channels: CHANNELS,
      languages: LANGUAGES.map(({ id, name }) => ({ id, name })),
      ai: { endpoint: ai.endpoint || '', model: ai.model || '', hasKey: Boolean(this.aiApiKey()) },
      aiReady: this.aiReady(),
      stats: { ...this.stats }
    };
  }
  aiReady() { const ai = this.config.ai || {}; return Boolean(ai.endpoint && ai.model && this.aiApiKey()); }
  updateConfig(patch = {}) {
    if (patch.channel && CHANNELS.some((item) => item.id === patch.channel)) this.config.channel = patch.channel;
    if (patch.ai && typeof patch.ai === 'object') {
      const ai = { ...(this.config.ai || {}) };
      if (typeof patch.ai.endpoint === 'string') {
        const endpoint = patch.ai.endpoint.trim();
        if (endpoint) {
          let url; try { url = new URL(endpoint); } catch { return { ok: false, error: 'AI 服务地址无效' }; }
          if (url.protocol !== 'https:') return { ok: false, error: 'AI 服务地址必须使用 HTTPS' };
        }
        ai.endpoint = endpoint;
      }
      if (typeof patch.ai.model === 'string') ai.model = patch.ai.model.trim().slice(0, 120);
      if (typeof patch.ai.apiKey === 'string' && patch.ai.apiKey.trim()) {
        const key = patch.ai.apiKey.trim();
        if (this.safeStorage?.isEncryptionAvailable?.()) { ai.apiKeyEncrypted = this.safeStorage.encryptString(key).toString('base64'); ai.apiKeyPlain = ''; }
        else { ai.apiKeyPlain = key; ai.apiKeyEncrypted = ''; }
      }
      if (patch.ai.clearKey) { ai.apiKeyEncrypted = ''; ai.apiKeyPlain = ''; }
      this.config.ai = ai;
    }
    this.saveConfig();
    return { ok: true, config: this.publicConfig() };
  }

  /* ---------- 缓存 ---------- */
  loadCache() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (Array.isArray(raw)) raw.slice(-this.cacheLimit).forEach(([key, value]) => { if (typeof key === 'string' && value && typeof value.text === 'string') this.cache.set(key, value); });
    } catch { /* 首次运行没有缓存 */ }
  }
  scheduleCacheSave() {
    clearTimeout(this.cacheTimer);
    this.cacheTimer = setTimeout(() => this.flushCache(), 1500);
  }
  flushCache() {
    clearTimeout(this.cacheTimer); this.cacheTimer = null;
    try {
      const temp = `${this.cacheFile}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(Array.from(this.cache.entries()).slice(-this.cacheLimit)));
      fs.renameSync(temp, this.cacheFile);
    } catch { /* 缓存写入失败不影响翻译 */ }
  }
  cacheKey(channel, source, target, options, text) { return `${channel}|${source}|${target}|${options.noPunctuation ? 1 : 0}${options.stripPeriod ? 1 : 0}|${text}`; }
  readCache(key) {
    const hit = this.cache.get(key);
    if (!hit) return null;
    this.cache.delete(key); this.cache.set(key, hit);
    return hit;
  }
  writeCache(key, value) {
    this.cache.set(key, value);
    while (this.cache.size > this.cacheLimit) this.cache.delete(this.cache.keys().next().value);
    this.scheduleCacheSave();
  }
  clearCache() { this.cache.clear(); this.flushCache(); return { ok: true }; }

  /* ---------- 并发控制 ---------- */
  schedule(task) {
    return new Promise((resolve, reject) => {
      const run = async () => {
        this.active += 1;
        try { resolve(await task()); } catch (error) { reject(error); }
        finally { this.active -= 1; const next = this.queue.shift(); if (next) next(); }
      };
      if (this.active < this.maxConcurrent) run(); else this.queue.push(run);
    });
  }

  async fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.net.fetch(url, { ...options, signal: controller.signal });
      return response;
    } finally { clearTimeout(timer); }
  }

  /* ---------- Google 主线路 ---------- */
  async googlePrimary(text, source, target) {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&dt=t&dj=1&ie=UTF-8&oe=UTF-8`;
    const response = await this.fetchWithTimeout(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: `q=${encodeURIComponent(text)}` }, this.timeouts.google);
    if (!response.ok) throw new Error(`Google 翻译返回 ${response.status}`);
    const data = await response.json();
    const translated = (data.sentences || []).map((item) => item.trans || '').join('');
    if (!translated.trim()) throw new Error('Google 翻译返回空结果');
    return { text: translated, detected: data.src || source };
  }
  /* ---------- Google 备用线路 ---------- */
  async googleBackup(text, source, target) {
    const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&q=${encodeURIComponent(text)}`;
    const response = await this.fetchWithTimeout(url, { method: 'GET' }, this.timeouts.backup);
    if (!response.ok) throw new Error(`备用线路返回 ${response.status}`);
    const data = await response.json();
    const first = Array.isArray(data) ? data[0] : null;
    const translated = Array.isArray(first) ? first[0] : typeof first === 'string' ? first : '';
    if (!String(translated || '').trim()) throw new Error('备用线路返回空结果');
    return { text: String(translated), detected: Array.isArray(first) ? first[1] || source : source };
  }
  /** 主线路先发；超过 hedgeMs 仍未返回或失败时并行启动备用线路，取最先成功的结果。 */
  hedgedGoogle(chunk, source, target) {
    return new Promise((resolve, reject) => {
      let settled = false; let failures = 0; let backupStarted = false; let hedgeTimer = null;
      const done = (result, line) => { if (settled) return; settled = true; clearTimeout(hedgeTimer); this.stats.lastChannel = line; resolve(result); };
      const fail = (error) => { failures += 1; if (!backupStarted) startBackup(); if (failures >= 2 && !settled) { settled = true; clearTimeout(hedgeTimer); reject(error); } };
      const startBackup = () => { if (backupStarted || settled) return; backupStarted = true; this.googleBackup(chunk, source, target).then((result) => done(result, 'google-backup'), fail); };
      this.googlePrimary(chunk, source, target).then((result) => done(result, 'google-primary'), fail);
      hedgeTimer = setTimeout(startBackup, this.timeouts.hedgeMs);
    });
  }
  async translateGoogle(text, source, target, allowBackup) {
    const chunks = splitForTranslation(text);
    // 长消息分段并行翻译，按原顺序拼接。
    const results = await Promise.all(chunks.map(async (chunk) => {
      if (allowBackup) return this.hedgedGoogle(chunk, source, target);
      const result = await this.googlePrimary(chunk, source, target); this.stats.lastChannel = 'google-primary'; return result;
    }));
    let detected = source;
    for (const result of results) { if (result.detected && detected === 'auto') detected = result.detected; }
    return { text: results.map((result) => result.text).join(''), detected };
  }
  /** 启动后预热翻译线路的 TLS 连接，首条消息翻译不再等待握手。 */
  warmup() {
    const targets = ['https://translate.googleapis.com/', 'https://clients5.google.com/'];
    const ai = this.config.ai || {};
    try { if (this.aiReady()) targets.push(new URL(ai.endpoint).origin + '/'); } catch { /* 地址无效时忽略 */ }
    return Promise.allSettled(targets.map((url) => this.fetchWithTimeout(url, { method: 'HEAD' }, 4000).catch(() => null)));
  }
  /* ---------- 自定义 AI 大模型 ---------- */
  async translateAi(text, sourceInfo, targetInfo) {
    const ai = this.config.ai || {}; const apiKey = this.aiApiKey();
    if (!ai.endpoint || !ai.model || !apiKey) throw new Error('自定义 AI 大模型尚未配置完整');
    const endpoint = /\/chat\/completions\/?$/.test(ai.endpoint) ? ai.endpoint : `${ai.endpoint.replace(/\/$/, '')}/chat/completions`;
    const system = `You are a professional chat translation engine. Translate the user's message from ${sourceInfo.ai} into ${targetInfo.ai}. Keep the meaning, tone, emoji, numbers, names and line breaks. Output only the translation without quotes or explanations.`;
    const response = await this.fetchWithTimeout(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model: ai.model, temperature: 0.2, messages: [{ role: 'system', content: system }, { role: 'user', content: text }] }) }, this.timeouts.ai);
    const data = await response.json().catch(() => ({}));
    const translated = data?.choices?.[0]?.message?.content?.trim();
    if (!response.ok || !translated) throw new Error(data?.error?.message || `AI 服务返回 ${response.status}`);
    this.stats.lastChannel = 'ai';
    return { text: translated, detected: sourceInfo.code, via: 'ai' };
  }

  /** 通用 AI 对话：仅使用用户自己配置的 OpenAI 兼容接口，密钥不出主进程。 */
  async aiChat(messages, { temperature = 0.3, maxTokens = 1200, timeoutMs = 30000 } = {}) {
    const ai = this.config.ai || {}; const apiKey = this.aiApiKey();
    if (!ai.endpoint || !ai.model || !apiKey) {
      const error = new Error('尚未配置 AI 大模型接口，请到“设置 · AI 翻译设置”填写服务地址、模型和密钥');
      error.code = 'AI_NOT_CONFIGURED';
      throw error;
    }
    const endpoint = /\/chat\/completions\/?$/.test(ai.endpoint) ? ai.endpoint : `${ai.endpoint.replace(/\/$/, '')}/chat/completions`;
    const response = await this.fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: ai.model, temperature, max_tokens: maxTokens, messages })
    }, Math.max(8000, Number(timeoutMs) || 30000));
    const data = await response.json().catch(() => ({}));
    const content = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!response.ok || !content) throw new Error(data?.error?.message || `AI 服务返回 ${response.status}`);
    return content;
  }

  /**
   * 从图片或动图关键帧中识别文字。
   * 只把降采样后的关键帧交给视觉模型，帧数和体积由调用方限制。
   */
  async extractTextFromImages(images, { hint = '' } = {}) {
    const list = (Array.isArray(images) ? images : []).filter((item) => /^data:image\/(png|jpeg|webp);base64,/i.test(String(item || ''))).slice(0, 4);
    if (!list.length) return { ok: false, error: '没有可识别的图片帧' };
    const parts = [{ type: 'text', text: `请识别这些图片帧中出现的全部文字，按阅读顺序输出纯文本。${hint ? `背景提示：${hint}。` : ''}只输出识别到的文字，不要翻译、不要解释、不要补充图片描述；如果没有文字就输出 EMPTY。` }];
    for (const image of list) parts.push({ type: 'image_url', image_url: { url: image } });
    try {
      const text = await this.aiChat([
        { role: 'system', content: '你是一个精准的图片文字识别引擎。只输出图片中的文字内容。' },
        { role: 'user', content: parts }
      ], { temperature: 0, maxTokens: 1200 });
      const cleaned = text.replace(/^EMPTY$/i, '').trim();
      return { ok: true, text: cleaned, frames: list.length };
    } catch (error) {
      return { ok: false, error: error?.message || '图片文字识别失败', code: error?.code || '' };
    }
  }

  /** 生成一条可直接发送的聊天回复，语言与目标发送语言一致。 */
  async suggestReply({ text, targetName = 'English', instruction = '' } = {}) {
    const source = String(text || '').trim().slice(0, 4000);
    if (!source) return { ok: false, error: '没有可回复的内容' };
    try {
      const reply = await this.aiChat([
        { role: 'system', content: `你是聊天回复助手。根据对方消息写一条自然、简洁、礼貌的回复，语言必须是 ${targetName}。只输出回复正文，不要引号、不要解释、不要加前缀。${instruction ? `额外要求：${instruction}` : ''}` },
        { role: 'user', content: source }
      ], { temperature: 0.6, maxTokens: 400, timeoutMs: 25000 });
      return { ok: true, text: reply.replace(/^["“]|["”]$/g, '').trim() };
    } catch (error) {
      return { ok: false, error: error?.message || 'AI 回复生成失败', code: error?.code || '' };
    }
  }

  /**
   * 翻译入口。返回 { ok, text, detected, cached, chars, channel, ticket? }。
   * reserve(chars) 可以是同步或异步函数，在真正发起网络请求前调用，返回 { ok, commit, release }。
   * defer=true 时成功后不提交扣费，而是把 ticket 交给调用方：消息确认发出后 commit，取消或未发出时 release。
   * chargeCached=true 时即使命中缓存也预占字符（发送类消息按实际发出计费，避免取消后重试免费发出）。
   */
  async translate({ text, source = 'auto', target = 'zh-CN', options = {}, force = false, channel: channelOverride, reserve, defer = false, chargeCached = false }) {
    const clean = String(text || '').replace(/\r\n/g, '\n').trim();
    if (!clean) return { ok: false, error: '没有需要翻译的内容' };
    if (clean.length > 8000) return { ok: false, error: '单条消息超过 8000 字符，请拆分后再翻译' };
    const sourceInfo = LANGUAGE_MAP.get(source) || LANGUAGE_MAP.get('auto');
    const targetInfo = LANGUAGE_MAP.get(target) || LANGUAGE_MAP.get('zh-CN');
    if (targetInfo.id === 'auto') return { ok: false, error: '目标语言不能是自动检测' };
    let channel = channelOverride || this.config.channel || 'ai';
    if (channel === 'ai' && !this.aiReady()) channel = 'smart';
    const key = this.cacheKey(channel, sourceInfo.id, targetInfo.id, options, clean);
    const chars = countChars(clean);
    const takeTicket = async () => {
      if (!reserve) return { ok: true };
      try { return (await reserve(chars)) || { ok: false, error: '额度服务无响应' }; }
      catch (error) { return { ok: false, error: error?.message || '额度服务无响应' }; }
    };
    const finish = (ticket, payload) => {
      if (defer && ticket.ok && (ticket.commit || ticket.release)) return { ...payload, ticket };
      ticket.commit?.();
      return payload;
    };
    if (!force) {
      const hit = this.readCache(key);
      if (hit) {
        if (!chargeCached) return { ok: true, text: hit.text, detected: hit.detected, cached: true, chars: 0, channel };
        const ticket = await takeTicket();
        if (!ticket.ok) return { ok: false, error: ticket.error || '字符额度不足', quota: true };
        return finish(ticket, { ok: true, text: hit.text, detected: hit.detected, cached: true, chars, channel });
      }
    }
    const ticket = await takeTicket();
    if (!ticket.ok) return { ok: false, error: ticket.error || '字符额度不足', quota: true };
    const startedAt = Date.now();
    try {
      // 同一段文字同时被多处请求（例如多开同一聊天）时只发一次网络请求。
      let job = force ? null : this.inflight.get(key);
      if (!job) {
        job = this.schedule(async () => {
          if (channel === 'ai') {
            try { return await this.translateAi(clean, sourceInfo, targetInfo); }
            catch { return this.translateGoogle(clean, sourceInfo.code, targetInfo.code, true); }
          }
          return this.translateGoogle(clean, sourceInfo.code, targetInfo.code, channel === 'smart');
        });
        if (!force) { this.inflight.set(key, job); job.then(() => this.inflight.delete(key), () => this.inflight.delete(key)); }
      }
      const result = await job;
      let output = result.text.replace(/\s+$/u, '');
      if (targetInfo.variant) output = applyEnglishVariant(output, targetInfo.variant);
      output = applyPunctuationRules(output, options);
      output = keepEmoji(clean, output);
      const detected = baseCode(result.detected || sourceInfo.code);
      const usedChannel = channel === 'ai' && result.via !== 'ai' ? 'smart' : channel;
      this.stats.requests += 1; this.stats.lastLatencyMs = Date.now() - startedAt;
      const sameLanguage = detected && detected !== 'auto' && detected === baseCode(targetInfo.code) && !targetInfo.variant && !options.noPunctuation && !options.stripPeriod;
      if (usedChannel === channel) this.writeCache(key, { text: output, detected, at: Date.now() });
      return finish(ticket, { ok: true, text: output, detected, sameLanguage, cached: false, chars, channel: usedChannel, latencyMs: this.stats.lastLatencyMs });
    } catch (error) {
      ticket.release?.();
      this.stats.failures += 1;
      const message = error?.name === 'AbortError' ? '翻译请求超时，请检查网络或代理' : (error?.message || '翻译失败');
      return { ok: false, error: message };
    }
  }
}

module.exports = { TranslatorEngine, LANGUAGES, CHANNELS, applyEnglishVariant, applyPunctuationRules, countChars, keepEmoji, emojiOf };
