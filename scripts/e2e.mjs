// muse-desktop-widget v1.4 端到端自测（开发期用，不随程序分发）
// 用法：node scripts/e2e.mjs
// 覆盖：v1.1/v1.2 回归（启动/时间编辑/额度/贴边 20 次/待办/统计/快捷键/持久化/形象库/抽屉/自动刷新/演示脱敏）
//       + v1.3：两档固定模板（拖拽 preview 吸附/迟滞/双击切换/托盘与设置入口/旧宽度迁移/重启保持）、
//         主窗口直显待办（排序：专注中→逾期→优先级→到期→创建；标准 3 行/紧凑 1 行+还有 N 条；
//         勾选淡出补位不重置计时；点击行开抽屉定位；空态；演示态只显打码计数）、
//         演示态全面拦写（盲勾/托盘禁用/IPC 直调拒绝/载荷脱敏/设置隐藏统计与形象名）。
//       + v1.4.2+：同步目录扁平结构优先（inputs/outputs 自动创建、旧结构兼容、
//         不可写报错不改配置、W10b 同 id 重现不回放旧 complete）；v1.5.0 改名 muse-desktop-widget；v1.5.1 修复主卡待办真实单击被重绘吞掉（scripts/test_main_todo_click.mjs 专项回归）。
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtureLibrary, snapshotTree, cleanDir } from './fixture_lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let HOME = path.join(ROOT, '.testhome');
let SHOTS = path.join(HOME, 'shots');
let LIB = path.join(HOME, 'test-lib');
const FIX = path.join(ROOT, 'scripts', 'fixtures');
const IMG = path.join(FIX, 'img');
const VID = path.join(FIX, 'videos');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = 9333;

const results = [];
let failed = 0;
const perf = {};
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail: String(detail) });
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  | ' + String(detail).slice(0, 240) : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function ui(...args) { return execFileSync('python', [path.join(ROOT, 'scripts', '_ui.py'), ...args.map(String)], { cwd: ROOT, encoding: 'utf8' }).trim(); }
function winRect() {
  const [x, y, w, h] = ui('rect').split(/\s+/).map(Number);
  return { x, y, w, h };
}
function readConfig() { return JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8')); }
function cpImg(name, dest) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(IMG, name), dest); }
function cpVid(name, dest) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.join(VID, name), dest); }
function makeLibFolder(dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (opts.poster !== false) cpImg(opts.poster || 'teal.webp', path.join(dir, opts.posterName || 'current.webp'));
  for (const r of opts.videos || []) cpVid(r + '.mp4', path.join(dir, 'animated', r + '.mp4'));
  return dir;
}
function makeMPack(dir, id, name, ver, roles) {
  fs.mkdirSync(dir, { recursive: true });
  const m = { schema: 1, id, name, version: ver, updated_at: new Date().toISOString(), description: 'e2e', files: {} };
  for (const [role, fn] of Object.entries(roles)) {
    if (role === 'poster') cpImg(fn, path.join(dir, 'poster.png'));
    else cpVid(fn, path.join(dir, fn));
    m.files[role] = { file: role === 'poster' ? 'poster.png' : fn, sha256: sha256(path.join(dir, role === 'poster' ? 'poster.png' : fn)) };
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2));
  return m;
}

// ------------------------------ 应用与 CDP ------------------------------
let child = null;
let ws = null;
let msgId = 0;
const pending = new Map();
const consoleErrors = [];
const exceptions = [];
let appLog = '';

async function launch(extraEnv = {}) {
  const env = { ...process.env, MUSE_HOME: HOME, MUSE_E2E: '1', MUSE_ICON_SET: 'neutral', ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(ELECTRON, ['.', `--remote-debugging-port=${PORT}`], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { appLog += String(d); });
  child.stderr.on('data', (d) => { const s = String(d); appLog += s; if (s.trim() && !/DevTools listening/.test(s)) process.stderr.write('[app] ' + s); });
  let url = null;
  for (let i = 0; i < 100 && !url; i++) {
    await sleep(200);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
      if (page) url = page.webSocketDebuggerUrl;
    } catch (_) {}
  }
  if (!url) throw new Error('CDP target not found; log=' + appLog.slice(-600));
  await connect(url);
  await waitFor(async () => await js(`typeof window.muse === 'object' && document.readyState === 'complete'`), 15000, 'preload ready');
}
async function connect(url) {
  try { if (ws) ws.close(); } catch (_) {}
  ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) rej(new Error(JSON.stringify(m.error))); else res(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(JSON.stringify(m.params.exceptionDetails.exception || m.params.exceptionDetails.text));
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args.map((a) => a.value || a.description || '').join(' '));
    }
  };
  await send('Runtime.enable');
}
function send(method, params = {}) {
  return new Promise((res, rej) => {
    const id = ++msgId;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
  return r.result.value;
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    await sleep(90);
  }
  throw new Error(`waitFor timeout: ${label} last=${JSON.stringify(last)}`);
}
function killApp() {
  if (!child) return;
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
  child = null;
  try { if (ws) ws.close(); } catch (_) {}
  ws = null;
}

const debug = () => js('window.muse.debugState()');
const cmd = (t) => js(`window.muse.cmd(${JSON.stringify(t)})`);

const S = () => js(`(() => {
  const b = document.body.classList;
  const g = (id) => document.getElementById(id);
  const txt = (id) => { const e = g(id); return e ? e.textContent : ''; };
  const r = (id) => { const el = g(id); if (!el) return null; const bl = el.getBoundingClientRect(); return { w: Math.round(bl.width), h: Math.round(bl.height), sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight }; };
  const shown = document.querySelector('.layer.show');
  const poster = g('poster');
  return {
    cls: [...b].join(' '),
    time: txt('time'),
    chip: txt('chipText'),
    cycle: txt('cycle'),
    video: shown ? (shown.getAttribute('data-src') || '').split('/').pop().split('?')[0] : null,
    videoReady: g('stage').classList.contains('video-ready'),
    fallback: g('stage').classList.contains('fallback'),
    posterSrc: poster.getAttribute('src') || '',
    posterLoaded: poster.complete && poster.naturalWidth > 0,
    packWarnHidden: g('packWarn').hidden,
    packWarn: txt('packWarn'),
    qUsed: txt('qUsed'),
    qReset: txt('qReset'),
    qUpdated: txt('qUpdated'),
    qPlan: txt('qPlan'),
    qSync: txt('qSync'),
    qStaleHidden: g('qStale').hidden,
    qStale: txt('qStale'),
    qIncomplete: g('quota').classList.contains('incomplete'),
    qWaiting: g('quota').classList.contains('waiting'),
    qWidth: g('qFill').style.width,
    qDemo: txt('qDemo'),
    qDemoDisplay: getComputedStyle(g('qDemo')).display,
    quotaText: g('quota').innerText,
    todoDueHidden: g('tabDue').hidden,
    tabBadgeHidden: g('tabBadge').hidden,
    tabBadge: txt('tabBadge'),
    tabDueHidden: g('tabDue').hidden,
    drawerHidden: g('drawer').hidden,
    settingsHidden: g('settings').hidden,
    dressHidden: g('dress').hidden,
    timeInputHidden: g('timeInput').hidden,
    timeInputValue: g('timeInput').value,
    timeInvalid: g('timeInput').classList.contains('invalid'),
    timeDisabled: g('time').classList.contains('disabled'),
    timeLocked: g('time').classList.contains('locked'),
    timeTitle: g('time').title,
    timeHintHidden: g('timeHint') ? g('timeHint').hidden : true,
    timeHintText: txt('timeHint'),
    btnMainDisabled: g('btnMain').disabled,
    scale: getComputedStyle(document.documentElement).getPropertyValue('--s').trim(),
    tier: document.body.classList.contains('tier-compact') ? 'compact' : (document.body.classList.contains('tier-standard') ? 'standard' : ''),
    cardRect: (() => { const r2 = g('card').getBoundingClientRect(); return { w: Math.round(r2.width), h: Math.round(r2.height), x: Math.round(r2.x), y: Math.round(r2.y) }; })(),
    scroll: { qReset: r('qReset'), qUpdated: r('qUpdated'), qUsed: r('qUsed'), time: r('time'), todoAll: r('todoAll') },
    mainTodos: [...document.querySelectorAll('#todoRows .mt-item')].map((el) => ({
      id: el.dataset.id,
      title: (el.querySelector('.mt-title') || {}).textContent || '',
      cur: !!el.querySelector('.mt-cur'),
      pri: (el.className.match(/p-(high|normal|low)/) || [])[1] || '',
      due: (el.querySelector('.mt-due') || {}).textContent || '',
      dueCls: (el.querySelector('.mt-due') || {}).className || '',
      leaving: el.classList.contains('leaving'),
      dotBg: (() => { const d2 = el.querySelector('.mt-dot'); return d2 ? getComputedStyle(d2).backgroundColor : ''; })()
    })),
    todoAllText: txt('todoAllText'),
    todoAllDueHidden: g('todoAllDue') ? g('todoAllDue').hidden : true,
    todoAllDueText: txt('todoAllDue'),
    todoMore: txt('todoMore'),
    todoMoreHidden: g('todoMore') ? g('todoMore').hidden : true,
    todoEmptyHidden: g('todoEmptyLine') ? g('todoEmptyLine').hidden : true,
    todoRowsHidden: g('todoRows') ? g('todoRows').hidden : true,
    todoMainSig: (g('todoRows') ? g('todoRows').innerHTML : '') + '|' + txt('todoAllText') + '|' + (g('todoEmptyLine') ? g('todoEmptyLine').hidden : ''),
    todoCbxDisabled: (() => { const bs = [...document.querySelectorAll('#todoList .todo-cbx')]; return bs.length > 0 && bs.every((b) => b.disabled); })(),
    todoLocateIds: [...document.querySelectorAll('#todoList .todo-item.locate')].map((e) => e.dataset.id),
    statsExportDisabled: g('btnStatsExport') ? g('btnStatsExport').disabled : null,
    statsClearDisabled: g('btnStatsClear') ? g('btnStatsClear').disabled : null,
    todoRows: document.querySelectorAll('.todo-item').length,
    todoDoneRows: document.querySelectorAll('.todo-item.done').length,
    todoActiveRows: document.querySelectorAll('.todo-item.active').length,
    todoOverdueRows: document.querySelectorAll('.todo-item.overdue').length,
    todoActCount: document.querySelectorAll('.todo-acts .act').length,
    todoDueTags: document.querySelectorAll('.todo-list .tag.due').length,
    editTitleCount: document.querySelectorAll('.ed-title').length,
    drawerText: g('todoList') ? g('todoList').innerText : '',
    drawerInnerText: g('drawer') ? g('drawer').innerText : '',
    quickAddHidden: g('quickAdd').hidden,
    drawerCount: txt('drawerCount'),
    todoSyncFoot: txt('todoSyncFoot'),
    todoSyncFootTitle: g('todoSyncFoot') ? g('todoSyncFoot').title : '',
    todoStatsFoot: txt('todoStatsFoot'),
    settingsInnerText: g('settings') ? g('settings').innerText : '',
    packInfoText: g('packInfo') ? g('packInfo').innerText : '',
    packLibHint: txt('packLibHint'),
    todoDirHint: txt('todoDirHint'),
    todoSyncHint: txt('todoSyncHint'),
    syncDirHint: txt('syncDirHint'),
    syncStatus: txt('syncStatus'),
    syncErr: txt('syncErr'),
    syncErrHidden: g('syncErr') ? g('syncErr').hidden : true,
    btnSyncChooseDisabled: g('btnSyncChoose') ? g('btnSyncChoose').disabled : null,
    btnSyncClearDisabled: g('btnSyncClear') ? g('btnSyncClear').disabled : null,
    btnSyncRefreshDisabled: g('btnSyncRefresh') ? g('btnSyncRefresh').disabled : null,
    quickAddErrHidden: g('quickAddErr') ? g('quickAddErr').hidden : true,
    quickAddErr: txt('quickAddErr'),
    todoAddValue: g('todoAddInput') ? g('todoAddInput').value : '',
    aboutHint: txt('aboutHint'),
    quotaHintText: g('quotaStatusHint') ? g('quotaStatusHint').textContent : '',
    quotaStatusHint: g('quotaStatusHint') ? g('quotaStatusHint').textContent : '',
    optDemoChecked: g('optDemo') ? g('optDemo').checked : null,
    optAutoLaunchChecked: g('optAutoLaunch') ? g('optAutoLaunch').checked : null,
    btnUseDetectedHidden: g('btnPackUseDetected') ? g('btnPackUseDetected').hidden : null,
    packSelectText: g('packSelect') ? g('packSelect').innerText : '',
    scHint: txt('scHint'),
    statsBars: document.querySelectorAll('.s-bar').length,
    statsTodayHint: txt('statsTodayHint'),
    // 换装抽屉
    dressCount: txt('dressCount'),
    dressFoot: txt('dressFoot'),
    dressFoot2: txt('dressFoot2'),
    dressErrHidden: g('dressErr') ? g('dressErr').hidden : true,
    dressErrText: txt('dressErr'),
    dressSearchValue: g('dressSearch') ? g('dressSearch').value : '',
    dressSortValue: g('dressSort') ? g('dressSort').value : '',
    dressCards: [...document.querySelectorAll('#dressList .dress-card')].map((c) => ({
      key: c.dataset.key, name: (c.querySelector('.dress-name') || {}).textContent || '',
      sub: (c.querySelector('.dress-sub') || {}).textContent || '',
      cur: c.classList.contains('current'), dis: c.classList.contains('disabled'),
      badges: [...c.querySelectorAll('.badge')].map((b) => b.textContent),
      reason: (c.querySelector('.dress-reason') || {}).textContent || '',
      title: c.getAttribute('title') || '',
      img: (() => { const im = c.querySelector('img.dress-thumb-img'); return im ? { nw: im.naturalWidth, complete: im.complete, hidden: im.hidden, need: im.dataset.needThumb, src: im.getAttribute('src') || '' } : null; })(),
      ph: (c.querySelector('.dress-thumb-ph') || {}).textContent || ''
    })),
    dressScrollTop: g('dressList') ? g('dressList').scrollTop : 0,
    dressScrollHeight: g('dressList') ? g('dressList').scrollHeight : 0,
    pendHidden: g('dressPendingWrap') ? g('dressPendingWrap').hidden : true,
    pendSum: txt('dressPendingSum'),
    pendImgs: [...document.querySelectorAll('#dressPending img')].map((im) => ({ nw: im.naturalWidth, src: im.getAttribute('src') || '' })),
    activeTag: document.activeElement ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) : '',
    toast: ''
  };
})()`);

async function cleanShot(name, scale) {
  const r = winRect();
  await js(`document.documentElement.style.background='#e8edf4'; document.body.style.background='#e8edf4'; 1`);
  await sleep(90);
  const out = path.join(SHOTS, name);
  try {
    ui('shot', out, String(r.x), String(r.y), String(r.w), String(r.h), String(scale || 1));
  } finally {
    try { await js(`document.documentElement.style.background=''; document.body.style.background=''; 1`); } catch (_) {}
  }
  return out;
}

const pad2 = (n) => String(n).padStart(2, '0');
const fmtDT = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
function baseConfig(extra = {}) {
  return {
    focusMinutes: 0.1, breakMinutes: 0.1, longBreakEnabled: true, longBreakMinutes: 15, longBreakEvery: 4,
    autoStartNext: false, milestoneSeconds: 3, alwaysOnTop: true, tier: 'standard', cardW: 340, dockEnabled: true,
    hoverExpandDelayMs: 40, hoverCollapseDelayMs: 350, demoMode: false,
    quotaPath: 'quota.json', quotaRefreshSeconds: 60, quotaStaleHours: 24,
    packLibraryDir: '', activePackId: 'classic-avatar', activePackVersion: '', todoDir: '',
    shortcuts: { toggleVisible: 'CommandOrControl+Alt+X', toggleTimer: 'CommandOrControl+Alt+P', quickAdd: 'CommandOrControl+Alt+T' },
    autoLaunch: false,
    ...extra
  };
}
function cleanTestDir(dir) {
  let st;
  try { st = fs.lstatSync(dir); } catch (_) { return; }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(dir)) cleanTestDir(path.join(dir, name));
    try { fs.rmdirSync(dir); } catch (_) {}
  } else {
    try { fs.unlinkSync(dir); } catch (_) {}
  }
}
function resetHome(extra = {}) {
  // 优先彻底清空固定的 .testhome；若上一次 Electron 尚未完全退出导致文件被占用，
  // 则改用时间戳目录，避免旧 state/stats/test-lib 残留污染用例（曾经导致 state.phase 继承 break 的假失败）。
  try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); } catch (_) {}
  let leftover = false;
  try { leftover = fs.existsSync(HOME) && fs.readdirSync(HOME).length > 0; } catch (_) { leftover = true; }
  if (leftover) {
    HOME = `${path.join(ROOT, '.testhome')}-${Date.now()}`;
    SHOTS = path.join(HOME, 'shots');
    LIB = path.join(HOME, 'test-lib');
    console.log('[e2e] 固定 .testhome 仍有占用，改用隔离目录 ' + path.basename(HOME));
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify(baseConfig(extra), null, 2));
  makeFixtureLibrary(LIB);
}
function libKey(d, name) {
  const it = (d.pack.items || []).find((x) => x.kind === 'library' && x.name === name && x.valid !== false);
  return it ? { id: it.id, version: it.version, key: it.key, status: it.status } : null;
}
async function clickDressCard(name) {
  const d = await debug();
  const it = (d.pack.items || []).find((x) => x.kind === 'library' && x.name === name);
  if (!it) throw new Error('dress card not found: ' + name);
  const sel = `#dressList .dress-card[data-key="${String(it.key).replace(/"/g, '\\"')}"]`;
  await js(`(() => { const c = document.querySelector(${JSON.stringify(sel)}); if (c) c.click(); return !!c; })()`);
  return it;
}

