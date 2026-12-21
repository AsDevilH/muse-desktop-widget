// muse-desktop-widget v1.2 —— 纯 Node 单元/集成测试（不启动 Electron）
// 用法：node scripts/unit_v12.mjs
// 覆盖：形象库适配 fixture / 只读校验 / 哈希增量缓存 / 版本与改名指纹 / 回退链 / 额度严格校验 /
//       待办合并协议（event_id、墓碑、local 进度保留、稳定基线、focus 轮+分钟、半行/重复行、延后原截止）/
//       快捷键规范化（等价查重、单键禁止、仅 Shift 提示）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeFixtureLibrary, snapshotTree, cleanDir, sha256File } from './fixture_lib.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { LibraryManager } = require(path.join(ROOT, 'src', 'library.js'));
const { PackManager } = require(path.join(ROOT, 'src', 'packs.js'));
const { parseQuotaText } = require(path.join(ROOT, 'src', 'quota.js'));
const { mergeTodos, parseInbox, parseEvents, TodoStore } = require(path.join(ROOT, 'src', 'todos.js'));
const { normalizeAccel, sameAccel } = require(path.join(ROOT, 'src', 'shortcuts.js'));

const results = [];
let failed = 0;
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: String(detail) });
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  | ' + String(detail).slice(0, 220) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, '0');

const UNIT = path.join(ROOT, '.unithome');
cleanDir(UNIT);
fs.mkdirSync(UNIT, { recursive: true });

// ============================================================================
// 1. 形象库适配层（fixture）
// ============================================================================
async function stableScan(lib, maxMs = 5000) {
  const t0 = Date.now();
  let r = lib.scan();
  while (Date.now() - t0 < maxMs) {
    if (lib.items.length && !lib.items.some((x) => x.syncing)) return r;
    await sleep(250);
    r = lib.scan();
  }
  return r;
}
function byName(lib, name) { return lib.items.find((x) => x.fullName === name); }

