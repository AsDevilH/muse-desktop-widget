# -*- coding: utf-8 -*-
"""开发期 E2E 小工具（仅测试用，不随程序分发）
用法：
  python scripts/_ui.py rect                      打印浮窗窗口矩形
  python scripts/_ui.py move X Y W H              移动/缩放浮窗窗口
  python scripts/_ui.py cursor X Y                移动鼠标
  python scripts/_ui.py cursor                    打印当前鼠标位置
  python scripts/_ui.py shot out.png [x y w h] [scale]   截屏（可裁剪放大）
  python scripts/_ui.py click X Y [holdMs]    移动鼠标并左键单击（holdMs 可选，按住时长，默认 50）
"""
import ctypes
import sys
import time

ctypes.windll.shcore.SetProcessDpiAwareness(2)
u = ctypes.windll.user32
TITLE = 'muse-desktop-widget'

u.FindWindowW.restype = ctypes.c_void_p
u.FindWindowW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p]


def hwnd():
    h = u.FindWindowW(None, TITLE)
    if not h:
        raise SystemExit('window not found: ' + TITLE)
    return h


class RECT(ctypes.Structure):
    _fields_ = [('left', ctypes.c_long), ('top', ctypes.c_long), ('right', ctypes.c_long), ('bottom', ctypes.c_long)]


def rect():
    r = RECT()
    u.GetWindowRect(ctypes.c_void_p(hwnd()), ctypes.byref(r))
    return r.left, r.top, r.right - r.left, r.bottom - r.top


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'rect'
    if cmd == 'rect':
        print(*rect())
    elif cmd == 'move':
        x, y, w, h = map(int, sys.argv[2:6])
        u.MoveWindow(ctypes.c_void_p(hwnd()), x, y, w, h, True)
    elif cmd == 'cursor':
        if len(sys.argv) >= 4:
            u.SetCursorPos(int(sys.argv[2]), int(sys.argv[3]))
        else:
            class P(ctypes.Structure):
                _fields_ = [('x', ctypes.c_long), ('y', ctypes.c_long)]
            p = P()
            u.GetCursorPos(ctypes.byref(p))
            print(p.x, p.y)
    elif cmd == 'click':
        u.SetCursorPos(int(sys.argv[2]), int(sys.argv[3]))
        time.sleep(0.15)
        u.mouse_event(0x0002, 0, 0, 0, 0)
        hold = int(sys.argv[4]) / 1000.0 if len(sys.argv) >= 5 else 0.05
        time.sleep(max(0.0, hold))
        u.mouse_event(0x0004, 0, 0, 0, 0)
    elif cmd == 'drag':
        x, y, dx, dy = map(int, sys.argv[2:6])
        steps = int(sys.argv[6]) if len(sys.argv) >= 7 else 24
        u.SetCursorPos(x, y)
        time.sleep(0.12)
        u.mouse_event(0x0002, 0, 0, 0, 0)
        time.sleep(0.06)
        for i in range(1, steps + 1):
            u.SetCursorPos(int(round(x + dx * i / steps)), int(round(y + dy * i / steps)))
            time.sleep(0.012)
        time.sleep(0.08)
        u.mouse_event(0x0004, 0, 0, 0, 0)
        time.sleep(0.12)
    elif cmd == 'dblclick':
        u.SetCursorPos(int(sys.argv[2]), int(sys.argv[3]))
        time.sleep(0.12)
        for _ in range(2):
            u.mouse_event(0x0002, 0, 0, 0, 0)
            time.sleep(0.03)
            u.mouse_event(0x0004, 0, 0, 0, 0)
            time.sleep(0.06)
    elif cmd == 'shot':
        from PIL import ImageGrab, Image
        out = sys.argv[2]
        im = ImageGrab.grab()
        if len(sys.argv) >= 7:
            x, y, w, h = map(int, sys.argv[3:7])
            im = im.crop((x, y, x + w, y + h))
        if len(sys.argv) >= 8:
            s = float(sys.argv[7])
            im = im.resize((int(im.width * s), int(im.height * s)), Image.LANCZOS)
        im.save(out)
        print('shot', out, im.size)
    else:
        raise SystemExit('unknown cmd ' + cmd)


if __name__ == '__main__':
    main()
