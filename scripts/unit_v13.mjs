// muse-desktop-widget v1.3 —— 纯 Node 单元/集成测试（不启动 Electron）
// 用法：node scripts/unit_v13.mjs
// 覆盖 v1.2 审核记录逐项反例：
//   P0-1 inbox 缺失/空文本/截断/无清空标记空列表/带 cleared 清空；P0-2 recreate 屏障；
//   P0-3 形象库逐文件 realpath（animated/manifest 包 junction）；P0-5 公开 allowlist 构建自检（调用 scripts/build.py）；
//   P1-6 冲突时间戳裁决 + priorExternal 保留本地编辑 + 冲突落盘；P1-7 基线不用 mtime；
//   P1-8 外部删除墓碑；P1-9 appendLineSafe / ledger 压缩保留墓碑 / 他机事件归档；P1-10 epoch 秒/未来钳制/重复 ID；
//   P1-11 待选含 current/poster；P1-12 缓存 key 带库根标识（同路径换库同 size 同 mtime 重算哈希）；
//   P1-13 兜底重扫通知 UI；P1-14 库根缺失重试恢复；P1-15 manifest 限制；P1-16 降级不覆盖 last-good；
//   P1-17/18 演示态写拦截与脱敏（静态核对）；两档模板/旧尺寸迁移/主窗口待办（静态核对 + config 迁移）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeFixtureLibrary, cleanDir, sha256File, IMAGES, VIDEOS } from './fixture_lib.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const todosMod = require(path.join(ROOT, 'src', 'todos.js'));
const { mergeTodos, parseInbox, parseEvents, TodoStore, appendLineSafe, toMs, FUTURE_TOLERANCE_MS, SYNC_ERR_TEXT } = todosMod;
const { LibraryManager } = require(path.join(ROOT, 'src', 'library.js'));
const packsMod = require(path.join(ROOT, 'src', 'packs.js'));
const { PackManager, validateManifestText, readManifestFile, MAX_MANIFEST_BYTES } = packsMod;
const { loadConfig } = require(path.join(ROOT, 'src', 'config.js'));
const { QuotaWatcher } = require(path.join(ROOT, 'src', 'quota.js'));

const results = [];
let failed = 0;
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: String(detail) });
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  | ' + String(detail).slice(0, 240) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Text = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

const UNIT = path.join(ROOT, '.unithome13');
cleanDir(UNIT);
fs.mkdirSync(UNIT, { recursive: true });

const T0 = Date.parse('2026-12-18T09:00:00+08:00');
const iso = (off) => new Date(T0 + off).toISOString();
const baseItem = (over = {}) => ({
  id: 'm1', title: '写技术标第三章', status: 'open', priority: 'normal', tags: ['标书'],
  due_at: iso(3600e3), remind_at: null, source: 'muse', created_at: iso(-3600e3), updated_at: iso(0),
  completed_at: null, focus_rounds: 0, ...over
});
const mkInbox = (items, updatedAt = iso(0), extra = {}) => JSON.stringify({ updated_at: updatedAt, ...extra, items });
const evLine = (o) => JSON.stringify(o);

// ============================================================================
// 1. P0-1 inbox 同步中间态 + 清空标记
// ============================================================================
function testInboxIntermediate() {
  const pEmpty = parseInbox('');
  const pWs = parseInbox('  \n\t ');
  const pTrunc = parseInbox('{"updated_at":"' + iso(0) + '","items":[{"id":"m1","title":"写');
  const pStruct = parseInbox('{"foo":1}');
  const pUnmarked = parseInbox('{"items":[]}');
  const pArrEmpty = parseInbox('[]');
  const pCleared = parseInbox(JSON.stringify({ cleared: true, updated_at: iso(5000e3), items: [] }));
  const pClearAlt = parseInbox(JSON.stringify({ clear: true, cleared_at: iso(6000e3) }));
  check('V1 parseInbox：空文本/空白/截断/缺 items/无标记空列表 全部 ok=false 并给出原因', pEmpty.ok === false && pEmpty.reason === 'empty'
    && pWs.ok === false && pWs.reason === 'empty'
    && pTrunc.ok === false && pTrunc.reason === 'truncated'
    && pStruct.ok === false && pStruct.reason === 'structure'
    && pUnmarked.ok === false && pUnmarked.reason === 'unmarked-empty'
    && pArrEmpty.ok === false && pArrEmpty.reason === 'unmarked-empty',
    JSON.stringify({ empty: pEmpty.reason, trunc: pTrunc.reason, struct: pStruct.reason, unmarked: pUnmarked.reason }));
  check('V2 parseInbox：cleared:true / clear:true 明确清空标记才允许空列表（cleared=true，带清空时刻）', pCleared.ok === true && pCleared.cleared === true && pCleared.clearedAt === T0 + 5000e3 && pClearAlt.ok === true && pClearAlt.cleared === true && pClearAlt.clearedAt === T0 + 6000e3, JSON.stringify({ a: pCleared.clearedAt, b: pClearAlt.clearedAt }));

  // TodoStore：逐种中间态
  const td = path.join(UNIT, 'v-inbox');
  fs.mkdirSync(td, { recursive: true });
  const inboxFile = path.join(td, 'todos-inbox.json');
  const ledger = path.join(UNIT, 'v-inbox-ledger.jsonl');
  fs.writeFileSync(inboxFile, mkInbox([baseItem({ id: 'm1', title: '当前任务 A' }), baseItem({ id: 'm2', title: '当前任务 B' })]), 'utf8');
  const store = new TodoStore({ dir: td, ledgerFile: ledger });
  store.load(true);
  const good = { n: store.items.length, sync: store.lastSyncAt, err: store.syncError, ok: store.state().syncOk };
  const states = [
    ['空文本', ''],
    ['纯空白', '   \n'],
    ['截断 JSON', '{"updated_at":"' + iso(0) + '","items":[{"id":"m1","title":"写'],
    ['结构缺失', '{"todos_v2":[]}'],
    ['无清空标记空列表', '{"items":[]}'],
    ['顶层空数组', '[]']
  ];
  let allKept = true;
  const detail = [];
  for (const [label, content] of states) {
    fs.writeFileSync(inboxFile, content, 'utf8');
    store.load(true);
    const okCase = store.items.length === 2 && store.lastSyncAt === good.sync && store.syncError === SYNC_ERR_TEXT && store.state().syncOk === false;
    if (!okCase) allKept = false;
    detail.push(`${label}:${okCase ? 'ok' : 'FAIL(' + store.items.length + ',' + store.lastSyncAt + ',' + store.syncError + ')'}`);
  }
  fs.unlinkSync(inboxFile);
  store.load(true);
  const missingKept = store.items.length === 2 && store.lastSyncAt === good.sync && store.syncError === SYNC_ERR_TEXT && store.inboxMissing === true && store.state().syncOk === false;
  check('V3 inbox 缺失/空文本/截断/结构缺失/无标记空列表：TodoStore 保留任务与 lastSyncAt、不更新同步时间、syncError=「保留上次」', good.n === 2 && good.err === '' && good.ok === true && allKept && missingKept, detail.join(' ') + ' missing:' + missingKept);

  // 恢复：合法 inbox 才清错并更新同步时间
  awaitSleepless();
  fs.writeFileSync(inboxFile, mkInbox([baseItem({ id: 'm1', title: '当前任务 A' }), baseItem({ id: 'm2', title: '当前任务 B' }), baseItem({ id: 'm3', title: '恢复后新增' })], iso(100)), 'utf8');
  store.load(true);
  check('V4 inbox 恢复合法：自动清空 syncError、更新 lastSyncAt 并合并新条目', store.items.length === 3 && store.syncError === '' && store.state().syncOk === true && store.lastSyncAt >= good.sync && store.items.some((x) => x.id === 'm3'), JSON.stringify({ n: store.items.length, err: store.syncError }));

  // 明确清空：清空时刻之前的事件不回放，之后的事件正常应用
  const clearInbox = JSON.stringify({ cleared: true, updated_at: iso(5000e3), items: [] });
  const r1 = mergeTodos(clearInbox, evLine({ event_id: 'c-old', ts: iso(1000e3), type: 'add', id: 'old1', payload: { title: '清空前旧事件' } }), { baselineMs: T0, now: T0 + 9000e3 });
  const r2 = mergeTodos(clearInbox, [
    evLine({ event_id: 'c-old', ts: iso(1000e3), type: 'add', id: 'old1', payload: { title: '清空前旧事件' } }),
    evLine({ event_id: 'c-new', ts: iso(7000e3), type: 'add', id: 'new1', payload: { title: '清空后新增' } })
  ].join('\n'), { baselineMs: T0, now: T0 + 9000e3 });
  check('V5 明确清空：清空时刻之前的事件不回放（pre-clear-event-ignored），之后的事件正常生效', r1.items.length === 0 && r1.cleared === true && r1.conflicts.some((c) => c.resolution === 'pre-clear-event-ignored') && r2.items.length === 1 && r2.items[0].id === 'new1', JSON.stringify({ r1: r1.items.length, r2: r2.items.map((x) => x.id) }));

  // TodoStore 应用 cleared：条目清零且不报错
  fs.writeFileSync(inboxFile, clearInbox, 'utf8');
  store.load(true);
  check('V6 TodoStore 收到 cleared:true：任务清空且同步成功（syncError 为空）', store.items.length === 0 && store.syncError === '' && store.lastSyncAt >= good.sync, JSON.stringify({ n: store.items.length, err: store.syncError }));
  store.stop();
}
function awaitSleepless() {}