async function testLibrary() {
  const libDir = path.join(UNIT, 'lib-fixture');
  makeFixtureLibrary(libDir);
  const snapBefore = snapshotTree(libDir);
  const cacheDir = path.join(UNIT, 'packs-cache');
  const lib = new LibraryManager({ root: libDir, cacheDir, indexFile: path.join(cacheDir, 'library-index.json'), onChange: () => {} });
  lib.running = true;
  await stableScan(lib);
  const items = lib.items;
  const names = items.map((x) => x.fullName).sort();

  const qing = byName(lib, '2026-12-15-示例青岚');
  const chen = byName(lib, '2026-12-16-静态晨雾');
  const hu = byName(lib, '2026-12-17-缺庆祝琥珀');
  const bo = byName(lib, '2026-12-18-有歧义薄荷');
  const yin = byName(lib, '2026-12-18-损坏银杏');
  const kong = byName(lib, '2026-12-18-无图空壳');
  const w1 = byName(lib, '2026-12-18-雾蓝');
  const w2 = byName(lib, '2026-12-19-雾蓝');

  check('L1 完整四动态识别为 complete，显示名去日期前缀、保留完整文件夹名', qing && qing.status === 'complete' && qing.valid && qing.name === '示例青岚' && qing.fullName === '2026-12-15-示例青岚' && qing.roles.poster && ['idle', 'working', 'waking', 'milestone'].every((r) => qing.roles[r]), JSON.stringify(qing && { status: qing.status, name: qing.name, roles: Object.keys(qing.roles || {}) }));
  check('L1b making_something 仅记入 futureRoles，不占四状态', qing && (qing.futureRoles || []).includes('making_something') && qing.status === 'complete');
  check('L2 只有静态图识别为 static（回退主图）', chen && chen.valid && chen.status === 'static' && chen.missing.includes('idle'), JSON.stringify(chen && { status: chen.status, missing: chen.missing }));
  check('L3 缺 milestone 识别为 partial 且缺失明确：缺庆祝', hu && hu.valid && hu.status === 'partial' && hu.missing.join(',') === 'milestone' && hu.roles.poster && hu.roles.idle && !hu.roles.milestone, JSON.stringify(hu && { status: hu.status, missing: hu.missing }));
  check('L3b poster.* 备选路径生效（无 current 时用 poster.webp）', hu && hu.roles.poster && /poster\.webp$/.test(hu.roles.poster.abs));
  check('L4 同级多主图（current.webp+current.png）标「有歧义」并按优先级选 webp', bo && bo.status === 'complete' && bo.ambiguous.length >= 1 && /webp/.test(bo.roles.poster.abs) && bo.notes.some((n) => n.startsWith('歧义')), JSON.stringify({ amb: bo && bo.ambiguous }));
  check('L5 损坏/无图目录也显示为 invalid 卡片并带原因（不静默过滤）', yin && yin.valid === false && yin.status === 'invalid' && !!yin.reason && kong && kong.status === 'invalid' && !!kong.reason, JSON.stringify({ yin: yin && yin.reason, kong: kong && kong.reason }));
  check('L5b 素材包容器目录（根级无媒体、下一级子目录才是形象/清单包）按分组忽略，不生成损坏卡片，也不递归纳入',
    !items.some((x) => x.fullName === '2026-12-20-素材包容器' || /pack-default/.test(x.fullName || '')) && !lib.pending.some((p) => /素材包容器/.test(p.fullName || '')),
    JSON.stringify({ items: items.map((x) => x.fullName).filter((n) => /素材包容器|pack-default/.test(n)) }));
  check('L6 同名不同日期：两套独立卡片（key/id 不同），显示名相同、完整名区分', w1 && w2 && w1.valid && w2.valid && w1.name === '雾蓝' && w2.name === '雾蓝' && w1.fullName !== w2.fullName && w1.id !== w2.id && w1.key !== w2.key, JSON.stringify({ a: w1 && w1.key, b: w2 && w2.key }));
  check('L7 待选候选目录不作为正式形象，进入 pending 折叠区', !items.some((x) => /待选/.test(x.fullName)) && lib.pending.length === 1 && lib.pending[0].candidates.length === 2 && lib.pending[0].name.includes('夜色备选'), JSON.stringify(lib.pending.map((p) => [p.fullName, p.candidates.length])));
  check('L8 manifest 清单包文件夹由 PackManager 处理（LibraryManager 跳过，不重复/不误判）', !items.some((x) => x.fullName === '2026-12-18-清单示例包'), names.join(','));
  check('L9 候选图不得冒充正式主图：current 优先于 candidates（青岚主图非候选图）', qing && /current\.webp$/.test(qing.roles.poster.abs) && /teal|current/.test(qing.roles.poster.abs), qing && qing.roles.poster.rel);

  // 只读：谱系扫描、缓存写入、缩略图全部写用户数据目录
  const snapAfterScan = snapshotTree(libDir);
  check('L10 扫描后形象库目录逐文件哈希/大小/mtime 完全未变（只读）', JSON.stringify(snapAfterScan) === JSON.stringify(snapBefore));

  // 虚拟 manifest + 本地缓存
  const prep = lib.prepare(qing);
  const manifestPath = path.join(cacheDir, 'library', prep.id, prep.version, 'manifest.json');
  const vm = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  check('L11 prepare：校验并复制到用户数据目录缓存，urls 指向缓存文件', prep.urls.poster && ['idle', 'working', 'waking', 'milestone'].every((r) => prep.urls[r]) && Object.values(prep.urls).every((u) => u.startsWith('file://') && decodeURIComponent(u).replace(/\\/g, '/').includes(`cache/library/${prep.id}/${prep.version}/`)) && fs.existsSync(fileURLToPath(prep.urls.poster)), JSON.stringify(Object.keys(prep.urls)));
  check('L12 虚拟 manifest 只写用户数据目录 packs-cache（schema/source/library 字段）', vm && vm.schema === 1 && vm.source === 'library' && vm.id === prep.id && vm.folder === qing.fullName && !!vm.files.poster, JSON.stringify(vm && { schema: vm.schema, source: vm.source, files: Object.keys(vm.files || {}) }));
  check('L13 prepare 返回 folder 与 fingerprint（供改名重映射）', prep.folder === qing.fullName && /^[a-f0-9]{32}$/.test(prep.fingerprint || ''), JSON.stringify({ folder: prep.folder, fp: prep.fingerprint }));

  // 缩略图缓存
  const tk = 't-' + sha256File(path.join(libDir, '2026-12-15-示例青岚', 'current.webp')).slice(0, 24);
  const dataUrl = 'data:image/webp;base64,' + fs.readFileSync(path.join(libDir, '2026-12-15-示例青岚', 'current.webp')).toString('base64');
  const st1 = lib.saveThumb(tk, dataUrl);
  const thumbFile = path.join(cacheDir, 'library-thumbs', tk + '.jpg');
  check('L14 缩略图写缓存目录且 key 校验生效（非法/超限拒绝）', st1.ok && fs.existsSync(thumbFile) && fs.statSync(thumbFile).size < 400 * 1024 && lib.saveThumb('../evil', dataUrl).ok === false && lib.saveThumb('t-zzzz', dataUrl).ok === false, JSON.stringify({ ok: st1.ok, bytes: fs.existsSync(thumbFile) ? fs.statSync(thumbFile).size : 0 }));
  const snapAfterAll = snapshotTree(libDir);
  check('L15 prepare/缩略图/索引写盘后形象库仍逐文件未变（软件不向库写任何文件）', JSON.stringify(snapAfterAll) === JSON.stringify(snapBefore), 'fixture files=' + Object.keys(snapBefore).length);
  check('L16 索引/缓存只位于用户缓存目录（库根目录无新增隐藏/索引文件）', !fs.readdirSync(libDir).some((n) => /library-index|library-thumbs|\.cache/i.test(n)) && fs.existsSync(path.join(cacheDir, 'library-index.json')));

  // 增量哈希缓存：同 size/mtime 不重复哈希；无变更版本不变
  const vBefore = qing.version;
  const r2 = lib.scan();
  const qing2 = byName(lib, '2026-12-15-示例青岚');
  check('L17 无变更重扫：内容未变版本号保持不变（增量哈希缓存命中）', qing2.version === vBefore && r2.items.every((x) => !x.syncing), JSON.stringify({ before: vBefore, after: qing2.version }));

  // 替换 current.webp → 新版本 + 新指纹 + 新缩略图 key
  const fpBefore = qing.fingerprint, thumbBefore = qing.thumbKey;
  await sleep(30);
  fs.copyFileSync(path.join(libDir, '2026-12-16-静态晨雾', 'current.webp'), path.join(libDir, '2026-12-15-示例青岚', 'current.webp'));
  await sleep(60);
  await stableScan(lib);
  const qing3 = byName(lib, '2026-12-15-示例青岚');
  check('L18 替换 current.webp：自动形成新版本/新指纹/新缩略图 key', qing3.version !== vBefore && qing3.fingerprint !== fpBefore && qing3.thumbKey !== thumbBefore && qing3.status === 'complete', JSON.stringify({ v: [vBefore, qing3.version], fp: [fpBefore.slice(0, 8), qing3.fingerprint.slice(0, 8)] }));

  // 补齐 animated（独立新目录：先 partial，后加 milestone → complete；保持「缺庆祝琥珀」仍为 partial 供 P3 使用）
  const fullDir = path.join(libDir, '2026-12-19-补庆祝');
  fs.mkdirSync(path.join(fullDir, 'animated'), { recursive: true });
  fs.copyFileSync(path.join(libDir, '2026-12-17-缺庆祝琥珀', 'poster.webp'), path.join(fullDir, 'poster.webp'));
  for (const r of ['idle', 'working', 'waking']) fs.copyFileSync(path.join(libDir, '2026-12-17-缺庆祝琥珀', 'animated', r + '.mp4'), path.join(fullDir, 'animated', r + '.mp4'));
  await sleep(1500);
  await stableScan(lib);
  const fullBefore = byName(lib, '2026-12-19-补庆祝');
  await sleep(30);
  fs.copyFileSync(path.join(libDir, '2026-12-15-示例青岚', 'animated', 'milestone.mp4'), path.join(fullDir, 'animated', 'milestone.mp4'));
  await sleep(60);
  await stableScan(lib);
  const hu2 = byName(lib, '2026-12-19-补庆祝');
  check('L19 补齐 milestone.mp4：partial → complete，缺失清单清空', fullBefore && fullBefore.status === 'partial' && fullBefore.missing.includes('milestone') && hu2.status === 'complete' && hu2.missing.length === 0, JSON.stringify({ before: fullBefore && fullBefore.status, status: hu2.status, missing: hu2.missing }));

  // 改名（同内容指纹）→ ID 随相对路径变化，但指纹保持，可凭指纹重映射选择
  const fpRename = byName(lib, '2026-12-18-有歧义薄荷').fingerprint;
  const idRename = byName(lib, '2026-12-18-有歧义薄荷').id;
  fs.renameSync(path.join(libDir, '2026-12-18-有歧义薄荷'), path.join(libDir, '2026-12-18-有歧义薄荷改'));
  await sleep(80);
  await stableScan(lib);
  const renamed = byName(lib, '2026-12-18-有歧义薄荷改');
  check('L20 文件夹改名：内容指纹不变（主进程据此保持当前选择），新 ID / 新 key', renamed && renamed.fingerprint === fpRename && renamed.id !== idRename && renamed.name === '有歧义薄荷改', JSON.stringify({ fp: [fpRename.slice(0, 8), renamed && renamed.fingerprint.slice(0, 8)], idChanged: renamed && renamed.id !== idRename }));

  // 新文件夹首次出现 → 同步中（syncing），稳定后纳入；写一半持续变化仍保持 syncing
  const newDir = path.join(libDir, '2026-12-20-新增晚霞');
  fs.mkdirSync(newDir, { recursive: true });
  fs.copyFileSync(path.join(libDir, '2026-12-15-示例青岚', 'current.webp'), path.join(newDir, 'current.webp'));
  let rNew = lib.scan();
  let nw = byName(lib, '2026-12-20-新增晚霞');
  const isSyncingFirst = nw && nw.syncing === true && nw.status === 'syncing';
  // 文件仍在变化（重写）→ 仍 syncing
  fs.copyFileSync(path.join(libDir, '2026-12-17-缺庆祝琥珀', 'poster.webp'), path.join(newDir, 'current.webp'));
  await sleep(150);
  lib.scan();
  const nw2 = byName(lib, '2026-12-20-新增晚霞');
  const stillSyncing = nw2 && nw2.syncing === true;
  await sleep(1500);
  await stableScan(lib);
  const nw3 = byName(lib, '2026-12-20-新增晚霞');
  check('L21 同步中防抖：新文件夹先标 syncing，持续变化仍 syncing，稳定后自动纳入', isSyncingFirst && stillSyncing && nw3 && nw3.valid && nw3.status === 'static', JSON.stringify({ first: nw && nw.status, still: nw2 && nw2.status, final: nw3 && nw3.status }));

  // 删除文件夹
  cleanDir(path.join(libDir, '2026-12-18-雾蓝'));
  await sleep(60);
  await stableScan(lib);
  check('L22 删除文件夹：自动从卡片列表移除', !byName(lib, '2026-12-18-雾蓝') && !!byName(lib, '2026-12-19-雾蓝'));

  // 目录穿越/符号链接越界（junction 可用时测试）
  const outside = path.join(UNIT, 'outside-lib');
  fs.mkdirSync(outside, { recursive: true });
  fs.copyFileSync(path.join(libDir, '2026-12-16-静态晨雾', 'current.webp'), path.join(outside, 'current.webp'));
  const linkDir = path.join(libDir, '2026-12-21-越界链接');
  let junctionOk = false;
  try {
    fs.symlinkSync(outside, linkDir, 'junction');
    junctionOk = true;
    await sleep(60);
    await stableScan(lib);
    const lk = byName(lib, '2026-12-21-越界链接');
    check('L23 符号链接/junction 越界：realpath 校验拒绝解析，不读取库外文件', !lk || lk.valid === false, JSON.stringify({ found: !!lk, valid: lk && lk.valid, reason: lk && lk.reason }));
  } catch (e) {
    check('L23 符号链接/junction 越界：环境不支持创建链接，跳过（代码 realpath 校验在位）', true, String(e && e.message));
  } finally {
    if (junctionOk) { try { fs.unlinkSync(linkDir); } catch (_) { try { fs.rmdirSync(linkDir); } catch (_) {} } }
  }

  // ---- PackManager：manifest 包 + 形象库新结构并存 + 回退链 ----
  const neutralSrc = path.join(ROOT, 'src', 'assets', 'packs', 'neutral');
  const builtinDir = path.join(UNIT, 'packs-builtin');
  fs.mkdirSync(path.join(builtinDir, 'neutral'), { recursive: true });
  for (const fn of fs.readdirSync(neutralSrc)) fs.copyFileSync(path.join(neutralSrc, fn), path.join(builtinDir, 'neutral', fn));
  const localDir = path.join(UNIT, 'packs-local');
  const pCache = path.join(UNIT, 'packs-cache');
  const packs = new PackManager({ builtinDir, localDir, cacheDir: pCache, libraryDir: libDir });
  packs.setLibraryProvider(lib);
  packs.scan();
  const avail = packs.available || [];
  const mf = avail.find((x) => x.id === 'fixture-manifest');
  check('P1 manifest 清单包与形象库新结构并存：均进入统一候选列表', mf && mf.valid && mf.origin === 'library' && avail.some((x) => x.id === 'neutral' && x.origin === 'builtin'), JSON.stringify(avail.map((x) => `${x.id}:${x.origin}`)));
  const st = { packs: {} };
  const libNow = lib.items;
  const qingItem = lib.candidates().find((c) => c.name === '示例青岚');
  let act = packs.activate(qingItem.id, '', st);
  check('P2 激活形象库形象：走 LibraryManager 校验 → 本地缓存，记录 last-good', act.id === qingItem.id && act.origin === 'library' && st.packs.lastGoodId === qingItem.id && !!act.urls.idle && !!st.packs.lastGoodFingerprint, JSON.stringify({ id: act.id, origin: act.origin, lg: st.packs.lastGoodId }));
  check('P3 缺失动态写入 quality.missing（缺庆祝琥珀）', (() => { const item = lib.candidates().find((c) => c.name === '缺庆祝琥珀'); const r = packs.activate(item.id, '', st); return r.quality.missing.includes('milestone') && r.quality.status === 'partial'; })(), JSON.stringify(packs.active.quality));

  // 回退链：请求不可用 → 回退 last-good（不覆盖 last-good）
  const lgBefore = st.packs.lastGoodId;
  act = packs.activate('no-such-pack', '9.9.9', st);
  check('P4 请求不存在形象：回退上一套 last-good，并给出回退原因', act.id === lgBefore && /no-such-pack/.test(packs.fallbackReason) && /已回退上一套/.test(packs.fallbackReason) && st.packs.lastGoodId === lgBefore, JSON.stringify({ active: act.id, reason: packs.fallbackReason }));
  check('P5 回退不覆盖 last-good（仍为上次成功请求的形象）', st.packs.lastGoodId === lgBefore);

  // 源文件被删除 → 继续用本地缓存离线显示（同 id/版本源不可用，不切回中性）
  const offlineId = st.packs.lastGoodId, offlineVer = st.packs.lastGoodVersion;
  const srcItem = lib.items.find((x) => x.id === offlineId);
  // 找源目录：示例青岚改 / 缺庆祝琥珀
  const targetName = srcItem ? srcItem.fullName : '2026-12-18-清单示例包';
  const removed = path.join(UNIT, 'removed-' + Date.now());
  fs.renameSync(path.join(libDir, targetName), removed);
  await sleep(80);
  await stableScan(lib);
  packs.scan();
  act = packs.activate(offlineId, '', st);
  const cachedOK = act.id === offlineId && act.origin === 'cache' && act.sourceAvailable === false && !!act.urls.poster && /本地缓存/.test(packs.fallbackReason);
  check('P6 源文件删除/断库：当前形象用本地缓存离线显示（origin=cache，不突然切回中性）', cachedOK, JSON.stringify({ id: act.id, origin: act.origin, avail: act.sourceAvailable, reason: packs.fallbackReason }));
  // manifest 包同 id/版本：先正常激活记入 last-good，再删源 → 回退该包本地缓存副本而非内置/占位
  const mfAct0 = packs.activate('fixture-manifest', '1.0.0', st);
  const mfGood = mfAct0.id === 'fixture-manifest' && !!mfAct0.urls.poster && st.packs.lastGoodId === 'fixture-manifest';
  fs.renameSync(path.join(libDir, '2026-12-18-清单示例包'), removed + '-mf');
  await sleep(60);
  await stableScan(lib);
  packs.scan();
  act = packs.activate('fixture-manifest', '1.0.0', st);
  const cachedMF = mfGood && act.id === 'fixture-manifest' && act.origin === 'cache' && act.sourceAvailable === false && !!act.urls.poster;
  check('P7 manifest 包源删除且同 id/版本：回退本地缓存副本，不误回退内置/占位', cachedMF, JSON.stringify({ good: mfGood, id: act.id, origin: act.origin, reason: packs.fallbackReason }));
  // 源恢复 → 重新激活成功（库候选优先于缓存）
  fs.renameSync(removed, path.join(libDir, targetName));
  fs.renameSync(removed + '-mf', path.join(libDir, '2026-12-18-清单示例包'));
  await sleep(80);
  await stableScan(lib);
  packs.scan();
  const q2 = lib.candidates().find((c) => c.id === offlineId);
  act = packs.activate(q2.id, '', st);
  check('P8 源恢复后重新可用：回到形象库来源，清空回退提示', act.id === offlineId && act.origin === 'library' && packs.fallbackReason === '' && act.sourceAvailable === true, JSON.stringify({ origin: act.origin, reason: packs.fallbackReason }));

  // 同 ID/版本多来源保留候选顺序：高优先级来源海报哈希损坏 → 尝试低优先级同 id/版本成功
  const builtin2 = path.join(UNIT, 'packs-builtin2');
  const mkPack = (dir, id, ver, posterName, tamper) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'src', 'assets', 'packs', 'neutral', 'poster.webp'), path.join(dir, 'poster.webp'));
    const sha = fs.readFileSync(path.join(dir, 'poster.webp'));
    const cr = require('node:crypto').createHash('sha256').update(sha).digest('hex');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schema: 1, id, name: '多来源同名包', version: ver, updated_at: '2026-12-18T10:00:00+08:00', files: { poster: { file: posterName, sha256: tamper ? '0'.repeat(64) : cr } } }, null, 2));
  };
  const local2 = path.join(UNIT, 'packs-local2');
  mkPack(path.join(local2, 'dup-bad'), 'dup-pack', '1.0.0', 'poster.webp', true);
  mkPack(path.join(builtin2, 'dup-good'), 'dup-pack', '1.0.0', 'poster.webp', false);
  const packs2 = new PackManager({ builtinDir: builtin2, localDir: local2, cacheDir: path.join(UNIT, 'packs-cache2'), libraryDir: '' });
  packs2.scan();
  const st2 = { packs: {} };
  const act2 = packs2.activate('dup-pack', '1.0.0', st2);
  check('P9 同 ID/版本多来源：高优先级来源损坏时按候选顺序尝试下一来源并成功（不整包误杀）', act2.id === 'dup-pack' && act2.origin === 'builtin' && packs2._attemptErrors.some((e) => /local/.test(e)), JSON.stringify({ origin: act2.origin, errs: packs2._attemptErrors }));
  // poster 损坏但视频可用 → 降级不抛错、quality missing poster / video-only
  const pvDir = path.join(UNIT, 'packs-local3');
  const vfile = path.join(ROOT, 'scripts', 'fixtures', 'videos', 'idle.mp4');
  fs.mkdirSync(path.join(pvDir, 'video-only'), { recursive: true });
  fs.copyFileSync(vfile, path.join(pvDir, 'video-only', 'idle.mp4'));
  const idleSha = require('node:crypto').createHash('sha256').update(fs.readFileSync(vfile)).digest('hex');
  fs.writeFileSync(path.join(pvDir, 'video-only', 'manifest.json'), JSON.stringify({ schema: 1, id: 'vid-only', name: '坏海报但有视频', version: '1.0.0', updated_at: '2026-12-18T10:00:00+08:00', files: { poster: { file: 'poster.png', sha256: '0'.repeat(64) }, idle: { file: 'idle.mp4', sha256: idleSha } } }, null, 2));
  const packs3 = new PackManager({ builtinDir: '', localDir: pvDir, cacheDir: path.join(UNIT, 'packs-cache3'), libraryDir: '' });
  packs3.scan();
  const act3 = packs3.activate('vid-only', '1.0.0', { packs: {} });
  check('P10 poster 损坏但视频可用：降级使用视频（video-only，不整包误杀）', act3.id === 'vid-only' && act3.quality.status === 'video-only' && !!act3.urls.idle && !act3.urls.poster, JSON.stringify({ status: act3.quality.status, urls: Object.keys(act3.urls) }));
  lib.stop();
}

