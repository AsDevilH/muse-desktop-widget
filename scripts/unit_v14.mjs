// muse-desktop-widget v1.4 —— 纯 Node 单元/集成测试（不启动 Electron）
// 用法：node scripts/unit_v14.mjs
// 覆盖：P0-1 默认态/中间态添加与重启、P0-2 冲突二次加载不翻转、P0-3 屏障持久化、P0-4 预置 allowlist；
//       P1-5 全无效按损坏、P1-6 写盘失败抛错、P1-7 ledger 压缩、P1-8 source:widget 保护、
//       P1-9 quota seq/防回滚/过期新值、P1-10 库根恢复接线、P1-11 manifest 变化签名、P1-12 哈希缓存重启、
//       P1-13 演示脱敏与写锁、P1-14 thumbSrc 复检、P1-15 fitScale、P1-16 回弹连续、P1-17 紧凑排版；
//       Muse 同步协议（quota/todos 版本化快照、只清 muse、省略删除、重现屏障、完成不复活+冲突、回读轮换）；
//       v1.4.1：计时运行中禁止点击数字进入编辑（轻提示「暂停后可修改」，不暂停计时），未开始/暂停/停止可改；
//       v1.4.2：同步目录扁平结构优先（inputs/outputs）+ 旧任务包结构兼容、自动建目录、不可写报错保留数据、
//               W10b 同 id 删除后重现不回放旧 complete、事件 ts 单调递增。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanDir, IMAGES } from './fixture_lib.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const todosMod = require(path.join(ROOT, 'src', 'todos.js'));
const { mergeTodos, parseInbox, TodoStore, appendLineSafe, SYNC_ERR_TEXT } = todosMod;
const { parseQuotaText, QuotaWatcher, quotaVersionCmp, scanQuotaSnapshot } = require(path.join(ROOT, 'src', 'quota.js'));
const { resolveSyncLayout, ensureSyncDirs } = require(path.join(ROOT, 'src', 'syncpaths.js'));
const { LibraryManager } = require(path.join(ROOT, 'src', 'library.js'));
const { PackManager } = require(path.join(ROOT, 'src', 'packs.js'));
const geometry = require(path.join(ROOT, 'src', 'geometry.js'));

const results = [];
let failed = 0;
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: String(detail) });
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  | ' + String(detail).slice(0, 260) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Text = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const UNIT = path.join(ROOT, '.unithome14');
cleanDir(UNIT);
fs.mkdirSync(UNIT, { recursive: true });
const T0 = Date.parse('2026-12-18T09:00:00+08:00');
const iso = (off) => new Date(T0 + off).toISOString();
const mkInbox = (items, updatedAt = iso(0), extra = {}) => JSON.stringify({ updated_at: updatedAt, ...extra, items });
const evLine = (o) => JSON.stringify(o);
const baseItem = (over = {}) => ({
  id: 'm1', title: '任务一', status: 'open', priority: 'normal', tags: [], due_at: null, remind_at: null,
  source: 'muse', created_at: iso(-3600e3), updated_at: iso(0), completed_at: null, focus_rounds: 0, ...over
});
function readJsonl(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch (_) { return []; }
}

// ============================================================================
// 1. P0-1 默认态（无 inbox）添加 / 重启可见；inbox 中间态 + 本地 add
// ============================================================================
function testP0Add() {
  const dir = path.join(UNIT, 'p0-default');
  const ledger = path.join(UNIT, 'p0-default-ledger.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  const s = new TodoStore({ dir, ledgerFile: ledger });
  s.load(true);
  const before = { lastSyncAt: s.lastSyncAt, n: s.items.length, err: s.syncError };
  const added = s.add({ title: '默认态添加待办' });
  const visibleNow = s.items.some((x) => x.id === added.id && x.title === '默认态添加待办' && x.source === 'widget');
  s.load(true);
  const visibleReload = s.items.some((x) => x.id === added.id);
  const s2 = new TodoStore({ dir, ledgerFile: ledger });
  s2.load(true);
  const visibleRestart = s2.items.some((x) => x.id === added.id && x.title === '默认态添加待办');
  check('W1 P0-1 默认态（无 inbox，lastSyncAt=null）：本地添加立即进 items、重载与重启可见；缺失 inbox 仍标同步异常',
    before.lastSyncAt === null && before.err === SYNC_ERR_TEXT && visibleNow && visibleReload && visibleRestart,
    JSON.stringify({ before, visibleNow, visibleReload, visibleRestart }));

  // 直接纯合并：inbox 缺失（空文本）+ 本地 add 事件，lastSyncAt=null 按空基底合并
  const r = mergeTodos('', evLine({ event_id: 'add-local-1', ts: iso(10), type: 'add', id: 'w1', payload: { id: 'w1', title: '本地事件添加', status: 'open', source: 'widget' } }), { baselineMs: 0, now: T0 + 60000 });
  check('W2 P0-1 mergeTodos：inbox 缺失(lastSyncAt=null/空基底) 时回放本地 add 事件，条目立即可见且不伪造 inboxOk',
    r.inboxOk === false && r.items.length === 1 && r.items[0].id === 'w1' && r.items[0].title === '本地事件添加' && r.items[0].source === 'widget',
    JSON.stringify({ inboxOk: r.inboxOk, items: r.items.map((x) => [x.id, x.title]) }));

  // inbox 截断中间态：保留上次外部基底 + 继续回放本地 add
  const first = mergeTodos(mkInbox([baseItem({ id: 'm1', title: '上次外部任务' })]), '', { baselineMs: T0, now: T0 + 1000 });
  const r2 = mergeTodos('{"updated_at":"' + iso(0) + '","items":[{"id":"m1","tit',
    evLine({ event_id: 'add-local-2', ts: iso(2000), type: 'add', id: 'w2', payload: { id: 'w2', title: '中间态本地新增', status: 'open', source: 'widget' } }),
    { baselineMs: T0, now: T0 + 9000, priorExternal: first.externalSnapshot, base: first.base });
  check('W3 P0-1 inbox 截断中间态：保留上次外部基底并继续回放本地 add（外部任务+本地新增同时在列），清错误恢复后正常',
    r2.inboxOk === false && r2.items.length === 2 && r2.items.some((x) => x.id === 'm1' && x.title === '上次外部任务') && r2.items.some((x) => x.id === 'w2' && x.title === '中间态本地新增'),
    JSON.stringify({ ok: r2.inboxOk, err: r2.inboxError, items: r2.items.map((x) => x.id) }));
}

// ============================================================================
// 2. P0-2 冲突裁决二次加载不翻转（外部胜出持久化）
// ============================================================================
function testP0ConflictReload() {
  const dir = path.join(UNIT, 'p0-conflict');
  const ledger = path.join(UNIT, 'p0-conflict-ledger.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  const ev = { event_id: 'u-local-old', ts: iso(-1000e3), type: 'update', id: 'm1', payload: { title: '本地旧编辑' } };
  fs.writeFileSync(path.join(dir, 'todos-events.jsonl'), evLine(ev) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'todos-inbox.json'), mkInbox([baseItem({ id: 'm1', title: '外部新标题', updated_at: iso(0) })]), 'utf8');
  const s = new TodoStore({ dir, ledgerFile: ledger });
  s.load(true);
  const t1 = s.items.find((x) => x.id === 'm1');
  const c1 = s.conflicts.find((c) => c.event_id === 'u-local-old');
  s.load(true);
  const t2 = s.items.find((x) => x.id === 'm1');
  const s2 = new TodoStore({ dir, ledgerFile: ledger });
  s2.load(true);
  const t3 = s2.items.find((x) => x.id === 'm1');
  check('W4 P0-2 冲突二次加载/重启不翻转：外部胜出结果落盘 wins，本地旧编辑不再复活',
    t1 && t1.title === '外部新标题' && c1 && c1.resolution === 'external-newer-edit-wins'
      && t2 && t2.title === '外部新标题' && t3 && t3.title === '外部新标题',
    JSON.stringify({ t1: t1 && t1.title, c1: c1 && c1.resolution, t2: t2 && t2.title, t3: t3 && t3.title }));
}

// ============================================================================
// 3. P0-3 recreate / cleared 屏障持久化
// ============================================================================
function testP0Barriers() {
  const dir = path.join(UNIT, 'p0-barrier');
  const ledger = path.join(UNIT, 'p0-barrier-ledger.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  const T = T0;
  fs.writeFileSync(path.join(dir, 'todos-events.jsonl'), evLine({ event_id: 'old-complete', ts: iso(-5000e3), type: 'complete', id: 'r1', payload: { completed_at: iso(-5000e3) } }) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'todos-inbox.json'), mkInbox([baseItem({ id: 'r1', title: '重建任务', recreate: true, recreated_at: iso(0), updated_at: iso(-6000e3) })], iso(0)), 'utf8');
  const s = new TodoStore({ dir, ledgerFile: ledger });
  s.load(true);
  const r1a = s.items.find((x) => x.id === 'r1');
  // 后续 inbox 不带 recreate 标记：旧 complete 仍不得回灌
  fs.writeFileSync(path.join(dir, 'todos-inbox.json'), mkInbox([baseItem({ id: 'r1', title: '重建任务', updated_at: iso(0) })], iso(1000)), 'utf8');
  s.load(true);
  const r1b = s.items.find((x) => x.id === 'r1');
  const s2 = new TodoStore({ dir, ledgerFile: ledger });
  s2.load(true);
  const r1c = s2.items.find((x) => x.id === 'r1');
  check('W5a P0-3 recreate 屏障持久化：recreated_at 之前的本地旧 complete 不回灌；后续 inbox 不带标记/重启仍保持 open',
    r1a && r1a.status === 'open' && r1b && r1b.status === 'open' && r1c && r1c.status === 'open',
    JSON.stringify({ a: r1a && r1a.status, b: r1b && r1b.status, c: r1c && r1c.status }));

  const dir2 = path.join(UNIT, 'p0-clear');
  const ledger2 = path.join(UNIT, 'p0-clear-ledger.jsonl');
  fs.mkdirSync(dir2, { recursive: true });
  fs.writeFileSync(path.join(dir2, 'todos-events.jsonl'), evLine({ event_id: 'old-add', ts: iso(-5000e3), type: 'add', id: 'c1', payload: { id: 'c1', title: '清空前的旧条目', status: 'open', source: 'widget' } }) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir2, 'todos-inbox.json'), JSON.stringify({ cleared: true, updated_at: iso(0), items: [] }), 'utf8');
  const s3 = new TodoStore({ dir: dir2, ledgerFile: ledger2 });
  s3.load(true);
  const empty1 = s3.items.length;
  // 后续 inbox 不带 cleared 标记（空列表无标记 = 中间态；旧事件仍被持久化清空屏障拦截）
  fs.writeFileSync(path.join(dir2, 'todos-inbox.json'), JSON.stringify({ updated_at: iso(2000), items: [] }), 'utf8');
  s3.load(true);
  const s4 = new TodoStore({ dir: dir2, ledgerFile: ledger2 });
  s4.load(true);
  const empty2 = s3.items.length;
  const empty3 = s4.items.length;
  check('W5b P0-3 cleared 屏障持久化：清空时刻之前的旧事件不回灌；后续 inbox 不带 cleared 标记与重启后仍保持清空',
    empty1 === 0 && empty2 === 0 && empty3 === 0,
    JSON.stringify({ empty1, empty2, empty3 }));
}