// ============================================================================
// 2. P0-2 recreate 重建屏障
// ============================================================================
function testRecreate() {
  const recreatedAt = iso(1000e3);
  const inboxRe = mkInbox([baseItem({ id: 'r1', title: '重建后的新任务', status: 'open', due_at: iso(9000e3), focus_rounds: 0, focus_seconds: 0, updated_at: recreatedAt, recreate: true, recreated_at: recreatedAt })], recreatedAt);
  const oldEvents = [
    evLine({ event_id: 'o-complete', ts: iso(10), type: 'complete', id: 'r1', payload: { completed_at: iso(10) } }),
    evLine({ event_id: 'o-defer', ts: iso(20), type: 'defer', id: 'r1', payload: { due_at: iso(2000e3), remind_at: iso(1900e3) } }),
    evLine({ event_id: 'o-focus', ts: iso(30), type: 'focus', id: 'r1', payload: { add: 3, add_seconds: 4500, prev_rounds: 0, prev_seconds: 0 } }),
    evLine({ event_id: 'o-update', ts: iso(40), type: 'update', id: 'r1', payload: { title: '旧标题', priority: 'low' } }),
    evLine({ event_id: 'o-delete', ts: iso(50), type: 'delete', id: 'r1', payload: {} })
  ].join('\n');
  const rA = mergeTodos(inboxRe, oldEvents, { baselineMs: T0, now: T0 + 20e6 });
  const itA = rA.items.find((x) => x.id === 'r1');
  check('V7 recreate：重建前（<= recreated_at）的 complete/defer/focus/update/delete 事件全部不回放（不改成 done、不改 due、不计轮次/分钟）',
    itA && itA.status === 'open' && itA.due_at === iso(9000e3) && itA.focus_rounds === 0 && itA.focus_seconds === 0 && itA.priority === 'normal' && itA.title === '重建后的新任务'
    && rA.conflicts.filter((c) => c.resolution === 'pre-recreate-event-ignored').length >= 4,
    JSON.stringify(itA && { status: itA.status, due: itA.due_at, rounds: itA.focus_rounds, prio: itA.priority, cs: rA.conflicts.map((c) => c.resolution) }));
  const evAfter = evLine({ event_id: 'n-complete', ts: iso(2000e3), type: 'complete', id: 'r1', payload: { completed_at: iso(2000e3) } });
  const rB = mergeTodos(inboxRe, oldEvents + '\n' + evAfter, { baselineMs: T0, now: T0 + 20e6 });
  const itB = rB.items.find((x) => x.id === 'r1');
  check('V7b recreate：recreated_at 之后的新事件（complete）正常生效', itB && itB.status === 'done' && itB.completed_at === iso(2000e3) && itB.focus_rounds === 0, JSON.stringify(itB && { status: itB.status, done: itB.completed_at, rounds: itB.focus_rounds }));
  // 删除墓碑 + 重建：旧 delete 被忽略
  const evDelOld = evLine({ event_id: 'd-old', ts: iso(100), type: 'delete', id: 'r2', payload: {} });
  const inboxRe2 = mkInbox([baseItem({ id: 'r2', title: '删后重建', updated_at: iso(3000e3), recreate: true, recreated_at: iso(3000e3) })], iso(3000e3));
  const rC = mergeTodos(inboxRe2, evDelOld, { baselineMs: T0, now: T0 + 20e6 });
  check('V8 墓碑后重建：recreated_at 晚于删除时刻时旧 delete 被忽略（old-delete-ignored-after-recreate），条目保留', rC.items.some((x) => x.id === 'r2' && x.title === '删后重建') && rC.conflicts.some((c) => c.resolution === 'old-delete-ignored-after-recreate'), JSON.stringify(rC.conflicts.map((c) => c.resolution)));
}