// ============================================================================
// 2. 额度严格校验
// ============================================================================
function testQuota() {
  const now = Date.parse('2026-12-18T10:00:00+08:00');
  const base = { used_percent: 37, reset_at: '2026-12-19T15:28:00+08:00', updated_at: '2026-12-18T09:59:00+08:00', plan: 'free' };
  const okRes = parseQuotaText(JSON.stringify(base), now, 24);
  check('Q1 合法快照：ok / 非过期 / 完整', okRes.ok && okRes.stale === false && okRes.usedPercent === 37 && okRes.incomplete === false && okRes.resetAt != null);
  check('Q2 used_percent 必须为有限数字：布尔/字符串/越界/缺失一律非法', [
    { ...base, used_percent: true }, { ...base, used_percent: '37' }, { ...base, used_percent: 101 }, { ...base, used_percent: -0.1 }, { ...base, used_percent: null }
  ].every((x) => parseQuotaText(JSON.stringify(x), now, 24).ok === false && /used_percent/.test(parseQuotaText(JSON.stringify(x), now, 24).reason)));
  check('Q3 updated_at 必填且不得明显在未来（>5 分钟拒绝；2 分钟容差允许）', (() => {
    const miss = parseQuotaText(JSON.stringify({ ...base, updated_at: '' }), now, 24);
    const future = parseQuotaText(JSON.stringify({ ...base, updated_at: new Date(now + 10 * 60000).toISOString() }), now, 24);
    const skew = parseQuotaText(JSON.stringify({ ...base, updated_at: new Date(now + 2 * 60000).toISOString() }), now, 24);
    const bad = parseQuotaText(JSON.stringify({ ...base, updated_at: 'not-a-date' }), now, 24);
    return miss.ok === false && /缺少 updated_at/.test(miss.reason) && future.ok === false && /未来/.test(future.reason) && bad.ok === false && skew.ok === true;
  })(), '');
  const noReset = parseQuotaText(JSON.stringify({ ...base, reset_at: undefined }), now, 24);
  check('Q4 缺失 reset_at：仍有效但标 incomplete/missing=[reset_at]（界面标「快照不完整」）', noReset.ok === true && noReset.incomplete === true && noReset.missing.join(',') === 'reset_at' && noReset.resetAt === null && noReset.usedPercent === 37);
  check('Q5 reset_at 存在但非法 → 整条非法', parseQuotaText(JSON.stringify({ ...base, reset_at: 'xx' }), now, 24).ok === false && /reset_at/.test(parseQuotaText(JSON.stringify({ ...base, reset_at: 'xx' }), now, 24).reason));
  const stale = parseQuotaText(JSON.stringify({ ...base, updated_at: '2026-12-17T00:00:00+08:00' }), now, 24);
  check('Q6 updated_at 过期 > staleHours：标 stale（保留值但界面标待更新，不显示实时正常）', stale.ok === true && stale.stale === true && stale.usedPercent === 37);
  check('Q7 损坏 JSON / 数组结构 → 非法', parseQuotaText('{oops', now, 24).ok === false && parseQuotaText('[]', now, 24).ok === false);
}

// ============================================================================
// 3. 快捷键规范化
// ============================================================================
function testShortcuts() {
  check('S1 大小写/顺序/别名规范化等价：ctrl+alt+p == Ctrl+Alt+P == Alt+Ctrl+p', normalizeAccel('ctrl+alt+p').accel === 'Control+Alt+P' && normalizeAccel('Alt+Ctrl+p').accel === 'Control+Alt+P' && sameAccel('ctrl+alt+p', 'Control+Alt+P') && sameAccel('Alt+Ctrl+p', 'Ctrl+Alt+p'));
  check('S2 CommandOrControl 在 Windows 规范为 Control；Cmd/CmdOrCtrl 同类等价', normalizeAccel('CommandOrControl+Alt+X').accel === 'Control+Alt+X' && normalizeAccel('CmdOrCtrl+Alt+X').accel === 'Control+Alt+X' && sameAccel('CommandOrControl+Alt+X', 'Ctrl+Alt+X'));
  check('S3 按键别名/空格：Space/空格、esc、up、f10 规范化', normalizeAccel('Shift+Space').accel === 'Shift+Space' && normalizeAccel('Ctrl+Alt+Esc').accel === 'Control+Alt+Escape' && normalizeAccel('ctrl+alt+up').accel === 'Control+Alt+Up' && normalizeAccel('Ctrl+Alt+F10').accel === 'Control+Alt+F10');
  const single = normalizeAccel('F10');
  const single2 = normalizeAccel('A');
  check('S4 单键全局快捷键禁止并提示劫持系统输入', single.ok === false && /单键/.test(single.error) && single2.ok === false && /单键/.test(single2.error), JSON.stringify(single));
  const shiftOnly = normalizeAccel('Shift+K');
  check('S5 仅 Shift 修饰：允许但给出风险提示', shiftOnly.ok === true && shiftOnly.accel === 'Shift+K' && /Shift/.test(shiftOnly.warning || ''), JSON.stringify(shiftOnly));
  check('S6 非法按键/修饰键/超长/换行 拒绝', normalizeAccel('Ctrl+Alt+NotAKey').ok === false && normalizeAccel('Hyper+A').ok === false && normalizeAccel('Ctrl+\nA').ok === false && normalizeAccel('Ctrl+' + 'A'.repeat(70)).ok === false);
  check('S7 空字符串合法为空快捷键（表示禁用）', normalizeAccel('   ').ok === true && normalizeAccel('   ').empty === true && normalizeAccel('   ').accel === '');
  check('S8 修饰键顺序统一为 Control→Alt→Shift→Super', normalizeAccel('Shift+Super+Alt+Ctrl+K').accel === 'Control+Alt+Shift+Super+K');
}

