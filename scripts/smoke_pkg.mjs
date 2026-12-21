// 打包产物冒烟测试（v1.4）：node scripts/smoke_pkg.mjs
// 验证：
//   1) 个人完整版 dist/muse-desktop-widget：首次启动默认经典形象包；运行数据写入 MUSE_HOME（隔离测试目录），
//      程序目录（dist 交付目录）保持干净、无运行期文件；额度、待办协议在打包环境可用；生产包无 debug IPC。
//   2) 公开示例版 dist/muse-desktop-widget_公开示例版：默认「元宝·抱纸箱」形象包（poster.webp + 四状态动态），不含个人形象素材目录；换装抽屉仅内置默认形象卡。
// 注意：不写真实 %LOCALAPPDATA%，通过 MUSE_HOME 指向 .pkgtest/home-* 隔离。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PERSONAL_DIR = path.join(ROOT, 'dist', 'muse-desktop-widget');
const PUBLIC_DIR = path.join(ROOT, 'dist', 'muse-desktop-widget_公开示例版');
const PKG_BASE = path.join(ROOT, '.pkgtest');
const SHOTS = path.join(PKG_BASE, 'shots');
fs.rmSync(PKG_BASE, { recursive: true, force: true });
fs.mkdirSync(SHOTS, { recursive: true });