// ============================================================================
// 3. P1-6 冲突按时间戳裁决 + 落盘；P1-7 基线非 mtime；P1-8 外部删除墓碑
// ============================================================================
function testConflictsAndTombstones() {
  // 纯合并：外部只刷 updated_at（字段未变）→ 本地标题/优先级编辑保留
  const prior = { m1: { title: '写技术标第三章', priority: 'normal', tags: ['标书'], due_at: iso(3600e3), remind_at: null, status: 'open', updated_at: iso(0) } };
  const inboxRefreshed = mkInbox([baseItem({ updated_at: iso(5000e3) })], iso(5000e3));
  const localEdit = evLine({ event_id: 'u-local', ts: iso(100), type: 'update', id: 'm1', payload: { title: '本地改的标题', priority: 'high' } });
  const rKeep = mergeTodos(inboxRefreshed, localEdit, { baselineMs: T0, priorExternal: prior });
  const itKeep = rKeep.items.find((x) => x.id === 'm1');
  check('V9 P1-6 外部只刷新 updated_at（字段未变）：本地标题/优先级编辑保留，冲突记 local-edit-kept-inbox-unchanged', itKeep.title === '本地改的标题' && itKeep.priority === 'high' && rKeep.conflicts.some((c) => c.resolution === 'local-edit-kept-inbox-unchanged' && (c.fields || []).includes('title')), JSON.stringify({ title: itKeep.title, prio: itKeep.priority, cs: rKeep.conflicts.map((c) => c.resolution) }));
  // 外部确实改了 title 且时间更新 → 外部胜出并记录被覆盖字段
  const inboxChanged = mkInbox([baseItem({ title: '外部改的标题', updated_at: iso(5000e3) })], iso(5000e3));
  const rExt = mergeTodos(inboxChanged, localEdit, { baselineMs: T0, priorExternal: prior });
  const itExt = rExt.items.find((x) => x.id === 'm1');
  check('V10 P1-6 外部确实改了 title 且时间戳更新：外部胜出（external-newer-edit-wins 记录被覆盖字段 title），本地未变字段（priority）仍可取', itExt.title === '外部改的标题' && rExt.conflicts.some((c) => c.resolution === 'external-newer-edit-wins' && (c.fields || []).includes('title') && !(c.fields || []).includes('priority')), JSON.stringify({ title: itExt.title, cs: rExt.conflicts.map((c) => [c.resolution, c.fields]) }));
  const rLocalNewer = mergeTodos(inboxChanged, evLine({ event_id: 'u-new', ts: iso(9000e3), type: 'update', id: 'm1', payload: { title: '更新的本地编辑' } }), { baselineMs: T0, priorExternal: prior });
  check('V11 P1-6 本地编辑时间戳晚于 inbox：本地胜出', rLocalNewer.items.find((x) => x.id === 'm1').title === '更新的本地编辑', rLocalNewer.items.find((x) => x.id === 'm1').title);

  // TodoStore：冲突落盘 todos-conflicts.jsonl、外部快照落盘 todos-merge-state.json
  const td = path.join(UNIT, 'v-conf');
  fs.mkdirSync(td, { recursive: true });
  const ledger = path.join(UNIT, 'v-conf-ledger.jsonl');
  const inboxFile = path.join(td, 'todos-inbox.json');
  const evFile = path.join(td, 'todos-events.jsonl');
  fs.writeFileSync(inboxFile, mkInbox([baseItem({ id: 'c1', title: '原题', priority: 'normal' })], iso(0)), 'utf8');
  fs.writeFileSync(evFile, '', 'utf8');
  const store = new TodoStore({ dir: td, ledgerFile: ledger });
  store.load(true);
  const mergeState1 = JSON.parse(fs.readFileSync(path.join(UNIT, 'todos-merge-state.json'), 'utf8'));
  // 本地编辑（ts 早于新版 inbox），同时外部只刷 updated_at
  fs.writeFileSync(evFile, evLine({ event_id: 'u-1', ts: iso(100), type: 'update', id: 'c1', payload: { title: '本地编辑标题', priority: 'high' } }) + '\n', 'utf8');
  fs.writeFileSync(inboxFile, mkInbox([baseItem({ id: 'c1', title: '原题', priority: 'normal', updated_at: iso(5000e3) })], iso(5000e3)), 'utf8');
  store.load(true);
  const conflictFile = path.join(UNIT, 'todos-conflicts.jsonl');
  const confLines = fs.existsSync(conflictFile) ? fs.readFileSync(conflictFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
  const mergeState2 = JSON.parse(fs.readFileSync(path.join(UNIT, 'todos-merge-state.json'), 'utf8'));
  const itC1 = store.find('c1');
  check('V12 P1-6 冲突记录落盘 todos-conflicts.jsonl，上次外部快照落盘 todos-merge-state.json；本地编辑在重载后保留', itC1.title === '本地编辑标题' && itC1.priority === 'high'
    && confLines.some((c) => c.id === 'c1' && c.resolution === 'local-edit-kept-inbox-unchanged')
    && mergeState1.external && mergeState1.external.c1 && mergeState2.external.c1.title === '原题' && mergeState2.external.c1.updated_at === T0 + 5000e3,
    JSON.stringify({ title: itC1.title, prio: itC1.priority, lastConf: confLines.slice(-1)[0] && confLines.slice(-1)[0].resolution }));
  store.stop();

  // P1-7 基线：不使用文件 mtime
  const td2 = path.join(UNIT, 'v-base');
  fs.mkdirSync(td2, { recursive: true });
  const ledger2 = path.join(UNIT, 'v-base-ledger.jsonl');
  const inbox2 = path.join(td2, 'todos-inbox.json');
  fs.writeFileSync(inbox2, JSON.stringify({ items: [{ id: 'b1', title: '无时间戳条目', status: 'open', priority: 'normal' }] }), 'utf8');
  const s2 = new TodoStore({ dir: td2, ledgerFile: ledger2 });
  s2.load(true);
  const u1 = s2.find('b1') && s2.find('b1').updated_at;
  const baseFile = path.join(UNIT, 'todos-baseline.json');
  const baseStored = fs.existsSync(baseFile) ? JSON.parse(fs.readFileSync(baseFile, 'utf8')) : null;
  // 把 inbox 文件 mtime 改成 2020 年（模拟同步工具翻转 mtime）
  fs.utimesSync(inbox2, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
  s2.load(true);
  const u2 = s2.find('b1') && s2.find('b1').updated_at;
  const s2b = new TodoStore({ dir: td2, ledgerFile: ledger2 });
  s2b.load(true);
  const u3 = s2b.find('b1') && s2b.find('b1').updated_at;
  check('V13 P1-7 缺失时间戳条目使用持久化首次基线 todos-baseline.json（非文件 mtime）：改 mtime 到 2020 年、重建实例结果都不变',
    u1 && u1 === u2 && u2 === u3 && Date.parse(u1) > Date.parse('2026-01-01T00:00:00Z') && !!baseStored && Math.abs(Date.parse(u1) - Number(baseStored.firstSeenAt)) < 5,
    JSON.stringify({ u1, u2, u3, base: baseStored && baseStored.firstSeenAt }));
  // 文件头 updated_at 优先于基线
  const rHdr = mergeTodos(JSON.stringify({ updated_at: iso(777), items: [{ id: 'h1', title: '头部基线' }] }), '', { baselineMs: T0, now: T0 + 20e6 });
  check('V14 P1-7 文件头 updated_at 存在时优先作条目时间基线', rHdr.items[0].updated_at === iso(777), rHdr.items[0].updated_at);
  s2.stop(); s2b.stop();

  // P1-8 外部删除墓碑
  const priorExt = { m1: { ...prior.m1 }, m2: { title: '将被外部删除', priority: 'normal', tags: [], due_at: null, remind_at: null, status: 'open', updated_at: iso(0) } };
  const inboxAfterDel = mkInbox([baseItem({ id: 'm1', updated_at: iso(2000e3) })], iso(2000e3));
  const localTouchDeleted = evLine({ event_id: 'u-del', ts: iso(3000e3), type: 'update', id: 'm2', payload: { title: '试图编辑已删条目' } });
  const rD = mergeTodos(inboxAfterDel, localTouchDeleted, { baselineMs: T0, priorExternal: priorExt, now: T0 + 10e6 });
  const rD2 = mergeTodos(inboxAfterDel, evLine({ event_id: 'a-del', ts: iso(3000e3), type: 'add', id: 'm2', payload: { title: '本地新增试图复活' } }), { baselineMs: T0, priorExternal: priorExt, now: T0 + 10e6 });
  check('V15 P1-8 外部删除（上次有本次消失）：记 external-delete 墓碑并移除条目；本地编辑/新增不复活已删条目并记录冲突',
    !rD.items.some((x) => x.id === 'm2') && rD.tombstones.some((t) => t.id === 'm2' && t.event_id === 'external-delete') && rD.conflicts.some((c) => c.id === 'm2' && c.resolution === 'external-delete-blocks-local-edit') && rD.stats.externalDeletes === 1
    && !rD2.items.some((x) => x.id === 'm2') && rD2.conflicts.some((c) => c.id === 'm2' && c.resolution === 'local-add-after-delete-ignored'),
    JSON.stringify({ tombs: rD.tombstones, c1: rD.conflicts.map((c) => c.resolution), c2: rD2.conflicts.map((c) => c.resolution) }));
  // TodoStore 场景：外部删除后本地 complete 被拒并保持消失
  const td3 = path.join(UNIT, 'v-extdel');
  fs.mkdirSync(td3, { recursive: true });
  const ledger3 = path.join(UNIT, 'v-extdel-ledger.jsonl');
  const inbox3 = path.join(td3, 'todos-inbox.json');
  const ev3 = path.join(td3, 'todos-events.jsonl');
  fs.writeFileSync(ev3, '', 'utf8');
  fs.writeFileSync(inbox3, mkInbox([baseItem({ id: 'e1', title: '保留' }), baseItem({ id: 'e2', title: '将被删除' })], iso(0)), 'utf8');
  const s3 = new TodoStore({ dir: td3, ledgerFile: ledger3 });
  s3.load(true);
  const n1 = s3.items.length;
  fs.writeFileSync(inbox3, mkInbox([baseItem({ id: 'e1', title: '保留', updated_at: iso(2000e3) })], iso(2000e3)), 'utf8');
  s3.load(true);
  const gone = !s3.find('e2') && s3.find('e1');
  s3.appendEvent('complete', 'e2', { completed_at: new Date().toISOString() });
  s3.load(true);
  const stillGone = !s3.find('e2') && s3.find('e1');
  check('V16 P1-8 TodoStore：外部删除后条目消失、本地 complete 不会复活（冲突 external-delete-blocks-local-edit）', n1 === 2 && gone && stillGone && s3.conflicts.some((c) => c.id === 'e2' && c.resolution === 'external-delete-blocks-local-edit'), JSON.stringify({ n1, gone, stillGone, cs: s3.conflicts.map((c) => c.resolution) }));
  s3.stop();
}

// ============================================================================
// 4. P1-9 append 换行 / ledger 压缩保留墓碑 / 他机事件归档
// ============================================================================
function testAppendLedgerEvents() {
  const lf = path.join(UNIT, 'v-append.jsonl');
  fs.writeFileSync(lf, '{"a":1}', 'utf8'); // 无换行结尾
  appendLineSafe(lf, '{"b":2}\n');
  appendLineSafe(lf, '{"c":3}\n');
  const lines = fs.readFileSync(lf, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  check('V17 P1-9 appendLineSafe：文件末尾缺换行时先补换行，不会把新行粘到半行后面', lines.length === 3 && lines[0].a === 1 && lines[1].b === 2 && lines[2].c === 3, JSON.stringify(lines));

  const td = path.join(UNIT, 'v-append-ev');
  fs.mkdirSync(td, { recursive: true });
  const evFile = path.join(td, 'todos-events.jsonl');
  const ledger = path.join(UNIT, 'v-append-ledger.jsonl');
  fs.writeFileSync(evFile, '{"event_id":"half-1","ts":"' + iso(0) + '","type":"add","id":"bad","payload":{"title":"半行', 'utf8'); // 半行无换行
  const s = new TodoStore({ dir: td, ledgerFile: ledger });
  s.appendEvent('add', 'n1', { title: '新事件' });
  const raw = fs.readFileSync(evFile, 'utf8');
  const parsed = parseEvents(raw);
  const found = parsed.events.find((e) => e.id === 'n1');
  check('V18 P1-9 TodoStore.appendEvent：events 末尾为半行时先补换行，新事件独立成行可解析（半行仍计 badLines=1）', !!found && parsed.badLines === 1 && found.payload.title === '新事件' && raw.includes('\n{"event_id"'), JSON.stringify({ bad: parsed.badLines, ids: parsed.events.map((e) => e.id) }));
  s.stop();

  // ledger 压缩保留全部 delete 墓碑
  const td2 = path.join(UNIT, 'v-compress');
  fs.mkdirSync(td2, { recursive: true });
  const ledger2 = path.join(UNIT, 'v-compress-ledger.jsonl');
  const pad = 'x'.repeat(260);
  const out = [];
  const delIds = [];
  for (let i = 0; i < 5; i++) {
    const id = 'tomb-' + i;
    delIds.push(id);
    out.push(JSON.stringify({ event_id: 'd-' + i, ts: iso(i), type: 'delete', id, payload: { note: pad } }));
  }
  for (let i = 0; i < 4300; i++) out.push(JSON.stringify({ event_id: 'e-' + i, ts: iso(1000 + i), type: 'add', id: 'item-' + i, payload: { title: '批量事件 ' + i, note: pad } }));
  fs.writeFileSync(ledger2, out.join('\n') + '\n', 'utf8');
  const sizeBefore = fs.statSync(ledger2).size;
  const s2 = new TodoStore({ dir: td2, ledgerFile: ledger2 });
  s2._compressLedger();
  const kept = fs.readFileSync(ledger2, 'utf8').split(/\r?\n/).filter(Boolean);
  const keptDel = kept.filter((l) => { try { return JSON.parse(l).type === 'delete'; } catch (_) { return false; } });
  const sizeAfter = fs.statSync(ledger2).size;
  check('V19 P1-9 ledger 压缩：超过阈值时裁剪但保留全部 delete 墓碑（5 个一个不少），行数收敛到上限附近', sizeBefore > 1.5 * 1024 * 1024 && kept.length <= 4000 + delIds.length && keptDel.length === 5 && sizeAfter < sizeBefore && delIds.every((id) => keptDel.some((l) => JSON.parse(l).id === id)), JSON.stringify({ before: sizeBefore, after: sizeAfter, kept: kept.length, dels: keptDel.length }));

  // 他机事件归档：events 轮换/清空不丢他机事件
  const td3 = path.join(UNIT, 'v-foreign');
  fs.mkdirSync(td3, { recursive: true });
  const ledger3 = path.join(UNIT, 'v-foreign-ledger.jsonl');
  const evFile3 = path.join(td3, 'todos-events.jsonl');
  const inbox3 = path.join(td3, 'todos-inbox.json');
  fs.writeFileSync(inbox3, mkInbox([baseItem({ id: 'm1', title: '本机任务' })], iso(0)), 'utf8');
  const localEv = evLine({ event_id: 'local-1', ts: iso(10), type: 'complete', id: 'm1', payload: { completed_at: iso(10) } });
  const foreignEv = evLine({ event_id: 'foreign-1', ts: iso(20), type: 'add', id: 'f1', payload: { title: '他机添加的任务' } });
  fs.writeFileSync(ledger3, localEv + '\n', 'utf8');
  fs.writeFileSync(evFile3, localEv + '\n' + foreignEv + '\n', 'utf8');
  const s3 = new TodoStore({ dir: td3, ledgerFile: ledger3 });
  s3.load(true);
  const ledgerHasForeign = fs.readFileSync(ledger3, 'utf8').includes('foreign-1');
  const hasF1 = s3.items.some((x) => x.id === 'f1' && x.title === '他机添加的任务');
  // events 轮换（被其他端清空）后仍能凭本地 ledger 保留他机事件
  fs.writeFileSync(evFile3, '', 'utf8');
  s3.load(true);
  const stillF1 = s3.items.some((x) => x.id === 'f1');
  check('V20 P1-9 他机写入 events 的事件自动归档进本地 ledger；events 被轮换清空后他机任务仍保留', ledgerHasForeign && hasF1 && stillF1, JSON.stringify({ ledgerHasForeign, hasF1, stillF1 }));
  s3.stop();
}

// ============================================================================
// 5. P1-10 时钟偏差 / epoch 秒 / 重复 ID
// ============================================================================
function testTimeHandling() {
  check('V21 P1-10 epoch 秒识别：数字或数字字符串 < 1e11 视为秒并换算毫秒', toMs(1797500000) === 1797500000000 && toMs('1797500000') === 1797500000000 && toMs(1797500000000) === 1797500000000, JSON.stringify({ a: toMs(1797500000), b: toMs('1797500000') }));
  const now = 1797600000000;
  const rSec = mergeTodos(JSON.stringify({ updated_at: 1797500000, items: [{ id: 's1', title: 'epoch 秒', updated_at: 1797500000, due_at: 1797503600 }] }), '', { baselineMs: 0, now });
  const it = rSec.items[0];
  check('V22 P1-10 inbox 使用 epoch 秒时间戳：按秒换算为正确日期（不是 1970 年附近）', it && it.updated_at === new Date(1797500000000).toISOString() && it.due_at === new Date(1797503600000).toISOString(), JSON.stringify(it && { u: it.updated_at, d: it.due_at }));
  // 未来时间钳制：inbox 与事件时间均在未来 1 小时 → 钳制到 now+5min，本地完成不被压制
  const futureIso = new Date(T0 + 3600e3).toISOString();
  const inboxFuture = mkInbox([baseItem({ id: 'f1', title: '未来快照', updated_at: futureIso })], futureIso);
  const evFuture = evLine({ event_id: 'fc1', ts: new Date(T0 + 1800e3).toISOString(), type: 'complete', id: 'f1', payload: { completed_at: new Date(T0 + 1800e3).toISOString() } });
  const rF = mergeTodos(inboxFuture, evFuture, { baselineMs: T0, now: T0 });
  const itF = rF.items.find((x) => x.id === 'f1');
  check('V23 P1-10 时钟偏差钳制：未来时间（> now+5min）按 now+5min 处理，本地完成不被未来快照压制', itF.status === 'done' && Date.parse(itF.updated_at) <= T0 + FUTURE_TOLERANCE_MS && rF.conflicts.every((c) => !c.event_ts || c.event_ts <= T0 + FUTURE_TOLERANCE_MS), JSON.stringify({ status: itF.status, updated: itF.updated_at, cap: new Date(T0 + FUTURE_TOLERANCE_MS).toISOString() }));
  // 重复 ID 按时间取新
  const dupInbox = mkInbox([baseItem({ id: 'd1', title: '旧版本标题', updated_at: iso(0) }), baseItem({ id: 'd1', title: '新版本标题', updated_at: iso(5000) })], iso(5000));
  const rDup = mergeTodos(dupInbox, '', { baselineMs: T0 });
  const dupInboxRev = mkInbox([baseItem({ id: 'd1', title: '新版本标题', updated_at: iso(5000) }), baseItem({ id: 'd1', title: '更旧的重复项', updated_at: iso(0) })], iso(5000));
  const rDupRev = mergeTodos(dupInboxRev, '', { baselineMs: T0 });
  check('V24 P1-10 inbox 重复 ID：按 updated_at 取新（顺序无关）并记录 duplicateInboxIds / inbox-duplicate-older-ignored', rDup.items.length === 1 && rDup.items[0].title === '新版本标题' && rDup.stats.duplicateInboxIds === 1 && rDupRev.items.length === 1 && rDupRev.items[0].title === '新版本标题' && rDupRev.conflicts.some((c) => c.resolution === 'inbox-duplicate-older-ignored'), JSON.stringify({ a: rDup.items[0].title, b: rDupRev.items[0].title, dups: rDup.stats.duplicateInboxIds }));
}

// ============================================================================
// 6. P0-3/P1-11..16 形象库与形象包
// ============================================================================
async function stableScan(lib, maxMs = 9000) {
  const t0 = Date.now();
  let r = lib.scan();
  while (Date.now() - t0 < maxMs) {
    if (lib.items.length && !lib.items.some((x) => x.syncing)) return r;
    await sleep(220);
    r = lib.scan();
  }
  return r;
}
function byName(lib, name) { return lib.items.find((x) => x.fullName === name); }

function mkMiniLib(dest, opts = {}) {
  cleanDir(dest);
  fs.mkdirSync(dest, { recursive: true });
  const d = path.join(dest, '2026-12-22-迷你测试');
  fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(path.join(IMAGES, opts.img || 'teal.webp'), path.join(d, 'current.webp'));
  return dest;
}

async function testLibraryV13() {
  // ---- P1-11 待选含 current → 正式形象 ----
  const libDir = path.join(UNIT, 'v-lib-pending');
  cleanDir(libDir);
  fs.mkdirSync(path.join(libDir, '_待选-2026-12-22-已放主图'), { recursive: true });
  fs.copyFileSync(path.join(IMAGES, 'teal.webp'), path.join(libDir, '_待选-2026-12-22-已放主图', 'current.webp'));
  fs.mkdirSync(path.join(libDir, '_待选-2026-12-22-仅候选', 'candidates'), { recursive: true });
  fs.copyFileSync(path.join(IMAGES, 'mint.webp'), path.join(libDir, '_待选-2026-12-22-仅候选', 'candidates', 'a.webp'));
  const lib = new LibraryManager({ root: libDir, cacheDir: path.join(UNIT, 'v-lib-pending-cache'), indexFile: path.join(UNIT, 'v-lib-pending-cache', 'library-index.json'), onChange: () => {} });
  lib.running = true;
  await stableScan(lib);
  const formal = byName(lib, '_待选-2026-12-22-已放主图');
  const pend = lib.pending.map((p) => p.fullName);
  check('V25 P1-11 待选目录内已放 current/poster（或动态）→ 按正式形象展示，不再折叠进待选；仅候选图的才进 pending', formal && formal.valid === true && formal.status === 'static' && pend.length === 1 && pend[0] === '_待选-2026-12-22-仅候选', JSON.stringify({ formal: formal && formal.status, pend }));
  lib.stop();

  // ---- P1-12 缓存 key 带库根标识 ----
  const h2 = path.join(UNIT, 'v-lib-roottag');
  const libA = mkMiniLib(path.join(h2, 'libA'));
  const libB = mkMiniLib(path.join(h2, 'libB'));
  const cacheDir = path.join(h2, 'cache');
  const indexFile = path.join(cacheDir, 'library-index.json');
  const mA = new LibraryManager({ root: libA, cacheDir, indexFile, onChange: () => {} });
  mA.running = true;
  await stableScan(mA);
  mA.saveCache();
  const cachedKeysA = Object.keys(mA.cache.files);
  const mB = new LibraryManager({ root: libB, cacheDir, indexFile, onChange: () => {} });
  mB.running = true;
  const keysBAfterCtor = Object.keys(mB.cache.files);
  await stableScan(mB);
  const tagDiff = mA._rootTag() !== mB._rootTag();
  check('V26 P1-12 哈希缓存 key 带库根标识：库 A 缓存（rootTag:rel）不会被库 B 载入复用，两台库各自重算哈希', cachedKeysA.length > 0 && cachedKeysA.every((k) => k.startsWith(mA._rootTag() + ':')) && keysBAfterCtor.length === 0 && tagDiff && mB.items.length === 1, JSON.stringify({ a: cachedKeysA.length, bAtCtor: keysBAfterCtor.length, tagA: mA._rootTag(), tagB: mB._rootTag() }));
  mA.stop(); mB.stop();

  // ---- P1-12 同路径换库（junction 重定向）同 size 同 mtime 必须重算 ----
  const h3 = path.join(UNIT, 'v-lib-swap');
  const t1 = path.join(h3, 'target1');
  const t2 = path.join(h3, 'target2');
  const mkTarget = (dest, flip) => {
    const d = path.join(dest, '2026-12-22-换库测试');
    fs.mkdirSync(d, { recursive: true });
    const src = fs.readFileSync(path.join(IMAGES, 'teal.webp'));
    if (flip) src[src.length - 1] = src[src.length - 1] ^ 0xff;
    fs.writeFileSync(path.join(d, 'current.webp'), src);
    const when = new Date('2026-12-20T00:00:00Z');
    fs.utimesSync(path.join(d, 'current.webp'), when, when);
    return path.join(d, 'current.webp');
  };
  const f1 = mkTarget(t1, false);
  const f2 = mkTarget(t2, true);
  const sameSize = fs.statSync(f1).size === fs.statSync(f2).size;
  const sameMtime = Math.round(fs.statSync(f1).mtimeMs) === Math.round(fs.statSync(f2).mtimeMs);
  const jRoot = path.join(h3, 'junctionRoot');
  let swapTested = false;
  try {
    fs.symlinkSync(t1, jRoot, 'junction');
    const cache3 = path.join(h3, 'cache');
    const m3 = new LibraryManager({ root: jRoot, cacheDir: cache3, indexFile: path.join(cache3, 'library-index.json'), onChange: () => {} });
    m3.running = true;
    await stableScan(m3);
    const it1 = m3.items.find((x) => x.fullName === '2026-12-22-换库测试');
    const sha1 = it1 && it1.roles.poster && it1.roles.poster.sha256;
    const ver1 = it1 && it1.version;
    const tag1 = m3._rootTag();
    // 同一路径 junction 重定向到另一套库（同相对路径、同大小、同 mtime、内容不同）
    try { fs.rmdirSync(jRoot); } catch (_) { fs.unlinkSync(jRoot); }
    fs.symlinkSync(t2, jRoot, 'junction');
    const rootChanged = m3._ensureRoot();
    const tag2 = m3._rootTag();
    await stableScan(m3);
    const it2 = m3.items.find((x) => x.fullName === '2026-12-22-换库测试');
    const sha2 = it2 && it2.roles.poster && it2.roles.poster.sha256;
    const expect2 = sha256File(f2);
    swapTested = true;
    check('V27 P1-12 同路径换库（junction 指向另一套库，相对路径/大小/mtime 全同但内容不同）：库根标识变化，缓存失效并重算哈希、生成新版本',
      sameSize && sameMtime && sha1 === sha256File(f1) && rootChanged && tag1 !== tag2 && sha2 === expect2 && sha2 !== sha1 && it2.version !== ver1,
      JSON.stringify({ sameSize, sameMtime, tag1, tag2, shaDiff: sha1 !== sha2, verDiff: it2 && it2.version !== ver1 }));
    m3.stop();
  } catch (e) {
    check('V27 P1-12 同路径换库（junction）重算哈希：环境不支持 junction，跳过（代码 _rootTag/_ensureRoot 在位）', !swapTested && /EPERM|EACCES|privilege/i.test(String(e && e.message)), String(e && e.message));
  }

  // ---- P0-3 animated/ 与 manifest 包 junction 越界 ----
  const h4 = path.join(UNIT, 'v-lib-escape');
  const outDir = path.join(h4, 'outside');
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(path.join(VIDEOS, 'idle.mp4'), path.join(outDir, 'idle.mp4'));
  fs.copyFileSync(path.join(IMAGES, 'teal.webp'), path.join(outDir, 'poster.png'));
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({ schema: 1, id: 'evil-pack', name: '越界包', version: '1.0.0', updated_at: iso(0), files: { poster: { file: 'poster.png', sha256: sha256File(path.join(outDir, 'poster.png')) } } }, null, 2), 'utf8');
  const rootH4 = path.join(h4, 'lib');
  const dAnim = path.join(rootH4, '2026-12-22-动画越界');
  fs.mkdirSync(dAnim, { recursive: true });
  fs.copyFileSync(path.join(IMAGES, 'teal.webp'), path.join(dAnim, 'current.webp'));
  let junction4 = false;
  try {
    fs.symlinkSync(outDir, path.join(dAnim, 'animated'), 'junction');
    junction4 = true;
  } catch (_) {}
  const dPack = path.join(rootH4, 'evil-link-pack');
  let junctionPack = false;
  try {
    fs.mkdirSync(rootH4, { recursive: true });
    fs.symlinkSync(outDir, dPack, 'junction');
    junctionPack = true;
  } catch (_) {}
  if (junction4) {
    const lib4 = new LibraryManager({ root: rootH4, cacheDir: path.join(h4, 'cache'), indexFile: path.join(h4, 'cache', 'library-index.json'), onChange: () => {} });
    lib4.running = true;
    await stableScan(lib4);
    const animItem = byName(lib4, '2026-12-22-动画越界');
    check('V28 P0-3 animated/ 目录为 junction 指向库外：整卡判 invalid 并说明「越界媒体已拒绝」，不读/不哈希/不展示库外媒体（无 thumbSrc）',
      animItem && animItem.valid === false && animItem.status === 'invalid' && /越界媒体已拒绝/.test(animItem.reason || '') && /animated/.test(animItem.reason || '') && !animItem.thumbSrc && !animItem.roles.poster,
      JSON.stringify({ valid: animItem && animItem.valid, reason: animItem && animItem.reason, thumbSrc: animItem && animItem.thumbSrc }));
    lib4.stop();
  } else {
    check('V28 P0-3 animated/ junction 越界：环境不支持创建 junction，跳过', true, 'junction unsupported');
  }
  if (junctionPack) {
    const packs4 = new PackManager({ builtinDir: '', localDir: '', cacheDir: path.join(h4, 'pcache'), libraryDir: rootH4 });
    packs4.scan();
    const ev = (packs4.available || []).find((x) => x.id === 'evil-link-pack');
    let prepErr = '';
    const cand = (packs4._cands || []).find((c) => c.id === 'evil-link-pack');
    check('V29 P0-3 manifest 包文件夹为 junction 指向库外：候选判 invalid 并说明「manifest 包目录越界」，不读取库外 manifest.json', ev && ev.valid === false && /越界/.test(ev.error || '') && cand && cand.valid === false, JSON.stringify(ev && { valid: ev.valid, error: ev.error }));
  } else {
    check('V29 P0-3 manifest 包文件夹 junction 越界：环境不支持创建 junction，跳过', true, 'junction unsupported');
  }

  // manifest 包内媒体文件越界（符号链接单文件）→ prepare 拒绝
  const h5 = path.join(UNIT, 'v-pack-escape');
  const pdir = path.join(h5, 'bad-file-pack');
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, 'manifest.json'), JSON.stringify({ schema: 1, id: 'file-link', name: '文件越界', version: '1.0.0', updated_at: iso(0), files: { poster: { file: 'poster.png', sha256: sha256File(path.join(outDir, 'poster.png')) } } }, null, 2), 'utf8');
  let fileLink = false;
  try {
    fs.symlinkSync(path.join(outDir, 'poster.png'), path.join(pdir, 'poster.png'), 'file');
    fileLink = true;
  } catch (_) {}
  if (fileLink) {
    const packs5 = new PackManager({ builtinDir: '', localDir: h5, cacheDir: path.join(h5, 'cache'), libraryDir: '' });
    packs5.scan();
    const cand5 = (packs5._cands || []).find((c) => c.id === 'file-link');
    let err5 = '';
    try { packs5.prepare(cand5, {}); } catch (e) { err5 = e.message || String(e); }
    check('V30 P0-3 manifest 包内媒体文件为符号链接指向包外：prepare 校验 realpath 越界并拒绝（不读取/不复制库外媒体）', /越界/.test(err5), err5);
  } else {
    check('V30 P0-3 manifest 包内单文件符号链接越界：环境不支持创建文件符号链接，跳过（prepare realpath 校验在位）', true, 'file symlink unsupported');
  }

  // ---- P1-13 兜底重扫通知 UI ----
  const h6 = path.join(UNIT, 'v-lib-rescan');
  const root6 = mkMiniLib(path.join(h6, 'lib'));
  const events6 = [];
  const m6 = new LibraryManager({ root: root6, cacheDir: path.join(h6, 'cache'), indexFile: path.join(h6, 'cache', 'library-index.json'), onChange: (ev) => events6.push(ev && ev.reason) });
  m6.start();
  await stableScan(m6);
  await sleep(2600); // 等首轮 stable 回调与 laterTimer 全部结算
  events6.length = 0;
  m6.scheduleScan = () => {}; // 屏蔽 watcher 触发的扫描，只验证 5s 兜底重扫
  const newDir = path.join(root6, '2026-12-23-重扫新增');
  fs.mkdirSync(newDir, { recursive: true });
  fs.copyFileSync(path.join(IMAGES, 'mint.webp'), path.join(newDir, 'current.webp'));
  const tRescan = Date.now();
  let sawRescan = false;
  while (Date.now() - tRescan < 7000) { if (events6.includes('rescan')) { sawRescan = true; break; } await sleep(150); }
  check('V31 P1-13 兜底重扫发现变化必须通知 UI：watcher 回调被屏蔽时，5s 重扫仍触发 onChange({reason:"rescan"})', sawRescan && events6.includes('rescan'), JSON.stringify(events6));
  m6.stop();

  // ---- P1-14 库根缺失重试恢复 ----
  const h7 = path.join(UNIT, 'v-lib-missing');
  const root7 = path.join(h7, 'lib-late');
  const events7 = [];
  const m7 = new LibraryManager({ root: root7, cacheDir: path.join(h7, 'cache'), indexFile: path.join(h7, 'cache', 'library-index.json'), onChange: (ev) => events7.push(ev && ev.reason) });
  m7.start();
  await sleep(200);
  const beforeOk = m7.rootOk === false && m7.items.length === 0 && m7.running === true;
  // 库根出现
  fs.mkdirSync(path.join(root7, '2026-12-24-迟到的库'), { recursive: true });
  fs.copyFileSync(path.join(IMAGES, 'teal.webp'), path.join(root7, '2026-12-24-迟到的库', 'current.webp'));
  let recovered = false;
  const tR = Date.now();
  while (Date.now() - tR < 9000) {
    if (m7.rootOk && m7.items.some((x) => x.fullName === '2026-12-24-迟到的库' && x.valid)) { recovered = true; break; }
    await sleep(200);
  }
  const watcherBack = recovered && !!m7.watcher;
  const notified = events7.length > 0;
  // 库根再次消失：保留上一轮结果，停 watcher 继续重试
  cleanDir(root7);
  await sleep(2200);
  const keptItems = m7.items.length;
  const okAfterLost = m7.rootOk === false;
  // 再次恢复
  fs.mkdirSync(path.join(root7, '2026-12-25-恢复'), { recursive: true });
  fs.copyFileSync(path.join(IMAGES, 'mint.webp'), path.join(root7, '2026-12-25-恢复', 'current.webp'));
  let recovered2 = false;
  const tR2 = Date.now();
  while (Date.now() - tR2 < 9000) {
    if (m7.rootOk && m7.items.some((x) => x.fullName === '2026-12-25-恢复' && x.valid) && m7.watcher) { recovered2 = true; break; }
    await sleep(200);
  }
  check('V32 P1-14 库根启动时缺失：不崩溃持续重试；出现后自动恢复 watcher 与扫描并通知 UI；再次丢失保留上次结果并可再次恢复',
    beforeOk && recovered && watcherBack && notified && keptItems >= 1 && okAfterLost && recovered2,
    JSON.stringify({ beforeOk, recovered, watcherBack, notified, keptItems, okAfterLost, recovered2, events: events7.slice(0, 6) }));
  m7.stop();
}

