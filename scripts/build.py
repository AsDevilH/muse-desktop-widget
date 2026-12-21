# -*- coding: utf-8 -*-
"""打包脚本 v1.4：组装免安装便携版目录 + 公开版仓库预置 allowlist 白名单复制与隔离自检

用法：
  python scripts/build.py              # 个人完整版（含内置经典形象包，交付用）
  python scripts/build.py --public     # 公开示例版（默认「元宝·抱纸箱」形象包/图标，不含任何个人形象素材）
  python scripts/build.py --keep-full-runtime   # 调试：不裁剪 dxcompiler.dll / 语言包

产物：
  dist/muse-desktop-widget/             （个人版，默认激活内置经典形象包，个人图标）
  dist/muse-desktop-widget_公开示例版/   （公开版，默认「元宝·抱纸箱」形象，中性目录图标；按仓库预置 allowlist 白名单复制并逐文件校验）

要点：
  - 程序目录只读：不写入 config.json / state.json / data / quota.json 等运行期文件；
    这些文件在首次运行时由程序自动创建到 %LOCALAPPDATA%\\MuseDesktopWidget
    （可用环境变量 MUSE_HOME 覆盖）。
  - 图标分目录：src/assets/personal/* 与 src/assets/neutral/*；打包后统一放到
    resources/app/src/assets/icons/，个人版用 personal、公开版用 neutral。
  - 目录复制全部改为文件级复制（copy_file_level）：逐文件 copy2，源目录出现符号链接/junction 直接拒绝。
  - 公开版 allowlist 预置在仓库 scripts/public_allowlist.json（相对路径 -> size + sha256，媒体、非媒体扩展名、
    manifest、exe 图标源、运行时文件一个不漏）；构建只复制清单内文件，并按预置清单逐文件校验产物
    （禁止构建后自生成清单再扫自己）；多一个文件、改一字节、少一个文件，或任一文件命中个人素材哈希
    （personal 图标、classic-avatar 经典包、default-pack.json）即失败退出。
  - 公开版还会做反向自检（干净迷你树基线 0 发现 + 5 类污染注入必须全部拦截），确认检查器有效。
"""
import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ELECTRON_DIST = os.path.join(ROOT, 'node_modules', 'electron', 'dist')
DIST_ROOT = os.path.join(ROOT, 'dist')
APP_NAME = 'muse-desktop-widget'
EXE_NAME = APP_NAME + '.exe'
SRC_FILES = ['main.js', 'preload.js', 'config.js', 'quota.js', 'syncpaths.js', 'packs.js', 'library.js', 'todos.js', 'stats.js', 'shortcuts.js', 'geometry.js']
KEEP_LOCALES = {'zh-CN.pak', 'en-US.pak'}
MEDIA_EXT = {'.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg', '.mp4', '.webm', '.mov', '.m4v', '.avi'}

VERSION = json.load(open(os.path.join(ROOT, 'package.json'), encoding='utf-8'))['version']
PUBLIC_ALLOWLIST = os.path.join(ROOT, 'scripts', 'public_allowlist.json')


def load_preset_allowlist():
    """P0-4（v1.4）：读取仓库预置的公开 allowlist（相对路径 -> size + sha256）。
    构建只读取本文件，绝不在构建后自生成清单再扫自己。"""
    if not os.path.isfile(PUBLIC_ALLOWLIST):
        raise SystemExit('预置公开 allowlist 缺失：' + PUBLIC_ALLOWLIST)
    try:
        with open(PUBLIC_ALLOWLIST, encoding='utf-8') as f:
            obj = json.load(f)
    except Exception as e:
        raise SystemExit('预置公开 allowlist 无法解析: %s' % e)
    if not isinstance(obj, dict) or obj.get('schema') != 1 or not isinstance(obj.get('entries'), dict) or not obj['entries']:
        raise SystemExit('预置公开 allowlist 格式非法（需要 schema=1 且 entries 非空）')
    entries = {}
    for rel, meta in obj['entries'].items():
        if not isinstance(rel, str) or not rel or rel.startswith('/') or '..' in rel.replace('\\', '/').split('/'):
            raise SystemExit('预置公开 allowlist 路径非法: ' + repr(rel))
        if not isinstance(meta, dict) or not isinstance(meta.get('size'), int) or meta['size'] < 0:
            raise SystemExit('预置公开 allowlist size 非法: ' + rel)
        sha = meta.get('sha256')
        if not isinstance(sha, str) or len(sha) != 64 or any(c not in '0123456789abcdef' for c in sha):
            raise SystemExit('预置公开 allowlist sha256 非法: ' + rel)
        entries[rel.replace('\\', '/')] = {'size': meta['size'], 'sha256': sha}
    return obj, entries


def rmtree_force(path):
    """清理旧产物目录。优先 cmd rmdir，避免某些环境对 shutil.rmtree 的拦截。"""
    if not os.path.isdir(path):
        return
    if os.name == 'nt':
        subprocess.run(['cmd', '/c', 'rmdir', '/s', '/q', path], capture_output=True, text=True)
        if not os.path.exists(path):
            return
    shutil.rmtree(path, ignore_errors=True)


def dir_size(path):
    total = 0
    files = 0
    for dp, _dn, fns in os.walk(path):
        for fn in fns:
            files += 1
            try:
                total += os.path.getsize(os.path.join(dp, fn))
            except OSError:
                pass
    return files, total


def write_text(path, text, encoding='utf-8'):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding=encoding, newline='\n') as f:
        f.write(text)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def personal_asset_fingerprints():
    """个人素材指纹（sha256 → 说明）与禁止出现的路径特征。只在构建机本地内存使用。"""
    fps = {}
    roots = [
        ('src/assets/personal', os.path.join(ROOT, 'src', 'assets', 'personal')),
        ('src/assets/packs/classic-avatar', os.path.join(ROOT, 'src', 'assets', 'packs', 'classic-avatar')),
    ]
    for label, base in roots:
        if not os.path.isdir(base):
            continue
        for dp, _dn, fns in os.walk(base):
            for fn in fns:
                p = os.path.join(dp, fn)
                rel = os.path.relpath(p, ROOT).replace('\\', '/')
                fps[sha256_file(p)] = rel
    dp_file = os.path.join(ROOT, 'default-pack.json')
    if os.path.isfile(dp_file):
        fps[sha256_file(dp_file)] = 'default-pack.json'
    return fps


def is_link_or_junction(path):
    """符号链接或 Windows 目录 junction 均视为链接（Python <3.12 的 islink 对 junction 可能返回 False）。"""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, 'st_file_attributes', 0)
    return bool(attrs & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0x400))


def copy_file_level(src_dir, dst_dir, label='', exclude=None, only=None, rename=None):
    """文件级复制（P0-5/P1-19：不用目录级 copytree；拒绝源目录中的符号链接/junction）。
    exclude(rel_posix) 返回 True 的文件在复制阶段直接跳过（运行期裁剪不再"先全复制再删除"）。
    v1.4：only(dest_rel_posix) 返回 False 的文件不复制（公开版按仓库预置 allowlist 白名单只复制清单内文件）；
    rename 可把源相对路径映射为目标相对路径（如 electron.exe -> muse-desktop-widget.exe）。"""
    if not os.path.isdir(src_dir):
        raise SystemExit('copy source missing: ' + src_dir)
    copied = []
    for dp, dns, fns in os.walk(src_dir, followlinks=False):
        for dn in dns:
            p = os.path.join(dp, dn)
            if is_link_or_junction(p):
                raise SystemExit('copy refused: symlink/junction dir in source (%s): %s' % (label, p))
        for fn in fns:
            p = os.path.join(dp, fn)
            rel = os.path.relpath(p, src_dir)
            rel_posix = rel.replace('\\', '/')
            if exclude is not None and exclude(rel_posix):
                continue
            dest_word = rename.get(rel_posix, rel_posix) if rename else rel_posix
            if only is not None and not only(dest_word):
                continue
            if is_link_or_junction(p):
                raise SystemExit('copy refused: symlink/junction file in source (%s): %s' % (label, p))
            dst = os.path.join(dst_dir, *dest_word.split('/'))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(p, dst)
            copied.append(dest_word)
    return copied


def build_allowlist(root, ignore=()):
    """仅用于迷你公开树反向自检生成基准清单（真实公开产物只读取仓库预置 allowlist，禁止现场自生成）。"""
    allow = {}
    root_abs = os.path.abspath(root)
    ignore_set = set(ignore)
    for dp, _dns, fns in os.walk(root_abs):
        for fn in fns:
            p = os.path.join(dp, fn)
            rel = os.path.relpath(p, root_abs).replace('\\', '/')
            if rel in ignore_set:
                continue
            allow[rel] = {'size': os.path.getsize(p), 'sha256': sha256_file(p)}
    return allow


