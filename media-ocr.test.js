'use strict';
// GIF 关键帧解码专项测试：验证帧数、尺寸、去重、PNG 输出与静态图直通。
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const media = require('./media-ocr.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-media-'));
const gifPath = path.join(tmp, 'frames.gif');
const stillPath = path.join(tmp, 'still.png');

function makeAssets() {
  // 用 Python/Pillow 现场生成 GIF 与静态图，仓库里不保存二进制夹具。
  const script = `
from PIL import Image, ImageDraw
frames = []
for i, text in enumerate(['HELLO', 'WORLD', 'GIF', 'OCR']):
    img = Image.new('RGB', (240, 90), (10, 20 + i * 20, 40))
    ImageDraw.Draw(img).text((14, 30), text, fill=(255, 255, 255))
    frames.append(img)
frames[0].save(${JSON.stringify(gifPath)}, save_all=True, append_images=frames[1:], duration=120, loop=0)
Image.new('RGB', (120, 60), (0, 0, 0)).save(${JSON.stringify(stillPath)})
`;
  execFileSync('python3', ['-c', script], { stdio: 'inherit' });
}

test('GIF 关键帧解码', async (t) => {
  makeAssets();
  const buffer = fs.readFileSync(gifPath);

  await t.test('识别 GIF 魔数与帧数尺寸', () => {
    assert.strictEqual(media.isGif(buffer), true);
    const decoded = media.decodeGifFrames(buffer, { maxFrames: 8 });
    assert.strictEqual(decoded.width, 240);
    assert.strictEqual(decoded.height, 90);
    assert.strictEqual(decoded.frames.length, 4);
    assert.strictEqual(decoded.frames[0].rgba.length, 240 * 90 * 4);
  });

  await t.test('导出关键帧为 PNG 数据地址', async () => {
    const frames = await media.gifToFrameDataUrls(buffer, { maxFrames: 4 });
    assert.ok(frames.length >= 1 && frames.length <= 4, `帧数异常：${frames.length}`);
    for (const frame of frames) {
      assert.match(frame, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
      const png = Buffer.from(frame.split(',')[1], 'base64');
      assert.strictEqual(png.slice(1, 4).toString('ascii'), 'PNG');
    }
  });

  await t.test('帧数上限生效', async () => {
    const frames = await media.gifToFrameDataUrls(buffer, { maxFrames: 2 });
    assert.ok(frames.length <= 2, `超过上限：${frames.length}`);
  });

  await t.test('静态图直接转数据地址且非 GIF 判定正确', () => {
    const still = fs.readFileSync(stillPath);
    assert.strictEqual(media.isGif(still), false);
    const dataUrl = media.staticImageDataUrl(still, 'image/png');
    assert.match(dataUrl, /^data:image\/png;base64,/);
  });
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });
