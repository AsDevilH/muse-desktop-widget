// v1.5.0 公开版（默认形象元宝·抱纸箱）脱敏预览截图生成脚本（开发期用，不随程序分发）
// 用法：node scripts/deliver_shots.mjs   → 输出到 .deliver_shots/
// 说明：使用合成演示目录（C:\Users\Public\MusePreviewA/B，全新目录）与合成快照，
//       公开版仅含默认形象包「元宝·抱纸箱」与同源图标；截图不含个人素材与真实用户路径。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'dist', 'muse-desktop-widget_公开示例版');
const EXE = path.join(PUB, 'muse-desktop-widget.exe');
const OUT = path.join(ROOT, '.deliver_shots');
const PORT = 9351;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ui = (...args) => execFileSync('python', [path.join(ROOT, 'scripts', '_ui.py'), ...args.map(String)], { cwd: ROOT, encoding: 'utf8' }).trim();

let child = null, ws = null, msgId = 0;
const pending = new Map();
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
const cmd = (t) => js(`window.muse.cmd(${JSON.stringify(t)})`);
async function waitFor(fn, ms, label) { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(120); } throw new Error('timeout ' + label + ' last=' + JSON.stringify(last)); }
function killApp() { if (!child) return; try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {} child = null; try { if (ws) ws.close(); } catch (_) {} ws = null; }
function winRect() { const [x, y, w, h] = ui('rect').split(/\s+/).map(Number); return { x, y, w, h }; }
async function cleanShot(name) {
  const r = winRect();
  await js(`document.documentElement.style.background='#e8edf4'; document.body.style.background='#e8edf4'; 1`);
  await sleep(90);
  const out = path.join(OUT, name);
  try { ui('shot', out, String(r.x), String(r.y), String(r.w), String(r.h), '1'); } finally { try { await js(`document.documentElement.style.background=''; document.body.style.background=''; 1`); } catch (_) {} }
  console.log('SHOT', name, fs.existsSync(out) ? fs.statSync(out).size : 'MISSING');
}
function baseConfig(extra = {}) {
  return {
    focusMinutes: 25, breakMinutes: 5, longBreakEnabled: true, longBreakMinutes: 15, longBreakEvery: 4,
    autoStartNext: false, milestoneSeconds: 3, alwaysOnTop: false, tier: 'standard', cardW: 340, dockEnabled: true,
    hoverExpandDelayMs: 40, hoverCollapseDelayMs: 350, demoMode: false, museSyncDir: '',
    quotaPath: 'quota.json', quotaRefreshSeconds: 60, quotaStaleHours: 24,
    packLibraryDir: '', activePackId: 'neutral', activePackVersion: '', todoDir: '',
    shortcuts: { toggleVisible: 'CommandOrControl+Alt+X', toggleTimer: 'CommandOrControl+Alt+P', quickAdd: 'CommandOrControl+Alt+T' },
    autoLaunch: false,
    ...extra
  };
}
function freshDir(base) {
  let p = 'C:\\Users\\Public\\' + base;
  if (fs.existsSync(p)) p = p + '_' + Date.now();
  fs.mkdirSync(p, { recursive: true });
  return p;
}
async function startApp(home, cfg) {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  const env = { ...process.env, MUSE_HOME: home, MUSE_ICON_SET: 'neutral' };
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(EXE, [`--remote-debugging-port=${PORT}`], { cwd: PUB, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let url = null;
  for (let i = 0; i < 140 && !url; i++) {
    await sleep(250);
    try { const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); const p = list.find((t) => t.type === 'page' && t.url.includes('index.html')); if (p) url = p.webSocketDebuggerUrl; } catch (_) {}
  }
  if (!url) throw new Error('CDP not ready');
  ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } };
  await send('Runtime.enable');
  await waitFor(async () => await js(`typeof window.muse === 'object' && document.readyState === 'complete'`), 15000, 'preload');
  await waitFor(async () => await js(`document.getElementById('chipText').textContent === '待机'`), 10000, 'ready');
  await sleep(450);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  // ---------- Phase A：全新数据目录默认态（无 inbox、无同步），只截 01 ----------
  const HOME_A = freshDir('MusePreviewA');
  await startApp(HOME_A, baseConfig());
  await cmd('drawer:open');
  await waitFor(async () => await js(`!document.getElementById('drawer').hidden`), 2500, 'drawer open');
  await sleep(260);
  await js(`(() => { const inp = document.getElementById('todoAddInput'); inp.value = '默认态添加一条待办'; inp.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('btnTodoAdd').click(); return 1; })()`);
  await waitFor(async () => await js(`document.getElementById('drawer').innerText.includes('默认态添加一条待办') && document.getElementById('todoAddInput').value === '' && document.getElementById('quickAddErr').hidden`), 4000, 'todo added');
  await sleep(360);
  await cleanShot('01_默认态添加待办成功.png');
  killApp(); await sleep(900);

  // ---------- Phase B：合成同步目录 + 快照，截 02~08 ----------
  const HOME_B = freshDir('MusePreviewB');
  const SYNC = path.join(HOME_B, 'SyncData', 'widget-sync');
  const SIN = path.join(SYNC, 'inputs');
  fs.mkdirSync(SIN, { recursive: true });
  const upd = '2026-12-18T15:10:00+08:00';
  fs.writeFileSync(path.join(SIN, 'quota-20261218-1515.json'), JSON.stringify({ used_percent: 47, reset_at: '2026-12-19T12:00:00+08:00', updated_at: upd, plan: 'free', seq: 116 }), 'utf8');
  const mi = (id, title, extra = {}) => ({ id, title, priority: 'normal', due: null, remind: null, status: 'open', created_at: upd, updated_at: upd, ...extra });
  fs.writeFileSync(path.join(SIN, 'todos-20261218-1515.json'), JSON.stringify({
    updated_at: '2026-12-18T15:12:00+08:00', source: 'muse',
    items: [
      mi('ms1', '编写技术标第三章', { priority: 'high', due: '2026-12-18T18:00:00+08:00' }),
      mi('ms2', '复核监测日报'),
      mi('ms3', '整理科研结题附件', { due: '2026-12-19T09:00:00+08:00' })
    ]
  }), 'utf8');
  await startApp(HOME_B, baseConfig({ museSyncDir: SYNC }));
  await waitFor(async () => await js(`document.getElementById('qUsed').textContent === '已用 47%' && document.getElementById('todoRows').innerText.includes('编写技术标第三章')`), 8000, 'sync applied');
  console.log('SYNC OK', await js(`JSON.stringify({ q: document.getElementById('qUsed').textContent, rows: [...document.querySelectorAll('#todoRows .mt-title')].map((e) => e.textContent) })`));
  await sleep(420);

  // 02 同步目录设置与状态
  await cmd('settings:toggle');
  await waitFor(async () => await js(`!document.getElementById('settings').hidden`), 2500, 'settings open');
  await sleep(320);
  await js(`document.getElementById('syncDirHint').scrollIntoView({ block: 'center' }); 1`);
  await sleep(320);
  await cleanShot('02_同步目录设置与状态.png');
  await cmd('settings:close'); await sleep(280);

  // 03 额度与待办同步后主卡
  await sleep(300);
  await cleanShot('03_额度与待办同步后主卡.png');

  // 04 紧凑档设置页（Muse 同步区完整）
  await cmd('tier:compact');
  await waitFor(async () => await js(`document.body.classList.contains('tier-compact')`), 3000, 'compact');
  await sleep(360);
  await cmd('settings:toggle');
  await waitFor(async () => await js(`!document.getElementById('settings').hidden`), 2500, 'settings compact open');
  await sleep(320);
  await js(`document.getElementById('syncDirHint').scrollIntoView({ block: 'center' }); 1`);
  await sleep(320);
  await cleanShot('04_紧凑档设置_同步区完整.png');
  await cmd('settings:close'); await sleep(300);

  // 05 紧凑档待办抽屉完整
  await cmd('drawer:open');
  await waitFor(async () => await js(`!document.getElementById('drawer').hidden`), 2500, 'drawer compact open');
  await sleep(360);
  await cleanShot('05_紧凑档抽屉_完整.png');
  await cmd('drawer:close'); await sleep(300);

  // 06/07 演示模式脱敏（设置页 / 主卡）
  await cmd('demo:toggle');
  await waitFor(async () => await js(`document.body.classList.contains('demo-mode')`), 3000, 'demo on');
  await sleep(360);
  await cmd('settings:toggle');
  await waitFor(async () => await js(`!document.getElementById('settings').hidden`), 2500, 'settings demo open');
  await sleep(340);
  await js(`document.getElementById('syncDirHint').scrollIntoView({ block: 'center' }); 1`);
  await sleep(320);
  await cleanShot('06_演示模式_设置页无泄漏.png');
  await cmd('settings:close'); await sleep(320);
  await cleanShot('07_演示模式_主卡无泄漏.png');

  // 08 运行中点击数字 → 轻提示「暂停后可修改」（标准档）
  await cmd('demo:toggle');
  await waitFor(async () => await js(`!document.body.classList.contains('demo-mode')`), 3000, 'demo off');
  await cmd('tier:standard');
  await waitFor(async () => await js(`document.body.classList.contains('tier-standard') && document.getElementById('chipText').textContent === '待机'`), 4000, 'standard ready');
  await sleep(420);
  await js(`document.getElementById('btnMain').click()`);
  await waitFor(async () => await js(`document.body.classList.contains('status-running')`), 3000, 'running');
  await sleep(1200);
  await js(`document.getElementById('time').click()`);
  await sleep(260);
  const hs = await js(`(() => ({ hintHidden: document.getElementById('timeHint').hidden, hint: document.getElementById('timeHint').textContent, inputHidden: document.getElementById('timeInput').hidden, cls: document.body.className }))()`);
  console.log('HINT STATE', JSON.stringify(hs));
  if (hs.hintHidden || hs.inputHidden !== true || !/status-running/.test(hs.cls)) throw new Error('hint state unexpected ' + JSON.stringify(hs));
  await cleanShot('08_运行中点击数字提示_暂停后可修改.png');
  await js(`document.getElementById('btnMain').click()`); await sleep(200);
  killApp();
  await sleep(700);
  console.log('DONE');
}
main().catch((e) => { console.error('ERR', e); killApp(); process.exit(1); });