def scan_public_isolation(root, allowlist, personal_fps, ignore=()):
    """P0-5/P1-19：公开版精确 allowlist 扫描（扫描全部文件，不只是媒体扩展名）。
    规则：
      1) 路径必须与 allowlist 完全一致且 SHA-256 相同——多一个文件、改一字节、少一个文件都失败；
      2) 任意文件（含非媒体扩展名、manifest、exe 图标源）命中个人素材哈希 → 失败；
      3) 禁止目录/文件/图标标记（personal/、classic-avatar/、default-pack.json、set.txt=personal）。
    返回 (files, media, findings)。
    """
    findings = []
    files = []
    media = []
    seen = set()
    low_root = os.path.abspath(root)
    ignore_set = set(ignore)
    for dp, dns, fns in os.walk(low_root, followlinks=False):
        rel_dir = os.path.relpath(dp, low_root).replace('\\', '/')
        for dn in list(dns):
            if dn in ('classic-avatar', 'personal'):
                findings.append('禁止目录: ' + (rel_dir + '/' if rel_dir != '.' else '') + dn)
            if is_link_or_junction(os.path.join(dp, dn)):
                findings.append('禁止符号链接/junction 目录（不在 allowlist 语义内）: ' + (rel_dir + '/' if rel_dir != '.' else '') + dn)
        for fn in fns:
            p = os.path.join(dp, fn)
            rel = os.path.relpath(p, low_root).replace('\\', '/')
            if rel in ignore_set:
                continue
            if is_link_or_junction(p):
                findings.append('禁止符号链接/junction 文件（不在 allowlist 语义内）: ' + rel)
                continue
            seen.add(rel)
            ext = os.path.splitext(fn.lower())[1]
            digest = sha256_file(p)
            size = os.path.getsize(p)
            files.append({'path': rel, 'size': size, 'sha256': digest})
            if ext in MEDIA_EXT:
                media.append({'path': rel, 'size': size, 'sha256': digest})
            exp = allowlist.get(rel)
            if exp is None:
                findings.append('不在 allowlist 的文件: ' + rel)
            else:
                if exp.get('sha256') != digest:
                    findings.append('文件内容与 allowlist 不一致（改一字节也失败）: ' + rel)
                if exp.get('size') != size:
                    findings.append('文件大小与 allowlist 不一致: ' + rel)
            if digest in personal_fps:
                findings.append('命中个人素材哈希: %s  ←  %s' % (rel, personal_fps[digest]))
            if fn == 'default-pack.json':
                findings.append('禁止文件: ' + rel)
            if fn.lower() == 'set.txt':
                try:
                    if open(p, encoding='utf-8', errors='ignore').read().strip() == 'personal':
                        findings.append('禁止图标标记: ' + rel + ' = personal')
                except OSError:
                    pass
    for rel in allowlist:
        if rel not in seen:
            findings.append('allowlist 中的文件缺失: ' + rel)
    return files, media, findings


