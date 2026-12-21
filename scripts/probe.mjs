// 开发期探针：启动开发模式、连接 CDP、打印首屏状态与截图
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = path.join(ROOT, '.testhome');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.rmSync(HOME, { recursive: true, force: true });
fs.mkdirSync(HOME, { recursive: true });

const env = { ...process.env, MUSE_HOME: HOME };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(ELECTRON, ['.', `--remote-debugging-port=${PORT}`], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
child.stdout.on('data', (d) => { logs += d; });
child.stderr.on('data', (d) => { logs += d; });

let ws, msgId = 0;
const pending = new Map();
const errors = [];
async function main() {
  let url = null;
  for (let i = 0; i < 80 && !url; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const p = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
      if (p) url = p.webSocketDebuggerUrl;
    } catch (_) {}
  }
  if (!url) throw new Error('CDP not found. logs=' + logs);
  ws = new WebSocket(url);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); }
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value || a.description || '').join(' '));
    else if (m.method === 'Runtime.exceptionThrown') errors.push('EXC ' + JSON.stringify(m.params.exceptionDetails.exception || m.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++msgId; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
  await send('Runtime.enable');
  await sleep(3500);
  const dbg = await js(`window.muse.debugState()`);
  console.log('DEBUG', JSON.stringify({ userDir: dbg.userDir, programDir: dbg.programDir, pack: dbg.pack.active && { id: dbg.pack.active.id, origin: dbg.pack.active.origin, urls: dbg.pack.active.urls }, fallback: dbg.pack.fallbackReason, bounds: dbg.bounds, shortcuts: dbg.shortcuts, autoLaunch: dbg.autoLaunchEffective, notifications: dbg.lastNotices }, null, 2));
  const s = await js(`(() => {
    const b = document.body.classList;
    const shown = document.querySelector('.layer.show');
    return { cls: [...b].join(' '), time: document.getElementById('time').textContent, chip: document.getElementById('chipText').textContent,
      video: shown ? (shown.getAttribute('data-src') || '').split('/').pop() : null, videoReady: document.getElementById('stage').classList.contains('video-ready'),
      fallback: document.getElementById('stage').classList.contains('fallback'),
      qUsed: document.getElementById('qUsed').textContent, qReset: document.getElementById('qReset').textContent, qUpdated: document.getElementById('qUpdated').textContent,
      quotaPath: window.muse.debugState ? '' : '', vw: innerWidth, vh: innerHeight };
  })()`);
  console.log('RENDER', JSON.stringify(s, null, 2));
  const r = execFileSync('python', [path.join(ROOT, 'scripts', '_ui.py'), 'rect'], { cwd: ROOT, encoding: 'utf8' }).trim();
  console.log('RECT', r);
  const [x, y, w, h] = r.split(/\s+/).map(Number);
  execFileSync('python', [path.join(ROOT, 'scripts', '_ui.py'), 'shot', path.join(HOME, 'probe_ready.png'), String(x - 30), String(y - 10), '420', '560', '1'], { cwd: ROOT });
  console.log('ERRORS', errors);
  console.log('LOGS', logs.slice(-500));
}
main().catch((e) => { console.error('PROBE FAIL', e); console.error(logs.slice(-1500)); }).finally(() => {
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
  setTimeout(() => process.exit(0), 400);
});