// ============================================================================
// 4. P0-4 预置公开 allowlist 静态/构建函数检查
// ============================================================================
function testP0Allowlist() {
  const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build.py'), 'utf8');
  const presetFile = path.join(ROOT, 'scripts', 'public_allowlist.json');
  const preset = JSON.parse(fs.readFileSync(presetFile, 'utf8'));
  const entries = preset.entries || {};
  const hasExe = !!entries['muse-desktop-widget.exe'];
  const hasTodos = !!entries['resources/app/src/todos.js'];
  const hasGeom = !!entries['resources/app/src/geometry.js'];
  const allSha = Object.values(entries).every((e) => e && Number.isInteger(e.size) && /^[a-f0-9]{64}$/.test(e.sha256 || ''));
  const usesPreset = /def load_preset_allowlist\(\)/.test(buildSrc) && /preset_meta, preset_allow = load_preset_allowlist\(\)/.test(buildSrc)
    && /scan_public_isolation\(out, preset_allow, fps\)/.test(buildSrc);
  const noDynamicOut = !/build_allowlist\(out/.test(buildSrc);
  const whitelistCopy = /only=pub_allowed if args\.public else None/.test(buildSrc)
    && /rename=\{'electron\.exe': EXE_NAME\}/.test(buildSrc)
    && /只复制预置 allowlist 清单内文件/.test(buildSrc);
  check('W6a P0-4 公开 allowlist 预置仓库：public_allowlist.json 含 exe/todos/geometry 且全部带 size+SHA-256；构建只读预置清单不现场自生成',
    preset.schema === 1 && Object.keys(entries).length >= 40 && hasExe && hasTodos && hasGeom && allSha && usesPreset && noDynamicOut && whitelistCopy,
    JSON.stringify({ count: Object.keys(entries).length, hasExe, hasTodos, hasGeom, allSha, usesPreset, noDynamicOut, whitelistCopy }));

  const py = path.join(UNIT, 'w6_build_check.py');
  fs.writeFileSync(py, `
import sys, os, json, tempfile, shutil
ROOT = ${JSON.stringify(ROOT)}
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
import build
out = {}
meta, entries = build.load_preset_allowlist()
out['preset_ok'] = bool(entries) and 'muse-desktop-widget.exe' in entries
base = tempfile.mkdtemp(prefix='xb_v14_')
try:
    src = os.path.join(base, 'src'); dst = os.path.join(base, 'dst')
    os.makedirs(src); os.makedirs(dst)
    open(os.path.join(src, 'a.txt'), 'w').write('a')
    open(os.path.join(src, 'extra.txt'), 'w').write('extra')
    copied = build.copy_file_level(src, dst, 'w6', only=lambda rel: rel in ('a.txt', 'renamed.txt'), rename={'a.txt': 'renamed.txt'})
    out['only_copy'] = (copied == ['renamed.txt'] and os.path.isfile(os.path.join(dst, 'renamed.txt')) and not os.path.exists(os.path.join(dst, 'extra.txt')))
    # 合成预置清单树：先写清单（预置），再做四类污染必须全部检出
    clean = os.path.join(base, 'clean')
    neutral = os.path.join(clean, 'resources', 'app', 'src', 'assets', 'packs', 'neutral')
    icons = os.path.join(clean, 'resources', 'app', 'src', 'assets', 'icons')
    os.makedirs(neutral); os.makedirs(icons)
    poster = os.path.join(ROOT, 'src', 'assets', 'packs', 'neutral', 'poster.webp')
    shutil.copy2(poster, os.path.join(neutral, 'poster.png'))
    build.write_text(os.path.join(neutral, 'manifest.json'), '{"schema":1,"id":"neutral","name":"中性","version":"1","files":{}}\\n')
    shutil.copy2(poster, os.path.join(icons, 'tray.png'))
    build.write_text(os.path.join(icons, 'set.txt'), 'neutral\\n')
    allow = build.build_allowlist(clean)
    fps = build.personal_asset_fingerprints()
    _f, _m, base_find = build.scan_public_isolation(clean, allow, fps)
    out['baseline_clean'] = (len(base_find) == 0)
    def attack(mutate, expect):
        w = os.path.join(base, 'atk_' + str(len(out)))
        shutil.copytree(clean, w); mutate(w)
        _f2, _m2, f = build.scan_public_isolation(w, allow, fps)
        return any(expect in x for x in f)
    out['extra_file'] = attack(lambda w: open(os.path.join(w, 'evil.txt'), 'wb').write(b'x'), '不在 allowlist')
    def add_manifest(w):
        d = os.path.join(w, 'resources', 'app', 'src', 'assets', 'packs', 'evil')
        os.makedirs(d)
        build.write_text(os.path.join(d, 'manifest.json'), '{"id":"evil","items":[]}\\n')
    out['evil_manifest'] = attack(add_manifest, '不在 allowlist')
    out['overwrite_poster'] = attack(lambda w: open(os.path.join(w, 'resources', 'app', 'src', 'assets', 'packs', 'neutral', 'poster.png'), 'wb').write(open(poster, 'rb').read() + b'X'), 'allowlist 不一致')
    out['rename_ext'] = attack(lambda w: open(os.path.join(w, 'resources', 'app', 'src', 'assets', 'packs', 'neutral', 'x.dat'), 'wb').write(b'x'), '不在 allowlist')
finally:
    build.rmtree_force(base)
print(json.dumps(out, ensure_ascii=False))
`, 'utf8');
  const r = spawnSync('python', [py], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  let res = null;
  try { res = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).slice(-1)[0]); } catch (_) { res = null; }
  check('W6b P0-4 预置清单校验函数：copy_file_level 只复制白名单并支持改名；合成预置树基线 0 发现，多文件/evil manifest/覆盖 poster/改扩展名全部必须失败',
    !!res && res.preset_ok && res.only_copy && res.baseline_clean && res.extra_file && res.evil_manifest && res.overwrite_poster && res.rename_ext,
    JSON.stringify(res || { stderr: String(r.stderr).slice(0, 200) }));
}