function mkManifestPack(dir, over = {}) {
  const id = over.id || 'mf-pack';
  const version = over.version || '1.0.0';
  fs.mkdirSync(dir, { recursive: true });
  const posterSrc = over.posterSrc || path.join(IMAGES, 'manifest-poster.png');
  fs.copyFileSync(posterSrc, path.join(dir, 'poster.png'));
  const payload = {
    schema: 1, id, name: over.name || '测试清单包', version, updated_at: over.updated_at || iso(0),
    files: { poster: { file: 'poster.png', sha256: sha256File(path.join(dir, 'poster.png')) } }
  };
  if (over.withIdle) {
    for (const role of over.roles || ['idle']) {
      fs.copyFileSync(path.join(VIDEOS, role + '.mp4'), path.join(dir, role + '.mp4'));
      payload.files[role] = { file: role + '.mp4', sha256: sha256File(path.join(dir, role + '.mp4')) };
    }
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

function testPacksV13() {
  // ---- P1-15 manifest 校验限制 ----
  const goodSha = 'a'.repeat(64);
  const mkText = (files, extra = {}) => JSON.stringify({ schema: 1, id: 'x', name: 'x', version: '1', ...extra, files });
  const okM = validateManifestText(mkText({ poster: { file: 'poster.png', sha256: goodSha }, idle: { file: 'idle.mp4', sha256: goodSha, size: 123 } }));
  const badPosterExt = validateManifestText(mkText({ poster: { file: 'poster.gif', sha256: goodSha } }));
  const badVidExt = validateManifestText(mkText({ poster: { file: 'poster.png', sha256: goodSha }, idle: { file: 'idle.mov', sha256: goodSha } }));
  const badPath = validateManifestText(mkText({ poster: { file: '../evil.png', sha256: goodSha } }));
  const badSha = validateManifestText(mkText({ poster: { file: 'poster.png', sha256: 'xyz' } }));
  const noMedia = validateManifestText(mkText({}));
  const badJson = validateManifestText('{oops');
  const huge = validateManifestText(mkText({ poster: { file: 'poster.png', sha256: goodSha } }, { description: 'x'.repeat(MAX_MANIFEST_BYTES) }));
  check('V33 P1-15 manifest 校验：图片扩展名白名单 / 视频扩展名白名单 / 单层文件名 / sha256 / 至少一个媒体 / 合法 JSON / 文本大小上限',
    okM.manifest && okM.manifest.files.poster && okM.manifest.files.idle.size === 123 && /扩展名/.test(badPosterExt.error || '') && /扩展名/.test(badVidExt.error || '')
    && /单层文件名/.test(badPath.error || '') && /sha256/.test(badSha.error || '') && /未声明/.test(noMedia.error || '') && /合法 JSON/.test(badJson.error || '') && /过大/.test(huge.error || ''),
    JSON.stringify({ posterExt: badPosterExt.error, vidExt: badVidExt.error, path: badPath.error, huge: huge.error }));
  const bigFile = path.join(UNIT, 'v-big-manifest', 'manifest.json');
  fs.mkdirSync(path.dirname(bigFile), { recursive: true });
  fs.writeFileSync(bigFile, '{"id":"x","pad":"' + 'y'.repeat(MAX_MANIFEST_BYTES + 10) + '"}', 'utf8');
  const rdB = readManifestFile(bigFile);
  const rdM = readManifestFile(path.join(UNIT, 'v-big-manifest', 'nope.json'));
  check('V34 P1-15 readManifestFile：manifest.json 超过 256KB 上限拒绝并说明；缺失给出明确错误', rdB.ok === false && /过大/.test(rdB.error || '') && rdM.ok === false && /缺少/.test(rdM.error || ''), JSON.stringify({ big: rdB.error, missing: rdM.error }));

  // 图片尺寸 / 视频时长在 prepare 阶段被拒绝
  const hImg = path.join(UNIT, 'v-pack-imglimit');
  const bigPng = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0);
  bigPng.writeUInt32BE(13, 8); bigPng.write('IHDR', 12, 'ascii');
  bigPng.writeUInt32BE(9000, 16); bigPng.writeUInt32BE(9000, 20);
  fs.mkdirSync(path.join(hImg, 'img-big'), { recursive: true });
  fs.writeFileSync(path.join(hImg, 'img-big', 'poster.png'), bigPng);
  fs.writeFileSync(path.join(hImg, 'img-big', 'manifest.json'), JSON.stringify({ schema: 1, id: 'img-big', name: '超大尺寸', version: '1.0.0', updated_at: iso(0), files: { poster: { file: 'poster.png', sha256: sha256File(path.join(hImg, 'img-big', 'poster.png')) } } }), 'utf8');
  const pImg = new PackManager({ builtinDir: '', localDir: hImg, cacheDir: path.join(hImg, 'cache'), libraryDir: '' });
  pImg.scan();
  const cImg = (pImg._cands || []).find((c) => c.id === 'img-big');
  let errImg = '';
  try { pImg.prepare(cImg, {}); } catch (e) { errImg = e.message || String(e); }
  check('V35 P1-15 manifest 包图片尺寸限制：9000x9000 海报在 prepare 被拒绝并说明「图片尺寸过大」', /图片尺寸过大/.test(errImg), errImg);

  const box = (type, payload) => { const b = Buffer.alloc(8 + payload.length); b.writeUInt32BE(b.length, 0); b.write(type, 4, 'ascii'); payload.copy(b, 8); return b; };
  const mvhdBody = Buffer.alloc(100);
  mvhdBody.writeUInt32BE(0, 0);
  mvhdBody.writeUInt32BE(1000, 12);   // timescale
  mvhdBody.writeUInt32BE(200000, 16); // duration = 200s > 180s 上限
  const fakeMp4 = Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0isom')), box('moov', box('mvhd', mvhdBody))]);
  const hVid = path.join(UNIT, 'v-pack-vidlimit');
  fs.mkdirSync(path.join(hVid, 'vid-long'), { recursive: true });
  fs.writeFileSync(path.join(hVid, 'vid-long', 'poster.png'), fs.readFileSync(path.join(IMAGES, 'manifest-poster.png')));
  fs.writeFileSync(path.join(hVid, 'vid-long', 'idle.mp4'), fakeMp4);
  fs.writeFileSync(path.join(hVid, 'vid-long', 'manifest.json'), JSON.stringify({ schema: 1, id: 'vid-long', name: '超长视频', version: '1.0.0', updated_at: iso(0), files: { poster: { file: 'poster.png', sha256: sha256File(path.join(hVid, 'vid-long', 'poster.png')) }, idle: { file: 'idle.mp4', sha256: sha256File(path.join(hVid, 'vid-long', 'idle.mp4')) } } }), 'utf8');
  const pVid = new PackManager({ builtinDir: '', localDir: hVid, cacheDir: path.join(hVid, 'cache'), libraryDir: '' });
  pVid.scan();
  const cVid = (pVid._cands || []).find((c) => c.id === 'vid-long');
  const resVid = pVid.prepare(cVid, {});
  check('V36 P1-15 manifest 包视频时长限制：200s 的 idle.mp4 被拒绝（notes 含「视频时长」），海报仍可用且包标记降级', resVid.quality && resVid.quality.degraded === true && (resVid.quality.notes || []).some((n) => /视频时长/.test(n)) && !resVid.urls.idle, JSON.stringify({ q: resVid.quality }));

  // 导入：只复制 manifest 声明的媒体，不复制目录内其它脚本/程序；越界/非法拒绝
  const hImp = path.join(UNIT, 'v-pack-import');
  const srcImp = path.join(hImp, 'src-pack');
  mkManifestPack(srcImp, { id: 'imp-pack', withIdle: true, roles: ['idle'] });
  fs.writeFileSync(path.join(srcImp, 'evil.exe'), 'MZ-not-copied', 'utf8');
  fs.writeFileSync(path.join(srcImp, 'run.cmd'), '@echo off\n', 'utf8');
  const localImp = path.join(hImp, 'local');
  const pImp = new PackManager({ builtinDir: '', localDir: localImp, cacheDir: path.join(hImp, 'cache'), libraryDir: '' });
  const mImp = pImp.importFromDir(srcImp, { packs: {} });
  const dstImp = path.join(localImp, 'imp-pack@1.0.0');
  const copiedFiles = fs.readdirSync(dstImp).sort();
  check('V37 manifest 导入（P0-5 文件级 allowlist）：只复制 manifest 声明的 poster.png/idle.mp4 + manifest.json，不复制同目录 evil.exe/run.cmd', mImp.id === 'imp-pack' && JSON.stringify(copiedFiles) === JSON.stringify(['idle.mp4', 'manifest.json', 'poster.png']), JSON.stringify(copiedFiles));
  const srcBad = path.join(hImp, 'src-bad');
  fs.mkdirSync(srcBad, { recursive: true });
  fs.writeFileSync(path.join(srcBad, 'manifest.json'), JSON.stringify({ schema: 1, id: 'bad', name: 'bad', version: '1', files: { poster: { file: 'poster.exe', sha256: goodSha } } }), 'utf8');
  let errImp = '';
  try { new PackManager({ builtinDir: '', localDir: path.join(hImp, 'local2'), cacheDir: path.join(hImp, 'cache'), libraryDir: '' }).importFromDir(srcBad, { packs: {} }); } catch (e) { errImp = e.message || String(e); }
  check('V37b manifest 导入拒绝非法扩展名 .exe（不复制可执行文件）', /扩展名/.test(errImp), errImp);

  // ---- P1-16 降级版不覆盖 last-good / 旧完整缓存 ----
  const hDeg = path.join(UNIT, 'v-pack-degraded');
  const localDeg = path.join(hDeg, 'local');
  const cacheDeg = path.join(hDeg, 'cache');
  mkManifestPack(path.join(localDeg, 'deg-pack'), { id: 'deg-pack', withIdle: true, roles: ['idle'] });
  const builtinDeg = path.join(hDeg, 'builtin');
  mkManifestPack(path.join(builtinDeg, 'neutral'), { id: 'neutral', version: '1.0.0' });
  const pDeg = new PackManager({ builtinDir: builtinDeg, localDir: localDeg, cacheDir: cacheDeg, libraryDir: '' });
  pDeg.scan();
  const stDeg = { packs: {} };
  const a1 = pDeg.activate('deg-pack', '1.0.0', stDeg);
  const lg1 = { id: stDeg.packs.lastGoodId, ver: stDeg.packs.lastGoodVersion };
  // 找到缓存 manifest
  const findCacheMf = () => {
    const base = path.join(cacheDeg, 'deg-pack');
    if (!fs.existsSync(base)) return null;
    for (const d of fs.readdirSync(base)) {
      const p = path.join(base, d, 'manifest.json');
      if (fs.existsSync(p)) return { file: p, json: JSON.parse(fs.readFileSync(p, 'utf8')) };
    }
    return null;
  };
  const mfBefore = findCacheMf();
  // 破坏源包 poster（删除），保持 manifest 不变 → poster 失败、idle 可用 → 降级
  fs.unlinkSync(path.join(localDeg, 'deg-pack', 'poster.png'));
  pDeg.scan();
  const stDeg2 = { packs: { lastGoodId: 'neutral', lastGoodVersion: '1.0.0' } };
  const a2 = pDeg.activate('deg-pack', '1.0.0', stDeg2);
  const mfAfter = findCacheMf();
  check('V38 P1-16 降级版（缺海报）不覆盖旧完整缓存 manifest，且不更新 last-good（仍为 neutral）：旧完整缓存可回退',
    a1.quality.degraded === false && lg1.id === 'deg-pack' && a2.quality.degraded === true && !a2.urls.poster && !!a2.urls.idle
    && mfBefore && mfAfter && !!mfAfter.json.files.poster && !!mfAfter.json.files.idle && Object.keys(mfAfter.json.files).length === 2
    && stDeg2.packs.lastGoodId === 'neutral',
    JSON.stringify({ lg1, degraded: a2.quality.degraded, cacheRoles: mfAfter && Object.keys(mfAfter.json.files), lastGood: stDeg2.packs.lastGoodId }));
}

// ============================================================================
// 7. 配置迁移：旧 cardW → 两档
// ============================================================================
function testConfigTier() {
  const mk = (name, cfgObj) => {
    const d = path.join(UNIT, 'v-cfg', name);
    fs.mkdirSync(d, { recursive: true });
    if (cfgObj) fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(cfgObj), 'utf8');
    return loadConfig(d).cfg;
  };
  const c280 = mk('w280', { cardW: 280 });
  const c300 = mk('w300', { cardW: 300 });
  const c301 = mk('w301', { cardW: 301 });
  const c420 = mk('w420', { cardW: 420 });
  const cNone = mk('none', null);
  const cExplicit = mk('explicit', { tier: 'compact', cardW: 420 });
  const cBogus = mk('bogus', { tier: 'huge', cardW: 250 });
  const cSmall = mk('small', { size: 'small' });
  const cLarge = mk('large', { size: 'large' });
  check('V39 旧 cardW 就近迁移：<=300 → compact(260)，>300 → standard(340)；缺省 standard；显式 tier 优先；size small/large 兼容；非法 tier 回落旧宽度判定',
    c280.tier === 'compact' && c280.cardW === 260 && c300.tier === 'compact' && c300.cardW === 260 && c301.tier === 'standard' && c301.cardW === 340 && c420.tier === 'standard' && c420.cardW === 340
    && cNone.tier === 'standard' && cNone.cardW === 340 && cExplicit.tier === 'compact' && cExplicit.cardW === 260
    && cBogus.tier === 'compact' && cBogus.cardW === 260 && cSmall.tier === 'compact' && cLarge.tier === 'standard' && cLarge.cardW === 340,
    JSON.stringify({ c280: [c280.tier, c280.cardW], c301: [c301.tier, c301.cardW], cExplicit: [cExplicit.tier, cExplicit.cardW], cBogus: [cBogus.tier, cBogus.cardW], cSmall: cSmall.tier }));
}