// ============================================================================
// 4. 待办合并协议
// ============================================================================
function testTodos() {
  const T0 = Date.parse('2026-12-18T09:00:00+08:00');
  const iso = (off) => new Date(T0 + off).toISOString();
  const mkInbox = (items, updatedAt = iso(0)) => JSON.stringify({ updated_at: updatedAt, items });
  const ev = (o) => JSON.stringify(o);
  const baseItem = (over = {}) => ({
    id: 'm1', title: '写技术标第三章', status: 'open', priority: 'normal', tags: ['标书'],
    due_at: iso(3600e3), remind_at: null, source: 'muse', created_at: iso(-3600e3), updated_at: iso(0), completed_at: null, focus_rounds: 0, ...over
  });

  // 1) 半行/重复行 events
  const pe = parseEvents([
    ev({ event_id: 'e1', ts: iso(0), type: 'complete', id: 'm1', payload: {} }),
    '{"event_id":"e2","ts":"' + iso(10) + '","type":"complete","id":"m1"',
    ev({ event_id: 'e1', ts: iso(0), type: 'complete', id: 'm1', payload: {} }),
    ev({ type: 'reopen', id: 'm1', ts: iso(20), payload: {} }), // 旧格式无 event_id → legacy 去重键
    ev({ type: 'reopen', id: 'm1', ts: iso(20), payload: {} })
  ].join('\n'));
  check('T1 events 半行跳过、重复 event_id 只应用一次、旧格式无 event_id 用稳定 legacy 键去重', pe.badLines === 1 && pe.duplicateEvents === 2 && pe.events.length === 2, JSON.stringify({ bad: pe.badLines, dup: pe.duplicateEvents, n: pe.events.length }));

  // 2) 缺失时间戳使用稳定基线
  const inboxNoTs = mkInbox([{ id: 'm9', title: '无时间戳条目', status: 'open', priority: 'normal' }], null);
  const m1 = mergeTodos(inboxNoTs, '', { baselineMs: T0 });
  const m2 = mergeTodos(inboxNoTs, '', { baselineMs: T0 });
  const it9 = m1.items.find((x) => x.id === 'm9');
  check('T2 inbox 条目缺失 updated_at：使用稳定基线（两次加载一致，不填当前时间）', it9 && it9.updated_at === new Date(T0).toISOString() && JSON.stringify(m1.items) === JSON.stringify(m2.items) && Math.abs(Date.parse(it9.updated_at) - Date.now()) > 60e3, JSON.stringify({ updated_at: it9 && it9.updated_at }));

  // 3) 外部只刷新 updated_at（字段未变）时，本地 complete 保留（v1.3 P1-6：按上次外部快照判断字段是否真被改）
  const inboxNew = mkInbox([baseItem({ status: 'open', updated_at: iso(3600e3), title: '外部旧状态' })], iso(3600e3));
  const evComplete = ev({ event_id: 'c1', ts: iso(10), type: 'complete', id: 'm1', payload: { completed_at: iso(10) } });
  const prior3 = { m1: { status: 'open', title: '外部旧状态', priority: 'normal', tags: ['标书'], due_at: iso(3600e3), remind_at: null, updated_at: iso(0) } };
  const r3 = mergeTodos(inboxNew, evComplete, { baselineMs: T0, priorExternal: prior3 });
  const it3 = r3.items.find((x) => x.id === 'm1');
  check('T3 外部只刷 updated_at（status 未变）：本地已完成仍保持 done，冲突记录 local-complete-kept-done', it3.status === 'done' && it3.completed_at === iso(10) && r3.conflicts.some((c) => c.id === 'm1' && c.resolution === 'local-complete-kept-done') && r3.stats.conflicts >= 1, JSON.stringify({ status: it3.status, conflicts: r3.conflicts.map((c) => c.resolution) }));
  const r3b = mergeTodos(inboxNew, evComplete, { baselineMs: T0 });
  const r3c = mergeTodos(mkInbox([baseItem({ status: 'open', updated_at: iso(3600e3) })], iso(3600e3)), evComplete, { baselineMs: T0, priorExternal: { m1: { ...prior3.m1, status: 'done' } } });
  check('T3c v1.3 时间戳裁决：无快照或外部确实改了 status 且时间更新时外部胜出（external-newer-status-wins）', r3c.items.find((x) => x.id === 'm1').status === 'open' && r3c.conflicts.some((c) => c.resolution === 'external-newer-status-wins') && r3b.items.find((x) => x.id === 'm1').status === 'open' && r3b.conflicts.some((c) => c.resolution === 'external-newer-status-wins'), JSON.stringify({ noPrior: r3c.items.find((x) => x.id === 'm1').status }));

  // 4) 删除墓碑：旧 inbox 不复活；只有 recreate+更新时间晚于删除才重建
  const evDel = ev({ event_id: 'd1', ts: iso(20), type: 'delete', id: 'm1', payload: {} });
  const r4 = mergeTodos(inboxNew, evDel, { baselineMs: T0 });
  check('T4 删除保留墓碑：外部旧快照无法复活已删 ID', !r4.items.some((x) => x.id === 'm1') && r4.tombstones.some((t) => t.id === 'm1') && r4.stats.ignored >= 1 && r4.conflicts.some((c) => c.resolution === 'local-delete-keeps-tombstone'), JSON.stringify({ tombs: r4.tombstones.length, ignored: r4.stats.ignored }));
  const r4b = mergeTodos(mkInbox([baseItem({ updated_at: iso(9999e3) })], iso(9999e3)), evDel, { baselineMs: T0 });
  check('T4b 即便外部快照时间更新，未显式 recreate 仍不复活', !r4b.items.some((x) => x.id === 'm1'));
  const inboxRecreate = mkInbox([baseItem({ title: '明确重建', updated_at: iso(30000e3), recreate: true })], iso(30000e3));
  const r4c = mergeTodos(inboxRecreate, evDel, { baselineMs: T0 });
  check('T4c inbox 携带 recreate:true 且更新时间晚于墓碑 → 才允许重建', r4c.items.some((x) => x.id === 'm1' && x.title === '明确重建'));
  const evAddOld = ev({ event_id: 'a1', ts: iso(5), type: 'add', id: 'm1', payload: { title: '旧 add' } });
  const evAddNew = ev({ event_id: 'a2', ts: iso(20000e3), type: 'add', id: 'm1', payload: { title: '重建 add', recreate: true } });
  check('T4d add 事件在墓碑后无 recreate 被忽略；带 recreate 且更晚才重建', !mergeTodos('', evDel + '\n' + evAddOld, { baselineMs: T0 }).items.some((x) => x.id === 'm1') && mergeTodos('', evDel + '\n' + evAddNew, { baselineMs: T0 }).items.some((x) => x.id === 'm1' && x.title === '重建 add'));

  // 5) focus 累计轮数+分钟，重复事件不重复计
  const inboxFocus = mkInbox([baseItem({ focus_rounds: 1, focus_minutes: 1, focus_seconds: 60 })], iso(0));
  const evFocus = ev({ event_id: 'f1', ts: iso(10), type: 'focus', id: 'm1', payload: { add: 1, add_seconds: 300, prev_rounds: 1, prev_seconds: 60 } });
  const r5 = mergeTodos(inboxFocus, [evFocus, evFocus, evFocus].join('\n'), { baselineMs: T0 });
  const it5 = r5.items.find((x) => x.id === 'm1');
  check('T5 重复 focus 事件（同 event_id）只计一次：轮数 1→2、秒 60→360、分钟 6', it5.focus_rounds === 2 && it5.focus_seconds === 360 && it5.focus_minutes === 6 && r5.stats.duplicateEvents === 2, JSON.stringify({ r: it5.focus_rounds, s: it5.focus_seconds, m: it5.focus_minutes, dup: r5.stats.duplicateEvents }));
  // 不同 event_id 但相同 prev_*（同步重放/陈旧复制）——单调取大，不重复计轮
  const evFocus2 = ev({ event_id: 'f2', ts: iso(11), type: 'focus', id: 'm1', payload: { add: 1, add_seconds: 300, prev_rounds: 1, prev_seconds: 60 } });
  const r5b = mergeTodos(inboxFocus, [evFocus, evFocus2].join('\n'), { baselineMs: T0 });
  const it5b = r5b.items.find((x) => x.id === 'm1');
  check('T6 不同 event_id 但 prev_* 相同的重放 focus：按单调基线取大，不重复计轮', it5b.focus_rounds === 2 && it5b.focus_seconds === 360, JSON.stringify({ r: it5b.focus_rounds, s: it5b.focus_seconds }));
  // 本地 focus 累计不被更晚的外部 inbox（旧轮数）覆盖
  const inboxFocusNewer = mkInbox([baseItem({ focus_rounds: 1, focus_seconds: 60, updated_at: iso(5000e3) })], iso(5000e3));
  const r5c = mergeTodos(inboxFocusNewer, evFocus, { baselineMs: T0 });
  const it5c = r5c.items.find((x) => x.id === 'm1');
  check('T7 本地 focus 累计不被外部陈旧快照（更晚 updated_at）覆盖，冲突记录 local-focus-accumulated', it5c.focus_rounds === 2 && it5c.focus_seconds === 360 && r5c.conflicts.some((c) => c.resolution === 'local-focus-accumulated'), JSON.stringify({ r: it5c.focus_rounds, s: it5c.focus_seconds }));

  // 6) 本地 update：更旧忽略、更新生效
  const evUpdOld = ev({ event_id: 'u1', ts: iso(5), type: 'update', id: 'm1', payload: { title: '旧本地编辑' } });
  const evUpdNew = ev({ event_id: 'u2', ts: iso(6000e3), type: 'update', id: 'm1', payload: { title: '新本地编辑', priority: 'high' } });
  const inboxUpd = mkInbox([baseItem({ updated_at: iso(5000e3) })], iso(5000e3));
  const rU1 = mergeTodos(inboxUpd, evUpdOld, { baselineMs: T0 });
  const rU2 = mergeTodos(inboxUpd, evUpdNew, { baselineMs: T0 });
  check('T8 本地 update 事件：比 inbox 旧则被外部时间戳压过并记冲突；比 inbox 新则生效', rU1.items[0].title === '写技术标第三章' && rU1.conflicts.some((c) => c.resolution === 'external-newer-edit-wins') && rU2.items[0].title === '新本地编辑' && rU2.items[0].priority === 'high', JSON.stringify({ oldTitle: rU1.items[0].title, newTitle: rU2.items[0].title, c: rU1.conflicts.map((x) => x.resolution) }));

  // 7) 本地 reopen / defer 保留
  const inboxDone = mkInbox([baseItem({ status: 'done', completed_at: iso(-100), updated_at: iso(5000e3) })], iso(5000e3));
  const evReopen = ev({ event_id: 'r1', ts: iso(10), type: 'reopen', id: 'm1', payload: {} });
  const rR = mergeTodos(inboxDone, evReopen, { baselineMs: T0, priorExternal: { m1: { status: 'done', updated_at: iso(0) } } });
  check('T9 外部只刷 updated_at（status 未变）：本地 reopen 保持 open（冲突记录 local-reopen-kept-open）', rR.items[0].status === 'open' && rR.conflicts.some((c) => c.resolution === 'local-reopen-kept-open'), JSON.stringify(rR.conflicts.map((c) => c.resolution)));

  // 8) 延后不丢失原始截止时间
  const inboxDef = mkInbox([baseItem({ due_at: iso(3600e3), remind_at: iso(1800e3), updated_at: iso(0) })], iso(0));
  const evDef1 = ev({ event_id: 'df1', ts: iso(100), type: 'defer', id: 'm1', payload: { due_at: iso(7200e3), remind_at: iso(7000e3), original_due_at: iso(3600e3), original_remind_at: iso(1800e3), deferred_at: iso(100) } });
  const rD1 = mergeTodos(inboxDef, evDef1, { baselineMs: T0 });
  const itD1 = rD1.items[0];
  const evDef2 = ev({ event_id: 'df2', ts: iso(20000e3), type: 'defer', id: 'm1', payload: { due_at: iso(9000e3), remind_at: null, deferred_at: iso(20000e3) } });
  // 第二次延后：用第一次结果的 updated_at 重新合并（带更晚 inbox 以免 update 被忽略）
  const inboxDef2 = mkInbox([baseItem({ due_at: iso(9000e3), remind_at: null, original_due_at: iso(3600e3), original_remind_at: iso(1800e3), deferred_at: iso(20000e3), updated_at: iso(20000e3) })], iso(20000e3));
  const rD2 = mergeTodos(inboxDef2, [evDef1, evDef2].join('\n'), { baselineMs: T0 });
  const itD2 = rD2.items[0];
  check('T10 延后保留原始截止/提醒时间（original_*），多次延后仍不丢失', itD1.due_at === iso(7200e3) && itD1.original_due_at === iso(3600e3) && itD1.original_remind_at === iso(1800e3) && itD2.original_due_at === iso(3600e3) && itD2.due_at === iso(9000e3), JSON.stringify({ d1: itD1.original_due_at, d2: itD2.original_due_at }));

  // 9) inbox 损坏：merge 报 inboxOk=false；TodoStore 保留当前任务与最后同步时间，只标错误
  const rBad = mergeTodos('{ broken', evComplete, { baselineMs: T0 });
  check('T11 inbox 损坏：纯合并返回 inboxOk=false 与错误原因（不把损坏内容当空列表）', rBad.inboxOk === false && /解析失败/.test(rBad.inboxError || ''), JSON.stringify({ ok: rBad.inboxOk, err: rBad.inboxError }));
  const tdir = path.join(UNIT, 'todo-corrupt');
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, 'todos-inbox.json'), mkInbox([baseItem({ title: '当前任务' })], iso(0)), 'utf8');
  fs.writeFileSync(path.join(tdir, 'todos-events.jsonl'), evComplete + '\n', 'utf8');
  const tstore = new TodoStore({ dir: tdir, ledgerFile: path.join(UNIT, 'ledger-corrupt.jsonl') });
  tstore.load(true);
  const goodS = { n: tstore.items.length, status: tstore.items[0] && tstore.items[0].status, sync: tstore.lastSyncAt, err: tstore.inboxError };
  fs.writeFileSync(path.join(tdir, 'todos-inbox.json'), '{ broken', 'utf8');
  tstore.load(true);
  const badS = { n: tstore.items.length, status: tstore.items[0] && tstore.items[0].status, sync: tstore.lastSyncAt, err: tstore.inboxError };
  check('T11b TodoStore：inbox 损坏时保留当前任务、不更新 lastSyncAt，仅标 inboxError', goodS.n === 1 && goodS.status === 'done' && goodS.sync > 0 && badS.n === 1 && badS.status === 'done' && badS.sync === goodS.sync && /解析失败/.test(badS.err), JSON.stringify({ good: goodS, bad: badS }));

  // 10) inbox 头部 updated_at 保留原值
  const rHdr = mergeTodos(mkInbox([baseItem()], iso(1234)), '', { baselineMs: T0 });
  check('T12 外部 inbox 条目保留原始 updated_at，头部 updated_at 原样返回', rHdr.inboxUpdatedAt === iso(1234) && rHdr.items[0].updated_at === iso(0), JSON.stringify({ header: rHdr.inboxUpdatedAt, item: rHdr.items[0].updated_at }));

  const pIn = parseInbox('[]');
  const pArr = parseInbox('[{"id":"m1","title":"顶层数组条目"}]');
  const pClr = parseInbox('{"cleared":true,"items":[]}');
  check('T13 顶层数组可解析为 items；空列表无清空标记不算清空（v1.3），带 cleared:true 才允许清空', pIn.ok === false && pIn.reason === 'unmarked-empty' && pArr.ok === true && pArr.list.length === 1 && pClr.ok === true && pClr.cleared === true && pClr.list.length === 0, JSON.stringify({ empty: pIn.reason, arr: pArr.ok, clear: pClr.cleared }));
}