// ============================================================================
// 5. P1-5 / P1-6 / P1-7 / P1-8
// ============================================================================
function testP1Todos() {
  const first = mergeTodos(mkInbox([baseItem({ id: 'a1', title: '甲' }), baseItem({ id: 'a2', title: '乙' })]), '', { baselineMs: T0, now: T0 + 1000 });
  const bad = mergeTodos(JSON.stringify({ updated_at: iso(2000), items: [{ id: '', title: '' }, { title: '无 id' }, { id: 'a1' }] }), '', {
    baselineMs: T0, now: T0 + 9000, priorExternal: first.externalSnapshot, base: first.base
  });
  const tombExt = bad.tombstones.filter((t) => t.event_id === 'external-delete');
  check('W7 P1-5 inbox 条目全部无效按损坏处理：保留上次任务、不记 external-delete 墓碑、inboxOk=false',
    bad.inboxOk === false && bad.items.length === 2 && bad.items.some((x) => x.id === 'a1') && bad.items.some((x) => x.id === 'a2') && tombExt.length === 0 && bad.stats.allInvalid === 3,
    JSON.stringify({ ok: bad.inboxOk, n: bad.items.length, tombExt: tombExt.length, invalid: bad.stats.allInvalid }));

  // P1-6 写盘失败：events 文件位置是目录 → appendEvent 抛错，add 抛错
  const dir = path.join(UNIT, 'p1-writefail');
  fs.mkdirSync(path.join(dir, 'todos-events.jsonl'), { recursive: true });
  const ledger = path.join(UNIT, 'p1-writefail-ledger.jsonl');
  const s = new TodoStore({ dir, ledgerFile: ledger });
  let threw1 = false, threw2 = false;
  try { s.appendEvent('add', 'x1', { title: 'x' }); } catch (_) { threw1 = true; }
  try { s.add({ title: '写盘失败待办' }); } catch (_) { threw2 = true; }
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
  const mainFails = /catch \(e\) \{\s*return \{ ok: false, error: e\.message \|\| String\(e\) \};/.test(mainSrc)
    && /throw new Error\('待办未能加入列表（写盘失败或同步异常）'\)/.test(mainSrc);
  const uiFails = /添加失败：待办未写入/.test(appSrc) && /input\.classList\.add\('invalid'\)/.test(appSrc) && /quickAddErr/.test(appSrc);
  check('W8 P1-6 写盘失败不静默假成功：appendEvent/add 抛错；IPC catch 返回 ok:false；界面标红报错并保留输入',
    threw1 && threw2 && mainFails && uiFails, JSON.stringify({ threw1, threw2, mainFails, uiFails }));

  // P1-7 ledger 压缩保留存活条目 add 事件与墓碑
  const lf = path.join(UNIT, 'p1-ledger.jsonl');
  const lines = [];
  lines.push(evLine({ event_id: 'keep-add-alive', ts: iso(1), type: 'add', id: 'alive1', payload: { id: 'alive1', title: '存活任务', status: 'open', source: 'widget' } }));
  lines.push(evLine({ event_id: 'keep-del-1', ts: iso(2), type: 'delete', id: 'dead1', payload: {} }));
  lines.push(evLine({ event_id: 'keep-del-2', ts: iso(3), type: 'delete', id: 'dead2', payload: {} }));
  for (let i = 0; i < 4200; i++) lines.push(evLine({ event_id: 'noise-' + i, ts: iso(1000 + i), type: 'focus', id: 'gone-' + i, payload: { add: 1 } }));
  fs.writeFileSync(lf, lines.join('\n') + '\n', 'utf8');
  const st = new TodoStore({ dir: path.join(UNIT, 'p1-ledger'), ledgerFile: lf });
  st.items = [{ id: 'alive1' }];
  st.tombstones = [{ id: 'dead1', ts: T0, event_id: 'keep-del-1' }, { id: 'dead2', ts: T0, event_id: 'keep-del-2' }];
  st._compressLedger();
  const kept = readJsonl(lf);
  const keptIds = new Set(kept.map((x) => x.event_id));
  check('W9 P1-7 ledger 压缩：保留存活条目的 add 事件与全部 delete 墓碑，行数收敛到上限附近',
    fs.statSync(lf).size < 1.5 * 1024 * 1024 && kept.length <= 5000 && keptIds.has('keep-add-alive') && keptIds.has('keep-del-1') && keptIds.has('keep-del-2'),
    JSON.stringify({ n: kept.length, add: keptIds.has('keep-add-alive'), del1: keptIds.has('keep-del-1'), del2: keptIds.has('keep-del-2'), size: fs.statSync(lf).size }));
}

// ============================================================================
// 6. P1-8 source 保护 + Muse 待办快照协议 / 回读 / 轮换
// ============================================================================
function testMuseTodos() {
  const base = path.join(UNIT, 'muse-todos');
  const sync = path.join(base, 'SyncData', '20261218-1255_任务');
  const inputs = path.join(sync, '01_任务发布', 'inputs');
  const dir = path.join(base, 'todos');
  fs.mkdirSync(inputs, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const putSnap = (name, ts, items) => fs.writeFileSync(path.join(inputs, name), JSON.stringify({ updated_at: ts, source: 'muse', items }), 'utf8');
  const museItem = (over = {}) => ({ id: 'm1', title: 'Muse 任务一', priority: 'high', due: null, remind: null, status: 'open', created_at: iso(-3600e3), updated_at: iso(0), ...over });
  putSnap('todos-20261218-1000.json', iso(0), [museItem()]);
  putSnap('todos-20261218-1100.json', iso(3600e3), [museItem({ id: 'm1', title: 'Muse 任务一·更新' }), museItem({ id: 'm2', title: 'Muse 任务二' })]);
  putSnap('todos-20261218-0900.json', iso(-3600e3), [museItem({ id: 'm9', title: '旧快照不应出现' })]);
  const ledger = path.join(base, 'ledger.jsonl');
  const st = new TodoStore({ dir, ledgerFile: ledger, syncDir: sync, readbackLimitBytes: 420 });
  st.load(true);
  const ids1 = st.items.map((x) => x.id).sort().join(',');
  const w = st.add({ title: '本地 widget 待办', priority: 'normal' });
  const widgetId = w.id;
  // 空列表只清 muse
  putSnap('todos-20261218-1200.json', iso(7200e3), []);
  st.load(true);
  const afterEmpty = st.items.map((x) => x.id);
  check('W10a Muse 待办快照：取最新文件、只含 source:muse 条目；本地 widget 添加正常；合法空 items:[] 只清 muse 不清 widget',
    ids1 === 'm1,m2' && st.items.length === 1 && afterEmpty.length === 1 && afterEmpty[0] === widgetId
      && st.items[0].source === 'widget' && st.items[0].title === '本地 widget 待办',
    JSON.stringify({ ids1, afterEmpty }));

  // 快照省略 muse id = 删除；重新出现按新条目（屏障持久化，旧 complete 不回放）
  putSnap('todos-20261218-1300.json', iso(14400e3), [museItem({ id: 'm3', title: 'Muse 三' })]);
  st.load(true);
  st.complete('m3'); // 本地完成 m3（事件 ts 晚于快照时间，done）
  const m3MidDone = st.find('m3') && st.find('m3').status === 'done';
  putSnap('todos-20261218-1400.json', iso(21600e3), []); // 省略 m3 = 删除（落墓碑；widget 保留）
  st.load(true);
  const m3Gone = !st.find('m3');
  putSnap('todos-20261218-1500.json', iso(28800e3), [museItem({ id: 'm3', title: 'Muse 三·重现', updated_at: iso(30000e3) })]);
  st.load(true);
  const m3 = st.items.find((x) => x.id === 'm3');
  const wStill = st.items.find((x) => x.id === widgetId);
  check('W10b Muse 快照省略 id=删除并落墓碑；widget 条目受保护不被删；同 id 重现按新条目处理（带重建屏障，旧 complete 不回放成 done）',
    m3MidDone && m3Gone && m3 && m3.status === 'open' && m3.title === 'Muse 三·重现' && wStill && wStill.source === 'widget'
      && st.tombstones.some((t) => t.id === 'm3' || t.event_id === 'external-delete'),
    JSON.stringify({ m3MidDone, m3Gone, m3: m3 && { s: m3.status, t: m3.title }, w: !!wStill, tombs: st.tombstones.map((t) => t.id) }));

  // 本地完成 muse 条目：后续仍 open 的快照（哪怕 updated_at 更新）不得复活，冲突落盘
  putSnap('todos-20261218-1600.json', iso(36000e3), [museItem({ id: 'm3', title: 'Muse 三·重现', updated_at: iso(36000e3) })]);
  st.complete('m3');
  const done1 = st.find('m3').status;
  const conflictFile = path.join(path.dirname(ledger), 'todos-conflicts.jsonl');
  const hasConflict = readJsonl(conflictFile).some((c) => c.id === 'm3' && c.resolution === 'local-complete-kept-done' && Array.isArray(c.fields) && c.fields.includes('status'));
  putSnap('todos-20261218-1700.json', iso(40000e3), [museItem({ id: 'm3', title: 'Muse 三·重现', status: 'open', updated_at: iso(40000e3) })]);
  st.load(true);
  const st2 = new TodoStore({ dir, ledgerFile: ledger, syncDir: sync, readbackLimitBytes: 420 });
  st2.load(true);
  const done2 = st.find('m3').status;
  const done3 = st2.find('m3').status;
  const cRec = readJsonl(conflictFile).find((c) => c.id === 'm3' && c.resolution === 'local-complete-kept-done');
  check('W10c 本地勾选 muse 完成：后续快照仍 status=open 也不得复活（重载/重启保持 done），冲突（含快照与完成时间）落盘 todos-conflicts.jsonl',
    done1 === 'done' && done2 === 'done' && done3 === 'done' && hasConflict && cRec && cRec.snapshot_updated_at != null && cRec.local_completed_ts != null,
    JSON.stringify({ done1, done2, done3, hasConflict, cRec: cRec && { r: cRec.resolution, snap: cRec.snapshot_updated_at, local: cRec.local_completed_ts } }));

  // 回读文件自动创建 + 追加格式 + 超过 1MB/阈值轮换不丢事件
  const outDir = path.join(sync, '02_WB交付', 'outputs');
  const rb = path.join(outDir, 'todos-events.jsonl');
  const rotFiles = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((f) => /^todos-events-\d{14}(?:-\d+)?\.jsonl$/.test(f)) : [];
  const allEv = [];
  for (const f of fs.readdirSync(outDir)) {
    if (/^todos-events.*\.jsonl$/.test(f)) {
      for (const l of fs.readFileSync(path.join(outDir, f), 'utf8').split(/\r?\n/).filter(Boolean)) {
        try { allEv.push(JSON.parse(l)); } catch (_) {}
      }
    }
  }
  const unique = new Set(allEv.map((e) => e.event_id)).size;
  const hasEvAdd = allEv.some((e) => e.type === 'add' && e.id === widgetId && e.payload && e.payload.title === '本地 widget 待办');
  const hasEvComplete = allEv.some((e) => e.type === 'complete' && e.id === 'm3');
  const shapeOk = allEv.length > 0 && allEv.every((e) => typeof e.event_id === 'string' && typeof e.ts === 'string' && typeof e.type === 'string' && typeof e.id === 'string' && e.payload && typeof e.payload === 'object');
  check('W10d 事件回读：自动创建 02_WB交付/outputs/todos-events.jsonl；行格式 {event_id,ts,type,id,payload}；超阈值轮换 todos-events-<时间戳>.jsonl 且跨文件事件不丢不重',
    fs.existsSync(rb) && rotFiles.length >= 1 && allEv.length >= 3 && unique === allEv.length && hasEvAdd && hasEvComplete && shapeOk,
    JSON.stringify({ rot: rotFiles.length, ev: allEv.length, unique, shapeOk, hasEvAdd, hasEvComplete }));

  // 快照损坏/同步目录不可用：保留上次数据并标异常，不清任务、不冻结本地添加
  putSnap('todos-20261218-1800.json', iso(50000e3), null);
  fs.writeFileSync(path.join(inputs, 'todos-20261218-1800.json'), '{bad json', 'utf8');
  st.load(true);
  const badItems = st.items.map((x) => x.id);
  const badErr = st.syncError;
  const w2 = st.add({ title: '快照损坏期间本地添加' });
  const badAddOk = st.items.some((x) => x.id === w2.id);
  // v1.4.2：不再用「不存在的目录」（会被 ensureSyncDirs 自动创建）模拟不可用，改用指向普通文件路径触发不可写
  const blocked = path.join(base, 'sync-is-a-file');
  fs.writeFileSync(blocked, 'x', 'utf8');
  st.setSyncDir(blocked);
  st.load(true);
  const unavailableKept = st.items.some((x) => x.id === widgetId) && st.items.some((x) => x.id === w2.id);
  const infoUn = st.syncInfo();
  const blockedAdd = st.add({ title: '同步目录不可写期间本地添加' });
  const blockedAddOk = st.items.some((x) => x.id === blockedAdd.id);
  check('W10e 快照损坏/同步目录不可用：保留上次数据并标异常，不清任务、本地添加不冻结（仍可加入并落盘）',
    badErr === SYNC_ERR_TEXT && badItems.includes(widgetId) && badAddOk && unavailableKept && blockedAddOk
      && infoUn.enabled && infoUn.available === false && /不可写/.test(infoUn.error || '')
      && (st.inboxError || infoUn.error),
    JSON.stringify({ badErr, badItems, badAddOk, unavailableKept, blockedAddOk, infoErr: infoUn.error, avail: infoUn.available }));
}

// ============================================================================
// 7. P1-9 额度版本化快照 / seq 防回滚 / 过期新值 / 同步目录
// ============================================================================
function testQuotaV14() {
  const base = path.join(UNIT, 'muse-quota');
  const sync = path.join(base, 'sync');
  const inputs = path.join(sync, '01_任务发布', 'inputs');
  fs.mkdirSync(inputs, { recursive: true });
  const put = (name, obj) => fs.writeFileSync(path.join(inputs, name), typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
  // v1.4.2：W11 使用相对当前时间的新鲜 updated_at，避免固定日期快照随真实时间推移自然过期（W11c 仍专门测 >24h 过期）
  const nowRef = Date.now();
  const at = (offMs) => new Date(nowRef - offMs).toISOString();
  const resetAt = new Date(nowRef + 12 * 3600 * 1000).toISOString();
  put('quota-20261218-1000.json', { used_percent: 40, reset_at: resetAt, updated_at: at(3 * 3600e3), plan: 'plus', seq: 10 });
  put('quota-20261218-1100.json', { used_percent: 55, reset_at: resetAt, updated_at: at(2 * 3600e3), plan: 'plus', seq: 11 });
  put('quota-20261218-0900.json', { used_percent: 20, reset_at: resetAt, updated_at: at(4 * 3600e3), plan: 'plus', seq: 9 });
  const scan = scanQuotaSnapshot(sync);
  const cmp = quotaVersionCmp({ seq: 11, updatedAt: 100 }, { seq: 10, updatedAt: 200 }) === 1
    && quotaVersionCmp({ seq: 10, updatedAt: 200 }, { seq: 11, updatedAt: 100 }) === -1
    && quotaVersionCmp({ updatedAt: 200 }, { updatedAt: 100 }) === 1;
  const lgFile = path.join(base, 'last-good.json');
  const q = new QuotaWatcher({ file: path.join(base, 'quota.json'), lastGoodFile: lgFile, refreshSeconds: 60, staleHours: 24, syncDir: sync });
  const s1 = q.refresh(true);
  const info1 = q.syncInfo();
  check('W11a 额度同步：扫描 quota-*.json 取文件名时间戳最新（1100）；seq 版本号比较；显示最新值 55%',
    scan.ok && scan.name === 'quota-20261218-1100.json' && cmp && s1.usedPercent === 55 && s1.seq === 11 && s1.status === 'ok' && info1.mode === 'muse-sync' && info1.snapshotFile === 'quota-20261218-1100.json',
    JSON.stringify({ scan: scan.name, cmp, s: { u: s1.usedPercent, seq: s1.seq, st: s1.status }, info: info1 }));

  // 删掉最新，只剩旧快照：旧快照被忽略，不覆盖 last-good（不回滚到 40）
  fs.unlinkSync(path.join(inputs, 'quota-20261218-1100.json'));
  const s2 = q.refresh(true);
  const info2 = q.syncInfo();
  check('W11b 旧快照忽略防回滚：只剩 seq 10 文件时不覆盖 last-good（仍 55% seq11），标 stale 并给出忽略旧快照错误',
    s2.usedPercent === 55 && s2.seq === 11 && s2.status === 'stale' && /忽略旧快照/.test(info2.error || '') && q.lastGood.seq === 11,
    JSON.stringify({ s: { u: s2.usedPercent, seq: s2.seq, st: s2.status }, err: info2.error, lg: q.lastGood.seq }));

  // 超 24h 但版本较新的值：正常采用并标过期
  put('quota-20261218-1200.json', { used_percent: 65, reset_at: resetAt, updated_at: at(30 * 3600e3), plan: 'plus', seq: 12 });
  const s3 = q.refresh(true);
  check('W11c 超 24h 但较新（seq12）的额度快照：正常采用新值 65% 并标 stale/已过期，不丢新值',
    s3.usedPercent === 65 && s3.seq === 12 && s3.status === 'stale' && s3.stale === true && s3.hasData === true && /已过期/.test(s3.detail || ''),
    JSON.stringify({ u: s3.usedPercent, seq: s3.seq, st: s3.status, stale: s3.stale, detail: s3.detail }));

  // 损坏快照：保留 lastGood 并标异常
  put('quota-20261218-1300.json', { used_percent: 'bad', updated_at: at(60e3), seq: 13 });
  const s4 = q.refresh(true);
  const info4 = q.syncInfo();
  check('W11d 额度快照损坏：保留上次 65%/seq12，syncInfo 标错误「额度快照损坏」',
    s4.usedPercent === 65 && s4.seq === 12 && /损坏/.test(info4.error || '') && q.lastGood.seq === 12,
    JSON.stringify({ u: s4.usedPercent, err: info4.error }));

  // 同步目录不可用（指向普通文件，ensureSyncDirs 失败）：保留 last-good 并标 available=false/error
  const blockedDir = path.join(base, 'quota-sync-is-file');
  fs.writeFileSync(blockedDir, 'x', 'utf8');
  q.setSyncDir(blockedDir);
  const s5 = q.snapshot;
  const info5 = q.syncInfo();
  check('W11e 同步目录不可用：保留 last-good 65%/seq12 并标 available=false/error',
    s5.usedPercent === 65 && s5.seq === 12 && info5.available === false && /不可写/.test(info5.error || ''),
    JSON.stringify({ u: s5.usedPercent, avail: info5.available, err: info5.error }));
}

// ============================================================================
// 8. P1-10/11/12 形象库接线、manifest 变化签名、哈希缓存重启
// ============================================================================
async function testLibraryV14() {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const libSrc = fs.readFileSync(path.join(ROOT, 'src', 'library.js'), 'utf8');
  const wiring = /function scheduleLibraryResync\(ev\)[\s\S]*?syncPacks\(true\);[\s\S]*?sendPacksUpdate\(\);[\s\S]*?pushView\(true\);/.test(mainSrc)
    && /root-restored/.test(libSrc) && /_startRootRetry/.test(libSrc) && /requestScan\('drawer'\)/.test(mainSrc);
  check('W12 P1-10 库根启动缺失主接线恢复：库根重试恢复触发 root-restored/扫描，main 的 scheduleLibraryResync 同步 packs、通知抽屉并 pushView',
    wiring, JSON.stringify({ wiring }));

  // P1-11 manifest 变化签名：增/改/删 manifest 包都触发 changed
  const root = path.join(UNIT, 'lib-manifest-sig');
  cleanDir(root); fs.mkdirSync(path.join(root, 'pack-a'), { recursive: true });
  const mf = path.join(root, 'pack-a', 'manifest.json');
  fs.writeFileSync(mf, '{"id":"a","version":"1"}', 'utf8');
  const lib = new LibraryManager({ root, cacheDir: path.join(UNIT, 'lib-manifest-cache'), indexFile: path.join(UNIT, 'lib-manifest-cache', 'library-index.json'), onChange: () => {} });
  lib.scan(); // 首次基线
  const r0 = lib.scan();
  fs.mkdirSync(path.join(root, 'pack-b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'pack-b', 'manifest.json'), '{"id":"b","version":"1"}', 'utf8');
  const rAdd = lib.scan();
  fs.writeFileSync(mf, '{"id":"a","version":"2","x":1}', 'utf8');
  const rMod = lib.scan();
  fs.rmSync(path.join(root, 'pack-b'), { recursive: true, force: true });
  const rDel = lib.scan();
  check('W13 P1-11 manifest 包增删改触发抽屉刷新：变化签名含 manifest 包（新增/修改/删除均 changed=true）',
    r0.changed === false && rAdd.changed === true && rMod.changed === true && rDel.changed === true,
    JSON.stringify({ r0: r0.changed, add: rAdd.changed, mod: rMod.changed, del: rDel.changed }));

  // P1-12 哈希缓存重启载入：同库重启不全库重哈希
  const root2 = path.join(UNIT, 'lib-cache-restart');
  cleanDir(root2);
  const folder = path.join(root2, '2026-12-15-缓存测试');
  fs.mkdirSync(folder, { recursive: true });
  fs.copyFileSync(path.join(IMAGES, 'teal.webp'), path.join(folder, 'current.webp'));
  const cacheDir = path.join(UNIT, 'lib-cache-restart-cache');
  cleanDir(cacheDir);
  const indexFile = path.join(cacheDir, 'library-index.json');
  const l1 = new LibraryManager({ root: root2, cacheDir, indexFile, onChange: () => {} });
  l1.scan();
  await sleep(1250);
  l1.scan();
  const tag = l1._rootTag();
  const key = tag + ':2026-12-15-缓存测试/current.webp';
  const cachedOk = !!(l1.cache.files && l1.cache.files[key]);
  const l2 = new LibraryManager({ root: root2, cacheDir, indexFile, onChange: () => {} });
  const cacheLoadedBeforeScan = !!(l2.cache.files && l2.cache.files[key]) && l2.rootReal === l1.rootReal;
  const r2 = l2.scan();
  const firstScanNotSyncing = r2.items.some((x) => x.valid && (x.status === 'static' || x.status === 'complete'));
  check('W14 P1-12 哈希缓存重启载入：构造顺序先 rootReal 后 loadCache；同库重启首扫命中缓存直接完整（不重新进同步中/不全库重哈希）',
    cachedOk && cacheLoadedBeforeScan && firstScanNotSyncing,
    JSON.stringify({ cachedOk, cacheLoadedBeforeScan, items: r2.items.map((x) => [x.fullName, x.status]) }));
}

// ============================================================================
// 9. P1-13 演示脱敏与写锁（静态核对）
// ============================================================================
function testDemoV14() {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'src', 'preload.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'style.css'), 'utf8');
  const lockLabels = ['修改时长', '应用预设', 'Muse 同步目录', '切换形象', '更换形象库', '导入形象包', '写入缩略图', '导出统计', '清空统计', '修改快捷键', '修改开机自启'];
  const missingLocks = lockLabels.filter((lb) => !new RegExp(`demoLocked\\('${lb}'\\)`).test(mainSrc));
  const settingsExit = /if \(cfg\.demoMode\) \{[\s\S]{0,260}keys\.length === 1 && keys\[0\] === 'demoMode' && patch\.demoMode === false/.test(mainSrc);
  const trayDemo = /packSub\.push\(\{ label: '••••（演示模式已隐藏）', enabled: false \}\)/.test(mainSrc)
    && /label: '导入形象包文件夹…', enabled: false/.test(mainSrc)
    && /label: '标记完成', enabled: !demo/.test(mainSrc)
    && /label: '删除', enabled: !demo/.test(mainSrc);
  const payloadDemo = /openCount: null, doneCount: null, hasOpen:/.test(mainSrc)
    && /lastSyncAt: null, inboxUpdatedAt: null, syncError: '', syncOk: false, demoHidden: true/.test(mainSrc)
    && /pack: \{\s*id: demo \? '' : pk\.id, name: demo \? '••••（演示模式）' : pk\.name, version: demo \? '' : pk\.version/.test(mainSrc);
  const packItemDemo = /it\.name = '••••（演示模式）';[\s\S]{0,160}it\.version = '';[\s\S]{0,120}it\.updated_at = '';/.test(mainSrc)
    && /it\.current = false;/.test(mainSrc) && /it\.fingerprint = '';/.test(mainSrc) && /key: demo \? 'hidden' : active\.id \+ '@' \+ active\.version/.test(mainSrc);
  const syncDemo = /demoHidden: demo,[\s\S]{0,220}mode: demo \? 'hidden'/.test(mainSrc) && /snapshotAt: demo \? null/.test(mainSrc);
  const rendererDemo = /function cardHtml\(it\) \{\s*const demo = !!\(view && view\.cfg && view\.cfg\.demoMode\);/.test(appSrc)
    && /const thumb = demo \? '' : thumbOf\(it\)/.test(appSrc)
    && /\$\('dressCount'\)\.textContent = demo \? '••' : String\(list\.length\)/.test(appSrc)
    && /待选候选 · •• 组 \/ •• 张（演示模式已隐藏）/.test(appSrc)
    && /演示模式 · 同步状态与计数已隐藏/.test(appSrc)
    && /演示模式：形象库路径、名称与计数已隐藏/.test(appSrc);
  const syncPreload = /syncChooseDir: \(\) => invoke\('sync:chooseDir'\)/.test(preloadSrc)
    && /syncSetDir: \(dir\) => invoke\('sync:setDir', dir\)/.test(preloadSrc)
    && /syncRefresh: \(\) => invoke\('sync:refresh'\)/.test(preloadSrc);
  check('W15 P1-13 演示脱敏与写锁：写 IPC 全加 demoLocked（含同步/统计/快捷键/自启/形象库/托盘）；载荷脱敏计数/名称/版本/更新时间/当前标记/lastSyncAt/同步状态；渲染端卡片与抽屉计数打码；同步 IPC preload 就绪',
    missingLocks.length === 0 && settingsExit && trayDemo && payloadDemo && packItemDemo && syncDemo && rendererDemo && syncPreload,
    JSON.stringify({ missingLocks, settingsExit, trayDemo, payloadDemo, packItemDemo, syncDemo, rendererDemo, syncPreload, css: css.length > 0 }));
}

// ============================================================================
// 10. P1-14 thumbSrc 复检 / P1-15 fitScale / P1-16 回弹 / P1-17 排版
// ============================================================================
function testGeometryAndStatic() {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'style.css'), 'utf8');
  const libSrc = fs.readFileSync(path.join(ROOT, 'src', 'library.js'), 'utf8');

  // P1-14 manifest thumbSrc 每次下发复检 realpath（库外符号链接/越界目录不下发）
  const cacheRoot = path.join(UNIT, 'thumb-cache');
  const inside = path.join(cacheRoot, 'pack-in');
  const outside = path.join(UNIT, 'thumb-outside');
  fs.mkdirSync(inside, { recursive: true }); fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(inside, 'poster.png'), 'x');
  fs.writeFileSync(path.join(outside, 'poster.png'), 'y');
  const pm = new PackManager({ builtinDir: path.join(ROOT, 'src', 'assets', 'packs'), localDir: path.join(UNIT, 'thumb-local'), cacheDir: cacheRoot, libraryDir: '' });
  const candIn = { valid: true, manifest: { files: { poster: { file: 'poster.png' } } }, dir: inside, rootReal: cacheRoot, id: 'in', version: '1', origin: 'cache' };
  const candOut = { valid: true, manifest: { files: { poster: { file: 'poster.png' } } }, dir: outside, rootReal: cacheRoot, id: 'out', version: '1', origin: 'cache' };
  pm._cands = [candIn, candOut];
  const safeIn = pm._safeThumb(candIn);
  const safeOut = pm._safeThumb(candOut);
  const recheckIn = pm.recheckThumb({ id: 'in', version: '1' });
  const recheckOut = pm.recheckThumb({ id: 'out', version: '1' });
  const packsSrc = fs.readFileSync(path.join(ROOT, 'src', 'packs.js'), 'utf8');
  const libOutside = new LibraryManager({ root: path.join(UNIT, 'lib-thumb-root'), cacheDir: path.join(UNIT, 'lib-thumb-cache'), indexFile: path.join(UNIT, 'lib-thumb-cache', 'idx.json'), onChange: () => {} });
  fs.mkdirSync(path.join(UNIT, 'lib-thumb-root'), { recursive: true });
  const lib2 = new LibraryManager({ root: path.join(UNIT, 'lib-thumb-root'), cacheDir: path.join(UNIT, 'lib-thumb-cache'), indexFile: path.join(UNIT, 'lib-thumb-cache', 'idx.json'), onChange: () => {} });
  const lIn = lib2.safeThumbSrc({ roles: { poster: { abs: path.join(UNIT, 'lib-thumb-root', 'p.png') } } });
  const lOut = lib2.safeThumbSrc({ roles: { poster: { abs: path.join(outside, 'poster.png') } } });
  fs.writeFileSync(path.join(UNIT, 'lib-thumb-root', 'p.png'), 'p');
  const lIn2 = lib2.safeThumbSrc({ roles: { poster: { abs: path.join(UNIT, 'lib-thumb-root', 'p.png') } } });
  check('W16 P1-14 thumbSrc 真实路径复检：manifest 候选 poster realpath 在根内才下发（库外返回空），packSummary 用 recheckThumb；形象库 safeThumbSrc 越界返回空',
    /^file://///.test(safeIn) && safeOut === '' && /^file://///.test(recheckIn) && recheckOut === '' && lOut === '' && lIn2 !== '' && lIn === '' // 文件尚未创建时 realpath 失败返回 ''
      && /recheckThumb\(p\)/.test(mainSrc) && /_safeThumb\(c\)/.test(packsSrc) && /safeThumbSrc/.test(libSrc) && /library\.safeThumbSrc\(it\)/.test(mainSrc),
    JSON.stringify({ safeIn, safeOut, recheckIn, recheckOut, lOut, lIn2 }));

  // P1-15 fitScale 小工作区（1366x768@125% → 工作区约 1092x574）
  const small = geometry.cardDims('standard', { width: 1092, height: 574 });
  const normal = geometry.cardDims('standard', { width: 1920, height: 1040 });
  const compactSmall = geometry.cardDims('compact', { width: 800, height: 400 });
  const fitOk = small.fitScale > 0.9 && small.fitScale < 1 && small.winW <= 1092 && small.winH <= 574 && small.cardW < 340 && small.cardH < 576
    && normal.fitScale === 1 && normal.cardW === 340 && normal.cardH === 576
    && compactSmall.fitScale < 1 && compactSmall.winW <= 800 && compactSmall.winH <= 400;
  const fitWiring = /const geometry = require\('\.\/geometry'\)/.test(mainSrc) && /return geometry\.cardDims\(tierOrW, wa \|\| currentWorkArea\(\)\)/.test(mainSrc)
    && /fitScale: dims\.fitScale \|\| 1/.test(mainSrc)
    && /rootBox\.style\.transform = `scale\(\$\{fit\}\)`/.test(appSrc) && /root\.style\.setProperty\('--s', String\(dockedNow \? 1 : fit\)\)/.test(appSrc);
  check('W17 P1-15 fitScale 小工作区：1366×768@125% 工作区下卡片/窗口等比缩小且不越界；正常屏保持 340×576/260×412；主进程与渲染端接线',
    fitOk && fitWiring, JSON.stringify({ small, normal, c: compactSmall, fitWiring }));

  // P1-16 拖拽吸附动画无跳变：预览→交接→过渡比例连续；迟滞区松手回弹
  const animOk = /function onResizePreview\(d\)/.test(appSrc)
    && /const ratio = oldW && newW \? oldW \/ newW : 1;/.test(appSrc)
    && /wrap\.style\.transform = `scale\(\$\{sc \* ratio\}\)`/.test(appSrc)
    && /if \(handoffScale > 0\) fromS \*= handoffScale;/.test(appSrc)
    && /wrap\.classList\.add\('restoring'\)/.test(appSrc)
    && /dragPreviewScale/.test(appSrc)
    && /body\.previewing \.card-wrap \{ transition: none !important; \}/.test(css)
    && /\.card-wrap\.restoring \{ transition: transform/.test(css)
    && /setTimeout\(\(\) => \{ if \(resizeAnimCleanup === cleanup\) cleanup\(\); \}, 360\)/.test(appSrc);
  check('W18 P1-16 拖拽吸附无跳变：重置按当前预览 scale 缓动回弹（restoring，有兜底清理）；handoff 按新旧档比例折算起始 scale，过渡起始=交接 scale 连续',
    animOk, '');

  // P1-17 紧凑档抽屉/设置排版完整（允许换行，不截断）
  const layoutOk = /body\.tier-compact \.ov-foot \{ flex-wrap: wrap;/.test(css)
    && /body\.tier-compact \.todo-edit \.er \{ flex-wrap: wrap;/.test(css)
    && /\.chk \{ flex-wrap: wrap;/.test(css)
    && /\.set-body \{ overflow-x: hidden; \}/.test(css)
    && /\.quick-add-err \{/.test(css)
    && /#syncDirHint, #syncStatus, #syncErr/.test(css)
    && /id="quickAddErr"/.test(fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8'))
    && /id="btnSyncChoose"/.test(fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8'));
  check('W19 P1-17 紧凑档抽屉/设置排版：底部状态/编辑行/复选行/同步区允许换行不横向溢出，错误行与同步设置样式就位',
    layoutOk, '');

  // v1.4.1：计时运行中禁止点击数字进入编辑（轻提示「暂停后可修改」，不暂停计时）；未开始/暂停/停止后可修改
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  const stBody = appSrc.split('function startTimeEdit() {')[1].split('\n  }')[0];
  const hintFnBody = appSrc.split('function showTimeHint(text) {')[1].split('\n  }')[0];
  const v141GuardOk = /if \(view\.status === 'running'\) \{ showTimeHint\('暂停后可修改'\); return; \}/.test(stBody)
    && !/muse\.cmd\('toggle'\)/.test(stBody)
    && /window\.muse\.cmd\('pin'\);\s*\n\s*editingTime = true;/.test(stBody)
    && /if \(view && view\.status === 'running'\) \{ endTimeEdit\(\); return; \}/.test(appSrc)
    && /if \(editingTime && runningNow\) endTimeEdit\(\);/.test(appSrc);
  check('W20 v1.4.1 运行中点击数字禁止进入编辑且不暂停：startTimeEdit 对 running 仅提示并返回（不再 cmd(toggle)），commitTimeEdit 运行中不落盘，外部启动计时时退出编辑',
    v141GuardOk, JSON.stringify({ guard: /showTimeHint\('暂停后可修改'\); return;/.test(stBody), noToggle: !/muse\.cmd\('toggle'\)/.test(stBody) }));

  const v141UiOk = /id="timeHint" class="time-hint" role="status" aria-live="polite" hidden>暂停后可修改<\/div>/.test(htmlSrc)
    && /\.time\.locked \{ cursor: default; \}/.test(css)
    && /\.time-hint \{[^}]*position: absolute;/s.test(css)
    && /\.time-hint\.show \{ opacity: 1;/.test(css)
    && /body\.tier-compact \.time-hint \{/.test(css)
    && /timeHintTimer = setTimeout\(\(\) => \{ el\.classList\.remove\('show'\); el\.hidden = true; \}, 1800\)/.test(hintFnBody)
    && /timeEl\.addEventListener\('keydown', \(e\) => \{ if \(e\.key === 'Enter' \|\| e\.key === ' '\) \{ e\.preventDefault\(\); startTimeEdit\(\); \} \}\);/.test(appSrc)
    && /timeEl\.classList\.toggle\('locked', runningNow && !celebrating\)/.test(appSrc)
    && /timeEl\.title = celebrating\s*\n\s*\? '完成庆祝中，暂不可修改时长'\s*\n\s*: \(runningNow \? '计时运行中，暂停后可修改' : '点击修改当前阶段默认时长（00:01 - 599:59）'\);/.test(appSrc)
    && /if \(!runningNow\) hideTimeHint\(\);/.test(appSrc);
  check('W21 v1.4.1 轻提示与可改状态接线：timeHint 元素/样式/1.8s 自动隐藏、运行中锁定态与 title、键盘 Enter/Space 同走 startTimeEdit、非运行状态清除提示',
    v141UiOk, '');
}

// ============================================================================
// 11. v1.4.2：同步目录扁平结构优先 / 旧结构兼容 / 自动建目录 / 不可写保护 / W10b / 接线
// ============================================================================
function testSyncPathsV142() {
  const base = path.join(UNIT, 'v142-syncpaths');
  fs.mkdirSync(base, { recursive: true });
  const none = resolveSyncLayout('');
  const fresh = path.join(base, 'fresh');
  const layFresh = resolveSyncLayout(fresh);
  const ensFresh = ensureSyncDirs(fresh);
  const ensAgain = ensureSyncDirs(fresh);
  const both = path.join(base, 'both');
  fs.mkdirSync(path.join(both, 'inputs'), { recursive: true });
  fs.mkdirSync(path.join(both, '01_任务发布', 'inputs'), { recursive: true });
  const layBoth = resolveSyncLayout(both);
  const legacy = path.join(base, 'legacy');
  fs.mkdirSync(path.join(legacy, '01_任务发布', 'inputs'), { recursive: true });
  const layLegacy = resolveSyncLayout(legacy);
  const ensLegacy = ensureSyncDirs(legacy);
  const blockedFile = path.join(base, 'blocked-file');
  fs.writeFileSync(blockedFile, 'x', 'utf8');
  let threw = false;
  let ensBlocked = null;
  try { ensBlocked = ensureSyncDirs(blockedFile); } catch (_) { threw = true; }
  const ensEmpty = ensureSyncDirs('');
  const flatDirsExist = fs.existsSync(path.join(fresh, 'inputs')) && fs.statSync(path.join(fresh, 'inputs')).isDirectory()
    && fs.existsSync(path.join(fresh, 'outputs')) && fs.statSync(path.join(fresh, 'outputs')).isDirectory();
  const legacyOutExists = fs.existsSync(path.join(legacy, '02_WB交付', 'outputs'));
  check('W22 v1.4.2 syncpaths：扁平结构默认并自动创建 inputs/outputs（二次幂等）；两者同在扁平优先；旧结构（01_任务发布/inputs）识别并补建 02_WB交付/outputs；路径为文件/空路径返回错误不抛异常',
    none.layout === 'none'
      && layFresh.layout === 'flat' && layFresh.inputDir === path.join(fresh, 'inputs') && layFresh.outputDir === path.join(fresh, 'outputs')
      && ensFresh.ok === true && ensFresh.layout === 'flat' && ensFresh.created.includes(ensFresh.inputDir) && ensFresh.created.includes(ensFresh.outputDir) && flatDirsExist
      && ensAgain.ok === true && ensAgain.created.length === 0
      && layBoth.layout === 'flat' && layLegacy.layout === 'legacy' && layLegacy.inputDir === path.join(legacy, '01_任务发布', 'inputs')
      && ensLegacy.ok === true && ensLegacy.layout === 'legacy' && legacyOutExists
      && threw === false && !!ensBlocked && ensBlocked.ok === false && /不可写/.test(ensBlocked.error || '')
      && ensEmpty.ok === false && /未设置/.test(ensEmpty.error || ''),
    JSON.stringify({ none: none.layout, fresh: { lay: layFresh.layout, ens: ensFresh.ok, created: ensFresh.created.length, again: ensAgain.created.length },
      both: layBoth.layout, legacy: { lay: layLegacy.layout, ok: ensLegacy.ok, out: legacyOutExists },
      blocked: ensBlocked && { ok: ensBlocked.ok, err: ensBlocked.error }, empty: ensEmpty.error }));
}

function testFlatLayoutV142() {
  const base = path.join(UNIT, 'v142-layouts');
  const flatSync = path.join(base, 'flat');
  fs.mkdirSync(path.join(flatSync, 'inputs'), { recursive: true });
  const nowMs = Date.now();
  const freshIso = new Date(nowMs - 60000).toISOString();
  const resetIso = new Date(nowMs + 12 * 3600e3).toISOString();
  const put = (dir, name, obj) => fs.writeFileSync(path.join(dir, name), JSON.stringify(obj), 'utf8');
  put(path.join(flatSync, 'inputs'), 'quota-20261219-100000.json', { used_percent: 33, reset_at: resetIso, updated_at: freshIso, plan: 'plus', seq: 21 });
  put(path.join(flatSync, 'inputs'), 'todos-20261219-100000.json', {
    updated_at: freshIso, source: 'muse',
    items: [{ id: 'fm1', title: '扁平待办', priority: 'high', due: null, remind: null, status: 'open', created_at: freshIso, updated_at: freshIso }]
  });
  const qf = new QuotaWatcher({ file: path.join(base, 'q.json'), lastGoodFile: path.join(base, 'qf-lg.json'), refreshSeconds: 60, staleHours: 24, syncDir: flatSync });
  const sq = qf.refresh(true);
  const iq = qf.syncInfo();
  const st = new TodoStore({ dir: path.join(base, 'flat-client'), ledgerFile: path.join(base, 'flat-ledger.jsonl'), syncDir: flatSync });
  st.load(true);
  const fm = st.find('fm1');
  const flatAdd = st.add({ title: '扁平新增待办' });
  const rbFlat = path.join(flatSync, 'outputs', 'todos-events.jsonl');
  const outFlatText = fs.existsSync(rbFlat) ? fs.readFileSync(rbFlat, 'utf8') : '';
  const infoFlat = st.syncInfo();
  const flatOk = sq.usedPercent === 33 && sq.seq === 21 && sq.status === 'ok' && sq.source === 'muse-sync'
    && iq.mode === 'muse-sync' && iq.layout === 'flat' && iq.available === true && iq.snapshotFile === 'quota-20261219-100000.json'
    && fm && fm.title === '扁平待办' && fm.source === 'muse'
    && outFlatText.includes('扁平新增待办') && outFlatText.includes(flatAdd.id)
    && infoFlat.layout === 'flat' && infoFlat.inputDir === path.join(flatSync, 'inputs') && infoFlat.outputDir === path.join(flatSync, 'outputs')
    && !fs.existsSync(path.join(flatSync, '01_任务发布')) && st.state().syncOk === true;

  // 旧任务包结构：01_任务发布/inputs + 02_WB交付/outputs 仍完整兼容
  const legSync = path.join(base, 'legacy');
  const legIn = path.join(legSync, '01_任务发布', 'inputs');
  fs.mkdirSync(legIn, { recursive: true });
  put(legIn, 'quota-20261219-110000.json', { used_percent: 44, reset_at: resetIso, updated_at: freshIso, plan: 'plus', seq: 22 });
  put(legIn, 'todos-20261219-110000.json', {
    updated_at: freshIso, source: 'muse',
    items: [{ id: 'lm1', title: '旧结构待办', priority: 'normal', due: null, remind: null, status: 'open', created_at: freshIso, updated_at: freshIso }]
  });
  const ql = new QuotaWatcher({ file: path.join(base, 'q.json'), lastGoodFile: path.join(base, 'ql-lg.json'), refreshSeconds: 60, staleHours: 24, syncDir: legSync });
  const sql = ql.refresh(true);
  const iql = ql.syncInfo();
  const stl = new TodoStore({ dir: path.join(base, 'legacy-client'), ledgerFile: path.join(base, 'legacy-ledger.jsonl'), syncDir: legSync });
  stl.load(true);
  const lm = stl.find('lm1');
  stl.add({ title: '旧结构新增待办' });
  const rbLegacy = path.join(legSync, '02_WB交付', 'outputs', 'todos-events.jsonl');
  const outLegText = fs.existsSync(rbLegacy) ? fs.readFileSync(rbLegacy, 'utf8') : '';
  const iLegacy = stl.syncInfo();
  const legacyOk = sql.usedPercent === 44 && sql.seq === 22 && sql.source === 'muse-sync' && iql.layout === 'legacy'
    && iql.available === true && lm && lm.title === '旧结构待办'
    && outLegText.includes('旧结构新增待办') && iLegacy.layout === 'legacy'
    && !fs.existsSync(path.join(legSync, 'inputs')) && !fs.existsSync(path.join(legSync, 'outputs'));

  // 新旧结构同时存在：额度扫描优先扁平
  const bothSync = path.join(base, 'both');
  fs.mkdirSync(path.join(bothSync, 'inputs'), { recursive: true });
  fs.mkdirSync(path.join(bothSync, '01_任务发布', 'inputs'), { recursive: true });
  put(path.join(bothSync, 'inputs'), 'quota-20261219-120000.json', { used_percent: 77, reset_at: resetIso, updated_at: freshIso, plan: 'plus', seq: 23 });
  put(path.join(bothSync, '01_任务发布', 'inputs'), 'quota-20261219-120000.json', { used_percent: 11, reset_at: resetIso, updated_at: freshIso, plan: 'plus', seq: 1 });
  const scanBoth = scanQuotaSnapshot(bothSync);
  const bothText = scanBoth.ok ? JSON.parse(scanBoth.text) : {};
  const bothOk = scanBoth.ok === true && scanBoth.layout === 'flat' && bothText.used_percent === 77 && scanBoth.name === 'quota-20261219-120000.json';

  check('W23 v1.4.2 扁平优先+旧结构兼容：扁平 inputs/outputs 读取快照/回读事件且不建旧目录；旧结构 01_任务发布/inputs + 02_WB交付/outputs 读写兼容且不建扁平目录；新旧并存扁平优先',
    flatOk && legacyOk && bothOk,
    JSON.stringify({ flatOk, legacyOk, bothOk, sq: { u: sq.usedPercent, seq: sq.seq, st: sq.status }, iq: { layout: iq.layout, file: iq.snapshotFile },
      infoFlat: { layout: infoFlat.layout, in: infoFlat.inputDir, out: infoFlat.outputDir }, outFlat: outFlatText.length,
      sql: { u: sql.usedPercent, seq: sql.seq }, iql: iql.layout, outLeg: outLegText.length, scanBoth: bothText.used_percent }));
}

function testUnwritableV142() {
  const base = path.join(UNIT, 'v142-unwritable');
  const good = path.join(base, 'sync');
  fs.mkdirSync(path.join(good, 'inputs'), { recursive: true });
  const nowMs = Date.now();
  const freshIso = new Date(nowMs - 60000).toISOString();
  const resetIso = new Date(nowMs + 12 * 3600e3).toISOString();
  fs.writeFileSync(path.join(good, 'inputs', 'quota-20261219-100000.json'), JSON.stringify({ used_percent: 51, reset_at: resetIso, updated_at: freshIso, plan: 'plus', seq: 31 }), 'utf8');
  fs.writeFileSync(path.join(good, 'inputs', 'todos-20261219-100000.json'), JSON.stringify({
    updated_at: freshIso, source: 'muse',
    items: [{ id: 'wm1', title: '可写快照待办', priority: 'normal', due: null, remind: null, status: 'open', created_at: freshIso, updated_at: freshIso }]
  }), 'utf8');
  const blockedFile = path.join(base, 'blocked-file');
  fs.writeFileSync(blockedFile, 'x', 'utf8');
  const q = new QuotaWatcher({ file: path.join(base, 'q.json'), lastGoodFile: path.join(base, 'lg.json'), refreshSeconds: 60, staleHours: 24, syncDir: good });
  q.refresh(true);
  const st = new TodoStore({ dir: path.join(base, 'client'), ledgerFile: path.join(base, 'ledger.jsonl'), syncDir: good });
  st.load(true);
  const wmBefore = st.find('wm1');
  const local1 = st.add({ title: '可写期本地待办' });

  // 同步目录指向普通文件（不可写）：报错、保留 last-good 与本地任务、本地添加不冻结
  q.setSyncDir(blockedFile);
  st.setSyncDir(blockedFile);
  st.load(true);
  const qB = q.snapshot;
  const qInfoB = q.syncInfo();
  const keptBefore = st.items.some((x) => x.id === 'wm1') && st.items.some((x) => x.id === local1.id);
  const blockedAdd = st.add({ title: '不可写期本地新增' });
  const stInfoB = st.syncInfo();
  const stStateB = st.state();
  const blockedOk = qB.usedPercent === 51 && qB.seq === 31 && qB.status === 'stale'
    && qInfoB.available === false && /不可写/.test(qInfoB.error || '')
    && !!wmBefore && keptBefore && st.items.some((x) => x.id === blockedAdd.id)
    && stInfoB.available === false && /不可写/.test(stInfoB.error || '')
    && /不可写/.test(stInfoB.readbackError || '')
    && stStateB.syncOk === false && st.syncError === SYNC_ERR_TEXT;

  // 恢复可写目录：错误清除、数据保留、本地新增可回读
  q.setSyncDir(good);
  st.setSyncDir(good);
  st.load(true);
  const qBack = q && q.syncInfo();
  const stBack = st.syncInfo();
  const retained = st.items.some((x) => x.id === 'wm1') && st.items.some((x) => x.id === local1.id) && st.items.some((x) => x.id === blockedAdd.id);
  const backAdd = st.add({ title: '恢复后可写新增' });
  const rbText = fs.readFileSync(path.join(good, 'outputs', 'todos-events.jsonl'), 'utf8');
  const stateBack = st.state();
  const recoverOk = q.snapshot.usedPercent === 51 && qBack.available === true && stBack.available === true
    && retained && rbText.includes('恢复后可写新增') && st.items.some((x) => x.id === backAdd.id) && stateBack.syncOk === true;
  check('W24 v1.4.2 同步目录不可写：额度/待办均报错并保留 last-good 与已有任务、本地添加不冻结、回读记录失败不清数据；恢复可写目录后错误清除、数据保留且新增可回读',
    blockedOk && recoverOk,
    JSON.stringify({ blockedOk, recoverOk, qB: { u: qB.usedPercent, st: qB.status, avail: qInfoB.available }, qErrB: qInfoB.error,
      stErrB: stInfoB.error, rbErrB: stInfoB.readbackError, syncOkB: stStateB.syncOk,
      qBack: q.snapshot.usedPercent, retained, rbLen: rbText.length, syncOkBack: stateBack.syncOk }));
}

function testW10bV142() {
  const base = path.join(UNIT, 'v142-w10b');
  const sync = path.join(base, 'sync');
  const inputs = path.join(sync, 'inputs');
  fs.mkdirSync(inputs, { recursive: true });
  const tsIso = (ms) => new Date(ms).toISOString();
  const putSnap = (name, headerMs, items) => fs.writeFileSync(path.join(inputs, name), JSON.stringify({ updated_at: tsIso(headerMs), source: 'muse', items }), 'utf8');
  const mkR = (title, updMs, status) => ({
    id: 'r2', title, priority: 'normal', due: null, remind: null, status: status || 'open',
    created_at: tsIso(T0 + 30000), updated_at: tsIso(updMs)
  });
  putSnap('todos-20261218-130000.json', T0 + 30000, [mkR('重现任务', T0 + 30000)]);
  const dir = path.join(base, 'client');
  const ledger = path.join(base, 'ledger.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const s = new TodoStore({ dir, ledgerFile: ledger, syncDir: sync });
  s.load(true);
  const seen1 = !!s.find('r2') && s.find('r2').status === 'open';
  // 快照省略 r2 = 删除（外部墓碑）
  putSnap('todos-20261218-140000.json', T0 + 60000, []);
  s.load(true);
  const gone = !s.find('r2') && s.tombstones.some((t) => t.id === 'r2');
  // 上一次生命周期遗留的本地 complete 事件（ts 晚于随后重现快照的 updated_at 90s；旧实现屏障只取 max(墓碑, recreated_at, inboxTs)=90s，会回放成 done）
  fs.appendFileSync(s.eventsFile, evLine({ event_id: 'old-complete-r2', ts: tsIso(T0 + 120000), type: 'complete', id: 'r2', payload: { completed_at: tsIso(T0 + 120000) } }) + '\n', 'utf8');
  // 同 id 重现（快照 updated_at 仅 90s，早于旧 complete 的 120s）
  putSnap('todos-20261218-150000.json', T0 + 90000, [mkR('重现任务', T0 + 90000)]);
  s.load(true);
  const r2 = s.find('r2');
  const barrier = s.recreateBarriers && s.recreateBarriers.r2;
  const openAfterReplay = !!r2 && r2.status === 'open' && r2.title === '重现任务' && barrier >= T0 + 120000;
  // 重启（新实例）仍 open：屏障覆盖旧事件最大时间并持久化
  const s2 = new TodoStore({ dir, ledgerFile: ledger, syncDir: sync });
  s2.load(true);
  const openAfterRestart = !!s2.find('r2') && s2.find('r2').status === 'open';
  // 重现之后的新本地 complete（真实当前时间，晚于屏障）正常生效
  s2.complete('r2');
  const doneNew = !!s2.find('r2') && s2.find('r2').status === 'done';
  const s3 = new TodoStore({ dir, ledgerFile: ledger, syncDir: sync });
  s3.load(true);
  const doneKept = !!s3.find('r2') && s3.find('r2').status === 'done';
  // appendEvent ts 严格递增（毫秒）
  const monoDir = path.join(base, 'mono');
  fs.mkdirSync(monoDir, { recursive: true });
  const sm = new TodoStore({ dir: monoDir, ledgerFile: path.join(base, 'mono-ledger.jsonl') });
  const e1 = sm.appendEvent('focus', 'mx', { add: 1 });
  const e2 = sm.appendEvent('focus', 'mx', { add: 1 });
  const monoOk = Date.parse(e2.ts) > Date.parse(e1.ts);
  check('W25 v1.4.2 W10b 修复：同 id 删除后重现时重建屏障覆盖该 id 旧事件最大时间（含晚于重现快照的旧 complete）→ 旧 complete 不回放成 done 并持久化；重现后的新 complete 正常生效；事件 ts 严格递增',
    seen1 && gone && openAfterReplay && openAfterRestart && doneNew && doneKept && monoOk,
    JSON.stringify({ seen1, gone, openAfterReplay, barrier: barrier ? barrier - T0 : barrier, openAfterRestart, doneNew, doneKept, monoOk }));
}

function testStaticV142() {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build.py'), 'utf8');
  const mainOk = /const \{ ensureSyncDirs, resolveSyncLayout \} = require\('\.\/syncpaths'\)/.test(mainSrc)
    && /function setMuseSyncDir\(dir\) \{[\s\S]{0,600}if \(fs\.existsSync\(d\) && !fs\.statSync\(d\)\.isDirectory\(\)\) return \{ ok: false, error: '同步目录路径是文件，不是文件夹' \};/.test(mainSrc)
    && /ensured = ensureSyncDirs\(d\);[\s\S]{0,120}if \(!ensured\.ok\) \{[\s\S]{0,120}return \{ ok: false, error: ensured\.error \|\| '同步目录不可写' \};/.test(mainSrc)
    && /cfg\.museSyncDir = d;\s*\n\s*persistConfig\(\);[\s\S]{0,220}todos\.setSyncDir\(d\)[\s\S]{0,120}quota\.setSyncDir\(d\)/.test(mainSrc)
    && /return \{ ok: true, syncDir: d, layout: ensured \? ensured\.layout : 'none', created: ensured \? ensured\.created : \[\], sync: buildSyncStatus\(\) \}/.test(mainSrc)
    && /title: '选择 Muse 同步文件夹（自动创建 inputs\/outputs；兼容旧任务包结构）'/.test(mainSrc)
    && /layout: demo \? '' : layout/.test(mainSrc)
    && /if \(d && !IS_TEST\) return \{ ok: false, error: '路径只能通过对话框选择' \};/.test(mainSrc);
  const rendererOk = /syncLayout === 'legacy'[\s\S]{0,160}旧任务包结构（01_任务发布\/inputs \+ 02_WB交付\/outputs）/.test(appSrc)
    && /新版扁平结构（inputs \+ outputs/.test(appSrc)
    && /目录结构：\$\{layoutLabel\}/.test(appSrc)
    && /只读扫描 inputs\/quota-\*\.json、inputs\/todos-\*\.json 最新快照；事件回读写入 outputs\/todos-events\.jsonl；兼容旧结构 01_任务发布\/inputs 与 02_WB交付\/outputs/.test(appSrc)
    && /自动创建 inputs\/outputs；新版扁平结构优先，兼容旧任务包结构/.test(appSrc)
    && /自动建 inputs\/outputs；扁平结构优先，兼容旧任务包结构/.test(htmlSrc);
  const readmeSrc = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const distReadme = fs.readFileSync(path.join(ROOT, 'scripts', 'README.dist.txt'), 'utf8');
  const docsOk = /1\.5\.0/.test(readmeSrc) && /inputs\/|扁平结构/.test(readmeSrc)
    && /新版扁平结构优先/.test(buildSrc) && /扁平结构优先/.test(buildSrc)
    && /1\.4\.2/.test(distReadme) && /新版扁平结构优先/.test(distReadme) && /\/sync\/files/.test(distReadme);
  check('W26 v1.4.2 接线与文档：main 选择目录自动建 inputs/outputs 且不可写不改配置、返回 layout/created；渲染端目录结构提示（扁平优先/兼容旧结构）；README/使用说明/build 文档含 v1.4.2 同步目录与同步区端点',
    mainOk && rendererOk && docsOk,
    JSON.stringify({ mainOk, rendererOk, docsOk }));
}

// ============================================================================
// 执行
// ============================================================================
async function main() {
  testP0Add();
  testP0ConflictReload();
  testP0Barriers();
  testP0Allowlist();
  testP1Todos();
  testMuseTodos();
  testQuotaV14();
  await testLibraryV14();
  testDemoV14();
  testGeometryAndStatic();
  testSyncPathsV142();
  testFlatLayoutV142();
  testUnwritableV142();
  testW10bV142();
  testStaticV142();
  cleanDir(UNIT);
  console.log('\n================ v1.4 单元/集成汇总 ================');
  console.log(`共 ${results.length} 项，通过 ${results.length - failed} 项，失败 ${failed} 项`);
  if (failed) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
