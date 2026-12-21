# -*- coding: utf-8 -*-
"""生成中性合成测试素材（仅测试用，不含任何个人形象）。
视频：ffmpeg lavfi 生成抽象色块动画（160x160, 24fps, 1.1s, H.264）
图片：PIL 生成抽象渐变海报（400x400 WEBP/PNG）
"""
import os, subprocess, math, random
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_V = os.path.join(ROOT, 'scripts', 'fixtures', 'videos')
OUT_I = os.path.join(ROOT, 'scripts', 'fixtures', 'img')
os.makedirs(OUT_V, exist_ok=True)
os.makedirs(OUT_I, exist_ok=True)

def ffmpeg_mp4(name, hue, freq, phase):
    out = os.path.join(OUT_V, name)
    # 抽象动态：渐变底色 + 运动圆形（drawbox 叠加更兼容，这里用 testsrc2 色调滤色）
    vf = (f"format=rgb24,geq=r='128+80*sin(2*PI*(X/160*{freq}+T*0.6)+{phase})':"
          f"g='120+70*sin(2*PI*(Y/160*1.0-T*0.5)+{phase}+1.2)':"
          f"b='150+60*sin(2*PI*((X+Y)/320*1.4+T*0.8)+{hue})'")
    cmd = ['ffmpeg', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', f'color=c=white:s=160x160:r=24:d=1.1',
           '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
           '-movflags', '+faststart', '-an', out]
    subprocess.run(cmd, check=True)
    print('video', name, os.path.getsize(out), 'bytes')

for nm, hue, freq, ph in [('idle.mp4', 0.5, 1.2, 0.0), ('working.mp4', 1.6, 2.0, 0.7),
                           ('waking.mp4', 3.1, 1.5, 1.4), ('milestone.mp4', 4.4, 2.4, 2.1)]:
    ffmpeg_mp4(nm, hue, freq, ph)

def font(sz):
    for f in [r'C:/Windows/Fonts/msyhbd.ttc', r'C:/Windows/Fonts/msyh.ttc', r'C:/Windows/Fonts/simhei.ttf']:
        try: return ImageFont.truetype(f, sz)
        except Exception: pass
    return ImageFont.load_default()

def poster(name, c1, c2, accent, label, kind='webp', sub='SYNTHETIC SAMPLE'):
    W = H = 400
    im = Image.new('RGB', (W, H), c1)
    px = im.load()
    for y in range(H):
        t = y / (H - 1)
        r = int(c1[0] * (1 - t) + c2[0] * t)
        g = int(c1[1] * (1 - t) + c2[1] * t)
        b = int(c1[2] * (1 - t) + c2[2] * t)
        for x in range(W):
            px[x, y] = (r, g, b)
    d = ImageDraw.Draw(im, 'RGBA')
    # 抽象圆环/几何
    for i, rad in enumerate([150, 120, 92]):
        a = 46 - i * 8
        d.ellipse([W // 2 - rad, H // 2 - rad - 14, W // 2 + rad, H // 2 + rad - 14], outline=accent + (a,), width=2)
    rnd = random.Random(label)
    for _ in range(26):
        x = rnd.randint(20, W - 40); y = rnd.randint(20, H - 40)
        s = rnd.randint(3, 9)
        d.ellipse([x, y, x + s, y + s], fill=accent + (rnd.randint(26, 80),))
    # 中央抽象头像占位：圆 + 圆角矩形
    d.rounded_rectangle([W // 2 - 52, 120, W // 2 + 52, 300], radius=44, fill=(255, 255, 255, 46), outline=accent + (130,), width=3)
    d.ellipse([W // 2 - 34, 150, W // 2 + 34, 218], fill=(255, 255, 255, 70), outline=accent + (150,), width=3)
    d.ellipse([W // 2 - 18, 166, W // 2 - 6, 178], fill=accent + (180,))
    d.ellipse([W // 2 + 6, 166, W // 2 + 18, 178], fill=accent + (180,))
    # 底部标签
    d.rounded_rectangle([28, H - 86, W - 28, H - 24], radius=16, fill=(255, 255, 255, 168))
    f1 = font(26); f2 = font(13)
    tw = d.textlength(label, font=f1)
    d.text(((W - tw) / 2, H - 78), label, fill=(45, 58, 92, 235), font=f1)
    tw2 = d.textlength(sub, font=f2)
    d.text(((W - tw2) / 2, H - 44), sub, fill=(110, 125, 160, 220), font=f2)
    p = os.path.join(OUT_I, name)
    if kind == 'png':
        im.save(p, 'PNG', optimize=True)
    else:
        im.save(p, 'WEBP', quality=80, method=5)
    print('img', name, os.path.getsize(p), 'bytes')

poster('teal.webp', (226, 244, 240), (186, 224, 233), (47, 143, 127), '青岚')
poster('lavender.webp', (240, 236, 252), (214, 214, 247), (106, 95, 194), '晨雾')
poster('amber.webp', (255, 246, 228), (246, 220, 182), (176, 111, 36), '琥珀')
poster('mint.webp', (230, 248, 236), (198, 232, 218), (47, 143, 127), '薄荷')
poster('mint.png', (230, 248, 236), (198, 232, 218), (47, 143, 127), '薄荷', kind='png')
poster('ginkgo.webp', (250, 244, 222), (236, 222, 178), (150, 120, 40), '银杏')
poster('blue.webp', (232, 240, 255), (196, 212, 246), (79, 111, 196), '雾蓝·甲')
poster('rose.webp', (255, 238, 244), (246, 208, 220), (190, 84, 112), '雾蓝·乙')
poster('night1.webp', (232, 234, 248), (196, 200, 232), (96, 86, 160), '夜色 A')
poster('night2.webp', (240, 234, 232), (216, 202, 198), (140, 96, 86), '夜色 B')
poster('manifest-poster.png', (236, 242, 255), (210, 222, 246), (79, 111, 196), '清单包', kind='png')
poster('garment.webp', (240, 246, 250), (206, 222, 236), (73, 122, 160), '示例·换装')

# 损坏图片：非图片内容
with open(os.path.join(OUT_I, 'bad.webp'), 'w', encoding='utf-8') as f:
    f.write('this is not a real webp image (fixture)')
print('done')