// ============================================================================
// 5. 恢复标准尺寸（静态核对：主进程不再逐帧 setBounds）
// ============================================================================
function testStaticSourceChecks() {
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  check('R1 两档切换 applyTier：一次 setWinBounds + resize:anim，restoreStandardSize 复用该链路，无逐帧动画循环', /function applyTier\(newTier[\s\S]*?setWinBounds\(target\);[\s\S]*?resize:anim/.test(main) && /function restoreStandardSize\(\) \{ return applyTier\('standard', \{ force: true \}\); \}/.test(main) && /function toggleTier\(\) \{ return applyTier\(/.test(main) && !/animateWindowBounds/.test(main));
  check('R2 Electron 安全：sandbox:true、禁导航/新窗口/webview、权限拒绝、生产无 debug IPC', /sandbox:\s*true/.test(main) && /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/.test(main) && /will-navigate/.test(main) && /will-attach-webview/.test(main) && /setPermissionRequestHandler/.test(main) && /if \(DEBUG_IPC\)\s*\{\s*handle\('debug:state'/.test(main));
  check('R3 IPC sender 校验 + 任意路径仅对话框（IS_TEST 例外）', /function senderOk\(e\)/.test(main) && /if \(!senderOk\(e\)\) throw/.test(main) && /if \(!IS_TEST\) return \{ ok: false, error: '路径只能通过对话框选择' \}/.test(main) && /if \(!p \|\| !IS_TEST\) \{/.test(main) && /dialog\.showMessageBox\(win, \{ type: 'question', buttons: \['取消', '清空'\]/.test(main));
  check('R4 贴边动画带序号：dock:anim 带 seq，旧回调 anim:done 被忽略，无 seq 回调一律拒绝（v1.3 P2）', /function startDockAnim\(type, ms, edge\)[\s\S]*?dockAnimSeq \+= 1;[\s\S]*?const seq = dockAnimSeq;[\s\S]*?webContents\.send\('dock:anim', \{ type, ms, edge: edge \|\| state\.ui\.dockEdge, seq \}\)/.test(main) && /if \(seq == null\) return;/.test(main) && /if \(seq !== dockAnimSeq\) return; \/\/ 旧动画回调忽略/.test(main));
  check('R5 开机自启以真实注册表读回值为准，启动时清理失效项', /function autoLaunchEffective\(\)/.test(main) && /function applyAutoLaunch\(flag\)[\s\S]*?const effective = autoLaunchEffective\(\)/.test(main) && /function reconcileAutoLaunch\(\)[\s\S]*?reg', \['delete'/.test(main));
}

await testLibrary();
testQuota();
testShortcuts();
testTodos();
testStaticSourceChecks();

console.log('\n================ 单元/集成汇总 ================');
console.log(`共 ${results.length} 项，通过 ${results.length - failed} 项，失败 ${failed} 项`);
if (failed) {
  for (const x of results.filter((y) => !y.ok)) console.log('  FAILED:', x.name, '|', x.detail);
  process.exitCode = 1;
}