def isolation_selftest(personal_dir, neutral_poster, tmp_base):
    """P0-5 反向自检（不依赖真实个人素材，公开源码树也可跑）：
    先建一棵干净的迷你公开树并生成 allowlist → 基线扫描必须 0 发现；
    再分别制造 5 类污染，扫描必须全部拦截：
      A. 个人素材改名覆盖 neutral 文件（同路径、改内容）
      B. 个人素材改扩展名塞入（非媒体扩展名 .dat）
      C. 额外塞入 manifest.json（新包目录）
      D. 额外塞入 exe 图标源 icons/icon.ico
      E. 删除 allowlist 内文件
    """
    base = os.path.join(tmp_base, '_isolation_selftest')
    rmtree_force(base)
    clean = os.path.join(base, 'clean')
    icons = os.path.join(clean, 'resources', 'app', 'src', 'assets', 'icons')
    neutral_dir = os.path.join(clean, 'resources', 'app', 'src', 'assets', 'packs', 'neutral')
    os.makedirs(icons, exist_ok=True)
    os.makedirs(neutral_dir, exist_ok=True)
    probe_bytes = open(neutral_poster, 'rb').read()
    real_personal = os.path.join(personal_dir, 'tray.png')
    if os.path.isfile(real_personal):
        name_swapped = open(real_personal, 'rb').read()
        if name_swapped == probe_bytes:
            name_swapped = probe_bytes + b'|personal-probe'
    else:
        name_swapped = probe_bytes + b'|personal-probe'
    shutil.copy2(neutral_poster, os.path.join(neutral_dir, 'poster.png'))
    write_text(os.path.join(neutral_dir, 'manifest.json'), '{"schema":1,"id":"neutral","name":"中性占位","version":"1","files":{}}\n')
    shutil.copy2(neutral_poster, os.path.join(icons, 'tray.png'))
    write_text(os.path.join(icons, 'set.txt'), 'neutral\n')
    allow = build_allowlist(clean)
    fps = personal_asset_fingerprints()
    sw_sha = hashlib.sha256(name_swapped).hexdigest()
    fps[sw_sha] = 'selftest-probe(改名覆盖 neutral)'
    fps[hashlib.sha256(probe_bytes + b'|renamed-ext').hexdigest()] = 'selftest-probe(改扩展名)'

    results = {}
    _f, _m, baseline = scan_public_isolation(clean, allow, fps)
    results['baseline_clean'] = (len(baseline) == 0)

    def run_attack(name, mutate, expect):
        """expect: 所需发现子串列表；每条子串都必须出现在某条 finding 中（可分散在不同 finding）。"""
        work = os.path.join(base, 'attack_' + name)
        rmtree_force(work)
        shutil.copytree(clean, work)
        mutate(work)
        _f, _m, findings = scan_public_isolation(work, allow, fps)
        subs = expect if isinstance(expect, (list, tuple)) else [expect]
        hit = all(any((sub(f) if callable(sub) else sub in f) for f in findings) for sub in subs)
        results[name] = {'pass': bool(findings) and hit, 'findings': findings[:4]}
        return results[name]['pass']

    # A. 改名覆盖 neutral：同路径 poster.png 写入个人素材内容
    run_attack('overwrite_neutral', lambda w: open(os.path.join(w, 'resources', 'app', 'src', 'assets', 'packs', 'neutral', 'poster.png'), 'wb').write(name_swapped),
               ['allowlist 不一致', '命中个人素材哈希'])
    # B. 改扩展名塞入非媒体扩展名
    run_attack('renamed_ext', lambda w: open(os.path.join(w, 'resources', 'app', 'src', 'assets', 'packs', 'neutral', 'extra.dat'), 'wb').write(probe_bytes + b'|renamed-ext'),
               ['不在 allowlist', '命中个人素材哈希'])
    # C. 额外塞入 manifest.json
    def add_manifest(w):
        d = os.path.join(w, 'resources', 'app', 'src', 'assets', 'packs', 'evil-pack')
        os.makedirs(d, exist_ok=True)
        write_text(os.path.join(d, 'manifest.json'), '{"id":"classic-avatar","name":"x","version":"1","files":{}}\n')
    run_attack('extra_manifest', add_manifest, ['不在 allowlist 的文件', 'manifest.json'])
    # D. 额外塞入 exe 图标源（icons/icon.ico）
    run_attack('extra_exe_icon_source', lambda w: open(os.path.join(w, 'resources', 'app', 'src', 'assets', 'icons', 'icon.ico'), 'wb').write(b'\x00\x00\x01\x00' + probe_bytes[:64]),
               ['不在 allowlist 的文件', 'icon.ico'])
    # E. 删除 allowlist 内文件
    run_attack('missing_file', lambda w: os.remove(os.path.join(w, 'resources', 'app', 'src', 'assets', 'icons', 'set.txt')),
               ['缺失'])
    rmtree_force(base)
    ok = all((v if isinstance(v, bool) else v.get('pass')) for v in results.values())
    return ok, results


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--public', action='store_true', help='公开示例版（默认「元宝·抱纸箱」形象，不含个人素材）')
    ap.add_argument('--keep-full-runtime', action='store_true', help='保留完整 Electron 运行时（不裁剪）')
    args = ap.parse_args()

    if not os.path.isdir(ELECTRON_DIST):
        raise SystemExit('electron dist not found; run npm install first')

    out_name = (APP_NAME + '_公开示例版') if args.public else APP_NAME
    out = os.path.join(DIST_ROOT, out_name)
    preset_meta = None
    preset_allow = None
    if args.public:
        # P0-4：公开版只按仓库预置 allowlist 复制与校验（禁止构建后自生成清单）
        preset_meta, preset_allow = load_preset_allowlist()

    def pub_allowed(rel):
        return (not args.public) or (rel in preset_allow)

    os.makedirs(DIST_ROOT, exist_ok=True)
    rmtree_force(out)

    # 1) 复制 Electron 运行时（文件级复制，复制阶段直接跳过不打包的运行时文件，不再事后删除）并改名 exe
    def _runtime_exclude(rel):
        if rel == 'resources/default_app.asar':
            return True
        if rel == 'debug.log':
            return True  # Electron 运行时日志（开发运行可能生成在 node_modules/electron/dist），不得进交付包
        if rel.startswith('locales/'):
            return rel[len('locales/'):] not in KEEP_LOCALES
        if not args.keep_full_runtime and rel == 'dxcompiler.dll':
            return True
        return False

    # 公开版：只复制预置 allowlist 清单内文件（electron.exe 直接落为最终 exe 名）
    copy_file_level(ELECTRON_DIST, out, 'electron-dist', exclude=_runtime_exclude,
                    only=pub_allowed if args.public else None,
                    rename={'electron.exe': EXE_NAME})
    if os.path.exists(os.path.join(out, 'electron.exe')):
        if args.public:
            raise SystemExit('PUBLIC BUILD 只应复制白名单内文件，但出现未改名的 electron.exe')
        os.rename(os.path.join(out, 'electron.exe'), os.path.join(out, EXE_NAME))
    if os.path.exists(os.path.join(out, EXE_NAME)) is False:
        raise SystemExit('构建产物缺少主程序 exe: ' + EXE_NAME)

    # 2) 运行时裁剪（上面已跳过，这里仅作兼容兜底：文件不存在时不会触发删除）
    default_asar = os.path.join(out, 'resources', 'default_app.asar')
    if os.path.exists(default_asar):
        os.remove(default_asar)
    locales = os.path.join(out, 'locales')
    if os.path.isdir(locales):
        for f in os.listdir(locales):
            if f not in KEEP_LOCALES:
                os.remove(os.path.join(locales, f))
    trimmed = []
    if not args.keep_full_runtime:
        dxc = os.path.join(out, 'dxcompiler.dll')
        if os.path.exists(dxc):
            os.remove(dxc)
            trimmed.append('dxcompiler.dll')

    # 3) 放入应用源码（无 node_modules、无测试脚本）
    app_dir = os.path.join(out, 'resources', 'app')
    assets_out = os.path.join(app_dir, 'src', 'assets')
    os.makedirs(os.path.join(app_dir, 'src'), exist_ok=True)
    os.makedirs(assets_out, exist_ok=True)
    app_pkg = {
        'name': 'muse-desktop-widget',
        'productName': APP_NAME,
        'version': VERSION,
        'description': 'muse-desktop-widget：番茄时钟 + 动态形象 + 额度进度条',
        'main': 'src/main.js',
        'private': True,
    }
    if pub_allowed('resources/app/package.json'):
        write_text(os.path.join(app_dir, 'package.json'), json.dumps(app_pkg, ensure_ascii=False, indent=2) + '\n')
    for fn in SRC_FILES:
        rel = 'resources/app/src/' + fn
        if pub_allowed(rel) and os.path.isfile(os.path.join(ROOT, 'src', fn)):
            shutil.copy2(os.path.join(ROOT, 'src', fn), os.path.join(app_dir, 'src', fn))
    copy_file_level(os.path.join(ROOT, 'src', 'renderer'), os.path.join(app_dir, 'src', 'renderer'), 'renderer',
                    only=(lambda rel: pub_allowed('resources/app/src/renderer/' + rel)) if args.public else None)
    lic_src = os.path.join(ROOT, 'LICENSE')
    if os.path.isfile(lic_src):
        if pub_allowed('LICENSE'):
            shutil.copy2(lic_src, os.path.join(out, 'LICENSE'))
        if pub_allowed('resources/app/LICENSE'):
            shutil.copy2(lic_src, os.path.join(app_dir, 'LICENSE'))

    # 图标分目录：icons/ = personal 或 neutral（细分素材源目录 personal/、neutral/ 不进包）
    icons_src = os.path.join(ROOT, 'src', 'assets', 'neutral' if args.public else 'personal')
    if not os.path.isdir(icons_src):
        raise SystemExit('icon set missing: ' + icons_src)
    icons_out = os.path.join(assets_out, 'icons')
    copy_file_level(icons_src, icons_out, 'icons',
                    only=(lambda rel: pub_allowed('resources/app/src/assets/icons/' + rel)) if args.public else None)
    if pub_allowed('resources/app/src/assets/icons/set.txt'):
        write_text(os.path.join(icons_out, 'set.txt'), ('neutral' if args.public else 'personal') + '\n')

    # 内置形象包：中性占位始终有；个人版另有经典包与 default-pack.json
    packs_out = os.path.join(assets_out, 'packs')
    os.makedirs(packs_out, exist_ok=True)
    copy_file_level(os.path.join(ROOT, 'src', 'assets', 'packs', 'neutral'), os.path.join(packs_out, 'neutral'), 'neutral-pack',
                    only=(lambda rel: pub_allowed('resources/app/src/assets/packs/neutral/' + rel)) if args.public else None)
    if not args.public:
        classic = os.path.join(ROOT, 'src', 'assets', 'packs', 'classic-avatar')
        if os.path.isdir(classic):
            copy_file_level(classic, os.path.join(packs_out, 'classic-avatar'), 'classic-avatar')
            dp = os.path.join(ROOT, 'default-pack.json')
            if os.path.exists(dp):
                shutil.copy2(dp, os.path.join(app_dir, 'default-pack.json'))
        else:
            print('WARN: src/assets/packs/classic-avatar missing, personal build falls back to neutral')

    # 4) 说明与示例（只读文档，不是运行期文件）
    tpl = open(os.path.join(ROOT, 'scripts', 'README.dist.txt'), encoding='utf-8').read().replace('{{VERSION}}', VERSION)
    if pub_allowed('使用说明.txt'):
        write_text(os.path.join(out, '使用说明.txt'), tpl, encoding='utf-8-sig')

    docs_src = os.path.join(ROOT, 'docs')
    examples = {
        'quota.example.json': {
            'used_percent': 37,
            'reset_at': '2026-12-18T15:28:00+08:00',
            'updated_at': '2026-12-17T16:00:00+08:00',
            'plan': 'free',
            'seq': 12,
        },
        'todos-inbox.example.json': {
            'updated_at': '2026-12-17T09:00:00+08:00',
            'items': [
                {
                    'id': 'm1',
                    'title': '写技术标第三章',
                    'status': 'open',
                    'priority': 'high',
                    'tags': ['标书'],
                    'due_at': '2026-12-18T18:00',
                    'remind_at': '2026-12-18T09:00',
                    'source': 'muse',
                    'created_at': '2026-12-17T09:00:00+08:00',
                    'updated_at': '2026-12-17T09:00:00+08:00',
                }
            ]
        },
        'muse-todos.example.json': {
            'updated_at': '2026-12-18T10:00:00+08:00',
            'source': 'muse',
            'items': [
                {
                    'id': 'm1',
                    'title': '写技术标第三章',
                    'priority': 'high',
                    'due': '2026-12-18T18:00:00+08:00',
                    'remind': '2026-12-18T09:00:00+08:00',
                    'status': 'open',
                    'created_at': '2026-12-17T09:00:00+08:00',
                    'updated_at': '2026-12-17T09:00:00+08:00',
                }
            ]
        },
        'manifest.example.json': {
            'schema': 1,
            'id': 'my-pack',
            'name': '我的形象包',
            'version': '1.0.0',
            'updated_at': '2026-12-17T18:00:00+08:00',
            'files': {
                'idle': {'file': 'idle.mp4', 'sha256': '<sha256>'},
                'working': {'file': 'working.mp4', 'sha256': '<sha256>'},
                'waking': {'file': 'waking.mp4', 'sha256': '<sha256>'},
                'milestone': {'file': 'milestone.mp4', 'sha256': '<sha256>'},
                'poster': {'file': 'poster.png', 'sha256': '<sha256>'},
            },
        },
        'protocol.json': {
            'todo_dir_default': '%LOCALAPPDATA%/MuseDesktopWidget/todos',
            'todo_inbox': 'todos-inbox.json（Muse/脚本写，浮窗只读）。顶层 updated_at 为文件头时间戳；只有合法 JSON + 完整 items 数组才合并；空列表必须带 cleared:true（或 clear:true，时间取 cleared_at/updated_at）才允许清空；缺失/空文本/截断一律按同步中间态处理（保留上次、不更新 lastSyncAt、界面标「待办同步异常·保留上次」）。',
            'todo_inbox_recreate': '条目带 recreate:true 表示外部重建；只回放 recreated_at（缺省取重建快照时间）之后的事件。',
            'todo_events': 'todos-events.jsonl（浮窗追加：add/complete/reopen/update/defer/delete/focus，含全局 event_id；append 前自动补换行；执行前压缩保留全部 delete 墓碑）',
            'todo_meta': 'todos-baseline.json（持久化首次基线，不依赖文件 mtime）/ todos-merge-state.json（上次外部快照）/ todos-conflicts.jsonl（冲突裁决审计）/ todos-ledger.jsonl（已应用事件账本）',
            'todo_time': '时间戳支持 ISO 8601 与 epoch（数字 < 1e11 视为秒）；未来时间超过 5 分钟按当前时间钳制；inbox 重复 ID 按 updated_at 取新',
            'quota_default': '%LOCALAPPDATA%/MuseDesktopWidget/quota.json',
            'library_layout': '形象素材库/<YYYY-MM-DD-名称>/{current.webp,poster.*,animated/*.mp4,candidates/*,index.md}（只读；所有扫描/缩略图路径逐文件校验 realpath 在库根内，越界拒绝读取）',
            'pack_limits': '源码包仅支持 png/jpg/jpeg/webp 图片与 mp4/webm 视频（单层文件名），校验 sha256；manifest.json 上限 256KB；超限/越界拒绝并说明',
            'window_tiers': '两档固定模板：standard（卡片 340×576）/ compact（卡片 260×412）；持久化 cfg.tier；旧 cardW≤300 迁移为 compact；小工作区按 fitScale 等比缩小，卡片不截断',
            'muse_sync_dir': 'config.json 的 museSyncDir：可自选任意文件夹（如 D:/SyncData/widget-sync）；v1.4.2 新版扁平结构优先：<同步目录>/inputs（只读扫描 quota-*.json、todos-*.json）与 <同步目录>/outputs（事件回读 todos-events.jsonl），保存时自动创建 inputs/outputs；兼容旧任务包结构 <同步目录>/01_任务发布/inputs 与 <同步目录>/02_WB交付/outputs（两者同时存在时扁平优先）；目录不可写/路径是文件时报错且不修改配置，运行中不可写保留上次数据并标异常；设置页选择后热重载 todos/quota，无需重启；未设置时额度回退 quota.json/quotaPath、待办使用本地 todos 目录',
            'muse_quota_snapshot': '<同步目录>/inputs/quota-*.json（兼容旧结构 01_任务发布/inputs/quota-*.json）：按文件名时间戳取最新一份；字段 used_percent、reset_at、updated_at、plan、seq（单调递增，可选）；只接受 seq/updated_at 不旧于 last-good 的快照，旧文件忽略；超过 24h 但较新的值仍采用并标过期；同步目录不可用/损坏时保留上次数据并标异常',
            'muse_todo_snapshot': '<同步目录>/inputs/todos-*.json（兼容旧结构 01_任务发布/inputs/todos-*.json）：按文件名时间戳取最新一份；格式 {updated_at, source:"muse", items:[{id,title,priority,due,remind,status,created_at,updated_at}]}；只管理 source:"muse" 条目，永不删除/覆盖本地 source:"widget" 条目；合法空 items:[] 只清空 muse 条目；快照省略某 muse id = 删除该条；同 id 重新出现按新条目处理（v1.4.2 重建屏障覆盖该 id 旧事件最大时间，旧 complete 不回放）；本地勾选完成写事件回读，后续快照仍 open 也不得复活（按本地完成事件时间与快照 updated_at 裁决，冲突写入 todos-conflicts.jsonl）；快照损坏/同步目录不可用保留上次数据并标异常，不清任务、不冻结本地添加',
            'muse_todo_readback': '<同步目录>/outputs/todos-events.jsonl（兼容旧结构 02_WB交付/outputs/todos-events.jsonl；目录不存在自动创建）：只追加写入 {event_id,ts,type,id,payload}（事件 ts 毫秒严格递增）；超过 1MB 轮换为 todos-events-<YYYYMMDDHHMMSS>[-n].jsonl 并新建，轮换不丢未确认事件（按 event_id 游标读全部文件）；同步目录不可写时保留本地事件账本并在恢复后补写',
            'muse_sync_zone_api': '同步区白名单接口（仅同步数据，不开放删除/移动/覆盖）：GET /sync/files 列出白名单文件；GET /sync/download?path=inputs|outputs/<name>（仅白名单文件名）；POST /sync/inputs/{filename}（quota-*/todos-*.json）；POST /sync/outputs/{filename}（todos-events*.jsonl）；同名 409 不覆盖、401/429 沿用原鉴权限流、非白名单/路径穿越 400、非 GET/POST 405；数据目录为 <同步目录>/inputs|outputs',
        },
    }
    for fn, obj in examples.items():
        if pub_allowed('docs/' + fn):
            write_text(os.path.join(out, 'docs', fn), json.dumps(obj, ensure_ascii=False, indent=2) + '\n')
    for fn in ('SIZE_EVALUATION.md', 'CODE_SIGNING.md'):
        p = os.path.join(docs_src, fn)
        if os.path.exists(p) and pub_allowed('docs/' + fn):
            shutil.copy2(p, os.path.join(out, 'docs', fn))

    # 5) exe 图标与版本信息（rcedit 对含中文路径会失败：先拷到英文临时路径再移回）
    rcedit = os.path.join(ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe')
    exe = os.path.join(out, EXE_NAME)
    ico = os.path.join(icons_src, 'icon.ico')
    if os.path.exists(rcedit):
        tmp_exe = os.path.join(tempfile.gettempdir(), 'xb_widget_rcedit_tmp.exe')
        shutil.copy2(exe, tmp_exe)
        v4 = VERSION + ('.0' if VERSION.count('.') == 2 else '')
        args_rce = [
            rcedit, tmp_exe,
            '--set-icon', ico,
            '--set-version-string', 'CompanyName', 'Muse Desktop Widget (Unofficial)',
            '--set-version-string', 'FileDescription', APP_NAME,
            '--set-version-string', 'ProductName', APP_NAME,
            '--set-version-string', 'LegalCopyright', 'Code: MIT; personal media excluded',
            '--set-file-version', v4,
            '--set-product-version', v4,
            '--set-requested-execution-level', 'asInvoker',
        ]
        p = subprocess.run(args_rce, capture_output=True, text=True)
        if p.returncode == 0:
            shutil.copyfile(tmp_exe, exe)
            try:
                os.remove(tmp_exe)
            except OSError:
                pass
            print('rcedit: ok (icon + version info written)')
        else:
            try:
                os.remove(tmp_exe)
            except OSError:
                pass
            print('rcedit: FAILED', (p.stderr or p.stdout).strip())
    else:
        print('rcedit not found, skip icon/metadata')

    # 6) 自检：程序目录不得出现运行期文件
    forbidden = ['config.json', 'state.json', 'stats.json', 'quota.json', 'quota-last-good.json', 'data', 'todos', 'packs-cache', 'packs-local', 'debug.log']
    leftover = [f for f in forbidden if os.path.exists(os.path.join(out, f)) or os.path.exists(os.path.join(app_dir, f))]
    if leftover:
        raise SystemExit('BUILD NOT CLEAN, forbidden runtime files in package: ' + ', '.join(leftover))

    # 7) 公开版：按仓库预置 allowlist 逐文件校验（不现场自生成）+ 反向自检 + 报告
    if args.public:
        if preset_meta.get('version') != VERSION:
            raise SystemExit('预置公开 allowlist 版本(%s)与当前版本(%s)不一致，请更新 scripts/public_allowlist.json' % (preset_meta.get('version'), VERSION))
        # 7a) 应用自有源文件必须全部被预置 allowlist 收录（防止新增源文件被白名单静默跳过）
        must = ['LICENSE', 'resources/app/LICENSE', 'resources/app/package.json', '使用说明.txt', EXE_NAME]
        for fn in SRC_FILES:
            must.append('resources/app/src/' + fn)
        renderer_src = os.path.join(ROOT, 'src', 'renderer')
        for dp, _dns, fns in os.walk(renderer_src):
            for fn in fns:
                rel = os.path.relpath(os.path.join(dp, fn), renderer_src).replace('\\', '/')
                must.append('resources/app/src/renderer/' + rel)
        neutral_icons = os.path.join(ROOT, 'src', 'assets', 'neutral')
        for fn in os.listdir(neutral_icons):
            p = os.path.join(neutral_icons, fn)
            if os.path.isfile(p):
                must.append('resources/app/src/assets/icons/' + fn)
        must.append('resources/app/src/assets/icons/set.txt')
        neutral_pack = os.path.join(ROOT, 'src', 'assets', 'packs', 'neutral')
        for dp, _dns, fns in os.walk(neutral_pack):
            for fn in fns:
                rel = os.path.relpath(os.path.join(dp, fn), neutral_pack).replace('\\', '/')
                must.append('resources/app/src/assets/packs/neutral/' + rel)
        for fn in list(examples.keys()) + ['SIZE_EVALUATION.md', 'CODE_SIGNING.md']:
            must.append('docs/' + fn)
        missing_in_allow = sorted(set(must) - set(preset_allow.keys()))
        if missing_in_allow:
            raise SystemExit('预置公开 allowlist 未收录以下应交付文件（请显式更新 scripts/public_allowlist.json 后再构建）:\n  ' + '\n  '.join(missing_in_allow))

        fps = personal_asset_fingerprints()
        files, media, findings = scan_public_isolation(out, preset_allow, fps)
        if findings:
            raise SystemExit('PUBLIC BUILD NOT CLEAN:\n  ' + '\n  '.join(findings))
        personal_dir = os.path.join(ROOT, 'src', 'assets', 'personal')
        neutral_poster = os.path.join(ROOT, 'src', 'assets', 'packs', 'neutral', 'poster.webp')
        ok_self, self_results = isolation_selftest(personal_dir, neutral_poster, DIST_ROOT)
        if not ok_self:
            raise SystemExit('ISOLATION SELF-TEST FAILED: ' + json.dumps(self_results, ensure_ascii=False))
        allow_sha = sha256_file(PUBLIC_ALLOWLIST)
        report = [
            'muse-desktop-widget v%s 公开版 · 个人素材隔离自检报告' % VERSION,
            '=====================================================',
            '隔离方式：仓库预置精确 allowlist（scripts/public_allowlist.json，相对路径 + 大小 + SHA-256）',
            '校验方式：构建只复制预置清单内文件，并按预置清单逐文件校验产物（不在构建后自生成清单再扫自己）',
            '预置清单文件 SHA-256：%s' % allow_sha,
            '扫描范围：产物内全部文件（含非媒体扩展名、manifest.json、exe 图标源、运行时文件）',
            '扫描全部文件数：%d' % len(files),
            'allowlist 条目数：%d' % len(preset_allow),
            '其中媒体文件数（图片/视频/图标）：%d' % len(media),
            '个人素材指纹库（构建机内存比对，文件内容 SHA-256）：%d 项' % len(fps),
            '命中个人素材：0 项',
            '不在 allowlist 的文件 / 与 allowlist 不一致（改一字节也失败）/ 缺失：0 项',
            '禁止目录（personal/、classic-avatar/）与 default-pack.json：未出现',
            '反向自检（迷你干净树基线 0 发现；注入 5 类污染全部拦截）：',
        ]
        for k in ('baseline_clean', 'overwrite_neutral', 'renamed_ext', 'extra_manifest', 'extra_exe_icon_source', 'missing_file'):
            v = self_results.get(k)
            okv = v if isinstance(v, bool) else bool(v and v.get('pass'))
            report.append('  - %s：%s%s' % (k, 'PASS' if okv else 'FAIL', '' if okv or isinstance(v, bool) else '  ' + json.dumps(v.get('findings'), ensure_ascii=False)))
        report += [
            '图标集：neutral（set.txt=neutral），内置形象包：neutral（元宝·抱纸箱：poster.webp + 四状态动态）',
            '',
            '媒体清单（相对产物根目录，SHA-256）：',
        ]
        for m in sorted(media, key=lambda x: x['path']):
            report.append('%s  %8d  %s' % (m['sha256'], m['size'], m['path']))
        report_out = os.path.join(DIST_ROOT, '公开版隔离自检.txt')
        write_text(report_out, '\n'.join(report) + '\n')
        manifest_out = os.path.join(DIST_ROOT, '_public_media_manifest_%s.json' % VERSION)
        write_text(manifest_out, json.dumps({
            'version': VERSION, 'isolation': 'preset-exact-allowlist',
            'presetAllowlist': 'scripts/public_allowlist.json', 'presetAllowlistSha256': allow_sha,
            'filesCount': len(files), 'allowlistCount': len(preset_allow), 'mediaCount': len(media),
            'personalHit': 0, 'selftest': self_results,
            'files': sorted(files, key=lambda x: x['path']), 'media': sorted(media, key=lambda x: x['path'])
        }, ensure_ascii=False, indent=2) + '\n')
        print('public isolation: ok (files=%d, preset allowlist=%d, media=%d, personal hits=0, self-test=pass)' % (len(files), len(preset_allow), len(media)))
        print('public isolation report:', report_out)
        print('public media manifest:', manifest_out)
    else:
        pl = os.path.join(packs_out, 'classic-avatar')
        if not os.path.isdir(pl):
            print('WARN: personal build without classic-avatar')

    files, total = dir_size(out)
    print('built:', out)
    print('mode:', 'public' if args.public else 'personal', '| version:', VERSION)
    print('trimmed:', ', '.join(trimmed) if trimmed else '(full runtime)')
    print('files:', files, 'size: %.1f MB' % (total / 1048576))
    print('clean check: ok (no runtime files in package)')
    print('icons:', 'neutral' if args.public else 'personal')
    print('done in %.1fs' % (time.time() - _t0))


if __name__ == '__main__':
    _t0 = time.time()
    main()