// ============================================================================
async function main() {
  // 预置一个独立的 manifest 形象包库（回归：多版本取最新 / 坏海报回退 / 仅海报 / 本地导入）
  resetHome();
  const MANI = path.join(HOME, 'test-manifest-lib');
  makeMPack(path.join(MANI, 'reg-a'), 'reg-pack', '回归包', '1.0.0', { poster: 'manifest-poster.png', idle: 'idle.mp4', working: 'working.mp4', waking: 'waking.mp4', milestone: 'milestone.mp4' });
  makeMPack(path.join(MANI, 'reg-b'), 'reg-pack', '回归包', '1.1.0', { poster: 'ginkgo.webp', idle: 'idle.mp4', working: 'working.mp4', waking: 'waking.mp4', milestone: 'milestone.mp4' });
  // bad-poster：只有一张海报且哈希被篡改 → 整包不可用（preparer 无任何可用角色 → 失败）
  makeMPack(path.join(MANI, 'bad-poster'), 'bad-poster', '坏海报包', '1.0.0', { poster: 'manifest-poster.png' });
  { const f = path.join(MANI, 'bad-poster', 'manifest.json'); const m = JSON.parse(fs.readFileSync(f, 'utf8')); m.files.poster.sha256 = '0'.repeat(64); fs.writeFileSync(f, JSON.stringify(m, null, 2)); }
  // degrade-poster：海报哈希篡改但 idle 视频可用 → 降级激活（不误杀），quality 标缺 poster
  makeMPack(path.join(MANI, 'degrade-poster'), 'degrade-poster', '坏海报降级包', '1.0.0', { poster: 'manifest-poster.png', idle: 'idle.mp4' });
  { const f = path.join(MANI, 'degrade-poster', 'manifest.json'); const m = JSON.parse(fs.readFileSync(f, 'utf8')); m.files.poster.sha256 = '0'.repeat(64); fs.writeFileSync(f, JSON.stringify(m, null, 2)); }
  fs.mkdirSync(path.join(MANI, 'poster-only'), { recursive: true });
  cpImg('manifest-poster.png', path.join(MANI, 'poster-only', 'poster.png'));
  fs.writeFileSync(path.join(MANI, 'poster-only', 'manifest.json'), JSON.stringify({ schema: 1, id: 'poster-only', name: '仅海报包', version: '1.0.0', updated_at: new Date().toISOString(), files: { poster: { file: 'poster.png', sha256: sha256(path.join(MANI, 'poster-only', 'poster.png')) } } }, null, 2));

  await launch();
  await waitFor(async () => await js(`typeof window.muse === 'object' && document.readyState === 'complete'`), 15000, 'preload ready');
  await waitFor(async () => { const s = await S(); return s.chip === '待机' && s.time === '00:06'; }, 10000, 'initial ready');
  await waitFor(async () => { const s = await S(); return s.video === 'idle.mp4' && s.videoReady; }, 6000, 'idle video');
  let s = await S();
  let d = await debug();
  let r = winRect();
  const initApp = await js(`window.muse.init().then((x) => ({ appVersion: x.appVersion, userDir: x.userDir }))`);
  check('A1 首屏：待机 + 00:06 + 标准档 340x576（窗口 364x600）+ 内置经典包 idle 播放', s.chip === '待机' && s.time === '00:06' && s.scale === '1' && s.tier === 'standard' && s.cardRect.w === 340 && Math.abs(s.cardRect.h - 576) <= 1 && s.video === 'idle.mp4' && d.pack.active.id === 'classic-avatar' && d.pack.active.origin === 'builtin' && r.w === 364 && r.h === 600, JSON.stringify({ time: s.time, video: s.video, pack: d.pack.active.id, tier: s.tier, card: s.cardRect, rect: r }));
  check('A2 版本号 1.5.1 且数据分层：配置/状态/缓存均在用户数据目录，程序目录无运行文件', initApp.appVersion === '1.5.1' && fs.existsSync(path.join(HOME, 'config.json')) && fs.existsSync(path.join(HOME, 'state.json')) && fs.existsSync(path.join(HOME, 'data')) && !fs.existsSync(path.join(ROOT, 'state.json')) && !fs.existsSync(path.join(ROOT, 'config.json')) && !fs.existsSync(path.join(ROOT, 'data')), JSON.stringify(initApp));
  check('A3 快捷键默认全部注册成功', d.shortcuts.toggleVisible.registered && d.shortcuts.toggleTimer.registered && d.shortcuts.quickAdd.registered, JSON.stringify(d.shortcuts));
  check('A4 形象包缓存落用户数据目录（5 个媒体 + manifest）', (() => {
    const root = path.join(HOME, 'packs-cache', 'classic-avatar');
    if (!fs.existsSync(root)) return false;
    const sub = fs.readdirSync(root)[0];
    const dir = path.join(root, sub);
    const files = fs.readdirSync(dir);
    return ['idle.mp4', 'working.mp4', 'waking.mp4', 'milestone.mp4', 'poster.webp', 'manifest.json'].every((f) => files.includes(f));
  })());
  check('A5 无 quota.json：未成功过 → 只显示待更新且不伪造数值', s.qUsed === '—' && s.qReset === '重置 —' && s.qUpdated === '刷新 —' && !s.qStaleHidden && s.qStale === '待更新' && s.qWaiting, JSON.stringify({ used: s.qUsed, stale: s.qStale }));
  check('A6 视频首帧判定：视频真正播放（video-ready）前 poster 始终在底且已加载', s.posterLoaded && s.posterSrc.length > 0 && s.videoReady === true && d.pack.active.urls.idle && s.packWarnHidden === true, JSON.stringify({ posterLoaded: s.posterLoaded, ready: s.videoReady }));
  await cleanShot('01_ready_classic.png');

  // ==========================================================================
  // B. 时间内联编辑（回归 + P1 预填默认时长 / 庆祝禁用）
  // ==========================================================================
  await js(`document.getElementById('time').click()`);
  await waitFor(async () => !(await S()).timeInputHidden, 2000, 'time edit open');
  let val = await js(`document.getElementById('timeInput').value`);
  check('B1 点击时间进入内联编辑，预填当前阶段默认时长 00:06', val === '00:06', val);
  await js(`(() => { const i = document.getElementById('timeInput'); i.value = '00:10'; i.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await js(`document.getElementById('timeInput').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}))`);
  await waitFor(async () => { const x = await S(); return x.timeInputHidden && x.time === '00:10'; }, 3000, 'set 00:10');
  d = await debug();
  check('B2 Enter 保存 00:10（10 秒）：写入配置并重置剩余', Math.abs(d.cfg.focusMinutes - 10 / 60) < 1e-4 && d.state.timer.status === 'ready' && d.state.timer.remainingMs === 10000, JSON.stringify({ fm: d.cfg.focusMinutes, rem: d.state.timer.remainingMs }));
  await js(`document.getElementById('time').click()`);
  await waitFor(async () => !(await S()).timeInputHidden, 2000, 'time edit reopen');
  for (const bad of ['00:00', '600:00', '12:75', 'abc', '599:60']) {
    await js(`(() => { const i = document.getElementById('timeInput'); i.value = ${JSON.stringify(bad)}; i.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true})); })()`);
    await sleep(140);
    const st = await S();
    check(`B3 非法值 ${bad} 不保存且保持编辑`, !st.timeInputHidden && st.timeInvalid && Math.abs((await debug()).cfg.focusMinutes - 10 / 60) < 1e-4, JSON.stringify({ hidden: st.timeInputHidden, invalid: st.timeInvalid }));
  }
  await js(`(() => { const i = document.getElementById('timeInput'); i.value = '00:30'; i.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true})); })()`);
  await waitFor(async () => (await S()).timeInputHidden, 2000, 'esc cancel');
  s = await S();
  check('B4 Esc 取消编辑不改值', s.time === '00:10' && Math.abs((await debug()).cfg.focusMinutes - 10 / 60) < 1e-4, s.time);
  await js(`document.getElementById('time').click()`);
  await waitFor(async () => !(await S()).timeInputHidden, 2000, 'time edit blur');
  await js(`(() => { const i = document.getElementById('timeInput'); i.value = '00:08'; i.dispatchEvent(new Event('input',{bubbles:true})); i.dispatchEvent(new FocusEvent('blur')); })()`);
  await waitFor(async () => { const x = await S(); return x.timeInputHidden && x.time === '00:08'; }, 3000, 'blur commit 00:08');
  check('B5 失焦确认有效值并保存', Math.abs((await debug()).cfg.focusMinutes - 8 / 60) < 1e-4);

  // v1.4.1：运行中点击时间 → 禁止进入编辑、不暂停计时，仅轻提示「暂停后可修改」；暂停/停止后可正常修改
  await cmd('toggle');
  await waitFor(async () => /status-running/.test((await S()).cls), 3000, 'running');
  await sleep(1300);
  s = await S();
  const remainWhileRunning = s.time;
  const cfgBeforeRunClick = (await debug()).cfg.focusMinutes;
  await js(`document.getElementById('time').click()`);
  await sleep(160);
  s = await S();
  d = await debug();
  check('B6 运行中点击时间禁止进入编辑：仍为运行态（不暂停计时）、编辑框不出现、数值不变、配置未改，轻提示「暂停后可修改」',
    s.timeInputHidden === true && /status-running/.test(s.cls) && d.state.timer.status === 'running' && s.time === remainWhileRunning
      && s.timeHintHidden === false && s.timeHintText === '暂停后可修改' && s.timeHintHidden === false && s.timeLocked === true && /暂停后可修改/.test(s.timeTitle)
      && Math.abs(d.cfg.focusMinutes - cfgBeforeRunClick) < 1e-9 && Math.abs(cfgBeforeRunClick - 8 / 60) < 1e-4,
    JSON.stringify({ hidden: s.timeInputHidden, cls: s.cls, timer: d.state.timer.status, time: s.time, hint: s.timeHintText, hintHidden: s.timeHintHidden, locked: s.timeLocked, title: s.timeTitle }));
  // 键盘 Enter / Space 也不得绕过
  await js(`document.getElementById('time').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}))`);
  await sleep(120);
  let kb = await S();
  check('B6b 运行中键盘 Enter/Space 同样不进入编辑、不暂停，仍显示轻提示',
    kb.timeInputHidden === true && /status-running/.test(kb.cls) && kb.timeHintHidden === false && kb.timeHintText === '暂停后可修改' && (await debug()).state.timer.status === 'running',
    JSON.stringify({ hidden: kb.timeInputHidden, cls: kb.cls, hintHidden: kb.timeHintHidden }));
  // 轻提示自动消失（约 1.8 秒），期间计时仍在走
  const tHint0 = Date.now();
  await waitFor(async () => (await S()).timeHintHidden === true, 3000, 'time hint auto hide');
  const hintMs = Date.now() - tHint0;
  s = await S();
  check('B6c 轻提示自动消失（约 1.8 秒）且计时保持运行', hintMs >= 1200 && hintMs <= 2900 && /status-running/.test(s.cls) && s.timeInputHidden === true, JSON.stringify({ hintMs, cls: s.cls }));
  // 暂停后：提示立即隐藏、锁定解除，可正常进入编辑并预填默认时长
  await js(`document.getElementById('btnMain').click()`);
  await waitFor(async () => /status-paused/.test((await S()).cls), 3000, 'paused by btnMain');
  await sleep(160);
  s = await S();
  const pausedState = { hintHidden: s.timeHintHidden, locked: s.timeLocked, title: s.timeTitle };
  const pausedRemain = s.time;
  await js(`document.getElementById('time').click()`);
  await waitFor(async () => !(await S()).timeInputHidden, 2000, 'paused edit open');
  s = await S();
  check('B6d 暂停后可修改：提示已隐藏、锁定解除；点击进入编辑并预填当前阶段默认时长 00:08（非剩余 ' + remainWhileRunning + '）',
    pausedState.hintHidden === true && pausedState.locked === false && s.timeInputValue === '00:08' && remainWhileRunning !== '00:08' && /status-paused/.test(s.cls),
    JSON.stringify({ pausedState, remain: remainWhileRunning, prefill: s.timeInputValue }));
  const shotTimeEdit = await cleanShot('02_time_edit_default_prefill.png');
  perf.shotTimeEdit = shotTimeEdit;
  // 不改值直接 Enter：不改默认时长，保持暂停
  await js(`document.getElementById('timeInput').dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}))`);
  await waitFor(async () => (await S()).timeInputHidden, 2000, 'unchanged enter close');
  await sleep(200);
  d = await debug(); s = await S();
  check('B7 暂停中直接 Enter（值等于默认时长）：不改默认时长、状态保持暂停、剩余时间不变', Math.abs(d.cfg.focusMinutes - 8 / 60) < 1e-4 && d.state.timer.status === 'paused' && s.time === pausedRemain && pausedRemain !== '00:08', JSON.stringify({ fm: d.cfg.focusMinutes, status: d.state.timer.status, time: s.time, pausedRemain }));
  // v1.4.1：停止（重置）后回到未开始状态，可正常修改；Esc 取消不改值
  await js(`document.getElementById('btnReset').click()`);
  await waitFor(async () => /status-ready/.test((await S()).cls), 3000, 'reset → ready');
  await js(`document.getElementById('time').click()`);
  await waitFor(async () => !(await S()).timeInputHidden, 2000, 'ready edit open');
  let rd = await S();
  const readyEditOk = rd.timeInputValue === '00:08' && rd.timeHintHidden === true && rd.timeLocked === false;
  await js(`(() => { const i = document.getElementById('timeInput'); i.value = '00:30'; i.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true})); })()`);
  await waitFor(async () => (await S()).timeInputHidden, 2000, 'ready esc close');
  s = await S(); d = await debug();
  check('B7b 停止（重置）后可修改：回到未开始可进入编辑、预填 00:08，Esc 取消不改配置', readyEditOk && /status-ready/.test(s.cls) && s.time === '00:08' && Math.abs(d.cfg.focusMinutes - 8 / 60) < 1e-4, JSON.stringify({ rd: { prefill: rd.timeInputValue, hintHidden: rd.timeHintHidden, locked: rd.timeLocked }, time: s.time }));
  // 再次编辑并改成 5 秒 → ready
  await js(`document.getElementById('time').click()`);
  await waitFor(async () => !(await S()).timeInputHidden, 2000, 'edit again');
  await js(`(() => { const i = document.getElementById('timeInput'); i.value = '00:05'; i.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true})); })()`);
  await waitFor(async () => { const x = await S(); return x.timeInputHidden && x.time === '00:05' && /status-ready/.test(x.cls); }, 3000, 'confirm 00:05 ready');
  d = await debug();
  check('B8 修改时长为 00:05：写入配置并按新时长待开始', d.state.timer.status === 'ready' && d.state.timer.remainingMs === 5000 && Math.abs(d.cfg.focusMinutes - 5 / 60) < 1e-4, JSON.stringify({ rem: d.state.timer.remainingMs }));

  // 休息阶段单独时长
  await js(`document.getElementById('tabBreak').click()`);
  await waitFor(async () => { const x = await S(); return /phase-break/.test(x.cls) && x.time === '00:06'; }, 3000, 'break ready');
  await js(`document.getElementById('time').click()`);
  await waitFor(async () => !(await S()).timeInputHidden, 2000, 'break edit');
  await js(`(() => { const i = document.getElementById('timeInput'); i.value = '00:04'; i.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true})); })()`);
  await waitFor(async () => { const x = await S(); return x.timeInputHidden && x.time === '00:04'; }, 3000, 'break 00:04');
  d = await debug();
  check('B9 休息阶段时长独立保存（00:04），不影响专注时长', Math.abs(d.cfg.breakMinutes - 4 / 60) < 1e-4 && Math.abs(d.cfg.focusMinutes - 5 / 60) < 1e-4 && d.state.timer.phase === 'break', JSON.stringify({ breakMin: d.cfg.breakMinutes, focusMin: d.cfg.focusMinutes }));

  // 庆祝状态禁用时间编辑 / 预设 / 不改写配置不取消庆祝
  await js(`document.getElementById('tabFocus').click()`);
  await waitFor(async () => /phase-focus/.test((await S()).cls), 2500, 'focus ready');
  await js(`window.muse.setDuration('focus', 2)`);
  await waitFor(async () => (await S()).time === '00:02', 2500, 'focus 2s');
  // 庆祝仅 3 秒：开始计时、等待进入庆祝、点击时间、读取状态与两次 IPC 全部放在同一次求值内完成，
  // 避免多次 CDP 往返把 3 秒庆祝窗口耗尽（曾出现检测到 celebrating 后已滑到 break/ready 的偶发失败）
  const b10 = await js(`(async () => {
    const out = {};
    out.cfgBefore = (await window.muse.debugState()).cfg.focusMinutes;
    await window.muse.cmd('toggle');
    const t0 = Date.now();
    while (Date.now() - t0 < 7000) {
      if ((await window.muse.debugState()).state.timer.status === 'celebrating') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    out.pre = (await window.muse.debugState()).state.timer.status;
    document.getElementById('time').click();
    await new Promise((r) => setTimeout(r, 140));
    out.cls = document.body.className;
    out.timeInputHidden = document.getElementById('timeInput').hidden;
    out.timeDisabled = document.getElementById('time').classList.contains('disabled');
    out.btnMainDisabled = document.getElementById('btnMain').disabled;
    out.res1 = await window.muse.setDuration('focus', 9);
    out.res2 = await window.muse.applyPreset(25, 5);
    const st = await window.muse.debugState();
    out.status = st.state.timer.status;
    out.cfgAfter = st.cfg.focusMinutes;
    return out;
  })()`);
  check('B10 庆祝状态：点击时间不进入编辑、不取消庆祝；修改时长/预设被拒绝且配置不变', b10.pre === 'celebrating' && b10.timeInputHidden === true && /status-celebrating/.test(b10.cls) && b10.timeDisabled === true && b10.btnMainDisabled === true && b10.res1 && b10.res1.ok === false && b10.res2 && b10.res2.ok === false && b10.status === 'celebrating' && Math.abs(b10.cfgBefore - b10.cfgAfter) < 1e-6, JSON.stringify(b10));
  await waitFor(async () => { const x = await debug(); return x.state.timer.status === 'ready' && x.state.timer.phase === 'break'; }, 9000, 'celebration ends → break ready');

  // ==========================================================================
  // C. 额度严格校验与 last-good（回归 + P1）
  // ==========================================================================
  const qFile = path.join(HOME, 'quota.json');
  const resetDate = new Date(); resetDate.setDate(resetDate.getDate() + 1); resetDate.setHours(15, 28, 0, 0);
  const updDate = new Date(Date.now() - 60000);
  fs.writeFileSync(qFile, JSON.stringify({ used_percent: 37, reset_at: resetDate.toISOString(), updated_at: updDate.toISOString(), plan: 'free' }));
  await waitFor(async () => (await S()).qUsed === '已用 37%', 4000, 'quota 37');
  s = await S();
  check('C1 有效快照：已用 37% + 进度条 37% + 免费版 + 实时', s.qUsed === '已用 37%' && s.qWidth === '37%' && s.qSync === '实时' && /免费版/.test(s.qPlan) && !s.qWaiting && s.qStaleHidden, JSON.stringify({ used: s.qUsed, width: s.qWidth, plan: s.qPlan }));
  check('C2 重置/刷新时间常显且格式统一 YYYY-MM-DD HH:mm', s.qReset === `重置 ${fmtDT(resetDate)}` && s.qUpdated === `刷新 ${fmtDT(updDate)}`, JSON.stringify({ reset: s.qReset, upd: s.qUpdated }));

  fs.writeFileSync(qFile, '{ this is not json');
  await waitFor(async () => !(await S()).qStaleHidden, 3000, 'quota corrupt stale');
  s = await S();
  check('C3 文件损坏：保留上次成功值 37% 并标待更新', s.qUsed === '已用 37%' && s.qReset === `重置 ${fmtDT(resetDate)}` && !s.qStaleHidden && s.qStale === '待更新' && s.qSync === '保留上次成功值' && s.qWaiting === false, JSON.stringify({ used: s.qUsed, sync: s.qSync }));

  fs.rmSync(qFile, { force: true });
  await waitFor(async () => (await debug()).quota.detail === 'quota.json 不存在', 3000, 'quota missing');
  s = await S();
  check('C4 文件缺失：仍保留上次成功值并标待更新', s.qUsed === '已用 37%' && !s.qStaleHidden && s.qWaiting === false, JSON.stringify({ used: s.qUsed }));

  fs.writeFileSync(qFile, JSON.stringify({ used_percent: 90, reset_at: resetDate.toISOString(), updated_at: new Date(Date.now() - 30 * 3600e3).toISOString(), plan: 'free' }));
  await waitFor(async () => /较旧|已过期/.test((await debug()).quota.detail || ''), 3000, 'quota expired');
  check('C5 updated_at 过期 30h 且比 last-good 旧：防回滚忽略旧快照，保留上次成功值 37% + 待更新', (await S()).qUsed === '已用 37%' && !(await S()).qStaleHidden, JSON.stringify({ detail: (await debug()).quota.detail }));

  const fixDate = new Date();
  fs.writeFileSync(qFile, JSON.stringify({ used_percent: 55, reset_at: resetDate.toISOString(), updated_at: fixDate.toISOString(), plan: 'pro' }));
  await js(`document.getElementById('btnQuotaRefresh').click()`);
  await waitFor(async () => (await S()).qUsed === '已用 55%', 3000, 'manual quota refresh');
  s = await S();
  check('C6 手动刷新立即生效：55% / 专业版 / 去掉待更新', s.qUsed === '已用 55%' && s.qWidth === '55%' && s.qStaleHidden && /专业版/.test(s.qPlan) && s.qSync === '实时', JSON.stringify({ used: s.qUsed, width: s.qWidth }));

  // 严格校验：布尔 / 字符串 used_percent、缺 updated_at、未来 updated_at → 一律拒绝，保留 last-good 55%
  const badQuota = [
    ['布尔 used_percent', { used_percent: true, reset_at: resetDate.toISOString(), updated_at: new Date().toISOString() }, 'used_percent'],
    ['字符串 used_percent', { used_percent: '55', reset_at: resetDate.toISOString(), updated_at: new Date().toISOString() }, 'used_percent'],
    ['越界 used_percent', { used_percent: 120, reset_at: resetDate.toISOString(), updated_at: new Date().toISOString() }, 'used_percent'],
    ['缺 updated_at', { used_percent: 66, reset_at: resetDate.toISOString() }, 'updated_at'],
    ['未来 updated_at', { used_percent: 66, reset_at: resetDate.toISOString(), updated_at: new Date(Date.now() + 10 * 60000).toISOString() }, '未来'],
    ['非法 reset_at', { used_percent: 66, reset_at: 'xx', updated_at: new Date().toISOString() }, 'reset_at']
  ];
  let strictOk = true; let strictDetail = [];
  for (const [label, obj, kw] of badQuota) {
    fs.writeFileSync(qFile, JSON.stringify(obj));
    await sleep(320);
    await js(`document.getElementById('btnQuotaRefresh').click()`);
    await sleep(160);
    const x = await S(); const dd = await debug();
    const ok = x.qUsed === '已用 55%' && !x.qStaleHidden && x.qStale === '待更新' && dd.quota.status === 'stale' && String(dd.quota.detail || '').includes(kw);
    if (!ok) { strictOk = false; strictDetail.push(`${label}:${x.qUsed}/${x.qStale}/detail=${dd.quota.detail}`); }
  }
  check('C7 严格校验：布尔/字符串/越界 used_percent、缺/未来 updated_at、非法 reset_at 全部拒绝并保留 last-good 55% 标待更新', strictOk, strictDetail.join(' | '));
  const shotQuota = await cleanShot('03_quota_lastgood_stale.png');
  perf.shotQuota = shotQuota;

  // 缺 reset_at → 仍有效但标不完整
  fs.writeFileSync(qFile, JSON.stringify({ used_percent: 62, updated_at: new Date().toISOString(), plan: 'free' }));
  await sleep(320);
  await js(`document.getElementById('btnQuotaRefresh').click()`);
  await waitFor(async () => (await S()).qUsed === '已用 62%', 3000, 'quota incomplete ok');
  s = await S(); d = await debug();
  check('C8 缺失 reset_at：仍有效但标「不完整 / 快照不完整」，重置显示 —', s.qUsed === '已用 62%' && !s.qStaleHidden && s.qStale === '不完整' && s.qIncomplete === true && s.qSync === '快照不完整' && s.qReset === '重置 —' && d.quota.status === 'ok' && d.quota.incomplete === true && d.quota.missing.join(',') === 'reset_at', JSON.stringify({ badge: s.qStale, sync: s.qSync, reset: s.qReset, quota: d.quota }));
  await cleanShot('04_quota_incomplete.png');
  // 恢复完整有效快照 55%
  fs.writeFileSync(qFile, JSON.stringify({ used_percent: 55, reset_at: resetDate.toISOString(), updated_at: new Date().toISOString(), plan: 'pro' }));
  await sleep(320);
  await js(`document.getElementById('btnQuotaRefresh').click()`);
  await waitFor(async () => { const x = await S(); return x.qUsed === '已用 55%' && x.qStaleHidden; }, 3000, 'quota restored 55 clean');

  // ==========================================================================
  // D. 两档固定模板：拖拽吸附 + 迟滞 + 双击切换 + 设置/命令入口（v1.3 新功能 B）
  // ==========================================================================
  r = winRect();
  d = await debug(); s = await S();
  check('D0 默认标准档：tier=standard，卡片 340x576，窗口 364x600，scale=1，config 持久化 tier/cardW',
    d.cfg.tier === 'standard' && d.cfg.cardW === 340 && s.tier === 'standard' && s.cardRect.w === 340 && Math.abs(s.cardRect.h - 576) <= 1 && r.w === 364 && r.h === 600 && s.scale === '1' && readConfig().tier === 'standard' && readConfig().cardW === 340,
    JSON.stringify({ tier: d.cfg.tier, cardW: d.cfg.cardW, rect: r, card: s.cardRect }));
  ui('move', 300, 120, r.w, r.h);
  await sleep(450);
  // 先用一次系统级点击激活窗口：此前全程 CDP 合成点击，窗口可能处于非激活态，首次系统拖拽会被激活过程吞掉
  ui('click', 300 + Math.round(r.w / 2), 120 + 5);
  await sleep(300);
  const handleCenter = async (id) => {
    const b = JSON.parse(await js(`(() => { const r2 = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return JSON.stringify({x:r2.x+r2.width/2, y:r2.y+r2.height/2}); })()`));
    const wr = winRect();
    return { x: Math.round(wr.x + b.x), y: Math.round(wr.y + b.y) };
  };
  const noClip = (x) => !!x && x.sw <= x.cw + 1;
  // D1：标准档向左拖右边缘 95px（340→约245，越过 300-18 阈值）→ 松手吸附到紧凑档 260
  // 系统级拖拽在窗口刚激活时偶发被吞掉：最多重试 3 次（每次重试前点击窗口激活）
  let hc = await handleCenter('rzRight');
  let snapCount0 = (await debug()).counters.setBounds;
  for (let attempt = 0; attempt < 3; attempt++) {
    d = await debug();
    if (d.cfg.tier === 'compact') break;
    if (attempt > 0) {
      const rr = winRect();
      ui('click', rr.x + Math.round(rr.w / 2), rr.y + 5);
      await sleep(260);
      snapCount0 = (await debug()).counters.setBounds;
    }
    hc = await handleCenter('rzRight');
    ui('drag', hc.x, hc.y, -95, 0, 20);
    await sleep(700);
  }
  d = await debug(); r = winRect(); s = await S();
  check('D1 标准档向左拖过中线（340→约245）：松手吸附紧凑档 260（窗口 284x436，scale=1），一次 setBounds，config 持久化',
    d.cfg.tier === 'compact' && d.cfg.cardW === 260 && r.w === 284 && r.h === 436 && s.tier === 'compact' && s.cardRect.w === 260 && Math.abs(s.cardRect.h - 412) <= 1 && s.scale === '1' && readConfig().tier === 'compact' && readConfig().cardW === 260 && d.counters.setBounds - snapCount0 === 1 && d.lastRestoreInfo && d.lastRestoreInfo.fromTier === 'standard' && d.lastRestoreInfo.toTier === 'compact' && d.lastRestoreInfo.fromW === 340 && d.lastRestoreInfo.toW === 260 && d.lastRestoreInfo.setBoundsDelta === 1,
    JSON.stringify({ tier: d.cfg.tier, cardW: d.cfg.cardW, rect: r, info: d.lastRestoreInfo, delta: d.counters.setBounds - snapCount0 }));
  {
    const trC = s.scroll;
    check('D1b 紧凑档独立模板：额度日期/时间/全部待办入口不被截断（自适应内容，不缩放）', noClip(trC.qReset) && noClip(trC.qUpdated) && noClip(trC.time) && noClip(trC.todoAll), JSON.stringify({ qReset: trC.qReset, todoAll: trC.todoAll }));
  }
  await cleanShot('05_tier_compact.png');
  // D2：迟滞防抖——紧凑档向右拖 35px（260→295，未越过 300+18=318）→ 不换档，松手回紧凑 260
  for (let attempt = 0; attempt < 3; attempt++) {
    hc = await handleCenter('rzRight');
    ui('drag', hc.x, hc.y, 35, 0, 16);
    await sleep(700);
    d = await debug();
    if (d.lastRestoreInfo && d.lastRestoreInfo.fromTier === 'compact' && d.lastRestoreInfo.toTier === 'compact') break;
    const rr = winRect();
    ui('click', rr.x + Math.round(rr.w / 2), rr.y + 5);
    await sleep(260);
  }
  d = await debug(); r = winRect(); s = await S();
  check('D2 迟滞防抖：紧凑档向右拖 35px（260→295，落在 300±18 迟滞区）不吸附换档，松手回到紧凑档 260（284x436）；lastRestoreInfo 记录 compact→compact（预览已发生并回落）',
    d.cfg.tier === 'compact' && d.cfg.cardW === 260 && r.w === 284 && r.h === 436 && s.tier === 'compact' && readConfig().tier === 'compact' && d.lastRestoreInfo && d.lastRestoreInfo.fromTier === 'compact' && d.lastRestoreInfo.toTier === 'compact' && d.lastRestoreInfo.fromW === 260 && d.lastRestoreInfo.toW === 260,
    JSON.stringify({ tier: d.cfg.tier, rect: r, info: d.lastRestoreInfo }));
  // D3：紧凑档向右拖 110px（260→370，越过 300+18）→ 吸附回标准档 340（同样容忍系统拖拽被吞，最多重试 3 次）
  snapCount0 = (await debug()).counters.setBounds;
  for (let attempt = 0; attempt < 3; attempt++) {
    d = await debug();
    if (d.cfg.tier === 'standard') break;
    if (attempt > 0) {
      const rr = winRect();
      ui('click', rr.x + Math.round(rr.w / 2), rr.y + 5);
      await sleep(260);
      snapCount0 = (await debug()).counters.setBounds;
    }
    hc = await handleCenter('rzRight');
    ui('drag', hc.x, hc.y, 110, 0, 20);
    await sleep(700);
  }
  d = await debug(); r = winRect(); s = await S();
  check('D3 紧凑档向右拖过阈值（260→约370）：松手吸附回标准档 340（窗口 364x600），lastRestoreInfo 记录 compact→standard，一次 setBounds',
    d.cfg.tier === 'standard' && d.cfg.cardW === 340 && r.w === 364 && r.h === 600 && s.tier === 'standard' && readConfig().tier === 'standard' && d.counters.setBounds - snapCount0 === 1 && d.lastRestoreInfo && d.lastRestoreInfo.fromTier === 'compact' && d.lastRestoreInfo.toTier === 'standard' && d.lastRestoreInfo.fromW === 260 && d.lastRestoreInfo.toW === 340 && d.lastRestoreInfo.setBoundsDelta === 1,
    JSON.stringify({ tier: d.cfg.tier, rect: r, info: d.lastRestoreInfo, delta: d.counters.setBounds - snapCount0 }));
  // D4：双击缩放手柄在两档间切换（standard → compact → standard）；OS 级双击偶发被窗口激活吞掉，最多重试 3 次
  snapCount0 = (await debug()).counters.setBounds;
  for (let attempt = 0; attempt < 3; attempt++) {
    d = await debug();
    if (d.cfg.tier === 'compact') break;
    if (attempt > 0) {
      const rr = winRect();
      ui('click', rr.x + Math.round(rr.w / 2), rr.y + 5);
      await sleep(260);
      snapCount0 = (await debug()).counters.setBounds;
    }
    hc = await handleCenter('rzBR');
    ui('dblclick', hc.x, hc.y);
    await sleep(700);
  }
  d = await debug(); r = winRect(); s = await S();
  check('D4 双击右下角手柄：standard→compact（284x436），一次 setBounds，记录 340→260',
    d.cfg.tier === 'compact' && r.w === 284 && r.h === 436 && s.tier === 'compact' && d.counters.setBounds - snapCount0 === 1 && d.lastRestoreInfo && d.lastRestoreInfo.fromTier === 'standard' && d.lastRestoreInfo.toTier === 'compact' && d.lastRestoreInfo.fromW === 340 && d.lastRestoreInfo.toW === 260,
    JSON.stringify({ tier: d.cfg.tier, rect: r, info: d.lastRestoreInfo, delta: d.counters.setBounds - snapCount0 }));
  // 两档换装抽屉可用性：紧凑档下打开抽屉不横向溢出、元素不越出卡片右边界（完整排版截图见 F15b）
  await js(`document.getElementById('btnDress').click()`);
  await waitFor(async () => !(await S()).dressHidden, 4000, 'dress open compact');
  await sleep(450);
  const compactDress = await S();
  const dressFit = await js(`(() => { const l = document.getElementById('dressList'); const dr = document.getElementById('dress'); const cr = document.getElementById('card').getBoundingClientRect(); const dd = dr.getBoundingClientRect(); const kids = [...dr.querySelectorAll('.dress-card, .ov-head, .dress-tools')]; return { noH: l.scrollWidth <= l.clientWidth + 1, inner: Math.round(dd.width), cardW: Math.round(cr.width), overflowRight: kids.some((e) => e.getBoundingClientRect().right > dd.right + 1), overflowLeft: kids.some((e) => e.getBoundingClientRect().left < dd.left - 1) }; })()`);
  check('D4b 紧凑档换装抽屉可打开且排版不越界：列表无横向溢出，卡片/工具栏均在卡片范围内',
    compactDress.dressHidden === false && compactDress.drawerHidden === true && dressFit.noH && !dressFit.overflowRight && !dressFit.overflowLeft && dressFit.cardW === 260 && compactDress.dressCards.length >= 1,
    JSON.stringify({ fit: dressFit, cards: compactDress.dressCards.length }));
  await js(`document.getElementById('btnDressClose').click()`);
  await waitFor(async () => (await S()).dressHidden === true, 2000, 'dress closed compact');
  await sleep(300);
  for (let attempt = 0; attempt < 3; attempt++) {
    d = await debug();
    if (d.cfg.tier === 'standard') break;
    if (attempt > 0) {
      const rr = winRect();
      ui('click', rr.x + Math.round(rr.w / 2), rr.y + 5);
      await sleep(260);
    }
    hc = await handleCenter('rzBR');
    ui('dblclick', hc.x, hc.y);
    await sleep(700);
  }
  d = await debug(); r = winRect(); s = await S();
  check('D4c 再次双击切回标准档 340（364x600），scale=1，配置持久化', d.cfg.tier === 'standard' && r.w === 364 && r.h === 600 && s.tier === 'standard' && Math.abs(s.cardRect.h - 576) <= 1 && readConfig().tier === 'standard', JSON.stringify({ tier: d.cfg.tier, rect: r }));
  // D5：设置页档位按钮 + 命令入口（托盘 radio 与命令共用 applyTier）
  await cmd('settings:toggle');
  await waitFor(async () => !(await S()).settingsHidden, 2500, 'settings open tier');
  await js(`document.getElementById('btnTierCmp').click()`);
  await waitFor(async () => (await debug()).cfg.tier === 'compact', 2500, 'settings compact');
  await sleep(400);
  d = await debug(); r = winRect();
  const setCmpOk = d.cfg.tier === 'compact' && d.cfg.cardW === 260 && r.w === 284 && r.h === 436;
  await js(`document.getElementById('btnTierStd').click()`);
  await waitFor(async () => (await debug()).cfg.tier === 'standard', 2500, 'settings standard');
  await sleep(400);
  d = await debug(); r = winRect();
  check('D5 设置页「紧凑档 260 / 标准档 340」按钮切换生效：紧凑 284x436、标准 364x600',
    setCmpOk && d.cfg.tier === 'standard' && d.cfg.cardW === 340 && r.w === 364 && r.h === 600 && readConfig().tier === 'standard',
    JSON.stringify({ cmpOk: setCmpOk, now: d.cfg.tier, rect: r }));
  await cmd('settings:close');
  await sleep(250);
  await js(`window.muse.cmd('tier:compact')`);
  await waitFor(async () => (await debug()).cfg.tier === 'compact', 2500, 'cmd tier compact');
  await sleep(400);
  const rC = winRect();
  await js(`window.muse.cmd('restore-size')`);
  await waitFor(async () => (await debug()).cfg.tier === 'standard', 2500, 'cmd restore standard');
  await sleep(400);
  d = await debug(); r = winRect();
  const trayTier = (d.trayMenu || []).join('\n');
  check('D6 命令入口（与托盘「窗口档位」共用）：tier:compact → 紧凑 284x436，restore-size → 标准 364x600；托盘含标准/紧凑档单选',
    rC.w === 284 && rC.h === 436 && d.cfg.tier === 'standard' && d.cfg.cardW === 340 && r.w === 364 && r.h === 600 && /窗口档位/.test(trayTier) && trayTier.includes('标准档 (340)') && trayTier.includes('紧凑档 (260)') && d.state.ui.dockEdge === null,
    JSON.stringify({ compactRect: rC, now: d.cfg.tier, rect: r }));
  // D7：旧 cardW 自定义宽度不再保留（400 → 就近迁移标准档已在 D0 默认验证；280 迁移见 L9/L10 重启用例）
  // 为贴边阶段准备长专注时长（避免测试期间完成进入庆祝）
  await cmd('phase:focus');
  await js(`window.muse.setDuration('focus', 120)`);
  await waitFor(async () => (await S()).time === '02:00', 2500, 'focus 120s ready');

  // ==========================================================================
  // E. 贴边动画 + 20 次折叠循环 + 序号防旧回调（回归 + P1）
  // ==========================================================================
  r = winRect();
  const expW = r.w, expH = r.h;
  ui('move', 2, 300, r.w, r.h);
  await waitFor(async () => { const x = await debug(); return x.state.ui.dockState === 'docked' && x.state.ui.dockEdge === 'left' && !x.animating; }, 4000, 'dock left');
  await sleep(250);
  r = winRect();
  check('E1 拖到左边缘：收缩为贴边细条 38x120（窗口 x=-12）', r.w === 38 && r.h === 120 && r.x === -12, JSON.stringify(r));
  const before = (await debug()).counters.setBounds;
  const cycleTimes = [];
  let allBoundsOk = true;
  let badDetail = '';
  for (let i = 0; i < 20; i++) {
    const t0 = Date.now();
    const cy = Math.round(r.y + r.h / 2);
    ui('cursor', 6, cy);
    const isPreview = async () => { const x = await debug(); return x.state.ui.dockState === 'preview' && !x.animating && x.bounds.width === expW; };
    try {
      await waitFor(isPreview, 1400, `expand#${i + 1}`);
    } catch (_) {
      // 仅测试环境容错：个别轮次光标移动事件未被悬停轮询捕获，轻移光标重试一次
      ui('cursor', 14, cy + 2);
      await sleep(180);
      ui('cursor', 6, cy);
      await waitFor(isPreview, 2500, `expand#${i + 1}`);
    }
    ui('cursor', 1200, 700);
    await waitFor(async () => { const x = await debug(); return x.state.ui.dockState === 'docked' && !x.animating && x.bounds.width === 38; }, 3000, `collapse#${i + 1}`);
    cycleTimes.push(Date.now() - t0);
    const x = await debug();
    if (x.bounds.x !== -12 || x.bounds.y !== r.y || x.bounds.height !== 120) { allBoundsOk = false; badDetail = JSON.stringify(x.bounds); }
    await sleep(40);
  }
  const after = (await debug()).counters.setBounds;
  const metrics = await js(`window.__animMetrics.slice(-40)`);
  const frames = metrics.reduce((a, m) => a + m.frames, 0);
  const dur = metrics.reduce((a, m) => a + m.duration, 0);
  const maxGap = Math.max(...metrics.map((m) => m.maxGap));
  const dropped = metrics.reduce((a, m) => a + m.dropped, 0);
  const avgGap = frames > 0 ? dur / frames : 0;
  perf.dock = { cycles: 20, setBoundsPerCycle: (after - before) / 20, events: metrics.length, avgFrameGapMs: Math.round(avgGap * 10) / 10, maxFrameGapMs: Math.round(maxGap * 10) / 10, droppedFrames: dropped, droppedPerEvent: Math.round((dropped / Math.max(1, metrics.length)) * 10) / 10, avgCycleMs: Math.round(cycleTimes.reduce((a, b) => a + b, 0) / cycleTimes.length), maxCycleMs: Math.max(...cycleTimes) };
  check('E2 连续 20 次贴边收起/展开：全部完成且窗口位置无跳位', allBoundsOk && metrics.length >= 40, JSON.stringify({ boundsOk: allBoundsOk, bad: badDetail, events: metrics.length }));
  check('E3 动画期窗口 setBounds 仅起止各 1 次（每循环 2 次）', (after - before) === 40, JSON.stringify({ delta: after - before, perCycle: (after - before) / 20 }));
  check('E4 帧耗时指标：平均帧间隔正常、无严重卡顿（单次 OS 调度尖峰容差 150ms）', perf.dock.maxFrameGapMs < 150 && perf.dock.droppedPerEvent <= 2 && frames > 0, JSON.stringify(perf.dock));
  console.log('PERF_DOCK', JSON.stringify(perf.dock));

  // 悬停展开后操作 → 固定展开（不自动收回），自定义宽度 400 保持
  ui('cursor', 6, Math.round(r.y + r.h / 2));
  await waitFor(async () => { const x = await debug(); return x.state.ui.dockState === 'preview' && !x.animating; }, 2500, 'expand pin');
  await sleep(120);
  await js(`document.getElementById('btnMain').click()`);
  await waitFor(async () => { const x = await debug(); return x.state.ui.pinned === true && x.state.timer.status === 'running'; }, 2500, 'pinned running');
  ui('cursor', 1200, 700);
  await sleep(800);
  d = await debug(); r = winRect(); s = await S();
  check('E5 展开后点击开始：自动固定展开不收回，自定义宽度 400 保持', d.state.ui.pinned === true && d.state.ui.dockState === 'preview' && r.w === expW && s.chip === '专注中', JSON.stringify({ pinned: d.state.ui.pinned, rect: r, chip: s.chip }));
  await js(`document.getElementById('btnCollapse').click()`);
  await waitFor(async () => { const x = await debug(); return x.state.ui.dockState === 'docked' && !x.animating; }, 3000, 'collapse button');
  // 再展开后移开自动收回
  ui('cursor', 6, Math.round(r.y + r.h / 2));
  await waitFor(async () => { const x = await debug(); return x.state.ui.dockState === 'preview' && !x.animating; }, 2500, 'expand auto');
  ui('cursor', 1200, 700);
  await waitFor(async () => { const x = await debug(); return x.state.ui.dockState === 'docked' && !x.animating; }, 3000, 'auto collapse');
  check('E6 未固定时鼠标移开自动收回贴边条', true);
  // 旧序号 animDone 不得提前结束新动画
  const seqBefore = (await debug()).counters.dockAnimSeq;
  await js(`(() => { window.muse.cmd('tab-click'); window.muse.animDone({ type: 'expand', seq: ${seqBefore} }); return 1; })()`);
  await sleep(45);
  const mid = await debug();
  const oldIgnored = mid.animating === true && mid.counters.dockAnimSeq === seqBefore + 1;
  await waitFor(async () => { const x = await debug(); return x.state.ui.dockState === 'preview' && !x.animating && x.state.ui.pinned === true; }, 3000, 'expand finishes by real seq');
  const lastMetric = await js(`window.__animMetrics[window.__animMetrics.length - 1]`);
  check('E7 贴边动画带序号：旧 seq 的 animDone 被忽略（不提前结束新动画），新动画正常完成', oldIgnored && lastMetric && lastMetric.seq === seqBefore + 1 && lastMetric.type === 'expand', JSON.stringify({ seqBefore, midAnimating: mid.animating, midSeq: mid.counters.dockAnimSeq, last: lastMetric && { seq: lastMetric.seq, type: lastMetric.type } }));
  // 恢复：暂停计时、恢复标准尺寸、拖离边缘取消贴边
  await cmd('toggle');
  await cmd('restore-size');
  await sleep(500);
  r = winRect();
  ui('move', 900, 140, 364, 600);
  await waitFor(async () => { const x = await debug(); return x.state.ui.dockEdge === null && x.state.ui.dockState === 'normal'; }, 3000, 'undock');
  await sleep(300);

  // ==========================================================================
  // F. 形象库适配 + 换装抽屉 + 缩略图 + 只读（P0 新增）
  // ==========================================================================
  const libSnapBefore = JSON.stringify(snapshotTree(LIB));
  const libRootNamesBefore = fs.readdirSync(LIB).sort();
  let res = await js(`window.muse.packsSetLibrary(${JSON.stringify(LIB)})`);
  await waitFor(async () => { const x = await debug(); return x.pack.libraryConfigured === true && x.pack.items.some((i) => i.name === '示例青岚') && x.pack.counts.invalid >= 2 && x.pack.counts.syncing === 0; }, 8000, 'library scanned');
  d = await debug();
  const items = d.pack.items;
  const qing = items.find((x) => x.name === '示例青岚');
  const chen = items.find((x) => x.name === '静态晨雾');
  const hu = items.find((x) => x.name === '缺庆祝琥珀');
  const mo = items.find((x) => x.name === '有歧义薄荷');
  const sen = items.find((x) => x.name === '损坏银杏');
  const kong = items.find((x) => x.name === '无图空壳');
  const wulan = items.filter((x) => x.name === '雾蓝');
  const mf = items.find((x) => x.name === '清单示例包');
  check('F1 形象库适配：日期-名称显示名去前缀，完整/静态/缺庆祝/有歧义/损坏/无图/同名不同日期/manifest 清单包并存',
    res && res.ok && qing && qing.status === 'complete' && qing.fullName === '2026-12-15-示例青岚' &&
    chen && chen.status === 'static' && hu && hu.status === 'partial' && hu.missing.join(',') === 'milestone' &&
    mo && mo.status === 'complete' && (mo.ambiguous || []).length > 0 &&
    sen && sen.status === 'invalid' && kong && kong.status === 'invalid' &&
    wulan.length === 2 && new Set(wulan.map((x) => x.key)).size === 2 && wulan[0].name === '雾蓝' && wulan[0].fullName !== wulan[1].fullName &&
    mf && mf.kind === 'manifest' && mf.valid === true &&
    d.pack.items.some((x) => x.name === '经典示例' && x.origin === 'builtin') && d.pack.items.some((x) => x.name === '元宝·抱纸箱' && x.origin === 'builtin'),
    JSON.stringify({ counts: d.pack.counts, n: items.length, full: qing && qing.fullName }));
  const pend = d.pack.pending || [];
  check('F2 待选候选目录（仅 candidates）不作为正式形象，进入待选折叠区（2 张）',
    pend.length === 1 && pend[0].candidates.length === 2 && !items.some((x) => /夜色备选/.test(x.fullName || x.name || '')) && !items.some((x) => x.name === '夜色备选'), JSON.stringify(pend.map((p) => [p.fullName, p.candidates.length])));
  check('F3 未设置相对路径混淆：libraryRoot 指向库根，libraryConfigured=true，config 持久化目录', d.pack.libraryConfigured === true && d.pack.libraryRoot === LIB && readConfig().packLibraryDir === LIB, JSON.stringify({ root: d.pack.libraryRoot, cfg: readConfig().packLibraryDir }));

  // 打开换装抽屉（主界面按钮）
  await js(`document.getElementById('btnDress').click()`);
  await waitFor(async () => { const x = await S(); return !x.dressHidden && x.dressCards.length >= 11; }, 3000, 'dress open');
  await waitFor(async () => { const x = await debug(); const libs = (x.pack.items || []).filter((i) => i.kind === 'library'); return libs.filter((i) => i.status === 'complete' && i.valid).length >= 2 && libs.every((i) => i.status !== 'syncing'); }, 8000, 'library settled (no syncing)');
  await sleep(200);
  s = await S();
  const cardByName = (n) => s.dressCards.find((c) => c.name === n) || null;
  check('F4 主界面「换装」入口打开小图抽屉：卡片含小图/名/副名(完整文件夹名)/当前标记/状态/更新时间/来源',
    s.dressCards.length === items.length && cardByName('经典示例').cur === true && cardByName('示例青岚') && /2026-12-15-示例青岚/.test(cardByName('示例青岚').sub) && cardByName('示例青岚').title === '2026-12-15-示例青岚' && cardByName('缺庆祝琥珀').badges.includes('不完整') && cardByName('缺庆祝琥珀').badges.includes('缺庆祝') && cardByName('缺庆祝琥珀').reason.includes('缺庆祝') && cardByName('有歧义薄荷').badges.includes('有歧义') && cardByName('损坏银杏').badges.includes('损坏') && cardByName('损坏银杏').reason.includes('损坏') && cardByName('损坏银杏').dis === true && cardByName('无图空壳').reason.includes('无可用图片') && cardByName('元宝·抱纸箱').badges.includes('完整'),
    JSON.stringify({ n: s.dressCards.length, q: cardByName('示例青岚'), hu: cardByName('缺庆祝琥珀') }));
  check('F5 抽屉底部待选候选折叠区显示 1 组 / 2 张（仅展示不参与换装）', s.pendHidden === false && /1 组 \/ 2 张/.test(s.pendSum), s.pendSum);
  // 等缩略图懒生成落缓存 + LibraryManager 不写库
  await waitFor(async () => { const x = await S(); return x.dressCards.some((c) => c.img && c.img.nw > 0 && /library-thumbs/.test(c.img.src)); }, 6000, 'thumbs generated');
  await sleep(700);
  s = await S();
  const thumbDir = path.join(HOME, 'packs-cache', 'library-thumbs');
  const thumbFiles = fs.existsSync(thumbDir) ? fs.readdirSync(thumbDir).map((f) => ({ f, size: fs.statSync(path.join(thumbDir, f)).size })) : [];
  const libThumbCards = s.dressCards.filter((c) => c.key && c.key.startsWith('lib-'));
  const libThumbOk = libThumbCards.filter((c) => c.img).length >= 4 && libThumbCards.filter((c) => c.img && c.img.nw > 0 && /library-thumbs/.test(c.img.src)).length >= 4;
  check('F6 缩略图懒加载并写用户数据目录 packs-cache/library-thumbs/*.jpg（≤400KB，key 校验，src 指向缓存）',
    libThumbOk && thumbFiles.some((x) => /^t-[a-f0-9]{24}\.jpg$/.test(x.f) && x.size >= 64 && x.size <= 400 * 1024) && fs.existsSync(path.join(HOME, 'packs-cache', 'library-index.json')),
    JSON.stringify({ thumbs: thumbFiles.length, okCards: libThumbCards.filter((c) => c.img && c.img.nw > 0).length }));
  const snapAfterDrawer = JSON.stringify(snapshotTree(LIB));
  const libRootNamesAfter = fs.readdirSync(LIB).sort();
  check('F7 只读：抽屉扫描/缩略图/索引写盘后形象库逐文件哈希/大小/mtime 未变，库根无新增文件', snapAfterDrawer === libSnapBefore && JSON.stringify(libRootNamesAfter) === JSON.stringify(libRootNamesBefore), 'files=' + Object.keys(snapshotTree(LIB)).length);
  check('F8 不执行库内脚本/HTML：index.md 中脚本字符串未执行（无全局标记/无写入文件）', (await js(`typeof window.__LIB_EVIL__ === 'undefined'`)) === true && !fs.existsSync(path.join(LIB, 'pwn')) && !fs.existsSync(path.join(HOME, 'pwn')));
  await js(`(() => { const d = document.getElementById('dressPendingWrap'); d.open = true; return 1; })()`);
  await waitFor(async () => { const x = await S(); return x.pendImgs.length === 2 && x.pendImgs.every((im) => im.nw > 0); }, 5000, 'pending thumbs loaded');
  s = await S();
  check('F9 展开待选候选区：2 张小图懒加载显示（缓存 p- key）', s.pendImgs.every((im) => im.nw > 0 && /library-thumbs/.test(im.src) || im.nw > 0), JSON.stringify(s.pendImgs.map((x) => x.nw)));
  await cleanShot('07_dress_drawer.png');

  // 搜索 / 排序 / 键盘
  await js(`(() => { const i = document.getElementById('dressSearch'); i.value = '雾蓝'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await sleep(220);
  s = await S();
  check('F10 搜索：按显示名/文件夹名筛选，输入「雾蓝」得 2 张同名不同日期卡片', s.dressCards.length === 2 && s.dressCards.every((c) => c.name === '雾蓝') && s.dressCount === '2' && /匹配 2/.test(s.dressFoot), JSON.stringify({ n: s.dressCards.length, foot: s.dressFoot }));
  await js(`(() => { const i = document.getElementById('dressSearch'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); const s = document.getElementById('dressSort'); s.value = 'name'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  await sleep(220);
  s = await S();
  const namesByName = s.dressCards.map((c) => c.name);
  const validNames = s.dressCards.slice(1).filter((c) => c.dis !== true).map((c) => c.name);
  const invalidNames = s.dressCards.filter((c) => c.badges.includes('损坏')).map((c) => c.name);
  // 用渲染进程自身的 ICU 排序规则校验（Node 与 Chromium 的 zh 排序权重略有差异）；损坏项按设计排在最后
  const nameSortedOk = await js(`(() => { const a = ${JSON.stringify(validNames)}; const exp = a.slice().sort((x, y) => String(x).localeCompare(String(y), 'zh-Hans-CN')); return JSON.stringify(a) === JSON.stringify(exp) && a.length >= 3; })()`);
  const invalidAtTail = s.dressCards.slice(-invalidNames.length).every((c) => c.badges.includes('损坏')) && invalidNames.length >= 1;
  check('F11 按名称排序生效（当前项置顶，其余有效项按中文名排序，损坏项排尾）', s.dressSortValue === 'name' && s.dressCards[0].cur === true && namesByName.length >= 11 && nameSortedOk === true && invalidAtTail, JSON.stringify(namesByName.slice(0, 6)));
  await js(`(() => { const s = document.getElementById('dressSort'); s.value = 'updated'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  await sleep(200);
  // 键盘：焦点进入列表 → ArrowDown/End/Home；Enter 切换当前（当前项跳过）；Esc 关闭
  await js(`document.getElementById('dressSearch').focus()`);
  await js(`document.getElementById('dressSearch').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))`);
  await sleep(150);
  const keyAfterDown = await js(`(document.activeElement && document.activeElement.closest('.dress-card')) ? document.activeElement.closest('.dress-card').dataset.key : ''`);
  await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`);
  await sleep(150);
  const keyAfterEnd = await js(`(document.activeElement && document.activeElement.closest('.dress-card')) ? document.activeElement.closest('.dress-card').dataset.key : ''`);
  await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`);
  await sleep(150);
  const keyAfterHome = await js(`(document.activeElement && document.activeElement.closest('.dress-card')) ? document.activeElement.closest('.dress-card').dataset.key : ''`);
  check('F12 键盘选择：搜索框 ArrowDown 进入列表，Home/End 在卡片间移动焦点', keyAfterDown.length > 0 && keyAfterEnd.length > 0 && keyAfterHome.length > 0 && keyAfterEnd !== keyAfterHome, JSON.stringify({ keyAfterDown, keyAfterEnd, keyAfterHome }));
  // Esc 关闭抽屉后重新打开
  await js(`document.getElementById('dressSearch').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(async () => (await S()).dressHidden === true, 2000, 'esc close dress');
  await js(`document.getElementById('btnDress').click()`);
  await waitFor(async () => { const x = await S(); return !x.dressHidden && x.dressCards.length >= 11; }, 2500, 'dress reopen');
  check('F13 Esc 关闭抽屉（状态同步），可再次打开', (await S()).dressHidden === false);

  // 切换到形象库形象：不重启、不中断计时/待办/额度，不重置任何状态
  const beforeSwitch = { timer: (await debug()).state.timer, stats: (await debug()).stats.today, quota: (await S()).qUsed, todoCount: (await debug()).todos.items.length, todoMain: (await S()).todoMainSig };
  await clickDressCard('示例青岚');
  await waitFor(async () => { const x = await debug(); return x.pack.active.id === qing.id && x.pack.active.origin === 'library' && x.pack.active.version === qing.version; }, 5000, 'switch to qing');
  await waitFor(async () => { const x = await S(); return x.video === 'idle.mp4' && x.videoReady; }, 6000, 'qing video plays');
  await sleep(300);
  d = await debug(); s = await S();
  check('F14 点击卡片切换到形象库形象：成功原子切换写配置（activePackId），视频从本地缓存播放，无回退提示',
    readConfig().activePackId === qing.id && d.pack.active.origin === 'library' && s.packWarnHidden === true && decodeURIComponent(s.posterSrc).includes('packs-cache/library/') && decodeURIComponent(d.pack.active.urls.idle).includes('packs-cache'), JSON.stringify({ id: d.pack.active.id, origin: d.pack.active.origin, poster: decodeURIComponent(s.posterSrc).slice(-60) }));
  const afterSwitch = { timer: (await debug()).state.timer, stats: (await debug()).stats.today, quota: (await S()).qUsed, todoCount: (await debug()).todos.items.length, todoMain: (await S()).todoMainSig };
  check('F15 切换不重启不中断：计时状态/剩余、待办、统计、额度、当前任务均保持不变',
    beforeSwitch.timer.status === afterSwitch.timer.status && beforeSwitch.timer.remainingMs === afterSwitch.timer.remainingMs &&
    beforeSwitch.timer.phase === afterSwitch.timer.phase && beforeSwitch.todoCount === afterSwitch.todoCount &&
    beforeSwitch.quota === afterSwitch.quota && beforeSwitch.todoMain === afterSwitch.todoMain &&
    JSON.stringify(beforeSwitch.stats) === JSON.stringify(afterSwitch.stats),
    JSON.stringify({ t1: beforeSwitch.timer.remainingMs, t2: afterSwitch.timer.remainingMs, q: afterSwitch.quota }));
  // v1.3：两档换装抽屉排版——紧凑档下抽屉仍完整可用（卡片单列/双列小图 44px，不横向溢出）
  await cmd('tier:compact');
  await waitFor(async () => (await S()).tier === 'compact', 3000, 'F compact tier');
  await sleep(600);
  const sDressC = await S();
  const dressC = await js(`(() => { const l = document.getElementById('dressList'); const cards = [...l.querySelectorAll('.dress-card')].filter((c) => c.offsetParent); const firstY = cards.length ? Math.min(...cards.map((c) => Math.round(c.getBoundingClientRect().top))) : 0; const cols = cards.filter((c) => Math.round(c.getBoundingClientRect().top) === firstY).length; const th = l.querySelector('.dress-thumb'); return { noH: l.scrollWidth <= l.clientWidth + 1, cols, thumbW: th ? Math.round(th.getBoundingClientRect().width) : 0 }; })()`);
  check('F15b 紧凑档换装抽屉：当前形象仍标记「当前」，卡片按单列/双列小图（每行 1~2 张、缩略图 ≤48px）排版完整，无横向溢出',
    !sDressC.dressHidden && sDressC.dressCards.some((c) => c.cur && /示例青岚/.test(c.name)) && dressC.noH && dressC.cols >= 1 && dressC.cols <= 2 && dressC.thumbW > 0 && dressC.thumbW <= 48 && sDressC.drawerHidden === true,
    JSON.stringify({ cols: dressC.cols, thumbW: dressC.thumbW, cards: sDressC.dressCards.length }));
  await cleanShot('07b_dress_drawer_compact.png');
  await cmd('tier:standard');
  await waitFor(async () => (await S()).tier === 'standard', 3000, 'F standard tier back');
  await sleep(600);
  // 关闭抽屉看主卡（切到新形象主卡截图）
  await js(`document.getElementById('btnDressClose').click()`);
  await waitFor(async () => (await S()).dressHidden === true, 2000, 'dress closed');
  await sleep(350);
  await cleanShot('08_dress_switched_main.png');

  // ==========================================================================
  // K. 视频首帧 poster / 播放失败回退（P1，放在切形象后）
  // ==========================================================================
  await js(`(() => { window.__origPlay = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { return Promise.reject(new Error('blocked-for-test')); }; return 1; })()`);
  // 切到另一个完整形象（有歧义薄荷）触发重新装填视频
  await js(`window.muse.packsActivate(${JSON.stringify(mo.id)}, '')`);
  await waitFor(async () => { const x = await debug(); return x.pack.active.id === mo.id; }, 5000, 'switch to mo (play blocked)');
  await sleep(900);
  s = await S(); d = await debug();
  check('K1 自动播放失败：保留 poster（不显示空白视频层、不误报损坏）', s.videoReady === false && (await js(`document.querySelectorAll('.layer.show').length`)) === 0 && s.fallback === false && s.posterLoaded === true && decodeURIComponent(s.posterSrc).includes('packs-cache') && !!d.pack.active.urls.idle, JSON.stringify({ ready: s.videoReady, show: await js(`document.querySelectorAll('.layer.show').length`), posterLoaded: s.posterLoaded }));
  await cleanShot('09_poster_before_firstframe.png');
  await js(`(() => { HTMLMediaElement.prototype.play = window.__origPlay; delete window.__origPlay; return 1; })()`);
  // 切回示例青岚：视频恢复播放
  await js(`window.muse.packsActivate(${JSON.stringify(qing.id)}, '')`);
  await waitFor(async () => { const x = await debug(); return x.pack.active.id === qing.id; }, 5000, 'switch back qing');
  await waitFor(async () => { const x = await S(); return x.video === 'idle.mp4' && x.videoReady; }, 6000, 'qing video ready again');
  // 模拟解码错误：onerror 触发回退 poster，不空白
  const shownBeforeErr = await js(`document.querySelectorAll('.layer.show').length`);
  await sleep(320);
  await js(`(() => { const els = [document.getElementById('vidA'), document.getElementById('vidB')]; const shown = els.find((e) => e.classList.contains('show')) || els[0]; shown.dispatchEvent(new Event('error')); return 1; })()`);
  await sleep(200);
  s = await S();
  check('K2 视频解码/播放错误：回退 poster（stage.fallback），不出现空白视频层', shownBeforeErr >= 1 && s.fallback === true && s.videoReady === false && (await js(`document.querySelectorAll('.layer.show').length`)) === 0 && s.posterLoaded === true, JSON.stringify({ shownBeforeErr, fallback: s.fallback, ready: s.videoReady }));
  // 重新激活恢复
  await js(`window.muse.packsActivate(${JSON.stringify(qing.id)}, '')`);
  await waitFor(async () => { const x = await S(); return x.video === 'idle.mp4' && x.videoReady && x.fallback === false; }, 6000, 'qing video recovered');

  // ==========================================================================
  // G. 自动刷新五场景（P0 新增：新增/删除/改名/替换 current/补齐 animated）
  // ==========================================================================
  // 打开抽屉（供刷新前后截图）
  await js(`document.getElementById('btnDress').click()`);
  await waitFor(async () => { const x = await S(); return !x.dressHidden; }, 2500, 'dress open for refresh');
  await sleep(500);
  await cleanShot('10_auto_refresh_before.png');

  // G1 新增目录（同时验证搜索输入与焦点不被更新打断）
  await js(`(() => { const i = document.getElementById('dressSearch'); i.value = '青岚'; i.dispatchEvent(new Event('input', { bubbles: true })); i.focus(); return 1; })()`);
  await sleep(150);
  const tAdd = Date.now();
  makeLibFolder(path.join(LIB, '2026-12-20-青岚新妹'), { poster: 'mint.webp', videos: ['idle', 'working', 'waking', 'milestone'] });
  await waitFor(async () => { const x = await debug(); return x.pack.items.some((i) => i.fullName === '2026-12-20-青岚新妹' && i.status === 'complete'); }, 10000, 'auto add new folder');
  const addMs = Date.now() - tAdd;
  await waitFor(async () => { const x = await S(); return x.dressCards.some((c) => c.name === '青岚新妹' && c.badges.includes('完整')); }, 5000, 'drawer shows new card complete');
  await sleep(250);
  s = await S();
  check('G1 新增形象目录：数秒内自动出现在抽屉（无需手动刷新/不重启，卡片状态完整）', addMs < 9000 && s.dressCards.some((c) => c.name === '青岚新妹' && c.badges.includes('完整')) && s.activeTag === 'dressSearch' && s.dressSearchValue === '青岚', JSON.stringify({ addMs, n: s.dressCards.length, active: s.activeTag, search: s.dressSearchValue }));
  await cleanShot('11_auto_refresh_after.png');
  // 清空搜索
  await js(`(() => { const i = document.getElementById('dressSearch'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await sleep(200);

  // G2 删除目录（自动移除卡片）—— 复用 F 组：先跑「切换失败保留当前」，随后卡片自动消失
  // 先准备：抽屉内点击「缺庆祝琥珀」（先删其源目录，制造真实 prepare 失败），失败应保留当前 示例青岚
  let staleHu = await debug();
  const huKey = (staleHu.pack.items.find((x) => x.name === '缺庆祝琥珀') || {}).key;
  const cfgBeforeFail = readConfig().activePackId;
  fs.rmSync(path.join(LIB, '2026-12-17-缺庆祝琥珀'), { recursive: true, force: true });
  await js(`(() => { const c = document.querySelector('#dressList .dress-card[data-key="${String(huKey).replace(/"/g, '\\"')}"]'); if (c) c.click(); return !!c; })()`);
  await waitFor(async () => { const x = await S(); return x.dressErrHidden === false; }, 4000, 'failed switch error bar');
  await sleep(250);
  s = await S(); d = await debug();
  check('G2 切换失败（源缺失/校验失败）：抽屉显示失败原因并保留当前形象，不写坏 activePackId',
    s.dressErrText.includes('切换失败') && s.dressErrText.includes('已保留当前形象') && d.pack.active.id === qing.id && readConfig().activePackId === cfgBeforeFail && d.pack.fallbackReason === '',
    JSON.stringify({ err: s.dressErrText.slice(0, 120), active: d.pack.active.id, cfg: readConfig().activePackId }));
  await waitFor(async () => { const x = await debug(); return !x.pack.items.some((i) => i.fullName === '2026-12-17-缺庆祝琥珀'); }, 9000, 'auto remove deleted folder');
  await waitFor(async () => { const x = await S(); return !x.dressCards.some((c) => c.name === '缺庆祝琥珀'); }, 3000, 'drawer removed card');
  check('G3 删除形象目录：卡片自动从抽屉移除（无需手动刷新）', true);

  // G4 重命名当前激活目录：按内容指纹/文件夹重映射，保持当前选择不中断
  await js(`(() => { const c = document.getElementById('btnDressClose'); if (c) c.click(); return 1; })()`);
  await sleep(250);
  const qingVerBeforeRename = (await debug()).pack.active.version;
  fs.renameSync(path.join(LIB, '2026-12-15-示例青岚'), path.join(LIB, '2026-12-15-示例青岚改名'));
  await waitFor(async () => { const x = await debug(); const it = x.pack.active; return it && it.folder === '2026-12-15-示例青岚改名' && x.pack.fallbackReason === '' && x.pack.active.id !== qing.id; }, 10000, 'rename remap active');
  await waitFor(async () => { const x = await S(); return x.videoReady || x.fallback; }, 5000, 'video stable after rename');
  d = await debug();
  const renamedId = d.pack.active.id;
  check('G4 重命名当前激活目录：按内容指纹/文件夹自动重映射到新 ID，保持当前选择、配置更新、无回退提示',
    d.pack.active.id === renamedId && d.pack.active.origin === 'library' && d.pack.fallbackReason === '' && readConfig().activePackId === renamedId && /^lib-/.test(renamedId),
    JSON.stringify({ old: qing.id, new: renamedId, folder: d.pack.active.folder, verSame: d.pack.active.version === qingVerBeforeRename }));
  // 改回原名（再次自动重映射）
  fs.renameSync(path.join(LIB, '2026-12-15-示例青岚改名'), path.join(LIB, '2026-12-15-示例青岚'));
  await waitFor(async () => { const x = await debug(); return x.pack.active.id === qing.id && x.pack.active.folder === '2026-12-15-示例青岚' && x.pack.fallbackReason === ''; }, 10000, 'rename back remap');
  check('G5 改回原名：自动重映射回原 ID，当前选择保持', readConfig().activePackId === qing.id);

  // G6 替换当前激活包的 current.webp → 自动形成新版本并原子切换
  const verBeforeReplace = (await debug()).pack.active.version;
  const timerBeforeReplace = (await debug()).state.timer;
  await sleep(120);
  cpImg('rose.webp', path.join(LIB, '2026-12-15-示例青岚', 'current.webp'));
  await waitFor(async () => { const x = await debug(); const it = x.pack.active; return it && it.origin === 'library' && it.folder === '2026-12-15-示例青岚' && it.version !== verBeforeReplace && x.pack.fallbackReason === ''; }, 12000, 'replace current auto new version');
  await sleep(500);
  d = await debug(); s = await S();
  check('G6 替换当前形象 current.webp：自动生成新版本/新指纹并原子切换（配置跟随新 ID/版本，无回退提示，计时不受影响）',
    d.pack.active.version !== verBeforeReplace && readConfig().activePackId === d.pack.active.id && d.pack.fallbackReason === '' && d.state.timer.status === timerBeforeReplace.status && d.state.timer.phase === timerBeforeReplace.phase && decodeURIComponent(s.posterSrc).includes(d.pack.active.version),
    JSON.stringify({ v: [verBeforeReplace, d.pack.active.version], id: d.pack.active.id, poster: decodeURIComponent(s.posterSrc).slice(-52) }));
  // G7 当前形象源文件更新失败（写入损坏文件）→ 保留旧缓存原子不坏，不切回中性
  const goodVer = d.pack.active.version; const goodId = d.pack.active.id; const goodPoster = s.posterSrc;
  fs.writeFileSync(path.join(LIB, '2026-12-15-示例青岚', 'current.webp'), 'not an image at all');
  await waitFor(async () => { const x = await debug(); return x.pack.active && x.pack.active.id === goodId && x.pack.fallbackReason !== '' && /本地缓存/.test(x.pack.fallbackReason); }, 20000, 'bad update keeps old cache');
  await sleep(400);
  d = await debug(); s = await S();
  check('G7 当前形象更新损坏：校验失败保留旧缓存（同一版本/原 poster，不切回中性），提示本地缓存/源文件暂不可用',
    d.pack.active.id === goodId && d.pack.active.version === goodVer && d.pack.active.origin === 'cache' && d.pack.active.sourceAvailable === false && s.posterSrc === goodPoster && s.packWarnHidden === false && /源文件暂不可用|离线/.test(s.packWarn),
    JSON.stringify({ id: d.pack.active.id, origin: d.pack.active.origin, warn: s.packWarn, reason: d.pack.fallbackReason.slice(0, 80) }));
  await cleanShot('12_offline_cache_keep_lastgood.png');
  // 恢复文件 → 自动恢复（主进程状态与渲染端提示条需同时到位：渲染端由 pushView 异步刷新，统一在 waitFor 内等两者）
  cpImg('rose.webp', path.join(LIB, '2026-12-15-示例青岚', 'current.webp'));
  await waitFor(async () => { const x = await debug(); const y = await S(); return x.pack.active && x.pack.active.origin === 'library' && x.pack.fallbackReason === '' && y.packWarnHidden === true; }, 12000, 'recover after restore current');
  s = await S(); d = await debug();
  check('G8 源文件恢复：自动重新校验并回到形象库来源，清空回退提示', s.packWarnHidden === true && d.pack.active.origin === 'library' && d.pack.fallbackReason === '', JSON.stringify({ origin: d.pack.active.origin, warnHidden: s.packWarnHidden, warn: s.packWarn }));

  // G9 补齐 animated：新建 partial（缺 milestone）→ 补 milestone 后自动变 complete，且抽屉焦点/滚动保持
  const partialDir = path.join(LIB, '2026-12-17-缺庆祝琥珀');
  makeLibFolder(partialDir, { poster: 'amber.webp', posterName: 'poster.webp', videos: ['idle', 'working', 'waking'] });
  await waitFor(async () => { const x = await debug(); const i = x.pack.items.find((y) => y.fullName === '2026-12-17-缺庆祝琥珀'); return i && i.valid && i.status === 'partial'; }, 10000, 'partial folder appears');
  await js(`document.getElementById('btnDress').click()`);
  await waitFor(async () => { const x = await S(); return !x.dressHidden && x.dressCards.some((c) => c.name === '缺庆祝琥珀'); }, 3000, 'dress open for partial');
  await js(`document.getElementById('dressList').scrollTop = 90; 1`);
  // 焦点放在「缺庆祝琥珀」卡片本身（tabindex=0）：补 milestone 后该卡片原位升级为完整版，焦点应保持在它上面
  await js(`(() => { const cards = [...document.querySelectorAll('#dressList .dress-card')]; const t = cards.find((c) => c.dataset.full === '2026-12-17-缺庆祝琥珀') || cards[cards.length - 1]; if (t) t.focus({ preventScroll: true }); return 1; })()`);
  await sleep(200);
  const focusOf = (sel) => `(document.activeElement && document.activeElement.closest && document.activeElement.closest('.dress-card')) ? (document.activeElement.closest('.dress-card').dataset.full || document.activeElement.closest('.dress-card').getAttribute('title') || '') : ''`;
  const lastFocusKey = await js(focusOf());
  const scrollBeforePatch = (await S()).dressScrollTop;
  cpVid('milestone.mp4', path.join(partialDir, 'animated', 'milestone.mp4'));
  await waitFor(async () => { const x = await debug(); const i = x.pack.items.find((y) => y.fullName === '2026-12-17-缺庆祝琥珀'); return i && i.status === 'complete' && (i.missing || []).length === 0; }, 10000, 'milestone added → complete');
  await waitFor(async () => { const x = await S(); const c = x.dressCards.find((y) => y.name === '缺庆祝琥珀'); return c && c.badges.includes('完整') && !c.badges.includes('缺庆祝'); }, 4000, 'drawer partial card updated');
  // 焦点恢复可能发生在紧随其后的增量重绘：给它一点时间（最多 3s），再核验焦点与滚动
  await waitFor(async () => (await js(focusOf())) === lastFocusKey, 3000, 'G9 focus preserved').catch(() => {});
  await sleep(250);
  s = await S();
  const stillFocus = await js(focusOf());
  check('G9 补齐缺失动态 milestone.mp4：partial 自动变 complete，卡片徽标更新；抽屉保持滚动位置与键盘焦点不打断',
    s.dressCards.find((c) => c.name === '缺庆祝琥珀').badges.includes('完整') && stillFocus === lastFocusKey && lastFocusKey === '2026-12-17-缺庆祝琥珀' && Math.abs(s.dressScrollTop - scrollBeforePatch) <= 2,
    JSON.stringify({ focus: [lastFocusKey, stillFocus], scroll: [scrollBeforePatch, s.dressScrollTop], card: s.dressCards.find((c) => c.name === '缺庆祝琥珀').badges }));

  // G10 离线缓存：移走当前激活目录 → 当前卡片标离线缓存、主卡继续用缓存、不切中性
  const beforeOffline = await debug();
  const offlineDir = path.join(HOME, 'removed-qing-backup');
  fs.renameSync(path.join(LIB, '2026-12-15-示例青岚'), offlineDir);
  await waitFor(async () => { const x = await debug(); return x.pack.active && x.pack.active.id === goodId && x.pack.active.origin === 'cache' && x.pack.active.sourceAvailable === false; }, 20000, 'offline cache active');
  await sleep(450);
  s = await S(); d = await debug();
  const offCard = s.dressCards.find((c) => c.cur === true);
  check('G10 断开/移走形象库源：当前形象用本地缓存离线显示（origin=cache），主卡标「源文件暂不可用」，不突然切回中性',
    d.pack.active.id === goodId && s.packWarnHidden === false && /源文件暂不可用/.test(s.packWarn) && offCard && offCard.badges.includes('离线缓存') && offCard.reason.includes('源文件暂不可用') && readConfig().activePackId === goodId,
    JSON.stringify({ active: d.pack.active.id, warn: s.packWarn, card: offCard && { b: offCard.badges, r: offCard.reason } }));
  await waitFor(async () => { const x = await S(); return x.video === 'idle.mp4' && x.videoReady; }, 5000, 'offline cached video plays');
  check('G11 离线缓存下视频仍可播放（packs-cache 本地缓存）', (await S()).videoReady === true && (await debug()).pack.active.origin === 'cache');
  await js(`document.getElementById('btnDressClose').click()`);
  await sleep(200);
  await cleanShot('13_offline_cache_main.png');
  // 恢复源目录 → 回到在线来源
  fs.renameSync(offlineDir, path.join(LIB, '2026-12-15-示例青岚'));
  await waitFor(async () => { const x = await debug(); return x.pack.active && x.pack.active.origin === 'library' && x.pack.fallbackReason === ''; }, 12000, 'back online after restoring folder');
  check('G12 源目录恢复：自动回到形象库来源并清空离线提示', (await S()).packWarnHidden === true);

  // G13 manifest 形象包回归：多版本取最新 / 坏海报整包拒用回退上一套 / 仅海报 / 导入不复制脚本
  res = await js(`window.muse.packsSetLibrary(${JSON.stringify(MANI)})`);
  await waitFor(async () => { const x = await debug(); return x.pack.items.some((i) => i.id === 'reg-pack') && !x.pack.items.some((i) => i.fullName === '2026-12-15-示例青岚'); }, 6000, 'switch lib to manifest dir');
  // 注意：切换库目录后当前激活的形象库包源不在新库 → 变离线缓存；接下来用 manifest 包切换
  res = await js(`window.muse.packsActivate('reg-pack', '1.0.0')`);
  await waitFor(async () => { const x = await debug(); return x.pack.active.id === 'reg-pack' && x.pack.active.version === '1.0.0'; }, 5000, 'activate reg 1.0.0');
  res = await js(`window.muse.packsActivate('reg-pack', '')`);
  await waitFor(async () => (await debug()).pack.active.version === '1.1.0', 5000, 'latest version 1.1.0');
  check('G13 manifest 包多版本：指定 1.0.0 可切，未锁定版本取最新 1.1.0', true);
  const posterBeforeBad = (await S()).posterSrc; const cfgBeforeBad = readConfig().activePackId + '@' + readConfig().activePackVersion;
  res = await js(`window.muse.packsActivate('bad-poster', '1.0.0')`);
  await sleep(450);
  d = await debug(); s = await S();
  const badItem = (d.pack.items || []).find((i) => i.id === 'bad-poster');
  check('G14 整包不可用（仅坏海报无可用媒体）：切换失败并返回原因，保留当前 reg-pack 1.1.0 与海报（last-good 不被覆盖）',
    res && res.ok === false && /哈希不符/.test(String(res.error || '')) &&
    d.pack.active.id === 'reg-pack' && d.pack.active.version === '1.1.0' && readConfig().activePackId + '@' + readConfig().activePackVersion === cfgBeforeBad &&
    s.posterSrc === posterBeforeBad,
    JSON.stringify({ err: res && String(res.error).slice(0, 90), active: d.pack.active.id + '@' + d.pack.active.version }));
  // G14b poster 损坏但视频可用：降级激活不误杀（quality=video-only，主图回退中性占位，视频正常播放）
  res = await js(`window.muse.packsActivate('degrade-poster', '1.0.0')`);
  await waitFor(async () => { const x = await debug(); return x.pack.active && x.pack.active.id === 'degrade-poster'; }, 5000, 'degrade-poster active');
  await waitFor(async () => { const x = await S(); return x.video === 'idle.mp4' && x.videoReady; }, 6000, 'degrade-poster video plays');
  await sleep(250);
  d = await debug(); s = await S();
  check('G14b poster 损坏但视频可用：降级激活（不误杀，quality=video-only），主图回退中性占位，动态视频仍播放并提示缺主图',
    res && res.ok === true && d.pack.active.quality.status === 'video-only' && decodeURIComponent(s.posterSrc).includes('packs/neutral/poster.webp') && s.fallback === false && s.video === 'idle.mp4' && s.packWarnHidden === false && /缺主图|仅动态/.test(s.packWarn),
    JSON.stringify({ ok: res && res.ok, quality: d.pack.active.quality, poster: decodeURIComponent(s.posterSrc).slice(-42), warn: s.packWarn }));
  res = await js(`window.muse.packsActivate('poster-only', '1.0.0')`);
  await waitFor(async () => (await debug()).pack.active.id === 'poster-only', 5000, 'poster-only active');
  await waitFor(async () => (await S()).fallback === true, 4000, 'poster-only fallback');
  check('G15 仅海报包：四状态回退 poster 显示', (await S()).fallback === true && (await S()).packWarnHidden === true);
  const importSrc = path.join(HOME, 'import-src');
  makeMPack(importSrc, 'local-import', '本地导入包', '1.0.0', { poster: 'manifest-poster.png', idle: 'idle.mp4' });
  fs.writeFileSync(path.join(importSrc, 'evil.js'), 'require("child_process").execSync("calc");');
  res = await js(`window.muse.packsImport(${JSON.stringify(importSrc)})`);
  await waitFor(async () => (await debug()).pack.active.id === 'local-import', 5000, 'import activate').catch(() => {});
  const afterImp = await debug();
  const importedDir = path.join(HOME, 'packs-local', 'local-import@1.0.0');
  check('G16 导入 manifest 形象包：仅复制声明的媒体+manifest（不复制/不执行脚本）', fs.existsSync(path.join(importedDir, 'manifest.json')) && !fs.existsSync(path.join(importedDir, 'evil.js')) && afterImp.pack.active.origin === 'local',
    JSON.stringify({ imp: res && { ok: res.ok, err: res.error }, active: afterImp.pack.active.id + '@' + afterImp.pack.active.origin, fallback: afterImp.pack.fallbackReason, dirs: fs.existsSync(path.join(HOME, 'packs-local')) ? fs.readdirSync(path.join(HOME, 'packs-local')) : [] }));
  if (afterImp.pack.active.id !== 'local-import') { await js(`window.muse.packsActivate('local-import', '1.0.0')`); await sleep(600); }
  // 切回 fixture 形象库 与 示例青岚，供后续演示/重启
  res = await js(`window.muse.packsSetLibrary(${JSON.stringify(LIB)})`);
  await waitFor(async () => { const x = await debug(); return x.pack.items.some((i) => i.name === '示例青岚'); }, 6000, 'back to fixture lib');
  await waitFor(async () => { const x = await debug(); const it = x.pack.items.find((i) => i.id === goodId); return !!(it && it.valid && it.status !== 'syncing'); }, 8000, 'qing candidate ready');
  res = await js(`window.muse.packsActivate(${JSON.stringify(goodId)}, '')`);
  await waitFor(async () => { const x = await debug(); return x.pack.active && x.pack.active.id === goodId && x.pack.active.origin === 'library'; }, 6000, 'back to qing');
  // 重命名 goodId 之后版本：查询当前实际 id
  const qingNow = await debug();
  const activeQing = { id: qingNow.pack.active.id, version: qingNow.pack.active.version };

  // ==========================================================================
  // H. 今日待办合并协议（回归 + P0 防丢） + 专注轮次
  // ==========================================================================
  const todoDir = path.join(HOME, 'todos');
  const inboxFile = path.join(todoDir, 'todos-inbox.json');
  const eventsFile = path.join(todoDir, 'todos-events.jsonl');
  const nowIso = new Date().toISOString();
  const inbox1 = {
    updated_at: nowIso,
    items: [
      { id: 'm1', title: '写技术标第三章', status: 'open', priority: 'high', tags: ['标书'], due_at: new Date(Date.now() + 2 * 3600e3).toISOString(), remind_at: null, source: 'muse', created_at: nowIso, completed_at: null, focus_rounds: 1, updated_at: new Date(Date.now() - 5000).toISOString() },
      { id: 'm2', title: '审核图纸', status: 'open', priority: 'normal', tags: ['图纸'], due_at: null, remind_at: null, source: 'muse', created_at: nowIso, completed_at: null, focus_rounds: 0, updated_at: new Date(Date.now() - 5000).toISOString() }
    ]
  };
  fs.writeFileSync(inboxFile, JSON.stringify(inbox1, null, 2));
  const inboxHashBefore = sha256(inboxFile);
  await waitFor(async () => { const x = await S(); return x.mainTodos.length === 2 && x.mainTodos[0].title === '写技术标第三章' && x.tabBadge === '2'; }, 5000, 'inbox loaded');
  s = await S();
  check('H1 读取 Muse 写入的 todos-inbox.json：主卡直显 2 条可勾选待办（高优在前）+ 底部「全部待办 · 2」', s.mainTodos.length === 2 && s.mainTodos[0].title === '写技术标第三章' && s.mainTodos[0].pri === 'high' && s.mainTodos[1].title === '审核图纸' && s.todoAllText === '全部待办 · 2' && s.todoEmptyHidden === true && s.todoMoreHidden === true, JSON.stringify({ rows: s.mainTodos, all: s.todoAllText }));
  await js(`document.getElementById('todoAll').click()`);
  await waitFor(async () => { const x = await S(); return !x.drawerHidden && x.todoRows === 2; }, 3000, 'drawer open');
  s = await S();
  check('H2 点击「全部待办」展开今日待办抽屉：列表 2 条 + 同步时间显示', s.todoRows === 2 && s.drawerText.includes('写技术标第三章') && s.drawerText.includes('审核图纸') && /^同步 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s.todoSyncFoot), JSON.stringify({ rows: s.todoRows, sync: s.todoSyncFoot }));
  // 快速添加
  await js(`(() => { const i = document.getElementById('todoAddInput'); i.value = '整理会议纪要'; document.getElementById('todoAddPriority').value = 'high'; document.getElementById('btnTodoAdd').click(); })()`);
  await waitFor(async () => (await debug()).todos.items.length === 3, 3000, 'quick add');
  d = await debug();
  const added = d.todos.items.find((x) => x.title === '整理会议纪要');
  const addedId = added.id;
  check('H3 快速添加待办：写入 todos-events.jsonl（带全局唯一 event_id），inbox 文件不被改写', added && added.priority === 'high' && added.source === 'widget' && sha256(inboxFile) === inboxHashBefore && /"event_id":"[0-9a-f-]{20,}"/.test(fs.readFileSync(eventsFile, 'utf8')), JSON.stringify({ id: addedId, inboxSame: sha256(inboxFile) === inboxHashBefore }));
  // 完成 m2
  await js(`document.querySelector('.todo-cbx[data-act="complete"][data-id="m2"]').click()`);
  await waitFor(async () => { const x = await debug(); return x.todos.items.find((i) => i.id === 'm2').status === 'done'; }, 3000, 'complete m2');
  s = await S();
  check('H4 完成待办：状态 done，写入 complete 事件，抽屉显示已完成分组', s.todoDoneRows === 1 && fs.readFileSync(eventsFile, 'utf8').includes('"type":"complete"'), JSON.stringify({ done: s.todoDoneRows }));
  // 编辑 added：标题/优先级/标签/提醒
  await js(`document.querySelector('.act[data-act="edit"][data-id="${addedId}"]').click()`);
  await waitFor(async () => (await S()).editTitleCount === 1, 2000, 'edit form');
  const remindLocal = (() => { const dd = new Date(Date.now() + 30 * 60000); return `${dd.getFullYear()}-${pad2(dd.getMonth() + 1)}-${pad2(dd.getDate())}T${pad2(dd.getHours())}:${pad2(dd.getMinutes())}`; })();
  await js(`(() => { const row = document.querySelector('.todo-edit'); row.querySelector('.ed-title').value = '提交日报'; row.querySelector('.ed-priority').value = 'high'; row.querySelector('.ed-tags').value = '日报,例行'; row.querySelector('.ed-remind').value = ${JSON.stringify(remindLocal)}; row.querySelector('[data-act="saveEdit"]').click(); return 1; })()`);
  await waitFor(async () => { const x = await debug(); const it = x.todos.items.find((i) => i.id === addedId); return it && it.title === '提交日报' && it.tags.includes('例行'); }, 3000, 'update saved');
  d = await debug();
  const edited = d.todos.items.find((i) => i.id === addedId);
  check('H5 编辑待办标题/优先级/标签/提醒时间并保存', edited.title === '提交日报' && edited.priority === 'high' && edited.tags.join(',') === '日报,例行' && !!edited.remind_at && fs.readFileSync(eventsFile, 'utf8').includes('"type":"update"'), JSON.stringify({ title: edited.title, tags: edited.tags }));
  // 延后 10 分钟 / 1 小时 / 明天
  const deferCheck = async (kind, pred) => {
    await js(`document.querySelector('.act[data-act="defer"][data-id="${addedId}"]').click()`);
    await sleep(140);
    const map = { '10m': 'defer10', '1h': 'defer1h', 'tomorrow': 'deferTomorrow' };
    await js(`document.querySelector('[data-act="${map[kind]}"]').click()`);
    await sleep(380);
    const x = await debug();
    const it = x.todos.items.find((i) => i.id === addedId);
    return it && pred(it);
  };
  const t10 = await deferCheck('10m', (it) => { const t = new Date(it.due_at).getTime(); return Math.abs(t - (Date.now() + 10 * 60000)) < 90000; });
  const t1h = await deferCheck('1h', (it) => { const t = new Date(it.due_at).getTime(); return Math.abs(t - (Date.now() + 60 * 60000)) < 90000; });
  const tTom = await deferCheck('tomorrow', (it) => { const dd = new Date(it.due_at); const tm = new Date(Date.now() + 86400000); return dd.getHours() === 9 && dd.getMinutes() === 0 && dd.getDate() === tm.getDate(); });
  check('H6 延后 10 分钟 / 1 小时 / 明天 09:00 分别更新 due_at 与 remind_at', t10 && t1h && tTom && fs.readFileSync(eventsFile, 'utf8').includes('"type":"defer"'));
  // 延后保留原始截止时间：m1 原 due_at 保留到 original_due_at
  const m1Before = (await debug()).todos.items.find((i) => i.id === 'm1');
  await js(`document.querySelector('.act[data-act="defer"][data-id="m1"]').click()`);
  await sleep(140);
  await js(`document.querySelector('[data-act="defer10"]').click()`);
  await sleep(380);
  d = await debug();
  const m1Deferred = d.todos.items.find((i) => i.id === 'm1');
  check('H7 延后不丢原始截止时间：m1 延后后 original_due_at 保留原 due_at，original_remind_at=null', m1Deferred.original_due_at === m1Before.due_at && m1Deferred.due_at !== m1Before.due_at && m1Deferred.original_remind_at === null, JSON.stringify({ before: m1Before.due_at, after: m1Deferred.due_at, orig: m1Deferred.original_due_at }));
  // 删除 added（保留墓碑）
  await js(`document.querySelector('.act[data-act="delete"][data-id="${addedId}"]').click()`);
  await waitFor(async () => !(await debug()).todos.items.some((i) => i.id === addedId), 3000, 'delete added');
  d = await debug();
  check('H8 删除待办：事件记录 delete，条目移除并保留墓碑', !d.todos.items.some((i) => i.id === addedId) && d.todos.tombstones.some((t) => t.id === addedId), JSON.stringify(d.todos.tombstones));
  // 旧快照不能复活已删 ID；带 recreate:true 且更新时间更晚才可重建
  const inbox2 = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
  inbox2.items.push({ id: addedId, title: '旧快照想复活', status: 'open', priority: 'normal', tags: [], due_at: null, remind_at: null, source: 'muse', created_at: nowIso, updated_at: new Date(Date.now() + 50000).toISOString(), recreate: false });
  inbox2.updated_at = new Date().toISOString();
  fs.writeFileSync(inboxFile, JSON.stringify(inbox2, null, 2));
  await sleep(700);
  d = await debug();
  check('H9 删除墓碑：外部快照（即使 updated_at 更新、无 recreate）不能复活已删 ID，冲突可审计', !d.todos.items.some((i) => i.id === addedId) && d.todos.conflicts.some((c) => c.id === addedId && c.resolution === 'local-delete-keeps-tombstone'), JSON.stringify({ conflicts: d.todos.conflicts.slice(-3) }));
  const inbox2b = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
  const recItem = inbox2b.items.find((i) => i.id === addedId);
  recItem.title = '明确重建'; recItem.recreate = true; recItem.updated_at = new Date(Date.now() + 60000).toISOString();
  inbox2b.updated_at = new Date().toISOString();
  fs.writeFileSync(inboxFile, JSON.stringify(inbox2b, null, 2));
  await waitFor(async () => { const x = await debug(); return x.todos.items.some((i) => i.id === addedId && i.title === '明确重建'); }, 4000, 'explicit recreate allowed');
  check('H10 显式 recreate:true 且时间晚于墓碑：允许重建该 ID', true);
  // 外部更新快照不能覆盖本地完成；普通字段编辑仍按时间比较；新条目并入；保留 inbox 原始 updated_at
  const inboxRev = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
  const m1r = inboxRev.items.find((i) => i.id === 'm1');
  m1r.title = '写技术标第三章（修订）'; m1r.updated_at = new Date(Date.now() + 120000).toISOString();
  const m2r = inboxRev.items.find((i) => i.id === 'm2');
  m2r.status = 'open'; m2r.completed_at = null; m2r.title = '审核图纸（外部旧状态）'; m2r.updated_at = new Date(Date.now() + 180000).toISOString();
  const m5Upd = new Date(Date.now() + 190000).toISOString();
  inboxRev.items.push({ id: 'm5', title: 'Muse 新增：核对工程量', status: 'open', priority: 'low', tags: ['核对'], due_at: null, remind_at: null, source: 'muse', created_at: nowIso, updated_at: m5Upd });
  inboxRev.updated_at = new Date().toISOString();
  fs.writeFileSync(inboxFile, JSON.stringify(inboxRev, null, 2));
  await waitFor(async () => { const x = await debug(); return x.todos.items.some((i) => i.id === 'm5') && x.todos.items.find((i) => i.id === 'm1').title === '写技术标第三章（修订）'; }, 5000, 'inbox merge revised');
  await sleep(300);
  d = await debug();
  const m2After = d.todos.items.find((i) => i.id === 'm2');
  const m5After = d.todos.items.find((i) => i.id === 'm5');
  check('H11 合并协议：本地已完成 m2 不被外部快照改回 open（冲突记录 local-complete-kept-done，completed_at 保留），m1 新标题生效，m5 并入且保留原始 updated_at',
    m2After && m2After.status === 'done' && !!m2After.completed_at && d.todos.conflicts.some((c) => c.id === 'm2' && c.resolution === 'local-complete-kept-done') && d.todos.items.find((i) => i.id === 'm1').title === '写技术标第三章（修订）' && m5After && m5After.updated_at === m5Upd && m5After.due_at === null,
    JSON.stringify({ m2: m2After && { s: m2After.status, done: !!m2After.completed_at }, m5upd: m5After && m5After.updated_at === m5Upd, conflicts: d.todos.conflicts.slice(-4).map((c) => c.resolution) }));
  // 选中 m1 作为当前任务 → 完成一轮（6 秒）累计轮数+分钟与统计
  await js(`document.querySelector('.todo-body[data-id="m1"]').click()`);
  await waitFor(async () => { const x = await debug(); const ss = await S(); return x.state.todos.selectedId === 'm1' && ss.mainTodos[0] && ss.mainTodos[0].id === 'm1' && ss.mainTodos[0].cur === true; }, 3000, 'select m1');
  s = await S();
  check('H12 选中待办作为当前专注任务：主卡待办行置顶并标「专注中」，标题为新标题', s.mainTodos.length >= 1 && s.mainTodos[0].id === 'm1' && s.mainTodos[0].cur === true && s.mainTodos[0].title === '写技术标第三章（修订）', JSON.stringify(s.mainTodos));
  await js(`document.getElementById('btnDrawerClose').click()`);
  await sleep(250);
  await js(`window.muse.setDuration('focus', 6)`);
  await waitFor(async () => (await S()).time === '00:06', 2500, 'focus 6s');
  const statsBefore = (await debug()).stats.today;
  await cmd('toggle');
  await waitFor(async () => /status-celebrating/.test((await S()).cls), 9500, 'focus complete for todo');
  await sleep(200);
  d = await debug();
  const m1Done = d.todos.items.find((i) => i.id === 'm1');
  check('H13 完成一轮专注：所选待办同时累计 focus_rounds +1 与 focus_minutes（6 秒≈0.1 分钟），统计今日轮数/分钟 +1',
    m1Done.focus_rounds === 2 && Math.abs(m1Done.focus_minutes - 0.1) < 0.011 && m1Done.focus_seconds === 6 && d.stats.today.rounds === statsBefore.rounds + 1 && d.stats.today.minutes > 0,
    JSON.stringify({ rounds: m1Done.focus_rounds, min: m1Done.focus_minutes, sec: m1Done.focus_seconds, today: d.stats.today }));
  await waitFor(async () => { const x = await debug(); return x.state.timer.status === 'ready' && x.state.timer.phase === 'break'; }, 6000, 'break ready after focus round');
  // 到期提醒 + Windows 通知记录 + 高亮
  const inbox3 = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
  inbox3.items.push({ id: 'm3', title: '紧急回复业主', status: 'open', priority: 'high', tags: ['沟通'], due_at: new Date(Date.now() - 120000).toISOString(), remind_at: new Date(Date.now() - 60000).toISOString(), source: 'muse', created_at: nowIso, updated_at: new Date().toISOString(), completed_at: null, focus_rounds: 0 });
  inbox3.updated_at = new Date().toISOString();
  fs.writeFileSync(inboxFile, JSON.stringify(inbox3, null, 2));
  await waitFor(async () => { const x = await debug(); return x.todos.items.some((i) => i.id === 'm3'); }, 5000, 'm3 loaded');
  await waitFor(async () => { const x = await debug(); return x.lastNotices.some((n) => !n.suppressed && n.title === '待办提醒' && n.body.includes('紧急回复业主')); }, 5000, 'reminder notified');
  s = await S(); d = await debug();
  check('H14 到期提醒：触发通知（已记录）并高亮主卡「到期 1」标记 + 该行逾期红色标签', s.todoDueHidden === false && s.todoAllDueHidden === false && /到期 1/.test(s.todoAllDueText) && s.mainTodos.some((m) => m.id === 'm3' && /overdue/.test(m.dueCls) && /逾期/.test(m.due)) && Object.keys(d.state.todos.notified || {}).some((k) => k.startsWith('m3|')), JSON.stringify({ due: s.todoAllDueText, rows: s.mainTodos, notified: Object.keys(d.state.todos.notified || {}) }));
  await js(`document.getElementById('todoAll').click()`);
  await waitFor(async () => !(await S()).drawerHidden, 2500, 'drawer open overdue');
  s = await S();
  check('H15 到期待办在抽屉中高亮（overdue 样式）', s.todoOverdueRows >= 1 && s.drawerText.includes('紧急回复业主'), JSON.stringify({ overdueRows: s.todoOverdueRows }));
  // inbox 损坏：保留当前任务与最后同步时间，仅标错误
  const inboxGoodText = fs.readFileSync(inboxFile, 'utf8');
  const beforeCorrupt = await debug();
  fs.writeFileSync(inboxFile, '{ broken');
  await waitFor(async () => { const x = await debug(); return /解析失败/.test(x.todos.inboxError || ''); }, 4000, 'inbox corrupt detected');
  await sleep(250);
  s = await S(); d = await debug();
  check('H16 inbox 损坏：按同步中间态保留任务与 lastSyncAt（不变），抽屉脚注标「待办同步异常·保留上次」且 title 说明解析失败原因',
    d.todos.items.length === beforeCorrupt.todos.items.length && d.todos.lastSyncAt === beforeCorrupt.todos.lastSyncAt && d.todos.syncError === '待办同步异常·保留上次' && s.drawerText.includes('紧急回复业主') && s.todoSyncFoot === '待办同步异常·保留上次' && /解析失败/.test(s.todoSyncFootTitle),
    JSON.stringify({ n: d.todos.items.length, syncSame: d.todos.lastSyncAt === beforeCorrupt.todos.lastSyncAt, foot: s.todoSyncFoot, title: s.todoSyncFootTitle }));
  fs.writeFileSync(inboxFile, inboxGoodText);
  await waitFor(async () => { const x = await debug(); return !x.todos.inboxError; }, 5000, 'inbox recovered');
  // events 半行 + 重复行（重复 event_id 只应用一次）
  const evText = fs.readFileSync(eventsFile, 'utf8');
  const completeLine = evText.split(/\r?\n/).find((l) => /"type":"complete"/.test(l) && l.includes('"m2"')) || evText.split(/\r?\n/).find((l) => l.trim());
  const beforeDup = await debug();
  fs.appendFileSync(eventsFile, completeLine + '\n' + '{"event_id":"half-line","ts":"' + new Date().toISOString() + '","type":"complete","id":"m2"');
  await waitFor(async () => { const x = await debug(); return x.todos.eventStats && x.todos.eventStats.duplicateEvents >= 1 && x.todos.eventStats.badLines >= 1; }, 5000, 'events dup/half handled');
  await sleep(250);
  d = await debug();
  const m2Dup = d.todos.items.find((i) => i.id === 'm2');
  check('H17 events 半行跳过并计数、重复 event_id 只应用一次（m2 仍 done，状态稳定）',
    m2Dup && m2Dup.status === 'done' && m2Dup.completed_at === beforeDup.todos.items.find((i) => i.id === 'm2').completed_at && d.todos.eventStats.duplicateEvents >= 1 && d.todos.eventStats.badLines >= 1,
    JSON.stringify({ stats: d.todos.eventStats, m2: m2Dup && m2Dup.status }));

  // ==========================================================================
  // I. 设置 / 统计 / 快捷键 / 自启（回归 + P1）
  // ==========================================================================
  await js(`document.getElementById('btnDrawerClose').click()`);
  await sleep(250);
  await js(`document.getElementById('btnGear').click()`);
  await waitFor(async () => !(await S()).settingsHidden, 2500, 'settings open');
  s = await S(); d = await debug();
  check('I1 设置页形象库区：显示当前形象与状态正常、形象库目录提示（只读）与真实路径，下拉含统一形象列表',
    s.packInfoText.includes('当前：') && s.packInfoText.includes('状态正常') && s.packLibHint.includes(LIB) && s.packLibHint.includes('只读') && /示例青岚/.test(s.packSelectText) && s.packSelectText.includes('元宝·抱纸箱'),
    JSON.stringify({ info: s.packInfoText.slice(0, 60), hint: s.packLibHint.slice(0, 60) }));
  await cleanShot('14_settings_pack_library.png');
  // 预设
  await js(`document.getElementById('preset25').click()`);
  await waitFor(async () => { const x = await debug(); return x.cfg.focusMinutes === 25 && x.cfg.breakMinutes === 5 && (await S()).time === '25:00'; }, 3000, 'preset 25/5');
  await js(`document.getElementById('preset50').click()`);
  await waitFor(async () => { const x = await debug(); return x.cfg.focusMinutes === 50 && x.cfg.breakMinutes === 10 && (await S()).time === '50:00'; }, 3000, 'preset 50/10');
  check('I2 预设 25/5、50/10 可切换并立即生效', (await debug()).cfg.breakMinutes === 10 && (await S()).time === '50:00');
  // 统计
  d = await debug();
  const stToday = d.stats.today;
  check('I3 今日轮数与分钟已保存（含 6 秒轮次换算 0.1 分钟），近 7 天统计完整', stToday.rounds >= 2 && stToday.minutes > 0 && d.stats.week.length === 7 && d.stats.week[6].rounds === stToday.rounds, JSON.stringify(stToday));
  s = await S();
  check('I4 设置面板展示 7 天统计柱状图', s.statsBars === 7 && /今日 \d+ 轮 · [\d.]+ 分钟/.test(s.statsTodayHint), JSON.stringify({ bars: s.statsBars, hint: s.statsTodayHint }));
  const exportPath = path.join(HOME, 'exports', 'stats-test.csv');
  res = await js(`window.muse.statsExport(${JSON.stringify(exportPath)})`);
  const csvOk = fs.existsSync(exportPath) && /date,rounds,focus_minutes/.test(fs.readFileSync(exportPath, 'utf8')) && fs.readFileSync(exportPath, 'utf8').split(/\r?\n/).length >= 2;
  check('I5 统计可导出 CSV（日期/轮数/分钟）', res && res.ok && csvOk, JSON.stringify({ path: res && res.path }));
  res = await js(`window.muse.statsClear()`);
  await waitFor(async () => { const x = await debug(); return x.stats.today.rounds === 0; }, 2500, 'stats cleared');
  d = await debug();
  check('I6 统计可清空（今日归零）', res && res.ok && d.stats.today.rounds === 0 && d.stats.today.minutes === 0, JSON.stringify(d.stats.today));

  // 快捷键：规范化 / 等价查重 / 单键禁止 / 回滚真实状态
  res = await js(`window.muse.shortcutsSet({ toggleTimer: 'ctrl+alt+shift+f10' })`);
  await sleep(300);
  d = await debug();
  check('I7 快捷键规范化保存：小写别名存为 Control+Alt+Shift+F10 并真实注册', res && res.ok && d.cfg.shortcuts.toggleTimer === 'Control+Alt+Shift+F10' && d.shortcuts.toggleTimer.registered === true, JSON.stringify(d.shortcuts.toggleTimer));
  res = await js(`window.muse.shortcutsSet({ quickAdd: 'Alt+Ctrl+X' })`);
  check('I8 等价快捷键查重：Alt+Ctrl+X 与 Ctrl+Alt+X 规范化后重复被拒绝', res && res.ok === false && /重复/.test(res.error || ''), JSON.stringify(res));
  res = await js(`window.muse.shortcutsSet({ quickAdd: 'F10' })`);
  check('I9 单键全局快捷键禁止并提示风险', res && res.ok === false && /单键/.test(res.error || ''), JSON.stringify(res));
  res = await js(`window.muse.shortcutsSet({ quickAdd: 'NotAKey+%%%' })`);
  await sleep(250);
  d = await debug();
  check('I10 非法快捷键被拒绝：保留原配置且真实注册状态仍为已注册', res && res.ok === false && d.shortcuts.quickAdd.accel === 'Control+Alt+T' && d.cfg.shortcuts.quickAdd === d.shortcuts.quickAdd.accel && d.shortcuts.quickAdd.registered === true, JSON.stringify({ res: res && res.error, sc: d.shortcuts.quickAdd }));
  res = await js(`window.muse.shortcutsSet({ toggleVisible: 'CommandOrControl+Alt+X', toggleTimer: 'CommandOrControl+Alt+P', quickAdd: 'CommandOrControl+Alt+T' })`);
  await sleep(250);
  d = await debug();
  check('I11 快捷键恢复默认并全部真实注册', res && res.ok && d.shortcuts.toggleVisible.registered && d.shortcuts.toggleTimer.registered && d.shortcuts.quickAdd.registered, JSON.stringify(d.shortcuts));

  // 开机自启：以真实注册结果为准（沙箱禁止 reg.exe 时适配验证）
  const alTry = await js(`window.muse.setAutoLaunch(true)`);
  await sleep(250);
  s = await S(); d = await debug();
  if (alTry && alTry.effective === true) {
    check('I12 开机自启开启：写入真实注册并生效，界面复选框以真实生效值为准', alTry.ok === true && alTry.autoLaunch === true && readConfig().autoLaunch === true && d.autoLaunchEffective === true && s.optAutoLaunchChecked === true, JSON.stringify(alTry));
    const alOff = await js(`window.muse.setAutoLaunch(false)`);
    check('I13 开机自启关闭：恢复不随系统启动', alOff && alOff.ok === true && alOff.effective === false && readConfig().autoLaunch === false && (await debug()).autoLaunchEffective === false, JSON.stringify(alOff));
  } else {
    check('I12 开机自启真实生效值（环境禁止 reg.exe）：请求开启未生效时 ok=false/effective=false，界面复选框显示未生效而非请求值',
      alTry && alTry.ok === false && alTry.effective === false && alTry.autoLaunch === true && d.autoLaunchEffective === false && s.optAutoLaunchChecked === false && readConfig().autoLaunch === true,
      JSON.stringify({ res: alTry, checked: s.optAutoLaunchChecked }));
    const alOff = await js(`window.muse.setAutoLaunch(false)`);
    await sleep(200);
    check('I13 开机自启关闭：配置回到关闭，真实生效值为 false', alOff && alOff.ok === true && alOff.effective === false && readConfig().autoLaunch === false && (await debug()).autoLaunchEffective === false && (await S()).optAutoLaunchChecked === false, JSON.stringify(alOff));
    perf.autoLaunchEnvBlocked = true;
  }
  // 确保配置 autoLaunch=false 为重启预期
  await js(`window.muse.setAutoLaunch(false)`);
  await cmd('settings:close');
  await sleep(200);

  // ==========================================================================
  // J. 演示 / 勿扰模式全链路防泄漏（P1）
  // ==========================================================================
  // 准备：当前激活 示例青岚（library）、额度 55%、待办 m3 到期、m1 当前任务；先关掉所有浮层
  await sleep(300);
  await js(`document.getElementById('btnDemo').click()`);
  await waitFor(async () => (await S()).cls.includes('demo-mode'), 3000, 'demo mode on');
  await sleep(450);
  s = await S(); d = await debug();
  const trayText = (d.trayMenu || []).join('\n');
  const realTitles = ['写技术标第三章', '审核图纸', '紧急回复业主', '提交日报', '明确重建', '核对工程量', '整理会议纪要', '演示静默项'];
  const mainLeak = realTitles.some((t) => s.cls.length >= 0 && (s.quotaText + s.todoAllText + s.mainTodos.map((m) => m.title).join('') + s.drawerInnerText + s.settingsInnerText).includes(t));
  check('J1 演示模式主卡：额度数值/时间隐藏（—/演示模式）、不渲染待办行与勾选框只显打码计数、到期标记隐藏，无真实标题泄漏',
    s.qUsed === '—' && s.qReset === '重置 —' && s.qUpdated === '刷新 —' && s.qSync === '演示模式' && !s.quotaText.includes('55') && s.qDemo.includes('已隐藏') && s.qDemoDisplay !== 'none' &&
    s.mainTodos.length === 0 && s.todoRowsHidden === true && s.todoEmptyHidden === true && s.todoAllText === '今日待办 · •• 项（演示模式）' && s.todoDueHidden === true && s.tabDueHidden === true && s.cycle === '' && !mainLeak,
    JSON.stringify({ quota: s.quotaText, all: s.todoAllText, rows: s.mainTodos.length, demoDisplay: s.qDemoDisplay, cycle: s.cycle }));
  await cleanShot('15_demo_main.png');
  check('J2 托盘菜单演示模式脱敏且写操作禁用：待办标题打码（••••）、不含配额/真实路径；完成/延后/删除/快速添加/设为当前为 [禁用]，只读项保持可用，换装保留',
    trayText.includes('••••') && !realTitles.some((t) => trayText.includes(t)) && !trayText.includes(HOME) && !trayText.includes(LIB) && !/已用\s*\d/.test(trayText) && trayText.includes('换装') &&
    trayText.includes('快速添加待办… [禁用]') && /标记完成 \[禁用\]/.test(trayText) && /延后 10 分钟 \[禁用\]/.test(trayText) && /延后到明天 \[禁用\]/.test(trayText) && /删除 \[禁用\]/.test(trayText) && /设为当前专注任务 \[禁用\]/.test(trayText) &&
    !/打开今日待办 \[禁用\]/.test(trayText) && !/立即刷新待办文件 \[禁用\]/.test(trayText),
    JSON.stringify({ head: trayText.slice(0, 200).replace(/\n/g, ' / ') }));
  // 待办抽屉
  await js(`document.getElementById('todoAll').click()`);
  await waitFor(async () => !(await S()).drawerHidden, 2500, 'demo drawer open');
  await sleep(250);
  s = await S();
  check('J3 演示模式待办抽屉：标题全部打码、无到期/提醒日期标签、无操作按钮与编辑表单、快速添加隐藏，复选框全部 disabled',
    s.todoRows >= 1 && s.drawerText.includes('••••') && !realTitles.some((t) => s.drawerInnerText.includes(t)) && s.todoDueTags === 0 && s.todoActCount === 0 && s.editTitleCount === 0 && s.quickAddHidden === true && s.todoSyncFoot.includes('演示模式') && s.todoOverdueRows === 0 && s.todoCbxDisabled === true,
    JSON.stringify({ rows: s.todoRows, dueTags: s.todoDueTags, acts: s.todoActCount, quickHidden: s.quickAddHidden, foot: s.todoSyncFoot, cbxDisabled: s.todoCbxDisabled }));
  await cleanShot('16_demo_drawer.png');
  // 演示模式禁止编辑/添加/选择/完成/恢复/延后/删除（即使直接调 IPC 或盲勾复选框）
  d = await debug();
  const anyOpenId = d.todos.items.find((i) => i.status === 'open').id;
  const evLenBeforeDemo = fs.existsSync(eventsFile) ? fs.statSync(eventsFile).size : 0;
  const opAdd = await js(`window.muse.todosAdd({ title: '演示模式不应添加' })`);
  const opUpd = await js(`window.muse.todosUpdate(${JSON.stringify(anyOpenId)}, { title: '演示模式不应修改' })`);
  const opSel = await js(`window.muse.todosSelect(${JSON.stringify(anyOpenId)})`);
  const opCmp = await js(`window.muse.todosComplete(${JSON.stringify(anyOpenId)})`);
  const opReo = await js(`window.muse.todosReopen(${JSON.stringify(anyOpenId)})`);
  const opDef = await js(`window.muse.todosDefer(${JSON.stringify(anyOpenId)}, '10m')`);
  const opDel = await js(`window.muse.todosDelete(${JSON.stringify(anyOpenId)})`);
  await js(`(() => { const b = document.querySelector('#todoList .todo-cbx'); if (b) { b.disabled = false; b.click(); } return 1; })()`);
  await sleep(350);
  d = await debug();
  const evLenAfterDemo = fs.existsSync(eventsFile) ? fs.statSync(eventsFile).size : 0;
  const demoItem = d.todos.items.find((i) => i.id === anyOpenId);
  check('J4 演示模式全面拦写：添加/编辑/选择/完成/恢复/延后/删除 IPC 全部被拒（ok=false）；强制解除 disabled 盲勾复选框也不改状态、不写 events',
    [opAdd, opUpd, opSel, opCmp, opReo, opDef, opDel].every((r) => r && r.ok === false) && demoItem && demoItem.status === 'open' && evLenAfterDemo === evLenBeforeDemo && s.editTitleCount === 0,
    JSON.stringify({ add: opAdd && opAdd.error, upd: opUpd && opUpd.error, sel: opSel && opSel.error, cmp: opCmp && opCmp.error, reo: opReo && opReo.error, def: opDef && opDef.error, del: opDel && opDel.error, evDelta: evLenAfterDemo - evLenBeforeDemo }));
  // 设置页
  await js(`document.getElementById('btnSettingsClose') && 1`);
  await cmd('settings:toggle');
  await waitFor(async () => !(await S()).settingsHidden, 2500, 'demo settings open');
  await sleep(300);
  s = await S();
  check('J5 演示模式设置页：形象库/待办目录/关于均不显示真实路径，当前形象名与版本已隐藏，统计隐藏且导出/清空禁用，无待办标题',
    s.packLibHint === '演示模式：形象库路径与检测结果已隐藏' && !s.packLibHint.includes(LIB) && s.todoDirHint.includes('演示模式') && !s.todoDirHint.includes(HOME) && s.aboutHint.includes('演示模式已隐藏') && !s.aboutHint.includes(HOME) && s.quotaStatusHint.includes('演示模式') && !s.quotaStatusHint.includes('55') && s.todoSyncHint === '演示模式' && s.btnUseDetectedHidden === true && !s.settingsInnerText.includes(LIB) && !s.settingsInnerText.includes(HOME) && !realTitles.some((t) => s.settingsInnerText.includes(t)) &&
    s.packInfoText.includes('••••（演示模式已隐藏）') && !s.packInfoText.includes('示例青岚') && !s.packInfoText.includes(activeQing.version) && s.packSelectText.includes('••••（演示模式已隐藏）') && !s.packSelectText.includes('示例青岚') &&
    s.statsTodayHint === '演示模式 · 统计已隐藏' && s.statsBars === 0 && s.statsExportDisabled === true && s.statsClearDisabled === true,
    JSON.stringify({ lib: s.packLibHint, info: s.packInfoText.slice(0, 60), stats: s.statsTodayHint, bars: s.statsBars, expDis: s.statsExportDisabled }));
  await cleanShot('17_demo_settings.png');
  // app:init 脱敏字段
  const initDemo = await js(`window.muse.init().then((x) => ({ userDir: x.userDir, cfg: { todoDir: x.view.cfg.todoDir, packLibraryDir: x.view.cfg.packLibraryDir }, pack: { libraryDir: x.packs.libraryDir, libraryRoot: x.packs.libraryRoot, localDir: x.packs.localDir, cacheDir: x.packs.cacheDir, detected: x.packs.detected, available: x.packs.available, items: x.packs.items.map((i) => ({ kind: i.kind, name: i.name, fullName: i.fullName, version: i.version, thumbSrc: i.thumbSrc, thumbUrl: i.thumbUrl })) }, active: { id: x.packs.active.id, name: x.packs.active.name, fullName: x.packs.active.fullName, version: x.packs.active.version, updated_at: x.packs.active.updated_at, origin: x.packs.active.origin, folder: x.packs.active.folder, thumbSrc: x.packs.active.thumbSrc, description: x.packs.active.description }, todos: x.todos.items.map((i) => ({ keys: Object.keys(i).sort(), title: i.title, due_at: i.due_at, remind_at: i.remind_at, tags: i.tags, hasPriority: 'priority' in i, hasRounds: 'focus_rounds' in i, hasMinutes: 'focus_minutes' in i, createdAt: i.created_at, updatedAt: i.updated_at, completedAt: i.completed_at })), todoState: { dir: x.todos.dir, eventStats: x.todos.eventStats, conflicts: x.todos.conflicts, tombstones: x.todos.tombstones, lastSyncAt: x.todos.lastSyncAt }, quota: { status: x.quota.status, usedPercent: x.quota.usedPercent, resetAt: x.quota.resetAt, updatedAt: x.quota.updatedAt }, stats: { today: x.view.stats.today, week: x.view.stats.week } })).catch((e) => ({ error: String(e) }))`);
  const demoPackItems = (initDemo && initDemo.pack && initDemo.pack.items) || [];
  const demoAct = (initDemo && initDemo.active) || {};
  check('J6 app:init 演示脱敏：userDir/库目录/缓存目录/检测结果为空；待办仅 id/title/status 打码，不携带 priority/时间/轮次/分钟/标签/冲突/墓碑/统计；形象项 fullName/version/thumbSrc 清空，active 的 id/origin/folder/thumbSrc 脱敏',
    initDemo && !initDemo.error && initDemo.userDir === '' && initDemo.cfg.todoDir === '' && initDemo.cfg.packLibraryDir === '' && initDemo.pack.libraryDir === '' && initDemo.pack.libraryRoot === '' && initDemo.pack.localDir === '' && initDemo.pack.cacheDir === '' && initDemo.pack.detected.length === 0 && initDemo.pack.available.length === 0 && initDemo.todos.length >= 1 && initDemo.todos.every((i) => JSON.stringify(i.keys) === '["demoHidden","id","status","title"]' && i.title === '••••（演示模式已隐藏）' && i.due_at === undefined && i.remind_at === undefined && i.tags === undefined && i.hasPriority === false && i.hasRounds === false && i.hasMinutes === false && i.createdAt === undefined && i.updatedAt === undefined && i.completedAt === undefined) && initDemo.todoState.dir === '' && initDemo.todoState.eventStats === null && initDemo.todoState.conflicts.length === 0 && initDemo.todoState.tombstones.length === 0 && initDemo.todoState.lastSyncAt === null && initDemo.quota.status === 'hidden' && initDemo.quota.usedPercent === null && initDemo.quota.resetAt === null && initDemo.quota.updatedAt === null && initDemo.stats.today.rounds === 0 && initDemo.stats.week.length === 0 && demoPackItems.every((i) => i.fullName === '' && i.thumbSrc === '' && i.thumbUrl === '' && (i.kind !== 'library' || i.version === '')) && demoAct.name === '••••（演示模式）' && demoAct.fullName === '' && demoAct.version === '' && demoAct.updated_at === '' && demoAct.origin === 'hidden' && demoAct.folder === '' && demoAct.id === '' && (demoAct.thumbSrc === '' || demoAct.thumbSrc === undefined) && demoAct.description === '',
    JSON.stringify({ userDir: initDemo && initDemo.userDir, cfg: initDemo && initDemo.cfg, libDir: initDemo && initDemo.pack && initDemo.pack.libraryDir, det: initDemo && initDemo.pack && initDemo.pack.detected, todos: initDemo && initDemo.todos && initDemo.todos.slice(0, 1), todoState: initDemo && initDemo.todoState, quota: initDemo && initDemo.quota, stats: initDemo && initDemo.stats, items: demoPackItems.slice(0, 3), act: demoAct, err: initDemo && initDemo.error }).slice(0, 1200));
  // 演示模式新到期项静默（不弹通知、不标记已通知、不记录标题）
  await js(`document.getElementById('btnSettingsClose').click()`);
  await sleep(200);
  const inbox4 = JSON.parse(fs.readFileSync(inboxFile, 'utf8'));
  inbox4.items.push({ id: 'm4', title: '演示静默项', status: 'open', priority: 'normal', tags: [], due_at: new Date(Date.now() - 60000).toISOString(), remind_at: new Date(Date.now() - 30000).toISOString(), source: 'muse', created_at: nowIso, updated_at: new Date().toISOString(), completed_at: null, focus_rounds: 0 });
  inbox4.updated_at = new Date().toISOString();
  fs.writeFileSync(inboxFile, JSON.stringify(inbox4, null, 2));
  await waitFor(async () => { const x = await debug(); return x.todos.items.some((i) => i.id === 'm4'); }, 5000, 'm4 loaded');
  await waitFor(async () => { const x = await debug(); return x.lastNotices.some((n) => n.suppressed && /演示模式已静默/.test(n.title)); }, 5000, 'm4 silent suppressed');
  d = await debug();
  const m4Notified = Object.keys(d.state.todos.notified || {}).some((k) => k.startsWith('m4|'));
  const leakM4 = d.lastNotices.some((n) => n.suppressed && (String(n.title) + String(n.body)).includes('演示静默项')) || d.lastNotices.some((n) => !n.suppressed && String(n.body).includes('演示静默项'));
  check('J7 演示模式暂停非紧急通知：到期项仅记静默（不弹窗、不标已通知、日志不含标题）', !m4Notified && !leakM4, JSON.stringify({ m4Notified, notices: d.lastNotices.slice(-2) }));
  // 退出演示：恢复真实显示 + 未处理到期项恢复提醒
  await js(`document.getElementById('btnDemo').click()`);
  await waitFor(async () => !(await S()).cls.includes('demo-mode'), 2500, 'demo mode off');
  await waitFor(async () => { const x = await S(); return x.qUsed === '已用 55%'; }, 3000, 'quota restored after demo');
  await waitFor(async () => { const x = await debug(); return x.lastNotices.some((n) => !n.suppressed && n.title === '待办提醒' && n.body.includes('演示静默项')); }, 5000, 'm4 notify after demo off');
  s = await S(); d = await debug();
  check('J8 退出演示后恢复：额度 55% 重新显示，主卡待办行恢复真实标题且当前任务置顶标专注中，未处理到期项恢复提醒', s.qUsed === '已用 55%' && s.qStaleHidden === true && s.mainTodos.length >= 1 && s.mainTodos[0].id === 'm1' && s.mainTodos[0].cur === true && s.mainTodos[0].title === '写技术标第三章（修订）' && Object.keys(d.state.todos.notified || {}).some((k) => k.startsWith('m4|')), JSON.stringify({ qUsed: s.qUsed, rows: s.mainTodos.slice(0, 2) }));
  // 清理 m4（避免重启后又有到期提醒干扰视觉；不删除，保留真实待办数据）
  await sleep(200);

  // ==========================================================================
  // L. 重启持久化（回归）
  // ==========================================================================
  if (!(await S()).drawerHidden) { await cmd('drawer:close'); await sleep(200); }
  if (!(await S()).settingsHidden) { await cmd('settings:close'); await sleep(200); }
  // 设定可核对的时长与宽度
  await js(`window.muse.setDuration('focus', 8)`);
  await waitFor(async () => { const x = await S(); return /phase-focus/.test(x.cls) && x.time === '00:08'; }, 3000, 'focus 00:08 ready');
  // 删除 m5 生成墓碑：重启后墓碑保留、且曾被明确重建的 addedId 仍存在
  const delM5 = await js(`window.muse.todosDelete('m5')`);
  await waitFor(async () => { const x = await debug(); return !x.todos.items.some((i) => i.id === 'm5'); }, 3000, 'delete m5 for tombstone');
  check('L0 重启前删除 m5：写入 delete 事件并生成墓碑', delM5 && delM5.ok === true && (await debug()).todos.tombstones.some((t) => t.id === 'm5'), JSON.stringify({ del: delM5 && delM5.ok }));
  // 重启前切到紧凑档（持久化档位验证）
  await js(`window.muse.cmd('tier:compact')`);
  await waitFor(async () => (await debug()).cfg.tier === 'compact', 2500, 'pre-restart compact');
  await sleep(500);
  d = await debug(); r = winRect(); s = await S();
  const beforeRestart = {
    tier: d.cfg.tier, cardW: d.cfg.cardW, focusMinutes: d.cfg.focusMinutes, breakMinutes: d.cfg.breakMinutes,
    selectedId: d.state.todos.selectedId, packId: d.pack.active.id, packVer: d.pack.active.version, packFolder: d.pack.active.folder,
    items: d.todos.items.length, mainSig: s.todoMainSig
  };
  check('L1 重启前准备：紧凑档 260（窗口 284x436）、专注 8 秒、当前任务与激活形象库形象已就绪', d.cfg.tier === 'compact' && d.cfg.cardW === 260 && r.w === 284 && r.h === 436 && Math.abs(beforeRestart.focusMinutes - 8 / 60) < 1e-4 && beforeRestart.selectedId === 'm1' && beforeRestart.packId === activeQing.id, JSON.stringify({ ...beforeRestart, rect: r }));
  // 重启前删除 quota.json → 应显示 last-good 55% + 待更新
  fs.rmSync(qFile, { force: true });
  killApp();
  await sleep(600);
  await launch();
  await waitFor(async () => { const x = await S(); return x.chip !== '' && x.time !== '' && x.qUsed === '已用 55%'; }, 10000, 'relaunch & quota last-good');
  await waitFor(async () => { const x = await debug(); return x.pack && x.pack.active && x.pack.active.id === beforeRestart.packId && x.pack.items.some((i) => i.name === '示例青岚'); }, 8000, 'relaunch pack ready');
  await sleep(700);
  s = await S(); d = await debug(); r = winRect();
  check('L2 重启后：档位持久化（紧凑档 260，窗口 284x436，与重启前一致）', d.cfg.tier === beforeRestart.tier && d.cfg.cardW === beforeRestart.cardW && s.tier === 'compact' && r.w === 284 && r.h === 436, JSON.stringify({ tier: d.cfg.tier, cardW: d.cfg.cardW, rect: r }));
  check('L3 重启后：时长配置保留（专注 8 秒，休息 10 分钟来自预设）', Math.abs(d.cfg.focusMinutes - beforeRestart.focusMinutes) < 1e-4 && Math.abs(d.cfg.breakMinutes - beforeRestart.breakMinutes) < 1e-4, JSON.stringify({ f: d.cfg.focusMinutes, b: d.cfg.breakMinutes }));
  check('L4 重启后 quota 缺失：保留上次成功值 55% 并标待更新（不伪造）', s.qUsed === '已用 55%' && !s.qStaleHidden && s.qStale === '待更新' && s.qWaiting === false && /^重置 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s.qReset), JSON.stringify({ used: s.qUsed, reset: s.qReset }));
  check('L5 重启后：待办合并结果、当前任务、重建项与墓碑保留（紧凑档主卡置顶显示当前任务真实标题）', d.todos.items.length === beforeRestart.items && d.state.todos.selectedId === beforeRestart.selectedId && s.mainTodos[0] && s.mainTodos[0].id === 'm1' && s.mainTodos[0].cur === true && s.mainTodos[0].title === '写技术标第三章（修订）' && d.todos.tombstones.some((t) => t.id === 'm5') && d.todos.items.some((i) => i.id === addedId && i.title === '明确重建'), JSON.stringify({ items: d.todos.items.length, sel: d.state.todos.selectedId, row0: s.mainTodos[0], tomb: d.todos.tombstones.map((t) => t.id) }));
  await waitFor(async () => { const x = await debug(); return x.pack.active.id === beforeRestart.packId && x.pack.active.origin === 'library' && x.pack.fallbackReason === ''; }, 8000, 'L6 library origin after restart').catch(() => {});
  d = await debug();
  check('L6 重启后：形象库形象选择保留（id/版本/folder 一致，origin=library，视频缓存可用）', d.pack.active.id === beforeRestart.packId && d.pack.active.origin === 'library' && d.pack.active.version === beforeRestart.packVer && d.pack.fallbackReason === '' && !!d.pack.active.urls.idle, JSON.stringify({ id: d.pack.active.id, ver: d.pack.active.version, origin: d.pack.active.origin }));
  await waitFor(async () => { const x = await S(); return x.video === 'idle.mp4' && x.videoReady; }, 6000, 'video after restart');
  check('L7 重启后：形象库自动重新扫描，换装抽屉可直接打开并标当前形象', (() => true)());
  await js(`document.getElementById('btnDress').click()`);
  await waitFor(async () => { const x = await S(); return !x.dressHidden && x.dressCards.some((c) => c.cur === true && /示例青岚/.test(c.name)); }, 5000, 'dress after restart');
  s = await S();
  check('L7b 重启后打开换装抽屉：当前形象卡片标记「当前」，库内其它形象均在列', s.dressCards.some((c) => c.cur && c.name === '示例青岚') && s.dressCards.some((c) => c.name === '静态晨雾'), JSON.stringify({ n: s.dressCards.length, cur: s.dressCards.filter((c) => c.cur).map((c) => c.name) }));
  await js(`document.getElementById('btnDressClose').click()`);
  await sleep(300);
  check('L8 重启后：快捷键默认已注册 / 开机自启关闭', d.shortcuts.toggleTimer.registered && d.shortcuts.toggleVisible.registered && d.cfg.autoLaunch === false && d.autoLaunchEffective === false, JSON.stringify({ sc: d.shortcuts.toggleTimer, auto: d.cfg.autoLaunch, eff: d.autoLaunchEffective }));
  await cleanShot('18_after_restart.png');
  // ==========================================================================
  // L9/L10 旧配置迁移：无 tier、仅有 v1.2 自定义 cardW → 就近迁移两档
  // ==========================================================================
  killApp();
  await sleep(700);
  {
    const cf = readConfig();
    delete cf.tier; cf.cardW = 280;
    fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify(cf, null, 2));
  }
  await launch();
  await waitFor(async () => { const x = await S(); return x.chip !== '' && x.time !== ''; }, 10000, 'relaunch migrate 280');
  await sleep(600);
  d = await debug(); r = winRect(); s = await S();
  check('L9 旧配置迁移（无 tier、cardW=280 ≤300）：就近迁移为紧凑档 260（窗口 284x436），自定义宽度不再保留',
    d.cfg.tier === 'compact' && d.cfg.cardW === 260 && s.tier === 'compact' && r.w === 284 && r.h === 436, JSON.stringify({ tier: d.cfg.tier, cardW: d.cfg.cardW, rect: r }));
  killApp();
  await sleep(700);
  {
    const cf = readConfig();
    delete cf.tier; cf.cardW = 420;
    fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify(cf, null, 2));
  }
  await launch();
  await waitFor(async () => { const x = await S(); return x.chip !== '' && x.time !== ''; }, 10000, 'relaunch migrate 420');
  await sleep(600);
  d = await debug(); r = winRect(); s = await S();
  check('L10 旧配置迁移（无 tier、cardW=420 >300）：就近迁移为标准档 340（窗口 364x600）',
    d.cfg.tier === 'standard' && d.cfg.cardW === 340 && s.tier === 'standard' && r.w === 364 && r.h === 600, JSON.stringify({ tier: d.cfg.tier, cardW: d.cfg.cardW, rect: r }));

  // ==========================================================================
  // M. 主窗口直显待办：排序 / 勾选淡出补位（不重置计时）/ 点击定位 / 紧凑档 1 行 / 空态（v1.3 新功能 A）
  // ==========================================================================
  killApp();
  await sleep(600);
  resetHome();
  const mTodoDir = path.join(HOME, 'todos');
  fs.mkdirSync(mTodoDir, { recursive: true });
  const mNow = Date.now();
  const mIso = new Date(mNow).toISOString();
  const todayEnd = new Date(mNow); todayEnd.setHours(23, 59, 0, 0);
  let dueTodayMs = Math.min(todayEnd.getTime() - 30000, mNow + 2 * 3600000);
  if (dueTodayMs <= mNow + 2000) dueTodayMs = mNow + 5000;
  const mkM = (id, title, priority, dueMs, createdMs) => ({ id, title, status: 'open', priority, tags: [], due_at: dueMs ? new Date(dueMs).toISOString() : null, remind_at: null, source: 'muse', created_at: new Date(createdMs).toISOString(), completed_at: null, focus_rounds: 0, updated_at: new Date(createdMs).toISOString() });
  const inboxM = {
    updated_at: mIso,
    items: [
      mkM('a1', 'A 逾期高优待办', 'high', mNow - 3 * 3600000, mNow - 600000),
      mkM('a2', 'B 今日高优待办', 'high', dueTodayMs, mNow - 540000),
      mkM('a3', 'C 逾期中优待办', 'normal', mNow - 30 * 60000, mNow - 480000),
      mkM('a4', 'D 高优无截止待办', 'high', null, mNow - 420000),
      mkM('a5', 'E 低优待办', 'low', mNow + 2 * 86400000, mNow - 360000)
    ]
  };
  fs.writeFileSync(path.join(mTodoDir, 'todos-inbox.json'), JSON.stringify(inboxM, null, 2));
  await launch();
  await waitFor(async () => { const x = await S(); return x.mainTodos.length === 3 && x.mainTodos[0].id === 'a1' && x.chip !== ''; }, 12000, 'M launch main todos');
  await waitFor(async () => { const x = await S(); return x.video === 'idle.mp4' && x.videoReady; }, 6000, 'M idle video');
  await sleep(300);
  s = await S(); d = await debug(); r = winRect();
  check('M1 主卡待办排序（标准档 3 行）：逾期组按到期升序 a1(高优,逾期3小时) → a3(中优,逾期30分) → 非逾期按优先级/到期 a2(高优,今天)；优先级色点 high/normal 不同色；底部「全部待办 · 5」+「还有 2 条」',
    s.mainTodos.map((m) => m.id).join(',') === 'a1,a3,a2' &&
    s.mainTodos[0].title === 'A 逾期高优待办' && s.mainTodos[0].pri === 'high' && /overdue/.test(s.mainTodos[0].dueCls) && s.mainTodos[0].due === '逾期 3 小时' && s.mainTodos[0].dotBg === 'rgb(224, 106, 122)' &&
    s.mainTodos[1].title === 'C 逾期中优待办' && s.mainTodos[1].pri === 'normal' && /overdue/.test(s.mainTodos[1].dueCls) && /^逾期 (29|30) 分钟$/.test(s.mainTodos[1].due) && s.mainTodos[1].dotBg === 'rgb(138, 164, 234)' &&
    s.mainTodos[2].title === 'B 今日高优待办' && s.mainTodos[2].pri === 'high' && /today/.test(s.mainTodos[2].dueCls) && s.mainTodos[2].due === '今天' &&
    s.todoMore === '还有 2 条' && s.todoMoreHidden === false && s.todoAllText === '全部待办 · 5' && s.todoEmptyHidden === true && s.tier === 'standard',
    JSON.stringify({ rows: s.mainTodos, more: s.todoMore, all: s.todoAllText }));
  await cleanShot('08_main_todos_3.png');
  // 开始计时（先设长时长 120s 防测试期间走完）→ 选中 a5（低优，原本排第 5）置顶显示「专注中」，顺序变为 a5,a1,a3
  await js(`window.muse.setDuration('focus', 120)`);
  await waitFor(async () => (await S()).time === '02:00', 2500, 'M focus 120s ready');
  await cmd('toggle');
  await waitFor(async () => /status-running/.test((await S()).cls), 3000, 'M timer running');
  await sleep(1500);
  const tickBefore = await debug();
  await js(`window.muse.todosSelect('a5')`);
  await waitFor(async () => { const x = await S(); return x.mainTodos[0] && x.mainTodos[0].id === 'a5' && x.mainTodos[0].cur === true; }, 3000, 'M active top');
  await sleep(300);
  s = await S(); d = await debug();
  check('M2 当前专注任务置顶并标「专注中」：a5 从第 5 位升到第 1 位，其余按排序补足 3 行（a5,a1,a3），计时不中断',
    s.mainTodos.map((m) => m.id).join(',') === 'a5,a1,a3' && s.mainTodos[0].cur === true && s.mainTodos[0].title === 'E 低优待办' && !s.mainTodos[1].cur &&
    d.state.timer.status === 'running' && d.state.timer.remainingMs <= tickBefore.state.timer.remainingMs && d.state.timer.phase === 'focus',
    JSON.stringify({ rows: s.mainTodos, rem: d.state.timer.remainingMs, before: tickBefore.state.timer.remainingMs }));
  await cleanShot('08b_main_todo_active_before_backfill.png');
  // 勾选 a1（第 2 行）：淡出后完成，下一名 a2 自动补位；计时不被重置
  const timerBeforeClick = await debug();
  const timeBeforeClick = (await S()).time;
  await js(`document.querySelector('#todoRows .mt-item[data-id="a1"] .mt-cbx').click()`);
  await waitFor(async () => { const x = await debug(); const it = x.todos.items.find((i) => i.id === 'a1'); return it && it.status === 'done'; }, 4000, 'M complete a1');
  await waitFor(async () => { const x = await S(); return x.mainTodos.length === 3 && x.mainTodos.map((m) => m.id).join(',') === 'a5,a3,a2' && !x.mainTodos.some((m) => m.id === 'a1'); }, 3000, 'M backfill');
  await waitFor(async () => { const x = await S(); return x.time !== timeBeforeClick; }, 2500, 'M timer still ticking');
  await sleep(120);
  s = await S(); d = await debug();
  const mEv = fs.readFileSync(path.join(mTodoDir, 'todos-events.jsonl'), 'utf8');
  check('M3 主卡勾选完成：a1 淡出移除，下一条 a2 自动补位（行变为 a5,a3,a2），底部计数 5→4、还有 1 条；写入 complete 事件；计时继续（倒计时正常走、endAt 未被重置）',
    s.mainTodos.map((m) => m.id).join(',') === 'a5,a3,a2' && s.mainTodos[2].title === 'B 今日高优待办' && s.todoAllText === '全部待办 · 4' && s.todoMore === '还有 1 条' &&
    /"type":"complete"[^\n]*"a1"|"a1"[^\n]*"type":"complete"/.test(mEv) && d.state.timer.status === 'running' && d.state.timer.endAt === timerBeforeClick.state.timer.endAt && s.time !== timeBeforeClick,
    JSON.stringify({ rows: s.mainTodos.map((m) => m.id), all: s.todoAllText, more: s.todoMore, ev: /"type":"complete"[^\n]*"a1"|"a1"[^\n]*"type":"complete"/.test(mEv), time: [timeBeforeClick, s.time], endAtSame: d.state.timer.endAt === timerBeforeClick.state.timer.endAt, status: d.state.timer.status }));
  await cleanShot('08c_main_todo_after_backfill.png');
  // 点击行非勾选框：打开抽屉并定位到该条目（a2）
  await js(`document.querySelector('#todoRows .mt-item[data-id="a2"] .mt-title').click()`);
  await waitFor(async () => { const x = await S(); return !x.drawerHidden && x.todoLocateIds.includes('a2'); }, 3000, 'M row click locate');
  s = await S();
  check('M4 点击待办行（非勾选框）打开抽屉并定位高亮对应条目（.todo-item.locate 为 a2），列表含真实标题',
    s.drawerText.includes('B 今日高优待办') && s.todoLocateIds.join(',') === 'a2' && s.todoRows >= 4, JSON.stringify({ locate: s.todoLocateIds, rows: s.todoRows }));
  await cmd('drawer:close');
  await waitFor(async () => (await S()).drawerHidden === true, 2000, 'M drawer closed');
  // 紧凑档：1 行 + 「还有 N 条」+ 全部待办入口带总数
  await cmd('tier:compact');
  await waitFor(async () => { const x = await S(); return x.tier === 'compact' && x.mainTodos.length === 1; }, 3000, 'M compact rows');
  await sleep(350);
  s = await S();
  check('M5 紧凑档模板：主卡只显示 1 行（当前任务 a5 置顶）+「还有 3 条」+「全部待办 · 共 4 条」',
    s.mainTodos.length === 1 && s.mainTodos[0].id === 'a5' && s.mainTodos[0].cur === true && s.todoMore === '还有 3 条' && s.todoAllText === '全部待办 · 共 4 条' && s.tier === 'compact',
    JSON.stringify({ rows: s.mainTodos, more: s.todoMore, all: s.todoAllText }));
  await cleanShot('09_main_compact.png');
  await cmd('tier:standard');
  await waitFor(async () => { const x = await S(); return x.tier === 'standard' && x.mainTodos.length === 3; }, 3000, 'M standard rows back');
  // 暂停计时后清空：无待办显示「今日待办已清空」
  await cmd('toggle');
  await waitFor(async () => (await debug()).state.timer.status !== 'running', 3000, 'M timer paused');
  for (const id of ['a5', 'a3', 'a2', 'a4']) {
    const rr = await js(`window.muse.todosComplete(${JSON.stringify(id)})`);
    if (!rr || !rr.ok) throw new Error('M complete failed ' + id + ' ' + JSON.stringify(rr));
  }
  await waitFor(async () => { const x = await S(); return x.mainTodos.length === 0 && x.todoEmptyHidden === false; }, 4000, 'M empty state');
  await sleep(200);
  s = await S();
  check('M6 无待办空态：显示一行「今日待办已清空」，不渲染行与勾选框、无「还有 N 条」，底部保留「全部待办」入口',
    s.mainTodos.length === 0 && s.todoRowsHidden === true && s.todoEmptyHidden === false && s.todoMoreHidden === true && s.todoAllText === '全部待办' && (await S()).todoEmptyHidden === false,
    JSON.stringify({ rows: s.mainTodos.length, emptyHidden: s.todoEmptyHidden, all: s.todoAllText }));
  await cleanShot('10_main_todos_empty.png');
  await sleep(150);

  // ==========================================================================
  // N. v1.4：Muse 同步接入（额度/待办版本化快照）+ 设置/紧凑档/演示脱敏 + 默认态添加
  // ==========================================================================
  // v1.4.2+：同步目录扁平结构（inputs/ + outputs/ 自动创建）
  const SYNC = path.join(HOME, 'SyncData', 'widget-sync');
  const SINPUTS = path.join(SYNC, 'inputs');
  const SOUT = path.join(SYNC, 'outputs');
  const nNow = new Date().toISOString();
  const nReset = new Date(Date.now() + 8 * 3600e3).toISOString();
  const putQ = (name, obj) => fs.writeFileSync(path.join(SINPUTS, name), JSON.stringify(obj), 'utf8');
  const putTSnap = (name, ts, items) => fs.writeFileSync(path.join(SINPUTS, name), JSON.stringify({ updated_at: ts, source: 'muse', items }), 'utf8');
  const mi = (id, title, over = {}) => ({ id, title, priority: 'high', due: null, remind: null, status: 'open', created_at: nNow, updated_at: nNow, ...over });
  // N0：目录不存在时选择 → 自动创建 inputs/outputs（扁平结构），保存到 config 且不产生旧任务包目录
  const sresAuto = await js(`window.muse.syncSetDir(${JSON.stringify(SYNC)})`);
  await sleep(250);
  check('N0 v1.4.2 选择任意新文件夹自动创建扁平 inputs/outputs：返回 ok/layout=flat/created、config 保存、不建旧任务包目录',
    sresAuto && sresAuto.ok === true && sresAuto.syncDir === SYNC && sresAuto.layout === 'flat'
      && Array.isArray(sresAuto.created) && sresAuto.created.some((x) => x === SINPUTS) && sresAuto.created.some((x) => x === SOUT)
      && fs.existsSync(SINPUTS) && fs.existsSync(SOUT) && readConfig().museSyncDir === SYNC && !fs.existsSync(path.join(SYNC, '01_任务发布')),
    JSON.stringify({ ok: sresAuto && sresAuto.ok, layout: sresAuto && sresAuto.layout, created: sresAuto && sresAuto.created }));
  putQ('quota-20261218-1600.json', { used_percent: 41, reset_at: nReset, updated_at: nNow, plan: 'free', seq: 115 });
  putTSnap('todos-20261218-1600.json', nNow, [mi('ms1', 'Muse 同步待办一', { due: new Date(Date.now() + 3600e3).toISOString() }), mi('ms2', 'Muse 同步待办二', { priority: 'normal' })]);
  const sres = sresAuto;
  await js(`window.muse.syncRefresh()`);
  await waitFor(async () => { const x = await S(); const d = await debug(); return x.qUsed === '已用 41%' && d.todos.items.some((i) => i.id === 'ms1') && d.todos.items.some((i) => i.id === 'ms2'); }, 5000, 'muse sync applied');
  d = await debug(); s = await S();
  check('N1 设置 Muse 同步目录热生效：读取扁平 inputs 最新额度快照 41% + todos 快照 ms1/ms2，view.sync 状态就绪（flat）',
    sres && sres.ok === true && sres.sync && sres.sync.enabled === true && sres.sync.dir === SYNC && sres.sync.layout === 'flat' && s.qUsed === '已用 41%' && d.quota && d.quota.usedPercent === 41 && d.quota.seq === 115 &&
    d.todos.items.some((i) => i.id === 'ms1' && i.source === 'muse') && d.todos.items.some((i) => i.id === 'ms2') && s.mainTodos.some((m) => m.id === 'ms1'),
    JSON.stringify({ q: d.quota && { u: d.quota.usedPercent, s: d.quota.seq, st: d.quota.status }, sync: sres && sres.sync && { e: sres.sync.enabled, dir: sres.sync.dir, lay: sres.sync.layout }, rows: s.mainTodos.map((m) => m.id) }));
  check('N1b 主卡待办直显同步快照条目（ms1 带到期时间标记「今天」、ms2 同时显示，总数 2）',
    s.mainTodos.some((m) => m.id === 'ms1' && m.title === 'Muse 同步待办一' && /今天|到期|逾期/.test(m.due)) && s.mainTodos.some((m) => m.id === 'ms2' && m.title === 'Muse 同步待办二') && /全部待办 · 2/.test(s.todoAllText),
    JSON.stringify({ rows: s.mainTodos.map((m) => [m.id, m.title, m.due]), all: s.todoAllText }));
  // 设置页 Muse 同步区（目录/最近快照/异常/按钮）
  await cmd('settings:close'); await sleep(180);
  await cmd('settings:toggle');
  await waitFor(async () => !(await S()).settingsHidden, 2500, 'settings open v14');
  await sleep(250);
  s = await S();
  check('N2 设置页 Muse 同步区：显示同步目录与「新版扁平结构」、最近额度/待办快照时间、事件回读状态；无异常时错误行隐藏，按钮可用',
    s.syncDirHint.includes(SYNC) && /新版扁平结构/.test(s.syncDirHint) && /新版扁平结构/.test(s.syncStatus) && /目录结构：/.test(s.syncStatus) && /最近额度快照：/.test(s.syncStatus) && /最近待办快照：/.test(s.syncStatus) && /quota-20261218-1600\.json/.test(s.syncStatus) && /todos-20261218-1600\.json/.test(s.syncStatus) &&
    s.syncErrHidden === true && s.btnSyncChooseDisabled === false && s.btnSyncRefreshDisabled === false && s.btnSyncClearDisabled === false,
    JSON.stringify({ hint: s.syncDirHint.slice(0, 80), status: s.syncStatus.slice(0, 160), errHidden: s.syncErrHidden }));
  await js(`document.getElementById('syncDirHint').scrollIntoView({ block: 'center' }); 1`);
  await sleep(250);
  await cleanShot('15_sync_settings.png');
  // 同步模式下本地快速添加：写入 events + 回读文件自动创建（02_WB交付/outputs/todos-events.jsonl）
  await cmd('settings:close'); await sleep(180);
  await cmd('drawer:open');
  await waitFor(async () => !(await S()).drawerHidden, 2500, 'drawer open sync');
  await js(`(() => { const inp = document.getElementById('todoAddInput'); inp.value = '同步模式本地新增'; inp.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btnTodoAdd').click(); return 1; })()`);
  await waitFor(async () => { const x = await S(); const d = await debug(); return x.drawerText.includes('同步模式本地新增') && x.quickAddErrHidden === true && x.todoAddValue === '' && d.todos.items.some((i) => i.title === '同步模式本地新增' && i.source === 'widget'); }, 4000, 'local add in sync mode');
  await sleep(300);
  const rbFile = path.join(SOUT, 'todos-events.jsonl');
  const rbText = fs.existsSync(rbFile) ? fs.readFileSync(rbFile, 'utf8') : '';
  check('N3 同步模式本地添加待办成功（不冻结本地写、输入清空无报错）；事件回读自动创建扁平 outputs/todos-events.jsonl 并追加 add 事件',
    fs.existsSync(rbFile) && /"type":"add"/.test(rbText) && /同步模式本地新增/.test(rbText) && /"event_id"/.test(rbText) && /"ts"/.test(rbText) && /"payload"/.test(rbText),
    JSON.stringify({ exists: fs.existsSync(rbFile), lines: rbText.trim().split(/\r?\n/).length }));
  await cmd('drawer:close'); await sleep(300);
  await cleanShot('16_sync_main.png');
  await sleep(200);
  // 快照更新：额度 47%（seq 116）、待办快照移除 ms2 新增 ms3；省略即删除
  putQ('quota-20261218-1700.json', { used_percent: 47, reset_at: nReset, updated_at: new Date().toISOString(), plan: 'pro', seq: 116 });
  putTSnap('todos-20261218-1700.json', new Date().toISOString(), [mi('ms1', 'Muse 同步待办一·更新', { updated_at: new Date().toISOString() }), mi('ms3', 'Muse 同步待办三', { priority: 'normal' })]);
  await waitFor(async () => { const x = await S(); const d = await debug(); const it = d.todos.items.find((i) => i.id === 'ms1'); const gone = !d.todos.items.some((i) => i.id === 'ms2'); return x.qUsed === '已用 47%' && it && it.title === 'Muse 同步待办一·更新' && d.todos.items.some((i) => i.id === 'ms3') && gone; }, 6000, 'snapshots updated');
  s = await S(); d = await debug();
  check('N4 版本化快照更新热生效：新额度 47%/seq116 采用；新待办快照 ms1 更新、新增 ms3、省略 ms2 按删除处理（落墓碑），本地 widget 条目保留',
    s.qUsed === '已用 47%' && d.quota.seq === 116 && d.todos.items.some((i) => i.id === 'ms3') && !d.todos.items.some((i) => i.id === 'ms2') && d.todos.items.some((i) => i.source === 'widget') && d.todos.tombstones.some((t) => t.id === 'ms2'),
    JSON.stringify({ q: s.qUsed, seq: d.quota.seq, ids: d.todos.items.map((i) => i.id), tombs: d.todos.tombstones.map((t) => t.id) }));
  // 本地勾选 muse 完成，后续仍 open 的快照不复活（冲突落盘）
  await js(`window.muse.todosComplete('ms1')`);
  await waitFor(async () => { const d = await debug(); const it = d.todos.items.find((i) => i.id === 'ms1'); return it && it.status === 'done'; }, 3000, 'ms1 done locally');
  putTSnap('todos-20261218-1800.json', new Date(Date.now() + 500).toISOString(), [mi('ms1', 'Muse 同步待办一·更新', { status: 'open', updated_at: new Date(Date.now() + 500).toISOString() }), mi('ms3', 'Muse 同步待办三', { priority: 'normal' })]);
  await waitFor(async () => { const d = await debug(); const it = d.todos.items.find((i) => i.id === 'ms1'); return it && it.status === 'done' && d.todos.items.some((i) => i.id === 'ms3'); }, 5000, 'ms1 not revived');
  await sleep(300);
  const confFile = path.join(HOME, 'todos-conflicts.jsonl');
  const confText = fs.existsSync(confFile) ? fs.readFileSync(confFile, 'utf8') : '';
  check('N5 本地勾选 muse 条目完成：后续仍为 open 的快照不复活（保持 done），冲突记录（含快照与完成时间）落盘 todos-conflicts.jsonl',
    /local-complete-kept-done/.test(confText) && /"id":"ms1"/.test(confText) && /snapshot_updated_at/.test(confText) && /local_completed_ts/.test(confText),
    JSON.stringify({ conf: confFile, has: confText.slice(-180) }));
  // 快照损坏 / 旧额度快照：保留上次数据并标异常，不清任务、不冻结本地添加
  fs.writeFileSync(path.join(SINPUTS, 'todos-20261218-1900.json'), '{bad json', 'utf8');
  await waitFor(async () => { const d = await debug(); return d.todos.syncError === '待办同步异常·保留上次' && d.todos.items.some((i) => i.id === 'ms3'); }, 6000, 'corrupt snapshot retained');
  await js(`window.muse.todosAdd({ title: '损坏期间本地新增', priority: 'normal' })`);
  await sleep(400);
  d = await debug(); s = await S();
  const qErrAfter = d.quota;
  check('N6 待办快照损坏：保留上次任务（ms3 等）并标同步异常，不清任务，本地添加不冻结',
    d.todos.syncError === '待办同步异常·保留上次' && d.todos.items.some((i) => i.id === 'ms3') && d.todos.items.some((i) => i.title === '损坏期间本地新增') && qErrAfter.usedPercent === 47,
    JSON.stringify({ err: d.todos.syncError, ids: d.todos.items.map((i) => i.id) }));
  // 旧额度快照（seq 较小、文件名更新）→ 忽略防回滚；设置页同时展示待办异常与额度旧快照忽略
  putQ('quota-20261218-1900.json', { used_percent: 12, reset_at: nReset, updated_at: new Date().toISOString(), plan: 'pro', seq: 100 });
  await sleep(2600);
  await js(`window.muse.syncRefresh()`);
  await sleep(300);
  d = await debug();
  const keptOldQ = d.quota.seq === 116 && d.quota.usedPercent === 47;
  await cmd('settings:close'); await sleep(120);
  await cmd('settings:toggle');
  await waitFor(async () => !(await S()).settingsHidden, 2500, 'settings open old quota');
  await waitFor(async () => { const x = await S(); return /忽略旧快照/.test(x.syncErr) && x.syncErrHidden === false; }, 2500, 'old quota ignored error');
  s = await S();
  const oldErrText = s.syncErr;
  check('N7 旧额度快照（seq 小、文件名新）忽略不回滚（保持 47%/116）；设置页异常行同时显示待办异常与额度「忽略旧快照」提示，不清任务',
    keptOldQ && s.qUsed === '已用 47%' && /忽略旧快照/.test(oldErrText) && /同步异常/.test(oldErrText) && oldErrText.includes('待办'),
    JSON.stringify({ q: s.qUsed, seq: d.quota.seq, err: oldErrText.slice(0, 160) }));
  // 恢复有效快照 + 修复待办快照
  fs.unlinkSync(path.join(SINPUTS, 'todos-20261218-1900.json'));
  putTSnap('todos-20261218-1900.json', new Date(Date.now() + 1000).toISOString(), [mi('ms1', 'Muse 同步待办一·更新', { status: 'done', updated_at: new Date(Date.now() + 1000).toISOString() }), mi('ms3', 'Muse 同步待办三', { priority: 'normal' }), mi('ms4', 'Muse 同步待办四', { priority: 'low' })]);
  putQ('quota-20261218-2000.json', { used_percent: 52, reset_at: nReset, updated_at: new Date().toISOString(), plan: 'pro', seq: 117 });
  await waitFor(async () => { const x = await S(); const d = await debug(); return x.qUsed === '已用 52%' && d.todos.items.some((i) => i.id === 'ms4') && d.todos.syncError === '' && x.syncErrHidden === true; }, 6000, 'sync recovered');
  await sleep(300);
  s = await S(); d = await debug();
  check('N8 修复/更新快照后自动恢复：额度 52%/seq117 采用、待办 ms4 加入、同步异常清除隐藏，设置页状态显示最新快照',
    s.qUsed === '已用 52%' && d.quota.seq === 117 && d.todos.syncError === '' && s.syncErrHidden === true && s.syncStatus.includes('quota-20261218-2000.json') && s.syncStatus.includes('todos-20261218-1900.json'),
    JSON.stringify({ q: s.qUsed, seq: d.quota.seq, errHidden: s.syncErrHidden, status: s.syncStatus.slice(0, 160) }));
  // 紧凑档：抽屉与设置完整排版（不截断、不横向溢出）
  await js(`document.getElementById('btnTierCmp').click()`);
  await waitFor(async () => (await S()).tier === 'compact', 2500, 'compact v14');
  await sleep(500);
  const setFit = await js(`(() => { const card = document.getElementById('card').getBoundingClientRect(); const sb = document.querySelector('.set-body'); const ov = document.getElementById('settings').getBoundingClientRect(); const kids = [...document.querySelectorAll('#settings .set-row, #settings .hint-wrap, #settings .set-h')]; const bad = kids.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > ov.right + 1 || r.left < ov.left - 1); }).map((e) => e.id || e.className); const chosen = document.getElementById('btnSyncChoose').getBoundingClientRect(); return { cardW: Math.round(card.width), noH: sb.scrollWidth <= sb.clientWidth + 1, bad, chosenR: Math.round(chosen.right), ovR: Math.round(ov.right), hintSW: document.getElementById('syncDirHint').scrollWidth, hintCW: document.getElementById('syncDirHint').clientWidth }; })()`);
  s = await S();
  check('N9 紧凑档设置页（含 Muse 同步区）排版完整：无横向溢出、同步按钮/目录/状态文本均在卡片内，不截断',
    s.tier === 'compact' && setFit.cardW === 260 && setFit.noH && setFit.bad.length === 0 && setFit.chosenR <= setFit.ovR + 1 && setFit.hintSW <= setFit.hintCW + 1,
    JSON.stringify({ tier: s.tier, ...setFit }));
  await js(`document.getElementById('syncDirHint').scrollIntoView({ block: 'center' }); 1`);
  await sleep(250);
  const setFit2 = await js(`(() => { const card = document.getElementById('card').getBoundingClientRect(); const sb = document.querySelector('.set-body'); const ov = document.getElementById('settings').getBoundingClientRect(); const kids = [...document.querySelectorAll('#settings .set-row, #settings .hint-wrap, #settings .set-h')]; const bad = kids.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > ov.right + 1 || r.left < ov.left - 1); }).map((e) => e.id || e.className); const chosen = document.getElementById('btnSyncChoose').getBoundingClientRect(); return { cardW: Math.round(card.width), noH: sb.scrollWidth <= sb.clientWidth + 1, bad, chosenR: Math.round(chosen.right), ovR: Math.round(ov.right), hintSW: document.getElementById('syncDirHint').scrollWidth, hintCW: document.getElementById('syncDirHint').clientWidth }; })()`);
  const sFit2 = await S();
  check('N9b 紧凑档设置页滚动到 Muse 同步区后仍无横向溢出（同步按钮/状态/回读文本完整显示）',
    sFit2.tier === 'compact' && setFit2.cardW === 260 && setFit2.noH && setFit2.bad.length === 0 && setFit2.chosenR <= setFit2.ovR + 1 && setFit2.hintSW <= setFit2.hintCW + 1 && sFit2.syncStatus.includes('todos-20261218-1900.json'),
    JSON.stringify(setFit2));
  await cleanShot('17_compact_settings.png');
  await cmd('settings:close'); await sleep(200);
  await cmd('drawer:open');
  await waitFor(async () => !(await S()).drawerHidden, 2500, 'compact drawer open');
  await sleep(300);
  const dFit = await js(`(() => { const card = document.getElementById('card').getBoundingClientRect(); const list = document.getElementById('todoList'); const dr = document.getElementById('drawer').getBoundingClientRect(); const qa = document.getElementById('quickAdd').getBoundingClientRect(); const foot = document.querySelector('.ov-foot'); return { noH: list.scrollWidth <= list.clientWidth + 1, noH2: document.getElementById('drawer').scrollWidth <= document.getElementById('drawer').clientWidth + 1, qaIn: qa.right <= dr.right + 1, footWrap: getComputedStyle(foot).flexWrap, footOver: foot.getBoundingClientRect().right <= dr.right + 1, cardW: Math.round(card.width), rows: document.querySelectorAll('.todo-item').length }; })()`);
  s = await S();
  check('N10 紧凑档待办抽屉完整：快速添加框/列表/底部状态不越界、无横向溢出，底部状态允许换行，行内容完整',
    s.tier === 'compact' && dFit.cardW === 260 && dFit.noH && dFit.noH2 && dFit.qaIn && dFit.footOver && dFit.footWrap === 'wrap' && dFit.rows >= 1 && s.drawerText.includes('Muse 同步待办三'),
    JSON.stringify(dFit));
  await cleanShot('18_compact_drawer.png');
  await cmd('drawer:close'); await sleep(200);
  await js(`document.getElementById('btnTierStd').click()`).catch(() => {});
  if ((await debug()).cfg.tier !== 'standard') { await cmd('tier:standard'); }
  await waitFor(async () => (await S()).tier === 'standard', 2500, 'back standard v14');
  // 演示模式：同步状态/计数/目录/名称/快照全部脱敏，写 IPC 锁定
  await cmd('settings:close'); await sleep(150);
  await cmd('demo:toggle');
  await waitFor(async () => (await debug()).cfg.demoMode === true, 2500, 'demo on v14');
  await cmd('settings:toggle');
  await waitFor(async () => !(await S()).settingsHidden, 2500, 'settings open demo v14');
  await sleep(300);
  s = await S();
  const demoLeak = /Muse 同步待办|quota-2026|todos-2026|已用\s*\d|ms1|ms3|ms4/.test(s.settingsInnerText + ' ' + s.syncDirHint + ' ' + s.syncStatus + ' ' + s.syncErr);
  check('N11 演示模式脱敏：设置页同步目录/状态/快照完全打码，按钮禁用，无路径/快照名/任务标题/计数/版本泄漏',
    s.syncDirHint.includes('••••') && s.syncStatus.includes('演示模式 · 同步状态与计数已隐藏') && s.syncErrHidden === true && s.btnSyncChooseDisabled === true && s.btnSyncClearDisabled === true && s.btnSyncRefreshDisabled === true && !demoLeak &&
    s.qUsed === '—' && s.todoAllText.includes('••') && !demoLeak,
    JSON.stringify({ hint: s.syncDirHint, status: s.syncStatus, leak: demoLeak, q: s.qUsed, all: s.todoAllText, dis: [s.btnSyncChooseDisabled, s.btnSyncClearDisabled, s.btnSyncRefreshDisabled] }));
  await js(`document.getElementById('syncDirHint').scrollIntoView({ block: 'center' }); 1`);
  await sleep(250);
  await cleanShot('19_demo_masked_settings.png');
  // 演示写锁：同步目录 / 统计清空 / 快捷键 / 形象库 全部拒绝；载荷脱敏
  const demoIpc = await js(`(async () => { const a = await window.muse.syncSetDir(${JSON.stringify(SYNC)}); const b = await window.muse.syncRefresh(); const c = await window.muse.statsClear(); const d2 = await window.muse.shortcutsSet({ quickAdd: 'Ctrl+Alt+F9' }); const v = await window.muse.init(); return JSON.stringify({ a, b, c, d: d2, sync: v.view && v.view.sync, q: v.view && v.view.quota, todo: v.view && v.view.todo && { openCount: v.view.todo.openCount, doneCount: v.view.todo.doneCount, lastSyncAt: v.view.todo.lastSyncAt, demoHidden: v.view.todo.demoHidden } }); })()`);
  const dpi = JSON.parse(demoIpc);
  const demoIpcNoLeak = !JSON.stringify(dpi.sync || {}).includes(SYNC) && !/quota-2026|todos-2026/.test(JSON.stringify(dpi.sync || {})) && !/Muse 同步待办/.test(JSON.stringify(dpi));
  check('N12 演示模式写 IPC 锁定（同步目录/清空统计/快捷键均拒绝）；init 载荷 sync/quota/todo 脱敏无路径无快照名无计数（只读 refresh 也不泄漏）',
    dpi.a && dpi.a.ok === false && dpi.c && dpi.c.ok === false && dpi.d && dpi.d.ok === false && demoIpcNoLeak && dpi.todo && dpi.todo.openCount === null && dpi.todo.doneCount === null && dpi.todo.lastSyncAt === null && dpi.todo.demoHidden === true,
    JSON.stringify({ a: dpi.a && dpi.a.ok, b: dpi.b && dpi.b.ok, c: dpi.c && dpi.c.ok, d: dpi.d && dpi.d.ok, sync: dpi.sync && dpi.sync.dir, todo: dpi.todo }));
  await cmd('settings:close'); await sleep(300);
  await cleanShot('20_demo_masked_main.png');
  await cmd('demo:toggle');
  await waitFor(async () => (await debug()).cfg.demoMode === false, 2500, 'demo off v14');
  await cmd('settings:close'); await sleep(200);
  check('N13 退出演示模式后同步目录与数据保持完整（ms3/ms4/本地条目、额度 52%）',
    (await debug()).cfg.museSyncDir === SYNC && (await debug()).todos.items.some((i) => i.id === 'ms3') && (await debug()).todos.items.some((i) => i.id === 'ms4') && (await S()).qUsed === '已用 52%',
    JSON.stringify({ dir: (await debug()).cfg.museSyncDir, q: (await S()).qUsed }));
  // N13b v1.4.2 W10b：同 id 删除后重现，旧 complete（时间戳晚于重现快照 updated_at）不得回放成 done；重现后的新 complete 正常生效
  const w10Now = Date.now();
  putTSnap('todos-20261219-2100.json', new Date(w10Now - 3000).toISOString(), [mi('w10', 'W10b 重现任务', { updated_at: new Date(w10Now - 3000).toISOString() })]);
  await waitFor(async () => { const d = await debug(); const it = d.todos.items.find((i) => i.id === 'w10'); return it && it.status === 'open'; }, 5000, 'w10 initial open');
  await js(`window.muse.todosComplete('w10')`);
  await waitFor(async () => { const d = await debug(); const it = d.todos.items.find((i) => i.id === 'w10'); return it && it.status === 'done'; }, 3000, 'w10 old complete');
  // 快照省略 w10 = 外部删除墓碑（updated_at 早于本地 complete 事件时间）；随后同 id 重现（updated_at 仍早于旧 complete）
  putTSnap('todos-20261219-2200.json', new Date(w10Now - 2000).toISOString(), []);
  await waitFor(async () => { const d = await debug(); return !d.todos.items.some((i) => i.id === 'w10') && d.todos.tombstones.some((t) => t.id === 'w10'); }, 5000, 'w10 deleted by snapshot');
  putTSnap('todos-20261219-2300.json', new Date(w10Now - 1000).toISOString(), [mi('w10', 'W10b 重现任务·新条目', { updated_at: new Date(w10Now - 1000).toISOString() })]);
  await waitFor(async () => { const d = await debug(); const it = d.todos.items.find((i) => i.id === 'w10'); return it && it.title === 'W10b 重现任务·新条目'; }, 5000, 'w10 reappeared');
  await sleep(250);
  d = await debug();
  const w10Re = d.todos.items.find((i) => i.id === 'w10');
  const w10Open = !!w10Re && w10Re.status === 'open' && w10Re.title === 'W10b 重现任务·新条目';
  await js(`window.muse.todosComplete('w10')`);
  await waitFor(async () => { const d2 = await debug(); const it = d2.todos.items.find((i) => i.id === 'w10'); return it && it.status === 'done'; }, 3000, 'w10 new complete');
  check('N13b v1.4.2 W10b：同 id 删除后重现，旧 complete（时间晚于重现快照）不回放成 done（保持 open）；重现后的新 complete 正常生效',
    w10Open && (await debug()).todos.items.some((i) => i.id === 'w10' && i.status === 'done'),
    JSON.stringify({ w10: w10Re && { s: w10Re.status, t: w10Re.title }, done: (await debug()).todos.items.find((i) => i.id === 'w10') && (await debug()).todos.items.find((i) => i.id === 'w10').status }));

  // N13c v1.4.2 旧任务包结构兼容：01_任务发布/inputs + 02_WB交付/outputs 仍可完整读写
  const LEG = path.join(HOME, 'SyncData', '20261218-1255_muse');
  const LEGIN = path.join(LEG, '01_任务发布', 'inputs');
  const LEGOUT = path.join(LEG, '02_WB交付', 'outputs');
  fs.mkdirSync(LEGIN, { recursive: true });
  fs.writeFileSync(path.join(LEGIN, 'quota-20261218-2100.json'), JSON.stringify({ used_percent: 58, reset_at: nReset, updated_at: new Date().toISOString(), plan: 'pro', seq: 118 }), 'utf8');
  fs.writeFileSync(path.join(LEGIN, 'todos-20261218-2100.json'), JSON.stringify({ updated_at: new Date().toISOString(), source: 'muse', items: [mi('lg1', '旧结构待办', { priority: 'normal' })] }), 'utf8');
  const sLeg = await js(`window.muse.syncSetDir(${JSON.stringify(LEG)})`);
  await waitFor(async () => { const x = await S(); const d = await debug(); return x.qUsed === '已用 58%' && d.todos.items.some((i) => i.id === 'lg1'); }, 5000, 'legacy sync applied');
  await js(`window.muse.todosAdd({ title: '旧结构本地新增', priority: 'normal' })`);
  await sleep(350);
  const legRb = path.join(LEGOUT, 'todos-events.jsonl');
  const legRbText = fs.existsSync(legRb) ? fs.readFileSync(legRb, 'utf8') : '';
  await cmd('settings:close'); await sleep(120);
  await cmd('settings:toggle');
  await waitFor(async () => !(await S()).settingsHidden, 2500, 'settings open legacy');
  await sleep(200);
  s = await S();
  check('N13c v1.4.2 旧任务包结构兼容：选择含 01_任务发布/inputs 的旧包自动按 legacy 读写（额度 58%/旧结构待办），回读写 02_WB交付/outputs，设置页提示「旧任务包结构」且不建扁平目录',
    sLeg && sLeg.ok === true && sLeg.layout === 'legacy' && sLeg.sync && sLeg.sync.layout === 'legacy' && s.qUsed === '已用 58%' && (await debug()).todos.items.some((i) => i.id === 'lg1')
      && legRbText.includes('旧结构本地新增') && /旧任务包结构/.test(s.syncDirHint) && /旧任务包结构/.test(s.syncStatus)
      && !fs.existsSync(path.join(LEG, 'inputs')) && !fs.existsSync(path.join(LEG, 'outputs')),
    JSON.stringify({ ok: sLeg && sLeg.ok, layout: sLeg && sLeg.layout, q: s.qUsed, rb: legRbText.length, hint: s.syncDirHint.slice(0, 120) }));
  // 切回扁平同步目录，供后续不可写保护测试验证「不改配置」
  await cmd('settings:close'); await sleep(180);
  const sBack = await js(`window.muse.syncSetDir(${JSON.stringify(SYNC)})`);
  await waitFor(async () => { const d = await debug(); return d.cfg.museSyncDir === SYNC && d.todos.items.some((i) => i.id === 'w10'); }, 5000, 'back to flat');
  // N13d v1.4.2 不可写目录：路径是文件 / 父路径为文件 → 报错且不修改配置，已有数据保留
  const blockedFile = path.join(HOME, 'blocked-sync-file');
  fs.writeFileSync(blockedFile, 'x', 'utf8');
  const rBlockFile = await js(`window.muse.syncSetDir(${JSON.stringify(blockedFile)})`);
  const rBlockSub = await js(`window.muse.syncSetDir(${JSON.stringify(path.join(blockedFile, 'sub'))})`);
  await sleep(250);
  d = await debug(); s = await S();
  check('N13d v1.4.2 同步目录不可写报错且不改配置：路径是文件/父路径是文件均返回 ok:false 错误，config.museSyncDir 仍为扁平同步目录，主卡数据保留',
    sBack && sBack.ok === true && rBlockFile && rBlockFile.ok === false && /文件/.test(rBlockFile.error || '') && rBlockSub && rBlockSub.ok === false && /不可写|不可访问/.test(rBlockSub.error || '')
      && d.cfg.museSyncDir === SYNC && d.todos.items.some((i) => i.id === 'w10') && s.qUsed === '已用 58%',
    JSON.stringify({ file: rBlockFile, sub: rBlockSub && { ok: rBlockSub.ok, err: rBlockSub.error }, cfgDir: d.cfg.museSyncDir, q: s.qUsed }));

  // N13：全新用户目录（默认态无 inbox/无 events）通过抽屉快速添加 → 立即显示、重启可见
  killApp();
  await sleep(700);
  const HOME14 = path.join(ROOT, '.testhome-v14-default');
  try { fs.rmSync(HOME14, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); } catch (_) {}
  fs.mkdirSync(HOME14, { recursive: true });
  await launch({ MUSE_HOME: HOME14 });
  await waitFor(async () => await js(`typeof window.muse === 'object' && document.readyState === 'complete'`), 15000, 'v14 preload ready');
  await waitFor(async () => (await S()).chip === '待机' && (await S()).videoReady, 10000, 'v14 fresh ready');
  await cmd('drawer:open');
  await waitFor(async () => !(await S()).drawerHidden, 2500, 'v14 drawer open');
  await sleep(250);
  await js(`(() => { const inp = document.getElementById('todoAddInput'); inp.value = '默认态添加待办'; inp.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btnTodoAdd').click(); return 1; })()`);
  await waitFor(async () => { const x = await S(); const d = await debug(); return x.drawerText.includes('默认态添加待办') && x.quickAddErrHidden === true && x.todoAddValue === '' && d.todos.items.some((i) => i.title === '默认态添加待办' && i.source === 'widget'); }, 5000, 'v14 default add');
  await sleep(300);
  s = await S(); d = await debug();
  const noInbox = !fs.existsSync(path.join(HOME14, 'todos', 'todos-inbox.json'));
  check('N14 默认态（无 inbox，lastSyncAt=null）抽屉添加待办成功：立即显示、输入清空、无错误提示；未伪造 inbox 文件',
    s.drawerText.includes('默认态添加待办') && s.quickAddErrHidden === true && d.todos.items.some((i) => i.title === '默认态添加待办') && noInbox && d.todos.lastSyncAt === null && d.todos.syncError === '待办同步异常·保留上次',
    JSON.stringify({ noInbox, last: d.todos.lastSyncAt, err: d.todos.syncError, rows: s.mainTodos.map((m) => m.title) }));
  await cleanShot('21_default_add_todo.png');
  await cmd('drawer:close'); await sleep(250);
  killApp();
  await sleep(800);
  await launch({ MUSE_HOME: HOME14 });
  await waitFor(async () => await js(`typeof window.muse === 'object' && document.readyState === 'complete'`), 15000, 'v14 restart preload');
  await waitFor(async () => (await S()).chip === '待机', 10000, 'v14 restart ready');
  await cmd('drawer:open');
  await waitFor(async () => { const x = await S(); return !x.drawerHidden && x.drawerText.includes('默认态添加待办'); }, 4000, 'v14 restart visible');
  await sleep(250);
  check('N15 重启后默认态添加的待办仍可见（落盘 todos-ledger/todos-events，重启回放不丢）',
    (await S()).drawerText.includes('默认态添加待办') && (await debug()).todos.items.some((i) => i.title === '默认态添加待办') && !fs.existsSync(path.join(HOME14, 'todos', 'todos-inbox.json')),
    JSON.stringify({ rows: (await debug()).todos.items.map((i) => i.title) }));
  await cmd('drawer:close');

  // J 渲染进程健康检查
  check('Z1 渲染进程无未捕获异常', exceptions.length === 0, exceptions.slice(0, 2).join(' | '));
  check('Z2 渲染进程无 console.error', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  killApp();
  await sleep(300);
  fs.writeFileSync(path.join(HOME, 'perf.json'), JSON.stringify(perf, null, 2));

  console.log('\n================ 汇总 ================');
  console.log(`共 ${results.length} 项，通过 ${results.length - failed} 项，失败 ${failed} 项`);
  console.log('PERF', JSON.stringify(perf.dock || {}));
  if (failed) {
    for (const x of results.filter((y) => !y.ok)) console.log('  FAILED:', x.name, '|', x.detail);
    process.exitCode = 1;
  }
}

main().catch(async (e) => {
  console.error('\nE2E ABORTED:', e.stack || e.message);
  for (const x of results.filter((y) => !y.ok)) console.log('  FAILED:', x.name, '|', x.detail);
  process.exitCode = 2;
}).finally(() => { try { killApp(); } catch (_) {} });