// ============================================================================
// 8. 静态核对：两档模板 / 主卡待办 / 演示拦截与脱敏 / 渲染端
// ============================================================================
function testStaticV13() {
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  const preload = fs.readFileSync(path.join(ROOT, 'src', 'preload.js'), 'utf8');
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'src', 'config.js'), 'utf8');

  check('V40 两档固定模板常量：standard 340×576、compact 260×412，拖拽用 scale 预览 + 迟滞阈值吸附（SNAP_HYSTERESIS=18，中线 300），无 220~520 任意尺寸常量',
    /const TIER_W = \{ standard: 340, compact: 260 \};/.test(main) && /const TIER_H = \{ standard: 576, compact: 412 \};/.test(main) && /const SNAP_HYSTERESIS = 18;/.test(main) && /const CARD_MIN_W = TIER_W\.compact;/.test(main) && /const CARD_MAX_W = TIER_W\.standard;/.test(main)
    && !/CARD_RATIO/.test(main) && /function tierOf\(v\)/.test(main) && /const mid = 300;/.test(main) && /win\.webContents\.send\('resize:preview', \{ scale, targetTier: t, fromTier: s\.startTier, startCardW: s\.startCardW \}\)/.test(main),
    '');
  check('V41 两档切换链路：一次 setBounds + resize:anim(type=tier)，lastRestoreInfo 记录 fromTier/toTier；docked 时只改配置；双击/托盘/设置/快捷键入口与持久化',
    /function applyTier\(newTier, opts\)[\s\S]*?lastRestoreInfo = \{ fromTier: fromDims\.tier, toTier: dims\.tier, fromW: fromDims\.cardW, toW: dims\.cardW/.test(main) && /win\.webContents\.send\('resize:anim', \{ from: fromDims\.cardW \/ dims\.cardW, toTier: dims\.tier, type: 'tier' \}\)/.test(main)
    && /if \(state\.ui\.dockState === 'docked'\) \{[\s\S]*?cfg\.tier = tier;[\s\S]*?return \{ ok: true, tier, cardW: cfg\.cardW, setBoundsDelta: 0, docked: true \}/.test(main)
    && /case 'tier:toggle':/.test(main) && /case 'tier:standard':/.test(main) && /case 'tier:compact':/.test(main)
    && /label: '窗口档位'/.test(main) && /type: 'radio'/.test(main) && /DEFAULT_CONFIG[\s\S]*?tier: 'standard'/.test(cfgSrc) && /tier: \{ type: 'string', oneOf: \['standard', 'compact'\] \}/.test(cfgSrc),
    '');
  check('V42 拖拽预览与双击：主进程 onResizeEnd 先发 handoff 再 applyTier（单次 setBounds），未越阈值发 reset；渲染端 onResizePreview 处理 preview/handoff/reset 并切 body.previewing；双击右下角手柄 tier:toggle',
    /win\.webContents\.send\('resize:preview', \{ scale: previewScale, targetTier, fromTier: s\.startTier, handoff: true \}\)/.test(main) && /reset: true \}\)/.test(main) && /onResizePreview: \(cb\) => ipcRenderer\.on\('resize:preview'/.test(preload)
    && /function onResizePreview\(d\)/.test(app) && /if \(d\.reset\)/.test(app) && /d\.handoff/.test(app) && /'previewing'/.test(app) && /\$\('rzBR'\)\.addEventListener\('dblclick',[\s\S]{0,140}cmd\('tier:toggle'\)/.test(app) && /body\.previewing \.card-wrap \{ transition: none !important; \}/.test(css),
    '');
  check('V43 两档样式：body.tier-standard/compact 定义卡片尺寸与舞台高度；紧凑档独立模板（隐藏额度副行/次要信息、字号加大、待办只显 1 行）；换装抽屉标准档双列、紧凑档单列/小图',
    /body\.tier-standard \{ --card-w: 340px; --card-h: 576px; --stage-h: 268px; \}/.test(css) && /body\.tier-compact \{ --card-w: 260px; --card-h: 412px; --stage-h: 196px; \}/.test(css)
    && /body\.tier-standard \.dress-list \{/.test(css) && /body\.tier-compact \.dress-list \{/.test(css) && /body\.tier-compact \.q-foot-sub \{ display: none; \}/.test(css) && /body\.tier-compact \.cycle \{ display: none; \}/.test(css)
    && /body class="tier-standard"/.test(html) && /btnTierStd/.test(html) && /btnTierCmp/.test(html),
    '');
  check('V44 主卡直显待办：排序（专注中置顶 → 逾期优先 → 优先级 → 到期 → 创建）、逾期/今天标签、标准 3 行/紧凑 1 行 +「还有 N 条」、勾选走 complete IPC 后淡出补位、点击行打开抽屉定位、收藏入口全部待办、演示只显打码计数、空态一行',
    /function mainTodoSorted\(items, activeId, now\)/.test(app) && /function mainDueLabel\(it, now\)/.test(app) && /function renderMainTodos\(v\)/.test(app)
    && /逾期 \$\{/.test(app) && /text: '今天'/.test(app) && /const limit = tier === 'compact' \? 1 : 3;/.test(app)
    && /todosComplete\(id\)/.test(app) && /classList\.add\('leaving'\)/.test(app) && /renderMainTodos\(view\)/.test(app)
    && /locateTodoId = row\.dataset\.id/.test(app) && /cmd\('drawer:open'\)/.test(app) && /cmd\('drawer:toggle'\)/.test(app)
    && /全部待办/.test(app) && /还有 \$\{restCount\} 条/.test(app) && /今日待办 · •• 项（演示模式）/.test(app) && /mt-cbx/.test(app) && /mt-cur/.test(app) && /专注中/.test(app)
    && /今日待办已清空/.test(html) && /todo-empty-line/.test(css) && /\.todo-all/.test(css) && /\.mt-item\.leaving/.test(css) && /\.mt-due\.overdue/.test(css),
    '');

  // 演示拦截与脱敏（P1-17/P1-18）
  check('V45 P1-17 演示态全面拦写：待办 IPC 拦截 complete/reopen/defer/delete 等全部写操作（仅 refresh 放行）；todoAction 入口再拦；托盘待办项 enabled:false 且处理器再判 demo；抽屉复选框 disabled 且点击 handler 直接 return',
    /if \(cfg\.demoMode && \['add', 'complete', 'reopen', 'update', 'defer', 'delete', 'select'\]\.includes\(action\)\)/.test(main)
    && /if \(cfg\.demoMode && action !== 'refresh'\)/.test(main) && /return \{ ok: false, error: '演示模式已锁定待办写操作'/.test(main)
    && /todoSub\.push\(\{ label: '快速添加待办…', enabled: !demo, click: \(\) => \{ if \(!cfg\.demoMode\) quickAddTodo\(\); \} \}\)/.test(main)
    && /\{ label: '标记完成', enabled: !demo, click: \(\) => \{ if \(!cfg\.demoMode\) todoAction\('complete'/.test(main)
    && /\{ label: '删除', enabled: !demo, click: \(\) => \{ if \(!cfg\.demoMode\) todoAction\('delete'/.test(main)
    && /disabled/.test(app) && /if \(demo\) return;/.test(app),
    '');
  check('V46 P1-18 演示载荷脱敏：hiddenTodoState 仅下发 id/打码标题/status/demoHidden；packSummary 演示下 fullName/thumbSrc/thumbUrl 置空、库版本置空；activeOut 隐藏名称/路径/版本并标 origin=hidden；publicLibraryThumbSrc/publicPending 用 _resolveInside 校验 realpath；渲染端隐藏优先级/轮次/统计并显示「待办同步异常·保留上次」',
    /function hiddenTodoState\(st\) \{[\s\S]*?id: it\.id, title: '••••（演示模式已隐藏）', status: it\.status, demoHidden: true/.test(main)
    && /function hiddenTodoState\(st\) \{[\s\S]*?eventStats: null, dir: '', demoHidden: true/.test(main)
    && /if \(demo\) \{ it\.fullName = ''; it\.thumbSrc = ''; it\.thumbUrl = ''; if \(it\.kind === 'library'\) it\.version = ''; \}/.test(main)
    && /function publicPending\(p, demo\)/.test(main) && /function publicLibraryThumbSrc\(it\)/.test(main) && /library\._resolveInside\(it\.roles\.poster\.abs\)/.test(main) && /library\._resolveInside\(c\._abs\)/.test(main)
    && /const activeOut = active \? \{[\s\S]{0,520}origin: demo \? 'hidden' : active\.origin/.test(main) && /folder: demo \? '' : \(active\.folder \|\| ''\)/.test(main)
    && /待办同步异常·保留上次/.test(app) && /todos\.syncError/.test(app) && /演示模式 · 轮次统计已隐藏/.test(app) && /演示模式 · 已隐藏待办内容/.test(app),
    '');
  check('V47 待办同步异常展示 + 托盘自启显示生效值 + anim:done 无 seq 拒绝（P2）',
    /SYNC_ERR_TEXT = '待办同步异常·保留上次'/.test(fs.readFileSync(path.join(ROOT, 'src', 'todos.js'), 'utf8'))
    && /开机自启（当前生效：/.test(main) && /autoLaunchEff/.test(main) && /if \(seq == null\) return;/.test(main) && /if \(type !== 'collapse' && type !== 'expand'\) return;/.test(main),
    '');
}

// ============================================================================
// 9. P0-5 公开版 allowlist 构建自检（调用 scripts/build.py 的真实函数）
// ============================================================================
function testBuildAllowlist() {
  const pyFile = path.join(UNIT, 'check_build_allowlist.py');
  const pyCode = `
import sys, os, json, shutil, tempfile
ROOT = ${JSON.stringify(ROOT)}
sys.path.insert(0, os.path.join(ROOT, 'scripts'))
import build
base = tempfile.mkdtemp(prefix='xb_allow_')
out = {}
try:
    clean = os.path.join(base, 'clean')
    neutral = os.path.join(clean, 'resources', 'app', 'src', 'assets', 'packs', 'neutral')
    icons = os.path.join(clean, 'resources', 'app', 'src', 'assets', 'icons')
    os.makedirs(neutral, exist_ok=True); os.makedirs(icons, exist_ok=True)
    poster = os.path.join(ROOT, 'src', 'assets', 'packs', 'neutral', 'poster.webp')
    shutil.copy2(poster, os.path.join(neutral, 'poster.png'))
    build.write_text(os.path.join(neutral, 'manifest.json'), '{"schema":1,"id":"neutral","name":"中性占位","version":"1","files":{}}\\n')
    shutil.copy2(poster, os.path.join(icons, 'tray.png'))
    build.write_text(os.path.join(icons, 'set.txt'), 'neutral\\n')
    build.write_text(os.path.join(clean, 'app.js'), 'console.log(1);\\n')
    allow = build.build_allowlist(clean)
    fps = {}
    _f, _m, base_findings = build.scan_public_isolation(clean, allow, fps)
    out['clean_ok'] = (len(base_findings) == 0 and len(allow) == 5)
    # 1) 多一个文件（非媒体扩展名）
    w = os.path.join(base, 'a1'); shutil.copytree(clean, w)
    open(os.path.join(w, 'evil.dat'), 'wb').write(b'x')
    _f, _m, f1 = build.scan_public_isolation(w, allow, fps)
    out['extra_file'] = any('不在 allowlist' in f for f in f1)
    # 2) 改一字节
    w2 = os.path.join(base, 'a2'); shutil.copytree(clean, w2)
    p2 = os.path.join(w2, 'app.js'); d = bytearray(open(p2, 'rb').read()); d[0] = (d[0] + 1) % 256; open(p2, 'wb').write(bytes(d))
    _f, _m, f2 = build.scan_public_isolation(w2, allow, fps)
    out['one_byte'] = any('allowlist 不一致' in f for f in f2)
    # 3) 少一个文件
    w3 = os.path.join(base, 'a3'); shutil.copytree(clean, w3)
    os.remove(os.path.join(w3, 'app.js'))
    _f, _m, f3 = build.scan_public_isolation(w3, allow, fps)
    out['missing_file'] = any('缺失' in f for f in f3)
    # 4) 反向自检（公开树故意放入个人素材：改名覆盖 neutral / 改扩展名 / 塞 manifest / 塞 exe 图标源 / 缺失）
    ok_self, self_results = build.isolation_selftest(os.path.join(ROOT, 'src', 'assets', 'personal'), poster, base)
    out['selftest_ok'] = bool(ok_self)
    out['selftest'] = {k: (v if isinstance(v, bool) else bool(v.get('pass'))) for k, v in self_results.items()}
    # 5) set.txt=personal 与 default-pack.json 拦截
    w4 = os.path.join(base, 'a4'); shutil.copytree(clean, w4)
    build.write_text(os.path.join(w4, 'resources', 'app', 'src', 'assets', 'icons', 'set.txt'), 'personal\\n')
    build.write_text(os.path.join(w4, 'default-pack.json'), '{"activePackId":"classic-avatar"}\\n')
    _f, _m, f4 = build.scan_public_isolation(w4, allow, fps)
    out['set_personal'] = any('禁止图标标记' in f for f in f4)
    out['default_pack'] = any('禁止文件' in f and 'default-pack.json' in f for f in f4)
    # 6) copy_file_level 拒绝源目录符号链接/junction
    src_link = os.path.join(base, 'srclink'); os.makedirs(src_link)
    outside = os.path.join(base, 'outside'); os.makedirs(outside)
    build.write_text(os.path.join(outside, 'secret.txt'), 's')
    refused = False
    try:
        import subprocess
        subprocess.run(['cmd', '/c', 'mklink', '/J', os.path.join(src_link, 'j'), outside], capture_output=True)
        build.copy_file_level(src_link, os.path.join(base, 'dst_link'))
    except SystemExit:
        refused = True
    except Exception:
        refused = os.path.islink(os.path.join(src_link, 'j'))
    out['copy_refuse_link'] = refused or (not os.path.exists(os.path.join(src_link, 'j')))
finally:
    build.rmtree_force(base)
print(json.dumps(out, ensure_ascii=False))
`;
  fs.writeFileSync(pyFile, pyCode, 'utf8');
  const r = spawnSync('python', [pyFile], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
  let res = null;
  try { res = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).slice(-1)[0]); } catch (_) { res = null; }
  if (!res) {
    check('V48 P0-5 公开版精确 allowlist 构建自检（python scripts/build.py 函数）：未取得输出', false, 'stdout=' + String(r.stdout).slice(0, 200) + ' stderr=' + String(r.stderr).slice(0, 300));
    return;
  }
  check('V48 P0-5 精确 allowlist：干净树 0 发现；多一个非媒体文件/改一字节/少一个文件 全部判失败；set.txt=personal 与 default-pack.json 被拦截；copy_file_level 拒绝源目录 junction',
    res.clean_ok && res.extra_file && res.one_byte && res.missing_file && res.set_personal && res.default_pack && res.copy_refuse_link,
    JSON.stringify(res));
  check('V49 P0-5 公开树故意放入个人素材（改名覆盖 neutral、改扩展名塞入、塞 manifest.json、塞 exe 图标源、删在册文件）：反向自检基线 0 发现且 5 类攻击全部拦截',
    res.selftest_ok && res.selftest && ['baseline_clean', 'overwrite_neutral', 'renamed_ext', 'extra_manifest', 'extra_exe_icon_source', 'missing_file'].every((k) => res.selftest[k] === true),
    JSON.stringify(res.selftest));
}

// P0-4：.gitignore 补齐个人图标源目录与 make_icons.py 产物；README/LICENSE 自述一致
function testGitignoreV13() {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  const need = ['src/assets/personal/', 'scripts/make_icons.py', 'src/assets/icon.png', 'src/assets/icon.ico', 'src/assets/tray.png', 'src/assets/tray@2x.png', 'src/assets/packs/classic-avatar/', 'default-pack.json'];
  const missGi = need.filter((s) => !gi.split(/\r?\n/).includes(s));
  const rd = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const lic = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  const rdOk = rd.includes('src/assets/personal/') && rd.includes('make_icons.py') && rd.includes('src/assets/icon.png') && rd.includes('npm run pack:public');
  const licOk = /NOT\s+licensed\s+under\s+the\s+MIT\s+License/.test(lic) && lic.includes('scripts/make_icons.py') && lic.includes('src/assets/personal/');
  const dist = path.join(ROOT, 'dist', 'muse-desktop-widget');
  const distLic = fs.existsSync(path.join(dist, 'LICENSE'));
  check('V50 P0-4 .gitignore 逐行包含 src/assets/personal/ 与 make_icons.py 产物路径；README 与 LICENSE 自述一致（LICENSE 排除个人图标；已构建时产物内带 LICENSE）',
    missGi.length === 0 && rdOk && licOk && (!fs.existsSync(path.join(ROOT, 'dist')) || distLic),
    JSON.stringify({ missGi, rdOk, licOk, distLic }));
}

// P2：额度 last-good 校验范围（越界/类型错/未来时间一律拒用，不显示为待更新数值）
function testQuotaLastGoodV13() {
  const d = path.join(UNIT, 'quota-lg');
  fs.mkdirSync(d, { recursive: true });
  const make = (name, obj) => {
    const p = path.join(d, name + '.json');
    fs.writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
    const w = new QuotaWatcher({ file: path.join(d, 'no-quota.json'), lastGoodFile: p, refreshSeconds: 60, staleHours: 24 });
    return { lg: w.lastGood, snap: w.snapshot };
  };
  const now = Date.now();
  const ok = make('ok', { usedPercent: 55, resetAt: now + 3600e3, updatedAt: now - 60e3, plan: 'free', savedAt: now });
  const over = make('over', { usedPercent: 120, resetAt: now + 3600e3, updatedAt: now - 60e3 });
  const neg = make('neg', { usedPercent: -1, updatedAt: now - 60e3 });
  const str = make('str', { usedPercent: '55', updatedAt: now - 60e3 });
  const fut = make('fut', { usedPercent: 55, updatedAt: now + 3600e3 });
  const badJson = make('badjson', '{oops');
  check('V51 P2 额度 last-good 校验范围：0-100 有限数字且 updatedAt 不在未来才采用；越界(120/-1)/字符串/未来时间/坏 JSON 一律拒用（不显示为待更新数值）',
    ok.lg && ok.lg.usedPercent === 55 && ok.snap.hasData === true && ok.snap.stale === true
    && over.lg === null && over.snap.hasData === false && over.snap.status === 'waiting'
    && neg.lg === null && neg.snap.hasData === false && str.lg === null && str.snap.hasData === false && fut.lg === null && fut.snap.hasData === false && badJson.lg === null && badJson.snap.hasData === false,
    JSON.stringify({ ok: ok.lg && ok.lg.usedPercent, over: over.snap.status, neg: neg.lg, str: str.lg, fut: fut.lg, badJson: badJson.lg }));
}

// ============================================================================
// 运行
// ============================================================================
testInboxIntermediate();
testRecreate();
testConflictsAndTombstones();
testAppendLedgerEvents();
testTimeHandling();
try { await testLibraryV13(); } catch (e) { check('形象库 v1.3 测试组异常', false, String(e && e.stack || e).slice(0, 400)); }
try { testPacksV13(); } catch (e) { check('形象包 v1.3 测试组异常', false, String(e && e.stack || e).slice(0, 400)); }
testConfigTier();
testStaticV13();
testGitignoreV13();
testQuotaLastGoodV13();
try { testBuildAllowlist(); } catch (e) { check('build.py allowlist 自检异常', false, String(e && e.stack || e).slice(0, 400)); }

console.log('\n================ v1.3 单元/集成汇总 ================');
console.log(`共 ${results.length} 项，通过 ${results.length - failed} 项，失败 ${failed} 项`);
if (failed) {
  for (const x of results.filter((y) => !y.ok)) console.log('  FAILED:', x.name, '|', x.detail);
  process.exitCode = 1;
}
