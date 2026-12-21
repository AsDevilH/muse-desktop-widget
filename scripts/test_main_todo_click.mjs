// bg01 专项回归：主卡待办「真实鼠标单击」勾选完成 / 行点击开抽屉 / 互不干扰
// 用法：node scripts/test_main_todo_click.mjs（需要可见桌面；Windows）
// 背景：计时运行期主进程高频推送 view，旧实现每次 renderMainTodos 都整块重写 #todoRows，
//       真实鼠标按下→抬起期间勾选框被替换，click 事件丢失（表现为单击不完成、双击才完成）；
//       程序化 element.click() 不跨时间片，旧用例无法暴露该问题。本用例用 OS 级鼠标按住 120ms 验证。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = path.join(ROOT, '.testhome-bg01');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = 9446;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ui = (...args) => execFileSync('python', [path.join(ROOT, 'scripts', '_ui.py'), ...args.map(String)], { cwd: ROOT, encoding: 'utf8' }).trim();

let failed = 0;
function check(name, cond, detail = '') {
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  | ' + String(detail) : ''}`);
}

try { fs.rmSync(HOME, { recursive: true, force: true }); } catch (_) {}
fs.mkdirSync(HOME, { recursive: true });
const env = { ...process.env, MUSE_HOME: HOME, MUSE_E2E: '1', MUSE_ICON_SET: 'neutral' };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(ELECTRON, ['.', `--remote-debugging-port=${PORT}`], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let appLog = ''; child.stdout.on('data', (d) => { appLog += d; }); child.stderr.on('data', (d) => { appLog += d; });

let ws; let msgId = 0; const pending = new Map();
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; };
const waitFor = async (fn, ms, what) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(80); } throw new Error('timeout: ' + what); };
const dbg = () => js(`window.muse.debugState()`);
const eventsFile = path.join(HOME, 'todos', 'todos-events.jsonl');
const readEvents = () => fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile, 'utf8') : '';