const RUNTIME_FILES = ['config.json', 'state.json', 'stats.json', 'quota.json', 'quota-last-good.json', 'data', 'todos', 'packs-cache', 'packs-local', 'exports'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, cond, detail = '') => { if (!cond) failed += 1; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  | ' + detail : ''}`); };
const ui = (...args) => execFileSync('python', [path.join(ROOT, 'scripts', '_ui.py'), ...args.map(String)], { cwd: ROOT, encoding: 'utf8' }).trim();

function runtimeLeftovers(dir) {
  const out = [];
  for (const f of RUNTIME_FILES) {
    if (fs.existsSync(path.join(dir, f))) out.push('root/' + f);
    if (fs.existsSync(path.join(dir, 'resources', 'app', f))) out.push('app/' + f);
  }
  return out;
}
function cleanHome(home) { fs.rmSync(home, { recursive: true, force: true }); fs.mkdirSync(home, { recursive: true }); }

async function launchAndTest({ label, dir, exeName, home, port, expect, shotPrefix }) {
  const exe = path.join(dir, exeName);
  const env = { ...process.env, MUSE_HOME: home };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [`--remote-debugging-port=${port}`], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let appLog = '';
  child.stderr.on('data', (d) => { appLog += String(d); });
  child.stdout.on('data', (d) => { appLog += String(d); });
  let ws, msgId = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
  const S = () => js(`(() => { const shown = document.querySelector('.layer.show'); const rows = [...document.querySelectorAll('#todoRows .mt-item')].map((r) => ({ t: (r.querySelector('.mt-title') || {}).textContent || '', cur: !!r.querySelector('.mt-cur'), due: (r.querySelector('.mt-due') || {}).textContent || '' })); return { cls: document.body.className, time: document.getElementById('time').textContent, chip: document.getElementById('chipText').textContent, video: shown ? ((shown.getAttribute('data-src')||'').split('/').pop().split('?')[0]) : null, poster: (document.getElementById('poster').getAttribute('src')||'').split('/').slice(-2).join('/'), qUsed: document.getElementById('qUsed').textContent, qReset: document.getElementById('qReset').textContent, qUpd: document.getElementById('qUpdated').textContent, todoAll: (document.getElementById('todoAllText') || {}).textContent || '', todoRows: rows, todoEmpty: !!(document.getElementById('todoEmptyLine') && !document.getElementById('todoEmptyLine').hidden), todoBox: !!document.getElementById('todoBox'), packWarn: (() => { const w = document.getElementById('packWarn'); return w.hidden ? '' : w.textContent; })() }; })()`);
  async function waitFor(fn, ms, name) { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(150); } throw new Error('timeout ' + name + ' last=' + JSON.stringify(last)); }

  try {
    let url = null;
    for (let i = 0; i < 120 && !url; i++) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        const p = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
        if (p) url = p.webSocketDebuggerUrl;
      } catch (_) {}
    }
    if (!url) throw new Error('CDP not ready; log=' + appLog.slice(-500));
    ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } };
    await send('Runtime.enable');
    await waitFor(async () => await js(`typeof window.muse === 'object' && document.readyState === 'complete'`), 12000, label + ' preload ready');

    const init = await js(`window.muse.init()`);
    await waitFor(async () => (await S()).chip === '待机', 8000, label + ' ready');
    const s0 = await S();
    check(`${label}1 启动：25:00 待机 + v${expect.version}`, s0.time === '25:00' && s0.chip === '待机' && init.appVersion === expect.version, JSON.stringify({ time: s0.time, ver: init.appVersion, userDir: init.userDir }));
    check(`${label}1b v1.3 两档模板：默认标准档（body.tier-standard）+ 主卡待办区就位（#todoBox，无待办显一行空态）`, /tier-standard/.test(s0.cls) && s0.todoBox && s0.todoEmpty && s0.todoRows.length === 0 && init.view && init.view.cfg.tier === 'standard', JSON.stringify({ cls: s0.cls, tier: init.view && init.view.cfg && init.view.cfg.tier, empty: s0.todoEmpty }));

    // v1.2：生产包不注册 debug:state（Preload 仍暴露方法，但调用必须被拒绝）
    const dbgOff = await js(`window.muse.debugState().then(() => false).catch(() => true)`);
    check(`${label}2 生产包 debug:state IPC 不可用（仅开发/显式开关注册）`, dbgOff === true, 'rejected=' + dbgOff);

    const r0 = ui('rect').split(/\s+/).map(Number);
    const p0 = init.packs || {};
    const a0 = p0.active || {};
    check(`${label}2b 默认形象包 = ${expect.packId} (${expect.origin})，回退提示为空`, a0.id === expect.packId && a0.origin === expect.origin && !p0.fallbackReason && !s0.packWarn, JSON.stringify({ id: a0.id, origin: a0.origin, urls: Object.keys(a0.urls || {}), warn: s0.packWarn }));

    if (expect.video) {
      await waitFor(async () => (await S()).video === expect.video, 5000, label + ' idle video');
      const s = await S();
      check(`${label}3 默认形象四状态视频可播放（idle 已载入，海报 poster.webp）`, s.video === expect.video && a0.urls.working && a0.urls.milestone && /poster\.webp/.test(a0.urls.poster || '') && (expect.packId !== 'neutral' || /neutral[\\/]/.test(a0.urls.poster || '')), JSON.stringify({ video: s.video, poster: a0.urls.poster }));
    } else {
      check(`${label}3 默认形象仅海报（无视频）`, s0.video === null && /neutral[\\/]poster\./.test(a0.urls.poster || '') && !a0.urls.idle, JSON.stringify({ video: s0.video, posterUrl: a0.urls.poster }));
    }
    if (expect.packId === 'neutral') {
      // 换装抽屉：公开包只有内置默认形象卡（无个人/经典包），抽屉开启不泄漏其它素材
      const dr = await js(`(async () => { const b = document.getElementById('btnDress'); b.click(); await new Promise((r) => setTimeout(r, 500)); const list = document.getElementById('dressList'); const cards = [...list.querySelectorAll('.dress-card')].map((c) => ({ name: (c.querySelector('.dress-name') || {}).textContent || '', full: c.dataset.full || '', cur: c.classList.contains('current'), badges: [...c.querySelectorAll('.badge')].map((x) => x.textContent) })); return { open: !document.getElementById('dress').hidden, cards, count: document.getElementById('dressCount').textContent, source: (window.muse.packsGet ? 'api' : 'none') }; })()`);
      const c0 = dr.cards[0] || {}; const onlyNeutral = dr.open && dr.cards.length === 1 && /元宝·抱纸箱/.test((c0.name || '') + (c0.full || '')) && !!c0.cur && !/classic-avatar|经典/i.test(JSON.stringify(dr.cards));
      check(`${label}3b 公开版换装抽屉：仅 1 张内置默认形象卡（元宝·抱纸箱）且标记当前，无经典/个人素材`, onlyNeutral, JSON.stringify(dr));
      const staleHidden = !(p0.items || []).some((x) => x.id === 'stale-classic' || /旧缓存/.test(x.name || '')) && !(dr.cards || []).some((c) => /旧缓存/.test(c.name || ''));
      check(`${label}3c 仅缓存无来源的旧形象包不作为无效选项（抽屉/列表均不出现）`, staleHidden, JSON.stringify({ items: (p0.items || []).map((x) => x.id), cards: (dr.cards || []).map((c) => c.name) }));
      ui('shot', path.join(SHOTS, `${shotPrefix}_neutral_dress.png`), r0[0] - 30, r0[1] - 10, 420, 640, 1);
      await js(`document.getElementById('btnDressClose').click()`);
      await sleep(600);
    }

    // 程序目录保持干净 + 用户数据目录已创建
    const leftovers = runtimeLeftovers(dir);
    check(`${label}4 程序目录无任何运行期文件（config/state/data/quota/todos…）`, leftovers.length === 0, JSON.stringify(leftovers));
    const homeOk = ['config.json', 'state.json', 'data', 'packs-cache'].every((f) => fs.existsSync(path.join(home, f)));
    check(`${label}5 运行数据写入用户数据目录（MUSE_HOME）`, homeOk && path.resolve(init.userDir) === path.resolve(home), init.userDir);

    ui('shot', path.join(SHOTS, `${shotPrefix}_ready.png`), r0[0] - 30, r0[1] - 10, 420, 640, 1);

    // 开始专注 → working 视频 + 倒计时
    await js(`window.muse.cmd('toggle')`);
    await waitFor(async () => (await S()).chip === '专注中', 3000, label + ' running');
    if (expect.video) await waitFor(async () => (await S()).video === expect.videoWorking, 8000, label + ' working video');
    await sleep(1300);
    const s1 = await S();
    check(`${label}6 开始专注：倒计时递减${expect.video ? ' + working 形象' : ''}`, s1.time <= '24:59' && s1.time >= '24:55' && (!expect.video || s1.video === expect.videoWorking), JSON.stringify({ time: s1.time, video: s1.video }));
    ui('shot', path.join(SHOTS, `${shotPrefix}_focus.png`), r0[0] - 30, r0[1] - 10, 420, 640, 1);

    // 额度：用户数据目录 quota.json → 自动刷新
    const q = { used_percent: 55, reset_at: new Date(Date.now() + 6 * 3600e3).toISOString(), updated_at: new Date().toISOString(), plan: 'free' };
    fs.writeFileSync(path.join(home, 'quota.json'), JSON.stringify(q, null, 2));
    await waitFor(async () => (await S()).qUsed === '已用 55%', 4000, label + ' quota refresh');
    const s2 = await S();
    check(`${label}7 用户数据目录 quota.json 自动读取：已用 55% + 重置/刷新时间格式 YYYY-MM-DD HH:mm`, s2.qUsed === '已用 55%' && /^重置 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s2.qReset) && /^刷新 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s2.qUpd), JSON.stringify({ used: s2.qUsed, reset: s2.qReset, upd: s2.qUpd }));
    ui('shot', path.join(SHOTS, `${shotPrefix}_quota.png`), r0[0] - 30, r0[1] - 10, 420, 640, 1);

    // 待办协议：外部写 inbox，浮窗合并；主卡直显待办行（v1.3）
    const todoDir = path.join(home, 'todos');
    fs.mkdirSync(todoDir, { recursive: true });
    fs.writeFileSync(path.join(todoDir, 'todos-inbox.json'), JSON.stringify({ updated_at: new Date().toISOString(), items: [{ id: 'smoke1', title: '打包冒烟待办', status: 'open', priority: 'high', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), source: 'smoke' }] }, null, 2));
    await waitFor(async () => (await S()).todoRows.length === 1 && /打包冒烟待办/.test((await S()).todoRows[0].t), 8000, label + ' inbox merge');
    const sT0 = await S();
    check(`${label}8a 主卡直显待办：inbox 条目直接渲染为可勾选行 + 底部「全部待办 · 1」+ 空态行隐藏`, sT0.todoRows.length === 1 && /全部待办 · 1/.test(sT0.todoAll) && !sT0.todoEmpty, JSON.stringify({ all: sT0.todoAll, rows: sT0.todoRows }));
    await js(`window.muse.todosSelect('smoke1')`);
    await waitFor(async () => (await S()).todoRows.some((r) => r.cur && /打包冒烟待办/.test(r.t)), 3000, label + ' select todo');
    await js(`window.muse.todosAdd({ title: '浮窗新增冒烟项', priority: 'high' })`);
    await sleep(500);
    // 勾选主卡待办行（走既有 complete IPC）→ 完成后行淡出、全部待办计数变化
    await js(`document.querySelector('#todoRows .mt-cbx').click()`);
    await waitFor(async () => (await S()).todoRows.every((r) => !/打包冒烟待办/.test(r.t) || r.cur), 4000, label + ' main checkbox complete');
    await sleep(400);
    const evText = fs.existsSync(path.join(todoDir, 'todos-events.jsonl')) ? fs.readFileSync(path.join(todoDir, 'todos-events.jsonl'), 'utf8') : '';
    const inboxText = fs.readFileSync(path.join(todoDir, 'todos-inbox.json'), 'utf8');
    const sT1 = await S();
    check(`${label}8 待办：主卡勾选写入 complete 事件；浮窗操作只追加 events、不改写 inbox`, /"type":"add"/.test(evText) && /"title":"浮窗新增冒烟项"/.test(evText) && /"type":"complete"/.test(evText) && JSON.parse(inboxText).items.length === 1 && JSON.parse(inboxText).items[0].status === 'open', JSON.stringify({ events: evText.trim().split('\n').length, all: sT1.todoAll, rows: sT1.todoRows }));
    // 档位切换：双击右下角手柄/命令 → 紧凑档（body.tier-compact）并持久化
    await js(`window.muse.cmd('tier:compact')`);
    await waitFor(async () => /tier-compact/.test((await S()).cls), 3000, label + ' tier compact');
    const rC = ui('rect').split(/\s+/).map(Number);
    await js(`window.muse.cmd('tier:standard')`);
    await waitFor(async () => /tier-standard/.test((await S()).cls), 3000, label + ' tier standard');
    const rS = ui('rect').split(/\s+/).map(Number);
    check(`${label}8b 两档固定模板切换：紧凑档卡片 260（窗口 284x436）/ 标准档卡片 340（窗口 364x600）`, rC[2] < rS[2] && Math.abs(rC[2] - 284) <= 2 && Math.abs(rC[3] - 436) <= 2 && Math.abs(rS[2] - 364) <= 2 && Math.abs(rS[3] - 600) <= 2, JSON.stringify({ compact: rC, standard: rS }));

    // 暂停 → state.json 落盘到用户数据目录
    await js(`window.muse.cmd('toggle')`);
    await waitFor(async () => (await S()).chip === '已暂停', 3000, label + ' paused');
    await sleep(300);
    const st = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    check(`${label}9 暂停状态落盘到用户数据目录 state.json（程序目录无 state）`, st.timer.status === 'paused' && !fs.existsSync(path.join(dir, 'state.json')), st.timer.status);

    try { ui('shot', path.join(SHOTS, `${shotPrefix}_tray_area.png`), 2240, 1370, 320, 70, 2); } catch (_) {}
  } finally {
    try { if (ws) ws.close(); } catch (_) {}
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
    await sleep(500);
  }
}

