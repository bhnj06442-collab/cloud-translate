'use strict';

/* ============================================================
   云端翻译 · 媒体关键帧文字识别
   - 纯 Node 实现：GIF87a/89a 解码、帧合成、按处置方式还原
   - 关键帧去重（缩略采样哈希），只保留有限帧交给视觉模型
   - PNG 编码（zlib）与最近邻降采样，控制上传体积
   只处理字节流，不执行图片内任何脚本，不写入磁盘。
   ============================================================ */

const zlib = require('zlib');

const MAX_PIXELS = 2400000;
const MAX_FRAMES = 4;
const TARGET_MAX_EDGE = 900;

/* ---------------------------- CRC32 / PNG ---------------------------- */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}
/** 把 RGBA 像素编码为 PNG（无损，便于视觉模型直接读取）。 */
function encodePng(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------------------------- 降采样 ---------------------------- */
function downscale(rgba, width, height, maxEdge = TARGET_MAX_EDGE) {
  const edge = Math.max(width, height);
  if (edge <= maxEdge) return { rgba, width, height };
  const scale = maxEdge / edge;
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y += 1) {
    const sy = Math.min(height - 1, Math.floor(y / scale));
    for (let x = 0; x < outW; x += 1) {
      const sx = Math.min(width - 1, Math.floor(x / scale));
      const from = (sy * width + sx) * 4;
      const to = (y * outW + x) * 4;
      out[to] = rgba[from]; out[to + 1] = rgba[from + 1]; out[to + 2] = rgba[from + 2]; out[to + 3] = rgba[from + 3];
    }
  }
  return { rgba: out, width: outW, height: outH };
}

/* ---------------------------- GIF 解码 ---------------------------- */
function isGif(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 13 && buffer.toString('ascii', 0, 3) === 'GIF';
}

/** GIF 变体 LZW 解码，返回调色板索引序列。 */
function lzwDecode(minCodeSize, data, pixelCount) {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  const output = new Uint8Array(pixelCount);
  let prefix = new Int32Array(4096);
  let suffix = new Uint8Array(4096);
  let stack = new Uint8Array(4097);
  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let available = clearCode + 2;
  let old = -1;
  let bits = 0; let accumulator = 0; let position = 0; let written = 0;

  for (let i = 0; i < clearCode; i += 1) { prefix[i] = 0; suffix[i] = i; }
  const readCode = () => {
    while (bits < codeSize) {
      if (position >= data.length) return endCode;
      accumulator |= data[position] << bits;
      position += 1; bits += 8;
    }
    const code = accumulator & codeMask;
    accumulator >>= codeSize; bits -= codeSize;
    return code;
  };
  const reset = () => {
    available = clearCode + 2; codeSize = minCodeSize + 1; codeMask = (1 << codeSize) - 1; old = -1;
  };
  reset();
  for (;;) {
    const code = readCode();
    if (code === endCode) break;
    if (code === clearCode) { reset(); continue; }
    if (old === -1) {
      if (code >= clearCode) break;
      if (written < pixelCount) output[written++] = suffix[code];
      old = code;
      continue;
    }
    let current = code;
    let stackSize = 0;
    if (code >= available) { stack[stackSize++] = suffix[old]; current = old; }
    while (current >= clearCode) { stack[stackSize++] = suffix[current]; current = prefix[current]; }
    stack[stackSize++] = suffix[current];
    const first = stack[stackSize - 1];
    while (stackSize > 0) {
      if (written < pixelCount) output[written++] = stack[--stackSize];
      else stackSize -= 1;
    }
    if (available < 4096) {
      prefix[available] = old; suffix[available] = first; available += 1;
      if ((available & codeMask) === 0 && available < 4096) { codeSize += 1; codeMask = (1 << codeSize) - 1; }
    }
    old = code;
    if (written >= pixelCount) break;
  }
  return output;
}

function readSubBlocks(buffer, start) {
  const chunks = []; let offset = start;
  while (offset < buffer.length) {
    const size = buffer[offset]; offset += 1;
    if (!size) break;
    chunks.push(buffer.subarray(offset, offset + size));
    offset += size;
  }
  return { data: Buffer.concat(chunks), end: offset };
}

/**
 * 解码 GIF 关键帧。
 * 返回 { width, height, frames: [{ rgba, width, height, delay, index }] }
 * 帧数受 maxFrames 限制，并跳过与上一保留帧几乎相同的画面。
 */