// 取主卡某行里指定子元素在屏幕上的中心坐标（窗口无边框，客户区原点=窗口左上角）
function screenCenterOf(selJs) {
  const [wx, wy] = ui('rect').split(/\s+/).map(Number);
  const box = js(`(() => { const el = ${selJs}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  return box.then((b) => { if (!b) throw new Error('element rect missing: ' + selJs); return { x: Math.round(wx + b.x), y: Math.round(wy + b.y) }; });
}

async function main() {
  let url = null;
  for (let i = 0; i < 100 && !url; i++) {
    await sleep(200);
    try { const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); const p = list.find((t) => t.type === 'page' && t.url.includes('index.html')); if (p) url = p.webSocketDebuggerUrl; } catch (_) {}
  }
  if (!url) throw new Error('CDP not found; log=' + appLog.slice(-500));
  ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } };
  await send('Runtime.enable');
  await waitFor(async () => await js(`typeof window.muse === 'object' && typeof window.muse.debugState === 'function'`), 15000, 'preload ready');
  await sleep(1800);

  // 准备 2 条待办（A 高优、B 普通），主卡标准档显示 2 行
  await js(`window.muse.todosAdd({ title: '单击勾选-用例A', priority: 'high' })`);
  await js(`window.muse.todosAdd({ title: '行点击-用例B', priority: 'normal' })`);
  await waitFor(async () => (await js(`document.querySelectorAll('#todoRows .mt-item').length`)) === 2, 8000, '2 main rows');
  const ids = await js(`[...document.querySelectorAll('#todoRows .mt-item')].map((r) => r.dataset.id)`);
  const idA = ids[0]; const idB = ids[1];

  // 启动计时：模拟真机运行态（view 高频推送）
  await js(`window.muse.cmd('toggle')`);
  await waitFor(async () => (await dbg()).state.timer.status === 'running', 4000, 'timer running');
  await sleep(600);

  // 观测：行容器 DOM 重建次数、view 推送次数、真实鼠标事件落点
  await js(`(() => {
    window.__muts = 0; window.__views = 0;
    new MutationObserver((ms) => { for (const m of ms) if (m.type === 'childList') window.__muts++; }).observe(document.getElementById('todoRows'), { childList: true });
    window.muse.onView(() => { window.__views++; });
    window.__probe = { pd: 0, pu: 0, click: 0, sameRef: false, targets: [] };
    window.__cbRefA = document.querySelector('#todoRows .mt-item[data-id="${idA}"] .mt-cbx');
    const rec = (k) => (e) => {
      const t = e.target;
      window.__probe[k]++;
      window.__probe.targets.push(k + ':' + ((t && t.className) || (t && t.tagName) || ''));
      if (k === 'click') window.__probe.sameRef = (t === window.__cbRefA);
    };
    document.addEventListener('pointerdown', rec('pd'), true);
    document.addEventListener('pointerup', rec('pu'), true);
    document.addEventListener('click', rec('click'), true);
  })()`);
  const v0 = await js(`window.__views`); const m0 = await js(`window.__muts`);
  await sleep(1000);
  const v1 = await js(`window.__views`); const m1 = await js(`window.__muts`);
  check('T1 运行态前置：计时运行中主进程持续推送 view；修复后 #todoRows 不因无关 view 推送重建',
    v1 - v0 >= 3 && m1 - m0 === 0, JSON.stringify({ viewsIn1s: v1 - v0, rowRebuildsIn1s: m1 - m0 }));

  // ---- T2：真实鼠标单击勾选框（按住 120ms，跨多个 100ms tick）→ 单击即完成 ----
  const ptA = await screenCenterOf(`document.querySelector('#todoRows .mt-item[data-id="${idA}"] .mt-cbx')`);
  ui('click', ptA.x, ptA.y, 120);
  await waitFor(async () => { const d = await dbg(); const it = d.todos.items.find((x) => x.id === idA); return it && it.status === 'done'; }, 3000, 'A done by single click');
  await sleep(250);
  const probeA = await js(`window.__probe`);
  const evA = readEvents();
  const dB = await dbg();
  check('T2 真实鼠标单击勾选框 120ms：单击即完成（无需双击），写入 complete 事件，且 click 落点仍是同一勾选框节点',
    probeA.click === 1 && probeA.sameRef === true && probeA.pd === 1 && probeA.pu === 1 &&
    /"type":"complete"[^\n]*"id":"[^"]+"/.test(evA.split('\n').find((l) => l.includes(idA) && l.includes('"complete"')) || '') &&
    dB.todos.items.find((x) => x.id === idA).status === 'done' && dB.state.timer.status === 'running',
    JSON.stringify({ probe: probeA, done: dB.todos.items.find((x) => x.id === idA).status, timer: dB.state.timer.status }));

  // ---- T3：真实鼠标点击行内标题 → 开抽屉并定位高亮 B；不误触发完成 ----
  const ptBTitle = await screenCenterOf(`document.querySelector('#todoRows .mt-item[data-id="${idB}"] .mt-title')`);
  ui('click', ptBTitle.x, ptBTitle.y, 70);
  await waitFor(async () => (await dbg()).state.ui.drawerOpen === true, 2500, 'drawer open by row click');
  await waitFor(async () => (await js(`[...document.querySelectorAll('#todoList .todo-item.locate')].map((e) => e.dataset.id).join(',')`)) === idB, 2500, 'locate B');
  await sleep(150);
  const dB2 = await dbg();
  const uiState = await js(`(() => ({ drawerOpen: document.body.classList.contains('drawer-full'), locate: [...document.querySelectorAll('#todoList .todo-item.locate')].map((e) => e.dataset.id), drawerHasB: document.getElementById('todoList').innerText.includes('行点击-用例B') }))()`);
  check('T3 真实鼠标点击待办行（非勾选框）：打开待办抽屉并定位高亮 B，B 仍为未完成、无 complete 事件（互不干扰）',
    dB2.state.ui.drawerOpen === true && uiState.drawerOpen && uiState.locate.join(',') === idB && uiState.drawerHasB === true &&
    dB2.todos.items.find((x) => x.id === idB).status === 'open' &&
    !readEvents().split('\n').some((l) => l.includes(idB) && l.includes('"complete"')),
    JSON.stringify({ locate: uiState.locate, B: dB2.todos.items.find((x) => x.id === idB).status, drawerOpen: dB2.state.ui.drawerOpen }));

  // ---- T4：关闭抽屉后真实鼠标单击 B 的勾选框 → 完成且不打开抽屉 ----
  await js(`window.muse.cmd('drawer:close')`);
  await waitFor(async () => (await dbg()).state.ui.drawerOpen === false, 2000, 'drawer closed');
  await sleep(300);
  await js(`(() => { window.__probeB = { click: 0, sameRef: false }; window.__cbRefB = document.querySelector('#todoRows .mt-item[data-id="${idB}"] .mt-cbx'); const h = (e) => { window.__probeB.click++; window.__probeB.sameRef = (e.target === window.__cbRefB); }; document.addEventListener('click', h, true); window.__hB = h; })()`);
  const ptB = await screenCenterOf(`document.querySelector('#todoRows .mt-item[data-id="${idB}"] .mt-cbx')`);
  ui('click', ptB.x, ptB.y, 120);
  await waitFor(async () => { const d = await dbg(); const it = d.todos.items.find((x) => x.id === idB); return it && it.status === 'done'; }, 3000, 'B done by single click');
  await sleep(250);
  const probeB = await js(`window.__probeB`);
  const dEnd = await dbg();
  const evAll = readEvents();
  check('T4 单击第二条勾选框 120ms：单击即完成并写 complete 事件；不打开待办抽屉（勾选与行点击互不干扰）',
    probeB.click === 1 && probeB.sameRef === true && dEnd.todos.items.find((x) => x.id === idB).status === 'done' &&
    dEnd.state.ui.drawerOpen === false && evAll.split('\n').some((l) => l.includes(idB) && l.includes('"complete"')) &&
    dEnd.state.timer.status === 'running',
    JSON.stringify({ probeB, B: dEnd.todos.items.find((x) => x.id === idB).status, drawerOpen: dEnd.state.ui.drawerOpen, timer: dEnd.state.timer.status }));
}

try { await main(); } catch (e) { failed += 1; console.error('ERR', (e && e.stack) || e); }
finally {
  try { child.kill(); } catch (_) {}
  console.log(failed === 0 ? '\nALL PASS' : `\nFAILED: ${failed}`);
  setTimeout(() => process.exit(failed === 0 ? 0 : 1), 300);
}