async function run() {
  for (const dir of [PERSONAL_DIR, PUBLIC_DIR]) {
    if (!fs.existsSync(dir)) throw new Error('dist not built: ' + dir);
  }
  // 构建产物自检（启动之前）
  const stale = runtimeLeftovers(PERSONAL_DIR).concat(runtimeLeftovers(PUBLIC_DIR));
  check('B0 构建产物交付时干净（个人版/公开版均无运行期文件）', stale.length === 0, JSON.stringify(stale));
  const personalHasClassic = fs.existsSync(path.join(PERSONAL_DIR, 'resources', 'app', 'src', 'assets', 'packs', 'classic-avatar'));
  const publicHasClassic = fs.existsSync(path.join(PUBLIC_DIR, 'resources', 'app', 'src', 'assets', 'packs', 'classic-avatar'));
  check('B1 个人版内置经典包 + default-pack.json；公开版无经典包/无 default-pack.json', personalHasClassic && fs.existsSync(path.join(PERSONAL_DIR, 'resources', 'app', 'default-pack.json')) && !publicHasClassic && !fs.existsSync(path.join(PUBLIC_DIR, 'resources', 'app', 'default-pack.json')), JSON.stringify({ personalHasClassic, publicHasClassic }));

  const pubSet = fs.existsSync(path.join(PUBLIC_DIR, 'resources', 'app', 'src', 'assets', 'icons', 'set.txt')) ? fs.readFileSync(path.join(PUBLIC_DIR, 'resources', 'app', 'src', 'assets', 'icons', 'set.txt'), 'utf8').trim() : '';
  const perSet = fs.existsSync(path.join(PERSONAL_DIR, 'resources', 'app', 'src', 'assets', 'icons', 'set.txt')) ? fs.readFileSync(path.join(PERSONAL_DIR, 'resources', 'app', 'src', 'assets', 'icons', 'set.txt'), 'utf8').trim() : '';
  const pubRep = path.join(ROOT, 'dist', '公开版隔离自检.txt');
  const pubRepText = fs.existsSync(pubRep) ? fs.readFileSync(pubRep, 'utf8') : '';
  check('B2 图标集标记：公开版=neutral、个人版=personal；公开版含精确 allowlist 隔离自检报告（扫描全部文件 + 反向自检）且无个人素材', pubSet === 'neutral' && perSet === 'personal' && fs.existsSync(pubRep) && /命中个人素材：0 项/.test(pubRepText) && /精确 allowlist/.test(pubRepText) && /扫描全部文件数：\d+/.test(pubRepText) && /allowlist 条目数：\d+/.test(pubRepText), JSON.stringify({ pubSet, perSet, report: fs.existsSync(pubRep) }));
  const selftestLines = pubRepText.split(/\r?\n/).filter((l) => /^\s+- (baseline_clean|overwrite_neutral|renamed_ext|extra_manifest|extra_exe_icon_source|missing_file)：/.test(l));
  check('B3 公开版隔离自检：反向自检 6 项（基线 0 发现 + 5 类污染注入）全部 PASS；产物根目录带 LICENSE（个人版/公开版均有）', selftestLines.length === 6 && selftestLines.every((l) => /PASS/.test(l)) && fs.existsSync(path.join(PUBLIC_DIR, 'LICENSE')) && fs.existsSync(path.join(PERSONAL_DIR, 'LICENSE')), JSON.stringify({ n: selftestLines.length, samples: selftestLines.slice(0, 2) }));

  const homePersonal = path.join(PKG_BASE, 'home-personal');
  cleanHome(homePersonal);
  await launchAndTest({
    label: 'P',
    dir: PERSONAL_DIR,
    exeName: 'muse-desktop-widget.exe',
    home: homePersonal,
    port: 9444,
    expect: { version: '1.5.0', packId: 'classic-avatar', origin: 'builtin', video: 'idle.mp4', videoWorking: 'working.mp4' },
    shotPrefix: 'pkg',
  });
  const homePublic = path.join(PKG_BASE, 'home-public');
  cleanHome(homePublic);
  // 预置旧版残留缓存副本（无内置/本地来源的缓存包）：验证公开版不把它当选项
  const staleCacheDir = path.join(homePublic, 'packs-cache', 'stale-classic', '1.0.0');
  fs.mkdirSync(staleCacheDir, { recursive: true });
  fs.writeFileSync(path.join(staleCacheDir, 'manifest.json'), JSON.stringify({
    schema: 1, id: 'stale-classic', name: '旧缓存示例', version: '1.0.0', updated_at: '2026-12-17T08:00:00.000Z',
    description: '旧版残留缓存测试副本（不应作为可选形象）',
    files: { poster: { file: 'poster.webp', sha256: 'a'.repeat(64) } }
  }, null, 2));
  await launchAndTest({
    label: 'U',
    dir: PUBLIC_DIR,
    exeName: 'muse-desktop-widget.exe',
    home: homePublic,
    port: 9445,
    expect: { version: '1.5.0', packId: 'neutral', origin: 'builtin', video: 'idle.mp4', videoWorking: 'working.mp4' },
    shotPrefix: 'pub',
  });
}

try {
  await run();
} catch (e) {
  failed += 1;
  console.log('SMOKE ABORTED:', e.message);
}
console.log(failed ? `\n有 ${failed} 项失败` : '\n全部通过');
process.exitCode = failed ? 1 : 0;
