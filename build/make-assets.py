#!/usr/bin/env python3
"""生成「云端翻译」图标与安装器位图（赛博科技蓝，纯 PIL）。"""
import os
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.abspath(__file__))
PROJ = os.path.dirname(ROOT)
ASSETS = os.path.join(PROJ, "assets")
NSIS_DIR = os.path.join(ROOT, "installer")
CONCEPT_ICON = os.path.join(ASSETS, "cloud-ancient-concept.png")
os.makedirs(ASSETS, exist_ok=True)
os.makedirs(NSIS_DIR, exist_ok=True)

S = 1024
CYAN = (0, 224, 255)
BLUE = (47, 107, 255)
DEEP = (6, 12, 24)
INK = (4, 9, 18)


def rounded_mask(size, radius):
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def diag_gradient(size, c1, c2):
    base = Image.new("RGB", (size, size), c1)
    top = Image.new("RGB", (size, size), c2)
    mask = Image.new("L", (size, size), 0)
    px = mask.load()
    for y in range(size):
        for x in range(size):
            px[x, y] = int(255 * min(1, (x / size) * 0.45 + (y / size) * 0.55))
    base.paste(top, (0, 0), mask)
    return base


def font(size, bold=True):
    cands = [
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc" if bold else "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for c in cands:
        if os.path.exists(c):
            try:
                return ImageFont.truetype(c, size)
            except Exception:
                pass
    return ImageFont.load_default()


def make_icon(size=S):
    if os.path.exists(CONCEPT_ICON):
        # 采用古风云端概念图作为品牌主图，并以圆角透明蒙版适配窗口、托盘和 ICO。
        concept = Image.open(CONCEPT_ICON).convert("RGBA")
        concept.thumbnail((size, size), Image.Resampling.LANCZOS)
        canvas = Image.new("RGBA", (size, size), INK + (255,))
        canvas.alpha_composite(concept, ((size - concept.width) // 2, (size - concept.height) // 2))
        canvas.putalpha(rounded_mask(size, int(size * 0.18)))
        return canvas

    # 深色底板与柔和的蓝色光晕
    bg = Image.new("RGBA", (size, size), INK + (255,))
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse(
        [size * 0.06, size * 0.06, size * 0.94, size * 0.94], fill=(0, 90, 160, 120)
    )
    glow = glow.filter(ImageFilter.GaussianBlur(size * 0.12))
    bg = Image.alpha_composite(bg, glow)

    # 科技网格背景
    grid = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    step = size // 12
    for i in range(1, 12):
        a = 16 if i % 3 else 26
        gd.line([(i * step, 0), (i * step, size)], fill=(0, 200, 255, a), width=max(1, size // 512))
        gd.line([(0, i * step), (size, i * step)], fill=(0, 200, 255, a), width=max(1, size // 512))
    bg = Image.alpha_composite(bg, grid)

    # 云朵轮廓：底部圆角主体配合三个柔和的顶部云瓣
    cloud_mask = Image.new("L", (size, size), 0)
    cm = ImageDraw.Draw(cloud_mask)
    x0, y0, x1, y1 = [int(v * size) for v in (0.16, 0.37, 0.84, 0.76)]
    cm.rounded_rectangle([x0, y0, x1, y1], radius=int(size * 0.12), fill=255)
    cm.ellipse([int(size * 0.20), int(size * 0.25), int(size * 0.52), int(size * 0.67)], fill=255)
    cm.ellipse([int(size * 0.38), int(size * 0.13), int(size * 0.72), int(size * 0.68)], fill=255)
    cm.ellipse([int(size * 0.58), int(size * 0.30), int(size * 0.88), int(size * 0.70)], fill=255)

    # 云朵渐变填充
    grad = diag_gradient(size, CYAN, BLUE).convert("RGBA")
    cloud = Image.composite(grad, Image.new("RGBA", (size, size), (0, 0, 0, 0)), cloud_mask)

    # 云朵外发光
    halo = cloud.filter(ImageFilter.GaussianBlur(size * 0.045))
    halo = Image.composite(
        Image.new("RGBA", (size, size), (0, 210, 255, 255)),
        Image.new("RGBA", (size, size), (0, 0, 0, 0)),
        halo.split()[3].point(lambda a: int(a * 0.55)),
    )
    bg = Image.alpha_composite(bg, halo)
    bg = Image.alpha_composite(bg, cloud)

    # 简洁的翻译/连接线条
    detail = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    dd = ImageDraw.Draw(detail)
    w = max(3, int(size * 0.014))
    dd.line([(int(size * 0.31), int(size * 0.58)), (int(size * 0.69), int(size * 0.58))], fill=INK + (185,), width=w)
    dd.line([(int(size * 0.42), int(size * 0.67)), (int(size * 0.58), int(size * 0.67))], fill=(255, 255, 255, 185), width=w)
    bg = Image.alpha_composite(bg, detail)

    # 四角 HUD 标记
    hud = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    hd = ImageDraw.Draw(hud)
    pad, ln, lw = int(size * 0.145), int(size * 0.11), max(2, int(size * 0.014))
    col = (0, 224, 255, 190)
    for (x, y, dx, dy) in [(pad, pad, 1, 1), (size - pad, pad, -1, 1),
                           (pad, size - pad, 1, -1), (size - pad, size - pad, -1, -1)]:
        hd.line([(x, y), (x + dx * ln, y)], fill=col, width=lw)
        hd.line([(x, y), (x, y + dy * ln)], fill=col, width=lw)
    bg = Image.alpha_composite(bg, hud)

    # 外发光边框
    ring = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(ring).rounded_rectangle(
        [0, 0, size - 1, size - 1], radius=int(size * 0.235), outline=(0, 200, 255, 110), width=max(2, size // 220)
    )
    bg = Image.alpha_composite(bg, ring)

    bg.putalpha(rounded_mask(size, int(size * 0.235)))
    return bg


icon = make_icon(S)
icon.save(os.path.join(ASSETS, "icon.png"))
icon.resize((512, 512), Image.LANCZOS).save(os.path.join(ASSETS, "icon-512.png"))
icon.resize((256, 256), Image.LANCZOS).save(os.path.join(ASSETS, "icon-256.png"))
icon.save(os.path.join(ROOT, "icon.ico"),
          sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
icon.resize((512, 512), Image.LANCZOS).save(os.path.join(ROOT, "icon.png"))

# ---------- 安装向导侧图 164x314 ----------
W, H = 164, 314
panel = Image.new("RGB", (W, H), (5, 8, 14))
pd = ImageDraw.Draw(panel)
for y in range(H):
    t = y / H
    pd.line([(0, y), (W, y)], fill=(int(5 + 6 * t), int(10 + 22 * t), int(20 + 52 * t)))
# 网格
for i in range(0, W, 20):
    pd.line([(i, 0), (i, H)], fill=(10, 34, 56))
for j in range(0, H, 20):
    pd.line([(0, j), (W, j)], fill=(10, 34, 56))
panel = panel.filter(ImageFilter.GaussianBlur(0.4))
pd = ImageDraw.Draw(panel)

logo = icon.resize((92, 92), Image.LANCZOS)
panel.paste(logo, ((W - 92) // 2, 52), logo)

f1 = font(21)
f2 = font(11, bold=False)
f3 = font(9, bold=False)
for text, f, y, color in [
    ("云端翻译", f1, 158, (230, 244, 255)),
    ("CLOUD TRANSLATE", f3, 186, (0, 200, 235)),
    ("v1.0.0", f2, 204, (120, 150, 185)),
]:
    tw = pd.textlength(text, font=f)
    pd.text(((W - tw) / 2, y), text, font=f, fill=color)
pd.line([(36, 226), (W - 36, 226)], fill=(0, 170, 210), width=1)
pd.text((38, 238), "NEURAL TRANSLATION", font=f3, fill=(90, 130, 165))
panel.save(os.path.join(NSIS_DIR, "welcome.bmp"))

# ---------- 顶部横幅 150x57 ----------
hdr = Image.new("RGB", (150, 57), (5, 9, 16))
hd = ImageDraw.Draw(hdr)
for x in range(150):
    t = x / 150
    hd.line([(x, 0), (x, 57)], fill=(int(6 + 10 * t), int(14 + 26 * t), int(26 + 60 * t)))
small = icon.resize((40, 40), Image.LANCZOS)
hdr.paste(small, (8, 8), small)
hd.text((56, 12), "云端翻译", font=font(15), fill=(232, 245, 255))
hd.text((56, 32), "CLOUD TRANSLATE", font=font(8, bold=False), fill=(0, 190, 225))
hdr.save(os.path.join(NSIS_DIR, "header.bmp"))

print("assets ok:", icon.size)
