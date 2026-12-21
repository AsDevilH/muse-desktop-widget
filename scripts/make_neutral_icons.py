# -*- coding: utf-8 -*-
"""从公开版默认形象海报生成应用图标 / 托盘图标（src/assets/neutral/）。

v1.4.2 起公开版默认形象为「元宝·抱纸箱」：图标由默认包 poster.webp 圆形取景生成，
不再使用手绘几何占位；不含个人素材与经典包素材。
用法：python scripts/make_neutral_icons.py
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'src', 'assets', 'neutral')
SRC = os.path.join(ROOT, 'src', 'assets', 'packs', 'neutral', 'poster.webp')
S = 256


def radial(size, c_in=(255, 247, 232), c_out=(242, 216, 172)):
    """暖色径向渐变底（与默认形象同色系）。"""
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
    # 头部取景（按 1600x1600 原图比例换算）：猫耳 + 脸部居中
    side = int(w * 0.54)
    left = int(w * 0.23)
    top = int(h * 0.045)
    crop = poster.crop((left, top, left + side, top + side)).resize((S, S), Image.LANCZOS)

    canvas = radial(S)
    canvas.alpha_composite(crop)

    # 圆形蒙版 + 细白描边（与个人图标一致的轮廓语言）
    mask = Image.new('L', (S * 4, S * 4), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, S * 4 - 1, S * 4 - 1), fill=255)
    mask = mask.resize((S, S), Image.LANCZOS)
    out = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    out.paste(canvas, (0, 0), mask)
    ImageDraw.Draw(out).ellipse((2, 2, S - 3, S - 3), outline=(255, 255, 255, 235), width=8)

    os.makedirs(OUT, exist_ok=True)
    out.save(os.path.join(OUT, 'icon.png'))
    out.save(os.path.join(OUT, 'icon.ico'), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    out.resize((32, 32), Image.LANCZOS).save(os.path.join(OUT, 'tray.png'))
    out.resize((64, 64), Image.LANCZOS).save(os.path.join(OUT, 'tray@2x.png'))
    print('neutral icons ok:', sorted(os.listdir(OUT)))


if __name__ == '__main__':
    main()
