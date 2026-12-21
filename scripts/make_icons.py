# -*- coding: utf-8 -*-
"""开发期素材脚本：从 classic-poster.webp 裁出圆形头像，生成 icon.png / tray.png / icon.ico。
仅构建时使用，不随程序分发。用法：python scripts/make_icons.py
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(ROOT, 'src', 'assets')
SRC = os.path.join(ASSETS, 'classic-poster.webp')

S = 256  # 主图标尺寸


def radial_bg(size, c_in=(178, 200, 248), c_out=(111, 143, 224)):
    img = Image.new('RGBA', (size, size), c_out + (255,))
    px = img.load()
    cx = cy = size / 2
    maxd = (size / 2) * 1.15
    for y in range(size):
        for x in range(size):
            d = min(1.0, ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5 / maxd)
            px[x, y] = (
                int(c_in[0] + (c_out[0] - c_in[0]) * d),
                int(c_in[1] + (c_out[1] - c_in[1]) * d),
                int(c_in[2] + (c_out[2] - c_in[2]) * d),
                255,
            )
    return img


def main():
    poster = Image.open(SRC).convert('RGBA')
    w, h = poster.size
    # 正方形取景：头部至上胸（按 1600x1600 原图比例换算）
    side = int(w * 0.625)
    left = int(w * 0.205)
    top = int(h * 0.012)
    crop = poster.crop((left, top, left + side, top + side)).resize((S, S), Image.LANCZOS)

    canvas = radial_bg(S)
    canvas.alpha_composite(crop)

    # 圆形蒙版 + 细白描边
    mask = Image.new('L', (S * 4, S * 4), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, S * 4 - 1, S * 4 - 1), fill=255)
    mask = mask.resize((S, S), Image.LANCZOS)
    out = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    out.paste(canvas, (0, 0), mask)
    ImageDraw.Draw(out).ellipse((2, 2, S - 3, S - 3), outline=(255, 255, 255, 235), width=8)

    out.save(os.path.join(ASSETS, 'icon.png'))
    out.save(os.path.join(ASSETS, 'icon.ico'), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

    tray = out.resize((32, 32), Image.LANCZOS)
    tray.save(os.path.join(ASSETS, 'tray.png'))
    tray64 = out.resize((64, 64), Image.LANCZOS)
    tray64.save(os.path.join(ASSETS, 'tray@2x.png'))
    print('icons ok:', sorted(f for f in os.listdir(ASSETS) if f.startswith(('icon', 'tray'))))


if __name__ == '__main__':
    main()