function decodeGifFrames(buffer, { maxFrames = MAX_FRAMES } = {}) {
  if (!isGif(buffer)) return null;
  let offset = 6;
  const screenWidth = buffer.readUInt16LE(offset); offset += 2;
  const screenHeight = buffer.readUInt16LE(offset); offset += 2;
  const packed = buffer[offset]; offset += 1;
  const backgroundIndex = buffer[offset]; offset += 1;
  offset += 1; // 像素宽高比
  if (screenWidth <= 0 || screenHeight <= 0 || screenWidth * screenHeight > MAX_PIXELS) return null;
  let globalPalette = null;
  if (packed & 0x80) {
    const size = 1 << ((packed & 0x07) + 1);
    globalPalette = buffer.subarray(offset, offset + size * 3);
    offset += size * 3;
  }
  const canvas = new Uint8Array(screenWidth * screenHeight * 4);
  const frames = [];
  let control = { delay: 100, transparent: -1, disposal: 0 };
  let previousRect = null;
  let lastHash = '';

  const paletteColor = (palette, index) => {
    if (!palette) return [0, 0, 0];
    const base = index * 3;
    if (base + 2 >= palette.length) return [0, 0, 0];
    return [palette[base], palette[base + 1], palette[base + 2]];
  };
  const hashCanvas = () => {
    let hash = 0;
    const step = Math.max(4, Math.floor(canvas.length / 4096 / 4) * 4);
    for (let i = 0; i < canvas.length; i += step) hash = (hash * 31 + canvas[i]) >>> 0;
    return String(hash);
  };

  while (offset < buffer.length) {
    const marker = buffer[offset]; offset += 1;
    if (marker === 0x3b) break;
    if (marker === 0x21) {
      const label = buffer[offset]; offset += 1;
      if (label === 0xf9 && buffer[offset] === 4) {
        const flags = buffer[offset + 1];
        const delay = buffer.readUInt16LE(offset + 2);
        const transparent = buffer[offset + 4];
        control = { delay: delay || 100, transparent: flags & 1 ? transparent : -1, disposal: (flags >> 2) & 7 };
        offset += 5;
        const skip = readSubBlocks(buffer, offset); offset = skip.end;
      } else {
        const skip = readSubBlocks(buffer, offset); offset = skip.end;
      }
      continue;
    }
    if (marker !== 0x2c) break;
    const left = buffer.readUInt16LE(offset); offset += 2;
    const top = buffer.readUInt16LE(offset); offset += 2;
    const width = buffer.readUInt16LE(offset); offset += 2;
    const height = buffer.readUInt16LE(offset); offset += 2;
    const imagePacked = buffer[offset]; offset += 1;
    let palette = globalPalette;
    if (imagePacked & 0x80) {
      const size = 1 << ((imagePacked & 0x07) + 1);
      palette = buffer.subarray(offset, offset + size * 3);
      offset += size * 3;
    }
    const interlaced = Boolean(imagePacked & 0x40);
    const minCodeSize = buffer[offset]; offset += 1;
    const blocks = readSubBlocks(buffer, offset); offset = blocks.end;
    if (!palette || width <= 0 || height <= 0 || width * height > MAX_PIXELS) { control = { delay: 100, transparent: -1, disposal: 0 }; continue; }

    const indices = lzwDecode(minCodeSize, blocks.data, width * height);
    const savedRect = control.disposal === 3 ? canvas.slice() : null;
    const rowOrder = [];
    if (interlaced) {
      const passes = [[0, 8], [4, 8], [2, 4], [1, 2]];
      for (const [start, step] of passes) for (let y = start; y < height; y += step) rowOrder.push(y);
    } else {
      for (let y = 0; y < height; y += 1) rowOrder.push(y);
    }
    for (let row = 0; row < rowOrder.length; row += 1) {
      const y = rowOrder[row];
      const targetY = top + y;
      if (targetY < 0 || targetY >= screenHeight) continue;
      for (let x = 0; x < width; x += 1) {
        const targetX = left + x;
        if (targetX < 0 || targetX >= screenWidth) continue;
        const index = indices[row * width + x];
        if (control.transparent >= 0 && index === control.transparent) continue;
        const [r, g, b] = paletteColor(palette, index);
        const to = (targetY * screenWidth + targetX) * 4;
        canvas[to] = r; canvas[to + 1] = g; canvas[to + 2] = b; canvas[to + 3] = 255;
      }
    }

    const hash = hashCanvas();
    if (hash !== lastHash && frames.length < maxFrames) {
      lastHash = hash;
      frames.push({ rgba: canvas.slice(), width: screenWidth, height: screenHeight, delay: control.delay, index: frames.length });
    }

    if (control.disposal === 2) {
      for (let y = top; y < top + height && y < screenHeight; y += 1) {
        for (let x = left; x < left + width && x < screenWidth; x += 1) {
          const at = (y * screenWidth + x) * 4;
          const [r, g, b] = paletteColor(globalPalette, backgroundIndex);
          canvas[at] = r; canvas[at + 1] = g; canvas[at + 2] = b; canvas[at + 3] = 0;
        }
      }
    } else if (control.disposal === 3 && savedRect) {
      canvas.set(savedRect);
    }
    previousRect = { left, top, width, height };
    control = { delay: 100, transparent: -1, disposal: 0 };
    if (frames.length >= maxFrames) break;
  }
  return { width: screenWidth, height: screenHeight, frames, previousRect };
}

/* ---------------------------- 对外接口 ---------------------------- */
/** 把 GIF 关键帧转换成可用于视觉识别的 PNG Data URL 列表。 */
function gifToFrameDataUrls(buffer, { maxFrames = MAX_FRAMES } = {}) {
  const decoded = decodeGifFrames(buffer, { maxFrames });
  if (!decoded || !decoded.frames.length) return [];
  return decoded.frames.map((frame) => {
    const scaled = downscale(frame.rgba, frame.width, frame.height);
    return `data:image/png;base64,${encodePng(scaled.rgba, scaled.width, scaled.height).toString('base64')}`;
  });
}

/** 静态图片直接返回 Data URL；超过体积上限时拒绝，避免上传超大文件。 */
function staticImageDataUrl(buffer, mime, { maxBytes = 4 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return '';
  if (buffer.length > maxBytes) return '';
  const type = String(mime || '').toLowerCase();
  if (!/^image\/(png|jpe?g|webp)$/.test(type)) return '';
  return `data:${type === 'image/jpg' ? 'image/jpeg' : type};base64,${buffer.toString('base64')}`;
}

module.exports = { isGif, decodeGifFrames, gifToFrameDataUrls, staticImageDataUrl, encodePng, downscale };
