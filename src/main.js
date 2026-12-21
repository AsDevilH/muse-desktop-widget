'use strict';
/**
 * muse-desktop-widget v1.2 —— 主进程
 *
 * v1.2 相对 v1.1：
 *   P0/P1 修复：公开版素材隔离（图标分目录，构建自检由 build.py 完成）、待办合并协议防丢、
 *   形象库新结构适配 + 小图换装抽屉 + 自动刷新、演示模式防泄漏、时间编辑预填默认时长、
 *   额度严格校验、Electron/IPC 收紧（sandbox/导航/新窗口/sender/任意路径仅对话框）、
 *   快捷键规范化与单键禁止、开机自启真实生效与失效清理、贴边动画序号、托盘单击/双击不冲突、
 *   恢复标准尺寸不再逐帧 setBounds、视频首帧前保留 poster、形象回退链修复。
 */
const {
  app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage,
  globalShortcut, dialog, Notification, shell
} = require('electron');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const {
  loadConfig, saveConfig, loadState, saveState, ensureDir, ensureLayout, resolveUserDir
} = require('./config');
const { QuotaWatcher, resolveQuotaFile } = require('./quota');
const { PackManager } = require('./packs');
const { LibraryManager, resolveLibraryRoot, discoverLibraryRoots } = require('./library');
const { TodoStore, toMs } = require('./todos');
const { StatsStore, dayKey } = require('./stats');
const { normalizeAccel } = require('./shortcuts');
const geometry = require('./geometry');
const { ensureSyncDirs, resolveSyncLayout } = require('./syncpaths');
const { pathToFileURL, fileURLToPath } = require('url');

// ---------------------------------------------------------------------------
// 单实例
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

const IS_DEV = !app.isPackaged;
const IS_TEST = !app.isPackaged && process.env.MUSE_E2E === '1';
const DEBUG_IPC = IS_DEV || process.env.MUSE_DEVTOOLS === '1';

// ---------------------------------------------------------------------------
// 分层目录：程序目录只读；运行数据全部落用户数据目录（可用 MUSE_HOME 覆盖）
// ---------------------------------------------------------------------------
const USER_DIR = resolveUserDir(process.env, process.env.LOCALAPPDATA);
const DIRS = ensureLayout(USER_DIR);
const LOCAL_PACKS_DIR = path.join(USER_DIR, 'packs-local');
ensureDir(LOCAL_PACKS_DIR);
const LEDGER_FILE = path.join(USER_DIR, 'todos-ledger.jsonl');

app.setPath('userData', DIRS.data);
app.setPath('sessionData', DIRS.data);
app.setAppUserModelId('Muse.DesktopWidget');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const RES = path.join(__dirname, 'assets');
const RENDERER = path.join(__dirname, 'renderer');
const ICON_SET = (() => {
  const packed = path.join(RES, 'icons');
  if (app.isPackaged) return packed;
  try {
    const marker = fs.readFileSync(path.join(packed, 'set.txt'), 'utf8').trim();
    if (marker === 'neutral' || marker === 'personal') return packed;
  } catch (_) {}
  const personal = path.join(RES, 'personal');
  if (fs.existsSync(personal) && process.env.MUSE_ICON_SET !== 'neutral') return personal;
  return path.join(RES, 'neutral');
})();
function iconFile(name) { return path.join(ICON_SET, name); }

// ---------------------------------------------------------------------------
// 常量与几何
// ---------------------------------------------------------------------------
const PAD = 12;
// v1.3：窗口两档固定模板（标准 340×576 / 紧凑 260×412）；不再支持 220~520 任意等比缩放
const TIER_W = { standard: 340, compact: 260 };
const TIER_H = { standard: 576, compact: 412 };
const CARD_STD_W = TIER_W.standard;
const CARD_MIN_W = TIER_W.compact;
const CARD_MAX_W = TIER_W.standard;
const SNAP_HYSTERESIS = 18; // 拖拽吸附迟滞（像素），防抖防在两档边界来回跳
const TIER_SNAP_ANIM_MS = 160;
const TAB = { side: { w: 14, h: 96 }, top: { w: 120, h: 14 } };
const SNAP_DIST = 10;
const COLLAPSE_ANIM_MS = 180;
const EXPAND_ANIM_MS = 200;
const RUN_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_REG_NAME = 'MuseDesktopWidget';

let cfg = null;
let state = null;
let win = null;
let tray = null;
let quota = null;
let packs = null;
let library = null;
let todos = null;
let stats = null;
let isQuitting = false;

let animating = false;
let dockAnimSeq = 0;
let animFallbackTimer = null;
let suppressMoveUntil = 0;
let moveSettleTimer = null;
let hoverOutSince = 0;
let hoverCollapseTimer = null;
let hoverExpandTimer = null;
let lastViewJson = '';
let lastTraySig = '';
let lastTrayTip = '';
let pendingFx = null;
let packApplySeq = 0;
let lastNotices = [];
const counters = { setBounds: 0, dockCycles: 0, collapseCount: 0, expandCount: 0 };
let shortcutStatus = {};
let resizeSession = null;
let tickCount = 0;
let trayClickTimer = null;
let lastTrayMenu = [];
let packsTimer = null;
let detectedLibs = [];
let libraryNotify = { thumbs: 0 };
let autoLaunchEff = false;
let lastRestoreInfo = null;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function workAreaFor(bounds) {
  const d = screen.getDisplayMatching({
    x: Math.round(bounds.x), y: Math.round(bounds.y),
    width: Math.round(bounds.width), height: Math.round(bounds.height)
  });
  return d.workArea;
}
function currentWorkArea() {
  try {
    if (win && !win.isDestroyed()) return workAreaFor(win.getBounds());
  } catch (_) {}
  return screen.getPrimaryDisplay().workArea;
}

function tierOf(v) {
  if (v === 'compact' || v === 'standard') return v;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n <= 300 ? 'compact' : 'standard';
  return 'standard';
}
/** v1.3 两档固定模板：按档位返回固定卡片/窗口尺寸（v1.4 复用 geometry.js 纯函数，便于无 Electron 单测） */
function cardDims(tierOrW, wa) {
  return geometry.cardDims(tierOrW, wa || currentWorkArea());
}
function currentTier() { return tierOf(cfg && cfg.tier); }

function clampBounds(b, wa) {
  const width = Math.min(Math.round(b.width), wa.width);
  const height = Math.min(Math.round(b.height), wa.height);
  return {
    x: Math.round(clamp(b.x, wa.x, wa.x + wa.width - width)),
    y: Math.round(clamp(b.y, wa.y, wa.y + wa.height - height)),
    width, height
  };
}

function defaultFloatBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const d = cardDims(currentTier(), wa);
  return {
    x: wa.x + wa.width - d.winW - 28,
    y: wa.y + clamp(Math.round((wa.height - d.winH) * 0.18), 24, Math.max(24, wa.height - d.winH)),
    width: d.winW,
    height: d.winH
  };
}

function tabBoundsFor(edge, ref) {
  const wa = workAreaFor(ref);
  if (edge === 'top') {
    const W = TAB.top.w + PAD * 2;
    const H = TAB.top.h + PAD * 2;
    const cx = ref.x + ref.width / 2;
    const x = clamp(Math.round(cx - W / 2), wa.x, wa.x + wa.width - W);
    return { x, y: wa.y - PAD, width: W, height: H };
  }
  const W = TAB.side.w + PAD * 2;
  const H = TAB.side.h + PAD * 2;
  const cy = ref.y + ref.height / 2;
  const y = clamp(Math.round(cy - H / 2), wa.y, wa.y + wa.height - H);
  const x = edge === 'left' ? wa.x - PAD : wa.x + wa.width - TAB.side.w - PAD;
  return { x, y, width: W, height: H };
}

function setWinBounds(b) {
  suppressMoveUntil = Date.now() + 500;
  counters.setBounds += 1;
  win.setBounds({
    x: Math.round(b.x), y: Math.round(b.y),
    width: Math.round(b.width), height: Math.round(b.height)
  });
}

function persistState() { saveState(USER_DIR, state); }
function persistConfig() { saveConfig(USER_DIR, cfg); }

// ---------------------------------------------------------------------------
// 番茄时钟引擎
// ---------------------------------------------------------------------------
function minutesToMs(min) { return Math.max(1000, Math.round(Number(min) * 60 * 1000)); }

function isLongBreakNow() {
  return state.timer.phase === 'break' && !!state.timer.breakLong;
}

function phaseDurationMs(phase, breakLong) {
  if (phase === 'break') return minutesToMs(breakLong ? cfg.longBreakMinutes : cfg.breakMinutes);
  return minutesToMs(cfg.focusMinutes);
}
function currentDurationMs() { return phaseDurationMs(state.timer.phase, state.timer.breakLong); }

function initTimer() {
  const t = state.timer;
  const now = Date.now();
  if (t.phase === 'break' && isLongBreakNow() && !cfg.longBreakEnabled) t.breakLong = false;
  if (t.status === 'ready') {
    t.remainingMs = currentDurationMs();
    t.endAt = null;
  } else if (t.status === 'running') {
    if (t.endAt == null) {
      t.status = t.remainingMs != null ? 'paused' : 'ready';
      t.remainingMs = t.remainingMs != null ? t.remainingMs : currentDurationMs();
    } else if (t.endAt > now) {
      t.remainingMs = t.endAt - now;
    } else {
      markCompleted(true);
    }
  } else if (t.status === 'paused') {
    if (t.remainingMs == null) t.remainingMs = currentDurationMs();
    if (t.remainingMs > currentDurationMs()) t.remainingMs = currentDurationMs();
    t.endAt = null;
  } else if (t.status === 'celebrating') {
    if (t.celebrateEndAt == null || t.celebrateEndAt <= now) finishCelebration(true);
  }
}

function markCompleted(silentFx) {
  const t = state.timer;
  const now = Date.now();
  const completedPhase = t.phase;
  const totalMs = currentDurationMs();
  t.completedPhase = completedPhase;
  t.completedTotalMs = totalMs;
  if (completedPhase === 'focus') {
    t.cycleCount = (t.cycleCount || 0) + 1;
    if (stats) stats.recordRound(totalMs / 60000);
    const sel = state.todos && state.todos.selectedId;
    if (sel && todos && todos.find(sel) && todos.find(sel).status === 'open') {
      try { todos.addFocusRound(sel, totalMs / 60000); } catch (_) {}
    }
  }
  t.status = 'celebrating';
  t.remainingMs = 0;
  t.endAt = null;
  t.celebrateEndAt = now + Math.max(0, Number(cfg.milestoneSeconds) || 0) * 1000;
  persistState();
  if (cfg.milestoneSeconds <= 0) { finishCelebration(silentFx); return; }
  if (silentFx) pendingFx = { completed: completedPhase };
  else sendFx({ completed: completedPhase });
}

function finishCelebration(silent) {
  const t = state.timer;
  const completed = t.completedPhase || t.phase;
  const next = completed === 'focus' ? 'break' : 'focus';
  t.phase = next;
  t.completedPhase = null;
  t.completedTotalMs = null;
  t.celebrateEndAt = null;
  if (next === 'break') {
    const every = Math.max(1, Math.round(Number(cfg.longBreakEvery) || 4));
    t.breakLong = !!cfg.longBreakEnabled && ((t.cycleCount || 0) % every === 0);
  } else {
    t.breakLong = false;
  }
  t.remainingMs = currentDurationMs();
  if (cfg.autoStartNext) {
    t.status = 'running';
    t.endAt = Date.now() + t.remainingMs;
  } else {
    t.status = 'ready';
    t.endAt = null;
  }
  if (!silent) persistState();
}

function timerStart() {
  const t = state.timer;
  if (t.status === 'running' || t.status === 'celebrating') return;
  if (!(t.remainingMs > 0)) t.remainingMs = currentDurationMs();
  t.status = 'running';
  t.endAt = Date.now() + t.remainingMs;
  persistState();
  pushView(true);
}

function timerPause() {
  const t = state.timer;
  if (t.status !== 'running') return;
  t.remainingMs = Math.max(0, t.endAt - Date.now());
  t.endAt = null;
  t.status = 'paused';
  persistState();
  pushView(true);
}

function timerToggle() {
  if (state.timer.status === 'running') timerPause(); else timerStart();
}

function timerReset() {
  const t = state.timer;
  if (t.status === 'celebrating') t.celebrateEndAt = null;
  t.completedPhase = null;
  t.completedTotalMs = null;
  t.status = 'ready';
  t.endAt = null;
  t.remainingMs = currentDurationMs();
  persistState();
  pushView(true);
}

function timerSetPhase(phase) {
  if (phase !== 'focus' && phase !== 'break') return;
  const t = state.timer;
  t.phase = phase;
  t.breakLong = false;
  t.status = 'ready';
  t.endAt = null;
  t.celebrateEndAt = null;
  t.completedPhase = null;
  t.completedTotalMs = null;
  t.remainingMs = currentDurationMs();
  persistState();
  pushView(true);
}

function timerTick() {
  const t = state.timer;
  const now = Date.now();
  if (t.status === 'running' && t.endAt != null && now >= t.endAt) {
    markCompleted(false);
    pushView(true);
  } else if (t.status === 'celebrating' && (t.celebrateEndAt == null || now >= t.celebrateEndAt)) {
    finishCelebration(false);
    pushView(true);
  }
}

function sendFx(payload) {
  if (win && !win.isDestroyed()) {
    if (win.webContents.isLoading()) pendingFx = payload;
    else win.webContents.send('fx:complete', payload);
  }
}

/**
 * 行内改时长（v1.2）：
 *   - 庆祝状态禁用（不取消庆祝）
 *   - seconds 1..35999
 *   - 若输入值等于该阶段当前默认时长 → 视为未修改：不改配置、不改变暂停/运行状态（运行中已由渲染端先暂停的保持暂停）
 *   - 修改当前阶段默认时长 → 保存并回到待开始（剩余=新时长）
 */
function setDurationSeconds(phase, seconds) {
  const sec = Number(seconds);
  if (!Number.isInteger(sec) || sec < 1 || sec > 35999) return { ok: false, error: '时长须在 00:01 - 599:59 之间' };
  if (phase !== 'focus' && phase !== 'break') return { ok: false, error: '阶段非法' };
  const t = state.timer;
  if (t.status === 'celebrating') return { ok: false, error: '完成庆祝中，暂不可修改时长' };
  const isLongNow = t.phase === 'break' && !!t.breakLong;
  const oldDefaultMs = phase === 'focus'
    ? minutesToMs(cfg.focusMinutes)
    : (isLongNow ? minutesToMs(cfg.longBreakMinutes) : minutesToMs(cfg.breakMinutes));
  // 与当前默认时长一致 → 不改默认值（关键时刻：暂停后直接 Enter 不应改默认时长）
  if (Math.abs(sec * 1000 - oldDefaultMs) <= 500) {
    return { ok: true, unchanged: true, seconds: sec, focusMinutes: cfg.focusMinutes, breakMinutes: cfg.breakMinutes };
  }
  const mins = Math.round((sec / 60) * 1e6) / 1e6;
  if (phase === 'focus') cfg.focusMinutes = mins;
  else if (isLongNow) cfg.longBreakMinutes = mins;
  else cfg.breakMinutes = mins;
  persistConfig();
  if (t.phase === phase) {
    t.status = 'ready';
    t.endAt = null;
    t.celebrateEndAt = null;
    t.completedPhase = null;
    t.completedTotalMs = null;
    t.remainingMs = currentDurationMs();
  }
  persistState();
  pushView(true);
  return { ok: true, seconds: sec, focusMinutes: cfg.focusMinutes, breakMinutes: cfg.breakMinutes };
}

function applyPreset(focusMinutes, breakMinutes) {
  const f = Number(focusMinutes), b = Number(breakMinutes);
  if (!Number.isFinite(f) || !Number.isFinite(b) || f < 1 / 60 || b < 1 / 60 || f > 600 || b > 600) return { ok: false, error: '预设参数非法' };
  if (state.timer.status === 'celebrating') return { ok: false, error: '完成庆祝中，暂不可切换预设' };
  cfg.focusMinutes = f;
  cfg.breakMinutes = b;
  persistConfig();
  const t = state.timer;
  t.phase = 'focus';
  t.breakLong = false;
  t.status = 'ready';
  t.endAt = null;
  t.celebrateEndAt = null;
  t.completedPhase = null;
  t.completedTotalMs = null;
  t.remainingMs = currentDurationMs();
  persistState();
  pushView(true);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 演示模式数据脱敏（主卡/抽屉/编辑/设置/托盘/调试通知均不显示额度数值、标题、日期、真实路径）
// ---------------------------------------------------------------------------
function demoQuotaHidden() {
  return {
    status: 'hidden', stale: false, hasData: false, usedPercent: null, resetAt: null, updatedAt: null,
    plan: '', incomplete: false, missing: [], detail: '演示模式已隐藏', checkedAt: Date.now(), demoHidden: true
  };
}
function visibleQuota(snap) { return cfg && cfg.demoMode ? demoQuotaHidden() : snap; }
function hiddenTodoState(st) {
  if (!st) return st;
  // P1-18：演示载荷脱敏——不下发标题/优先级/创建更新完成时间/轮次分钟/标签/到期时间
  return {
    items: (st.items || []).map((it) => ({
      id: it.id, title: '••••（演示模式已隐藏）', status: it.status, demoHidden: true
    })),
    lastSyncAt: null, inboxUpdatedAt: null, inboxError: '', inboxMissing: false,
    syncError: '', syncOk: false, conflicts: [], tombstones: [], eventStats: null, dir: '', demoHidden: true
  };
}
function visibleTodosState(st) { return cfg && cfg.demoMode ? hiddenTodoState(st) : st; }

/** 演示模式写操作锁（P1-13：写 IPC / 托盘换装等统一拒绝） */
function demoLocked(label) {
  if (!cfg || !cfg.demoMode) return null;
  return { ok: false, error: '演示模式已锁定写操作' + (label ? `（${label}）` : '') };
}

/** 下发前复检本地缓存文件 URL 的真实路径仍在缓存根内（P1-14） */
function safeFileUrlInRoot(u, rootDir) {
  if (!u || typeof u !== 'string' || !rootDir) return '';
  try {
    const raw = String(u).split('#')[0].split('?')[0];
    if (!/^file:/i.test(raw)) return '';
    const p = fileURLToPath(raw);
    const real = fs.realpathSync(p);
    const rr = fs.realpathSync(rootDir);
    if (real === rr || real.startsWith(rr + path.sep)) return u;
  } catch (_) {}
  return '';
}
function safeUrls(urls, rootDir) {
  const out = {};
  const src = urls && typeof urls === 'object' ? urls : {};
  for (const k of Object.keys(src)) {
    const s = safeFileUrlInRoot(src[k], rootDir);
    if (s) out[k] = s;
  }
  return out;
}

/** v1.4 Muse 同步状态（额度/待办版本化快照；演示模式全部脱敏） */
function buildSyncStatus() {
  const demo = !!(cfg && cfg.demoMode);
  const dir = typeof cfg.museSyncDir === 'string' ? cfg.museSyncDir.trim() : '';
  const qS = quota && typeof quota.syncInfo === 'function' ? quota.syncInfo()
    : { enabled: false, mode: 'file', dir: '', snapshotFile: '', snapshotAt: null, updatedAt: null, status: 'waiting', stale: false, available: true, error: '' };
  const tS = todos && typeof todos.syncInfo === 'function' ? todos.syncInfo()
    : { enabled: false, mode: 'file', dir: '', snapshotFile: '', snapshotAt: null, snapshotUpdatedAt: null, available: true, error: '', readbackFile: '', readbackError: '' };
  const qErr = qS.error || '';
  const tErr = tS.error || '';
  const rbErr = tS.readbackError || '';
  const layout = dir ? ((qS.layout && qS.layout !== 'none') ? qS.layout : ((tS.layout && tS.layout !== 'none') ? tS.layout : resolveSyncLayout(dir).layout)) : 'none';
  return {
    enabled: !!dir,
    dir: demo ? '' : dir,
    layout: demo ? '' : layout,
    demoHidden: demo,
    quota: {
      enabled: !!qS.enabled,
      mode: demo ? 'hidden' : (qS.mode || 'file'),
      snapshotFile: demo ? '' : (qS.snapshotFile || ''),
      snapshotAt: demo ? null : (qS.snapshotAt || null),
      updatedAt: demo ? null : (qS.updatedAt || null),
      status: demo ? 'hidden' : (qS.status || 'waiting'),
      stale: demo ? false : !!qS.stale,
      available: demo ? true : qS.available !== false,
      error: demo ? '' : qErr
    },
    todos: {
      enabled: !!tS.enabled,
      mode: demo ? 'hidden' : (tS.mode || 'file'),
      snapshotFile: demo ? '' : (tS.snapshotFile || ''),
      snapshotAt: demo ? null : (tS.snapshotAt || null),
      updatedAt: demo ? null : (tS.snapshotUpdatedAt || null),
      available: demo ? true : tS.available !== false,
      error: demo ? '' : tErr,
      readbackFile: demo ? '' : (tS.readbackFile || ''),
      readbackError: demo ? '' : rbErr
    },
    error: demo ? '' : (qErr || tErr || rbErr),
    checkedAt: Date.now()
  };
}
function sendQuota(snap) {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  win.webContents.send('quota:update', visibleQuota(snap));
}

// ---------------------------------------------------------------------------
// 视图快照
// ---------------------------------------------------------------------------
function buildView() {
  const t = state.timer;
  const now = Date.now();
  const totalMs = t.status === 'celebrating' ? (t.completedTotalMs || currentDurationMs()) : currentDurationMs();
  let remainingMs;
  if (t.status === 'running' && t.endAt != null) remainingMs = Math.max(0, t.endAt - now);
  else if (t.status === 'celebrating') remainingMs = 0;
  else remainingMs = Math.max(0, t.remainingMs != null ? t.remainingMs : totalMs);
  const progress = t.status === 'celebrating' ? 1 : clamp(1 - remainingMs / Math.max(1, totalMs), 0, 1);
  const dims = cardDims(currentTier(), currentWorkArea());
  const demo = !!cfg.demoMode;

  const every = Math.max(1, Math.round(Number(cfg.longBreakEvery) || 4));
  const longBreakSuggested = t.status === 'celebrating' && t.completedPhase === 'focus'
    && !!cfg.longBreakEnabled && ((t.cycleCount || 0) % every === 0);

  const todoState = todos ? todos.state() : { items: [], lastSyncAt: null };
  const openItems = todoState.items.filter((x) => x.status === 'open');
  const activeTodo = !demo && state.todos.selectedId ? todoState.items.find((x) => x.id === state.todos.selectedId && x.status === 'open') : null;
  if (!demo && state.todos.selectedId && !activeTodo) state.todos.selectedId = null;
  const dueItems = openItems.filter((x) => {
    const tt = toMs(x.remind_at) || toMs(x.due_at);
    return tt && tt <= now;
  });
  // 演示模式不暴露到期数量/时间
  const dueCount = demo ? 0 : dueItems.length;

  const pk = packs && packs.active ? packs.active : { id: 'fallback', name: '占位海报', version: '', origin: 'fallback', urls: {}, quality: { status: 'placeholder', missing: [] }, updated_at: '', description: '' };
  const sourceAvailable = !(pk.origin === 'cache' && /^lib-/.test(pk.id)) && pk.sourceAvailable !== false;

  return {
    version: app.getVersion(),
    phase: t.phase,
    breakLong: !!t.breakLong,
    status: t.status,
    completedPhase: t.completedPhase || null,
    remainingSec: Math.ceil(remainingMs / 1000),
    totalSec: Math.ceil(totalMs / 1000),
    progress: Math.round(progress * 200) / 200,
    cycleCount: t.cycleCount || 0,
    longBreakSuggested,
    cfg: {
      alwaysOnTop: !!cfg.alwaysOnTop,
      tier: dims.tier, cardW: dims.cardW, cardH: dims.cardH, fitScale: dims.fitScale || 1,
      previewScale: (resizeSession && resizeSession.previewScale) ? resizeSession.previewScale : 1,
      resizing: !!resizeSession,
      dockEnabled: !!cfg.dockEnabled,
      demoMode: demo,
      hoverCollapseDelayMs: Number(cfg.hoverCollapseDelayMs) || 700,
      focusMinutes: cfg.focusMinutes,
      breakMinutes: cfg.breakMinutes,
      longBreakEnabled: !!cfg.longBreakEnabled,
      longBreakMinutes: cfg.longBreakMinutes,
      longBreakEvery: every,
      autoStartNext: !!cfg.autoStartNext,
      milestoneSeconds: cfg.milestoneSeconds,
      shortcuts: { ...cfg.shortcuts },
      autoLaunch: !!cfg.autoLaunch,
      autoLaunchEffective: !!autoLaunchEff,
      packLibraryDir: demo ? '' : (cfg.packLibraryDir || ''),
      todoDir: demo ? '' : (cfg.todoDir || '')
    },
    ui: {
      dockState: state.ui.dockState,
      dockEdge: state.ui.dockEdge,
      pinned: !!state.ui.pinned,
      hasDock: !!state.ui.dockEdge,
      drawerOpen: !!state.ui.drawerOpen,
      settingsOpen: !!state.ui.settingsOpen,
      dressOpen: !!state.ui.dressOpen
    },
    pack: {
      id: demo ? '' : pk.id, name: demo ? '••••（演示模式）' : pk.name, version: demo ? '' : pk.version, origin: demo ? 'hidden' : pk.origin,
      applySeq: packApplySeq,
      updated_at: demo ? '' : (pk.updated_at || ''),
      // P1-14：每次下发前复检缓存媒体真实路径（库外符号链接不下发）
      urls: demo ? {} : safeUrls(pk.urls, DIRS.packsCache),
      quality: demo ? { status: 'placeholder', missing: [] } : (pk.quality || { status: pk.origin === 'fallback' ? 'placeholder' : 'static', missing: [] }),
      sourceAvailable: demo ? false : sourceAvailable,
      fallbackReason: demo ? '' : (packs ? packs.fallbackReason : '')
    },
    todo: demo ? {
      // P1-13：演示载荷不暴露准确计数 / 同步时间 / 当前任务
      openCount: null, doneCount: null, hasOpen: openItems.length > 0,
      dueCount: 0, activeId: null, activeTitle: '', activeRounds: 0, activeMinutes: 0,
      lastSyncAt: null, inboxUpdatedAt: null, syncError: '', syncOk: false, demoHidden: true
    } : {
      openCount: openItems.length,
      doneCount: todoState.items.filter((x) => x.status === 'done').length,
      hasOpen: openItems.length > 0,
      dueCount,
      activeId: activeTodo ? activeTodo.id : null,
      activeTitle: activeTodo ? activeTodo.title : '',
      activeRounds: activeTodo ? activeTodo.focus_rounds : 0,
      activeMinutes: activeTodo ? activeTodo.focus_minutes : 0,
      lastSyncAt: todoState.lastSyncAt || null,
      inboxUpdatedAt: todoState.inboxUpdatedAt || null,
      syncError: todoState.syncError || '',
      syncOk: !todoState.syncError,
      demoHidden: false
    },
    sync: buildSyncStatus(),
    stats: demo ? { today: { date: '', rounds: 0, minutes: 0 }, week: [] } : (stats ? stats.view() : { today: { date: dayKey(new Date()), rounds: 0, minutes: 0 }, week: [] }),
    shortcutStatus: { ...shortcutStatus }
  };
}

function pushView(force) {
  if (!win || win.isDestroyed()) return;
  const view = buildView();
  const json = JSON.stringify(view);
  if (force || json !== lastViewJson) {
    lastViewJson = json;
    if (!win.webContents.isLoading()) win.webContents.send('view:update', view);
  }
  refreshTray(view);
}

function pushTodos() {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  win.webContents.send('todos:update', visibleTodosState(todos ? todos.state() : null));
}

function pushPack() { pushView(true); }

function sendPacksUpdate() {
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  win.webContents.send('packs:update', packSummary());
}

// ---------------------------------------------------------------------------
// 窗口 / 贴边动画（带序号）/ 光标轮询
// ---------------------------------------------------------------------------
function createWindow() {
  let fb = state.ui.floatBounds ? { ...state.ui.floatBounds } : defaultFloatBounds();
  const wa0 = workAreaFor(fb);
  const dims = cardDims(currentTier(), wa0);
  cfg.cardW = dims.cardW;
  fb.width = dims.winW;
  fb.height = dims.winH;
  state.ui.floatBounds = clampBounds(fb, wa0);

  let startBounds = state.ui.floatBounds;
  if (state.ui.dockState === 'docked' && state.ui.dockEdge) startBounds = tabBoundsFor(state.ui.dockEdge, state.ui.floatBounds);

  win = new BrowserWindow({
    ...startBounds,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: !!cfg.alwaysOnTop,
    show: false,
    icon: iconFile('icon.png'),
    title: 'muse-desktop-widget',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,                // v1.2：开启沙箱（preload 仅用 electron 的 contextBridge/ipcRenderer）
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
      devTools: DEBUG_IPC
    }
  });

  win.setMenu(null);
  if (cfg.alwaysOnTop) win.setAlwaysOnTop(true, 'floating');
  suppressMoveUntil = Date.now() + 1500;

  // 安全：禁止导航、禁止新窗口、禁止 webview
  try {
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => { e.preventDefault(); });
    wc.on('will-attach-webview', (e) => { e.preventDefault(); });
    wc.session.setPermissionRequestHandler((_webContents, _permission, cb) => cb(false));
  } catch (_) {}

  win.loadFile(path.join(RENDERER, 'index.html'));

  win.on('move', () => {
    if (animating || resizeSession || Date.now() < suppressMoveUntil) return;
    if (moveSettleTimer) clearTimeout(moveSettleTimer);
    moveSettleTimer = setTimeout(onMoveSettle, 220);
  });
  win.on('focus', () => {
    if (!library) return;
    try { library.requestScan('focus'); } catch (_) {}
  });

  win.on('close', (e) => {
    if (!isQuitting) { e.preventDefault(); win.hide(); refreshTray(); }
  });
  win.on('show', () => refreshTray());
  win.on('hide', () => refreshTray());

  win.webContents.on('did-finish-load', () => {
    if (pendingFx) {
      const fx = pendingFx;
      pendingFx = null;
      win.webContents.send('fx:complete', fx);
    }
    pushView(true);
    pushTodos();
    sendQuota(quota ? quota.snapshot : null);
    sendPacksUpdate();
  });
  win.once('ready-to-show', () => {
    win.showInactive();
    if (cfg.alwaysOnTop) win.setAlwaysOnTop(true, 'floating');
    pushView(true);
    pushTodos();
  });
}

function onMoveSettle() {
  moveSettleTimer = null;
  if (!win || win.isDestroyed() || animating || resizeSession) return;
  if (state.ui.dockState === 'docked') return;
  const b = win.getBounds();
  const wa = workAreaFor(b);
  let edge = null;
  if (cfg.dockEnabled) {
    if (b.x <= wa.x + SNAP_DIST) edge = 'left';
    else if (b.x + b.width >= wa.x + wa.width - SNAP_DIST) edge = 'right';
    else if (b.y <= wa.y + SNAP_DIST) edge = 'top';
  }
  if (edge) {
    state.ui.floatBounds = clampBounds(b, wa);
    state.ui.dockEdge = edge;
    state.ui.pinned = false;
    dockCollapse(true);
  } else {
    state.ui.dockEdge = null;
    state.ui.dockState = 'normal';
    state.ui.pinned = false;
    state.ui.floatBounds = clampBounds(b, wa);
    persistState();
    pushView(true);
  }
}

/** 发送贴边动画指令（带序号，旧回调不能结束新动画）；渲染端完成后回 IPC 'anim:done'，超时兜底 */
function startDockAnim(type, ms, edge) {
  if (!win || win.isDestroyed()) return null;
  dockAnimSeq += 1;
  const seq = dockAnimSeq;
  animating = true;
  if (animFallbackTimer) clearTimeout(animFallbackTimer);
  win.webContents.send('dock:anim', { type, ms, edge: edge || state.ui.dockEdge, seq });
  animFallbackTimer = setTimeout(() => finishDockAnim(type, seq), ms + 340);
  return seq;
}

function finishDockAnim(type, seq) {
  if (seq == null) seq = dockAnimSeq;
  if (seq !== dockAnimSeq) return; // 旧动画/旧回调：忽略
  if (animFallbackTimer) { clearTimeout(animFallbackTimer); animFallbackTimer = null; }
  if (type === 'collapse') finalizeCollapse(seq);
  else if (type === 'expand') finalizeExpand(seq);
}

/** 缩成贴边细条：窗口只在起点与终点各改一次 bounds（动画中间为 CSS transform） */
function dockCollapse(save) {
  const ui = state.ui;
  if (!ui.dockEdge) return;
  if (animating) return;
  if (ui.dockState === 'docked') return;
  if (!win || win.isDestroyed()) return;
  clearHoverTimers();
  ui.pinned = false;
  ui._collapseSave = save !== false;
  counters.collapseCount += 1;
  if (counters.collapseCount % 20 === 0) counters.dockCycles = Math.floor(counters.collapseCount / 20);
  startDockAnim('collapse', COLLAPSE_ANIM_MS, ui.dockEdge);
}

function finalizeCollapse() {
  const ui = state.ui;
  if (!ui.dockEdge) { animating = false; return; }
  const target = tabBoundsFor(ui.dockEdge, ui.floatBounds);
  animating = false;
  ui.dockState = 'docked';
  ui.pinned = false;
  if (win && !win.isDestroyed()) setWinBounds(target);
  suppressMoveUntil = Date.now() + 350;
  if (ui._collapseSave !== false) persistState();
  ui._collapseSave = undefined;
  hoverOutSince = 0;
  pushView(true);
}

/** 从贴边条展开：先窗口设目标 bounds（1 次），渲染端做 CSS 展开动画 */
function expandFromDock(pin) {
  const ui = state.ui;
  if (ui.dockState !== 'docked') {
    if (pin) { ui.pinned = true; persistState(); pushView(true); }
    return;
  }
  if (animating || !win || win.isDestroyed()) return;
  clearHoverTimers();
  const wa = workAreaFor(ui.floatBounds);
  const dims = cardDims(currentTier(), wa);
  const target = clampBounds({
    x: ui.floatBounds.x, y: ui.floatBounds.y,
    width: dims.winW, height: dims.winH
  }, wa);
  ui.floatBounds = target;
  ui.dockState = 'preview';
  if (pin) ui.pinned = true;
  hoverOutSince = 0;
  counters.expandCount += 1;
  animating = true;
  setWinBounds(target);
  if (win.webContents.isLoading()) {
    animating = false;
    persistState();
    pushView(true);
    return;
  }
  lastViewJson = '';
  pushView(true);
  startDockAnim('expand', EXPAND_ANIM_MS, ui.dockEdge);
}

function finalizeExpand() {
  animating = false;
  if (win && !win.isDestroyed()) suppressMoveUntil = Date.now() + 250;
  persistState();
  pushView(true);
}

function clearHoverTimers() {
  if (hoverCollapseTimer) { clearTimeout(hoverCollapseTimer); hoverCollapseTimer = null; }
  if (hoverExpandTimer) { clearTimeout(hoverExpandTimer); hoverExpandTimer = null; }
  hoverOutSince = 0;
}

function inRect(pt, b, margin) {
  const m = margin || 0;
  return pt.x >= b.x - m && pt.x < b.x + b.width + m && pt.y >= b.y - m && pt.y < b.y + b.height + m;
}

/** 100ms 轮询：贴边悬停意图（延迟+滞回）与离开收回 */
function pollDock() {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  if (animating || resizeSession) return;
  const ui = state.ui;
  if (!cfg.dockEnabled || !ui.dockEdge) { clearHoverTimers(); return; }
  const cur = screen.getCursorScreenPoint();
  if (ui.dockState === 'docked') {
    const wb = win.getBounds();
    const hit = ui.dockEdge === 'top'
      ? { x: wb.x + PAD, y: wb.y + PAD, width: wb.width - PAD * 2, height: wb.height - PAD * 2 + 4 }
      : { x: wb.x + PAD, y: wb.y + PAD, width: wb.width - PAD * 2 + 4, height: wb.height - PAD * 2 };
    if (inRect(cur, hit, 2)) {
      if (!hoverExpandTimer) {
        const delay = clamp(Number(cfg.hoverExpandDelayMs) || 0, 0, 2000);
        if (delay <= 0) expandFromDock(false);
        else hoverExpandTimer = setTimeout(() => {
          hoverExpandTimer = null;
          if (!animating && state.ui.dockState === 'docked' && inRect(screen.getCursorScreenPoint(), hit, 6)) expandFromDock(false);
        }, delay);
      }
      return;
    }
    if (hoverExpandTimer) { clearTimeout(hoverExpandTimer); hoverExpandTimer = null; }
    return;
  }
  if (ui.dockState === 'preview') {
    if (ui.pinned) { hoverOutSince = 0; return; }
    const b = ui.floatBounds;
    if (inRect(cur, b, 2)) {
      hoverOutSince = 0;
      if (hoverCollapseTimer) { clearTimeout(hoverCollapseTimer); hoverCollapseTimer = null; }
    } else {
      if (!hoverOutSince) hoverOutSince = Date.now();
      const delay = Math.max(150, Number(cfg.hoverCollapseDelayMs) || 700);
      if (Date.now() - hoverOutSince >= delay) dockCollapse(true);
      else if (!hoverCollapseTimer) {
        hoverCollapseTimer = setTimeout(() => {
          hoverCollapseTimer = null;
          if (!animating && state.ui.dockState === 'preview' && !state.ui.pinned) {
            if (!inRect(screen.getCursorScreenPoint(), state.ui.floatBounds, 4)) dockCollapse(true);
          }
        }, Math.max(50, delay - (Date.now() - hoverOutSince) + 10));
      }
    }
  }
}

function setAlwaysOnTop(flag) {
  cfg.alwaysOnTop = !!flag;
  persistConfig();
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(cfg.alwaysOnTop, cfg.alwaysOnTop ? 'floating' : 'normal');
  persistState();
  pushView(true);
}

/** v1.3：切换窗口档位（standard 340 / compact 260），一次 setBounds + 过渡动画（复用 restore 链路） */
function applyTier(newTier, opts) {
  const o = opts || {};
  if (!win || win.isDestroyed()) return { ok: false };
  const tier = tierOf(newTier);
  if (state.ui.dockState === 'docked') {
    cfg.tier = tier;
    cfg.cardW = TIER_W[tier];
    persistConfig();
    persistState();
    pushView(true);
    return { ok: true, tier, cardW: cfg.cardW, setBoundsDelta: 0, docked: true };
  }
  const cur = win.getBounds();
  const wa = workAreaFor(cur);
  const fromDims = cardDims(currentTier(), wa);
  const dims = cardDims(tier, wa);
  if (tier === currentTier() && fromDims.cardW === dims.cardW && !o.force) {
    return { ok: true, tier, cardW: dims.cardW, unchanged: true, setBoundsDelta: 0 };
  }
  if (state.ui.dockState === 'preview') state.ui.pinned = true;
  const cx = cur.x + cur.width / 2 - PAD;
  const target = clampBounds({
    x: Math.round(cx - dims.winW / 2 + PAD), y: cur.y,
    width: dims.winW, height: dims.winH
  }, wa);
  const beforeCount = counters.setBounds;
  cfg.tier = tier;
  cfg.cardW = TIER_W[tier];
  persistConfig();
  state.ui.floatBounds = target;
  persistState();
  if (animating) {
    setWinBounds(target);
    pushView(true);
    return { ok: true, tier, cardW: dims.cardW, setBoundsDelta: counters.setBounds - beforeCount };
  }
  setWinBounds(target);
  lastRestoreInfo = { fromTier: fromDims.tier, toTier: dims.tier, fromW: fromDims.cardW, toW: dims.cardW, setBoundsDelta: counters.setBounds - beforeCount };
  lastViewJson = '';
  pushView(true);
  if (win.webContents && !win.webContents.isLoading()) {
    win.webContents.send('resize:anim', { from: fromDims.cardW / dims.cardW, toTier: dims.tier, type: 'tier' });
  }
  return { ok: true, tier, cardW: dims.cardW, setBoundsDelta: counters.setBounds - beforeCount };
}

/** 恢复标准档（340）；保留旧函数名供托盘/快捷键/旧 IPC 调用 */
function restoreStandardSize() { return applyTier('standard', { force: true }); }

/** 兼容 v1.2 的 applyCardWidth 调用：宽度就近映射到两档（<=300 紧凑，>300 标准） */
function applyCardWidth(newW) { return applyTier(tierOf(newW)); }

/** 双击在两档间切换 */
function toggleTier() { return applyTier(currentTier() === 'standard' ? 'compact' : 'standard'); }

function onResizeStart(mode, sx, sy) {
  if (!win || win.isDestroyed() || state.ui.dockState === 'docked') return { ok: false };
  if (!['right', 'bottom', 'br'].includes(mode)) return { ok: false };
  const cur = win.getBounds();
  const hasPt = sx !== null && sx !== undefined && sy !== null && sy !== undefined && Number.isFinite(Number(sx)) && Number.isFinite(Number(sy));
  const tier = currentTier();
  const dims = cardDims(tier, workAreaFor(cur));
  resizeSession = {
    mode,
    startX: hasPt ? Number(sx) : 0, startY: hasPt ? Number(sy) : 0,
    armed: hasPt,
    startBounds: cur,
    startTier: tier,
    startCardW: dims.cardW,
    startCardH: dims.cardH,
    previewScale: 1,
    targetTier: tier,
    moved: false
  };
  return { ok: true, bounds: cur, startCardW: resizeSession.startCardW, tier };
}

/** 拖拽中：不逐帧改窗口尺寸，只给渲染端发送 scale 预览；按迟滞判定最近档 */
function onResizeMove(sx, sy) {
  const s = resizeSession;
  if (!s) return;
  if (!s.armed) {
    if (sx == null) return;
    s.startX = sx; s.startY = sy; s.armed = true;
    return;
  }
  const dw = Number(sx) - s.startX;
  const dh = Number(sy) - s.startY;
  if (!s.moved && Math.abs(dw) < 2 && Math.abs(dh) < 2) return;
  const ratio = s.startCardH / s.startCardW;
  let targetW;
  if (s.mode === 'right') targetW = s.startCardW + dw;
  else if (s.mode === 'bottom') targetW = s.startCardW + dh / ratio;
  else {
    const wX = s.startCardW + dw;
    const wY = s.startCardW + dh / ratio;
    if (Math.abs(dw) < 3 && Math.abs(dh) >= 3) targetW = wY;
    else if (Math.abs(dh) < 3 && Math.abs(dw) >= 3) targetW = wX;
    else targetW = (wX + wY) / 2;
  }
  // 预览 scale：以起始档宽度为基准，限幅 0.72~1.28
  let scale = clamp(targetW / s.startCardW, 0.72, 1.28);
  scale = Math.round(scale * 100) / 100;
  if (scale === 1 && !s.moved) return;
  s.moved = true;
  s.previewScale = scale;
  // 吸附目标档：中间线 300px + 迟滞，防抖
  const mid = 300;
  const hy = SNAP_HYSTERESIS;
  let t = s.targetTier;
  if (s.startTier === 'standard') {
    if (s.targetTier === 'standard' && targetW < mid - hy) t = 'compact';
    else if (s.targetTier === 'compact' && targetW > mid + hy) t = 'standard';
    else if (s.targetTier !== 'compact' && s.targetTier !== 'standard') t = targetW < mid ? 'compact' : 'standard';
    // 反向拖回：compact 态下拖宽超过 mid+hy 判定回 standard
  } else {
    if (s.targetTier === 'compact' && targetW > mid + hy) t = 'standard';
    else if (s.targetTier === 'standard' && targetW < mid - hy) t = 'compact';
  }
  s.targetTier = t;
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
    win.webContents.send('resize:preview', { scale, targetTier: t, fromTier: s.startTier, startCardW: s.startCardW });
  }
  pushView(true);
}

/** 松手：吸附最近档，一次 setBounds + 过渡动画；未拖动/未越阈值则还原预览 */
function onResizeEnd() {
  if (!resizeSession) return { ok: false };
  const s = resizeSession;
  resizeSession = null;
  suppressMoveUntil = Date.now() + 300;
  const targetTier = s.moved ? s.targetTier : s.startTier;
  const previewScale = s.previewScale || 1;
  if (!s.moved || (targetTier === s.startTier && Math.abs(previewScale - 1) < 0.03)) {
    if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
      win.webContents.send('resize:preview', { scale: 1, targetTier: s.startTier, fromTier: s.startTier, reset: true });
    }
    pushView(true);
    return { ok: true, snapped: false, tier: s.startTier, cardW: s.startCardW };
  }
  // 一次 setBounds 到目标档；渲染端从当前预览 scale 过渡到 1
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
    win.webContents.send('resize:preview', { scale: previewScale, targetTier, fromTier: s.startTier, handoff: true });
  }
  const res = applyTier(targetTier, { force: true });
  const out = { ok: true, snapped: true, tier: cfg.tier, cardW: cardDims(cfg.tier, workAreaFor(win.getBounds())).cardW, previewScale, setBoundsDelta: res.setBoundsDelta };
  return out;
}

function toggleVisible() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) { win.hide(); return; }
  if (state.ui.dockState === 'docked') {
    win.showInactive();
    expandFromDock(false);
  } else {
    win.showInactive();
  }
  if (cfg.alwaysOnTop) win.setAlwaysOnTop(true, 'floating');
}

function showWindowAndWindowOnTop() {
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) win.show();
  if (state.ui.dockState === 'docked') expandFromDock(false);
  win.focus();
  if (cfg.alwaysOnTop) win.setAlwaysOnTop(true, 'floating');
}

// ---------------------------------------------------------------------------
// 形象库 / 形象包
// ---------------------------------------------------------------------------
function discoverLibraryCandidates() {
  const bases = [path.dirname(process.execPath), path.dirname(path.dirname(process.execPath)), app.getAppPath(), process.cwd()];
  if (process.env.MUSE_LIBRARY_BASE) bases.unshift(process.env.MUSE_LIBRARY_BASE);
  try { return discoverLibraryRoots(bases); } catch (_) { return []; }
}

function initPacks() {
  const configured = cfg.packLibraryDir || '';
  library = new LibraryManager({
    root: resolveLibraryRoot(configured),
    cacheDir: DIRS.packsCache,
    indexFile: path.join(DIRS.packsCache, 'library-index.json'),
    onChange: (ev) => scheduleLibraryResync(ev)
  });
  packs = new PackManager({
    builtinDir: path.join(__dirname, 'assets', 'packs'),
    localDir: LOCAL_PACKS_DIR,
    cacheDir: DIRS.packsCache,
    libraryDir: library.root || configured
  });
  packs.setLibraryProvider(library);
  refreshDetectedLibs();
  packs.scan();
  library.start();
  packs.scan();
  syncPacks(false);
  persistState();
}

function refreshDetectedLibs() {
  const all = discoverLibraryCandidates();
  const cur = library && library.root ? (() => { try { return fs.realpathSync(library.root); } catch (_) { return library.root; } })() : '';
  detectedLibs = all.filter((d) => d !== cur);
  return detectedLibs;
}

function scheduleLibraryResync(ev) {
  if (ev && ev.reason === 'thumb') {
    libraryNotify.thumbs += 1;
    sendPacksUpdate();
    return;
  }
  if (packsTimer) clearTimeout(packsTimer);
  packsTimer = setTimeout(() => {
    packsTimer = null;
    syncPacks(true);
    sendPacksUpdate();
    pushView(true);
  }, 120);
}

/**
 * 同步配置选中的形象与形象库/清单候选：
 *   - 形象库内容更新（同文件夹新指纹）或文件夹改名（同指纹新 ID）时，尝试原子切换到新版本；
 *     成功才提交配置，失败保留旧缓存并回退提示
 */
function syncPacks(commitRemap) {
  if (!packs) return;
  packs.setLibraryDir((library && library.root) || cfg.packLibraryDir || '');
  packs.scan();
  let targetId = cfg.activePackId || '';
  let targetVer = cfg.activePackVersion || '';
  let remap = null;
  if (library && /^lib-/.test(targetId)) {
    const provIds = new Set(library.candidates().map((c) => c.id));
    if (!provIds.has(targetId)) {
      const valid = library.items.filter((it) => it.valid && !it.syncing);
      const byFolder = valid.find((it) => it.fullName === state.packs.lastGoodFolder);
      const byFp = valid.find((it) => it.fingerprint === state.packs.lastGoodFingerprint);
      const m = byFolder || byFp;
      if (m) { remap = m; targetId = m.id; targetVer = ''; }
    }
  }
  const prevActive = packs.active;
  const prevFallback = packs.fallbackReason;
  packs.activate(targetId, targetVer, state);
  if (remap && packs.active && packs.active.id === remap.id) {
    cfg.activePackId = targetId;
    cfg.activePackVersion = '';
    persistConfig();
  } else if (remap) {
    // 新版本准备失败：不写坏配置；回退到旧版本（缓存）并提示
    if (prevActive && packs.active && packs.active.id !== remap.id) {
      // activate 已回退 lastGood 旧缓存，保持提示
    } else {
      packs.active = prevActive || packs.active;
      packs.fallbackReason = prevFallback || packs.fallbackReason;
    }
  }
  if (packs.active && packs.active.folder && packs.fallbackReason === '') state.packs.lastGoodFolder = packs.active.folder;
  persistState();
}

function publicLibraryThumbSrc(it) {
  if (!it || it.syncing || !it.valid) return '';
  try {
    if (it.roles && it.roles.poster && it.roles.poster.abs && library && typeof library._resolveInside === 'function') {
      // P0-3：只对 realpath 位于库根内的海报下发 file URL；P1-14 每次下发前复检
      if (!library._resolveInside(it.roles.poster.abs)) return '';
      if (typeof library.safeThumbSrc === 'function' && !library.safeThumbSrc(it)) return '';
      return pathToFileURL(it.roles.poster.abs).href;
    }
  } catch (_) {}
  return '';
}

function publicLibraryItem(it) {
  if (it.syncing) {
    return {
      key: 's:' + it.fullName, kind: 'library', source: 'library', origin: 'library', id: '', version: '', name: it.name, fullName: it.fullName,
      valid: false, selectable: false, status: 'syncing', missing: [], notes: it.notes || [], error: '', errors: [], updated_at: '', updatedMs: 0,
      thumbKey: '', thumbUrl: '', thumbSrc: '', roles: []
    };
  }
  if (!it.valid) {
    return {
      key: 'i:' + it.fullName, kind: 'library', source: 'library', origin: 'library', id: '', version: '', name: it.name, fullName: it.fullName,
      valid: false, selectable: false, status: 'invalid', missing: [], notes: it.notes || [], error: it.reason || '不可用', errors: it.errors || [], updated_at: '', updatedMs: 0,
      thumbKey: '', thumbUrl: '', thumbSrc: '', roles: []
    };
  }
  return {
    key: it.id + '@' + it.version, kind: 'library', source: 'library', origin: 'library', id: it.id, version: it.version,
    name: it.name, fullName: it.fullName, valid: true, selectable: true, status: it.status,
    missing: it.missing || [], notes: it.notes || [], ambiguous: it.ambiguous || [], errors: it.errors || [], error: it.reason || '',
    updated_at: it.updated_at || '', updatedMs: it.updatedMs || 0, fingerprint: it.fingerprint || '',
    thumbKey: it.thumbKey || '', thumbUrl: it.thumbUrl || '', thumbSrc: publicLibraryThumbSrc(it),
    roles: Object.keys(it.roles || {}), futureRoles: it.futureRoles || []
  };
}

function publicPending(p, demo) {
  return {
    key: demo ? 'hidden' : p.key,
    name: demo ? '••••（演示模式）' : p.name,
    fullName: demo ? '' : p.fullName,
    note: demo ? '演示模式已隐藏' : (p.note || ''),
    candidates: (p.candidates || []).map((c) => ({
      name: demo ? '••••' : c.name,
      thumbKey: demo ? '' : (c.thumbKey || ''),
      thumbUrl: demo ? '' : (c.thumbUrl || ''),
      thumbSrc: demo ? '' : (() => {
        try {
          if (!c._abs) return '';
          if (library && typeof library._resolveInside === 'function' && !library._resolveInside(c._abs)) return '';
          return pathToFileURL(c._abs).href;
        } catch (_) { return ''; }
      })()
    }))
  };
}

function packSummary() {
  const demo = !!(cfg && cfg.demoMode);
  if (!packs) return { active: null, items: [], pending: [], libraryDir: '', libraryRoot: '', libraryConfigured: false, detected: [], fallbackReason: '', lastScanAt: 0, counts: {} };
  const active = packs.active;
  const isActivePack = (p) => !!(active && p && active.id === p.id && active.version === p.version);
  const isHiddenCacheCopy = (p) => !!(p && p.origin === 'cache' && !isActivePack(p));
  const items = [];
  for (const p of packs.available || []) {
    if (p.kind !== 'manifest') continue;
    if (p.origin === 'cache' && /^lib-/.test(p.id)) continue;
    // 仅剩本地缓存副本、没有可切换来源的旧包（如旧版/公开版残留缓存）不作为选项；
    // 若它正是当前激活项（源文件暂不可用的离线缓存），仍保留为当前卡片。
    if (isHiddenCacheCopy(p)) continue;
    items.push({
      key: 'm:' + p.id + '@' + p.version, kind: 'manifest', source: 'manifest', origin: p.origin, id: p.id, version: p.version,
      name: p.name, fullName: p.name, valid: !!p.valid, selectable: !!p.valid, status: p.status,
      missing: p.missing || [], notes: [], ambiguous: [], errors: [], error: p.error || p.reason || '',
      updated_at: p.updated_at || '', updatedMs: p.updated_at ? (Date.parse(p.updated_at) || 0) : 0,
      thumbKey: '', thumbUrl: '', thumbSrc: packs.recheckThumb ? packs.recheckThumb(p) : '', roles: []
    });
  }
  if (library) {
    for (const it of library.items) items.push(publicLibraryItem(it));
  }
  if (active && /^lib-/.test(active.id) && library && !library.items.some((x) => x.valid && x.id === active.id)) {
    items.push({
      key: active.id + '@' + active.version, kind: 'library', source: 'library', origin: 'cache', id: active.id, version: active.version,
      name: active.fullName || active.name, fullName: active.fullName || active.name, valid: true, selectable: false,
      status: 'offline-cache', offline: true, missing: (active.quality && active.quality.missing) || [], notes: [], ambiguous: [], errors: [],
      error: '', updated_at: active.updated_at || '', updatedMs: 0, thumbKey: '', thumbUrl: '', thumbSrc: '', roles: []
    });
  }
  for (const it of items) {
    it.current = !!(active && active.id === it.id && active.version === it.version);
    it.activeMatch = !!(active && active.id === it.id && active.version === it.version);
    // P1-18：演示模式隐藏真实文件夹路径名与库外/库内真实路径 thumbSrc
    if (demo) { it.fullName = ''; it.thumbSrc = ''; it.thumbUrl = ''; if (it.kind === 'library') it.version = ''; }
  }
  if (demo) {
    // P1-13：演示载荷进一步脱敏 items 的 key/name/version/updated/fingerprint/当前标记
    items.forEach((it, i) => {
      it.key = 'hidden:' + i;
      it.id = '';
      it.name = '••••（演示模式）';
      it.version = '';
      it.updated_at = '';
      it.updatedMs = 0;
      it.fingerprint = '';
      it.current = false;
      it.activeMatch = false;
      it.thumbKey = '';
      it.error = '';
      it.errors = [];
      it.notes = [];
      it.ambiguous = [];
      it.missing = [];
      it.origin = 'hidden';
    });
  }
  const activeOut = active ? {
    key: demo ? 'hidden' : active.id + '@' + active.version,
    id: demo ? '' : active.id,
    name: demo ? '••••（演示模式）' : active.name,
    fullName: demo ? '' : (active.fullName || ''),
    version: demo ? '' : active.version,
    updated_at: demo ? '' : (active.updated_at || ''), origin: demo ? 'hidden' : active.origin, cached: !!active.cached,
    urls: demo ? {} : safeUrls(active.urls, DIRS.packsCache),
    quality: demo ? { status: 'placeholder', missing: [] } : (active.quality || { status: active.origin === 'fallback' ? 'placeholder' : 'static', missing: [] }),
    sourceAvailable: demo ? false : (!(active.origin === 'cache' && /^lib-/.test(active.id)) && active.sourceAvailable !== false),
    folder: demo ? '' : (active.folder || ''), description: demo ? '' : (active.description || '')
  } : null;
  const pending = library ? library.pending.map((p) => publicPending(p, demo)) : [];
  const counts = {
    complete: items.filter((x) => x.valid && x.status === 'complete').length,
    static: items.filter((x) => x.valid && x.status === 'static').length,
    partial: items.filter((x) => x.valid && (x.status === 'partial' || x.status === 'video-only')).length,
    invalid: items.filter((x) => x.status === 'invalid').length,
    syncing: items.filter((x) => x.status === 'syncing').length,
    pending: pending.length
  };
  return {
    active: activeOut,
    items, pending,
    fallbackReason: demo ? '' : (packs.fallbackReason || ''),
    libraryDir: demo ? '' : (cfg.packLibraryDir || ''),
    libraryRoot: demo ? '' : ((library && library.root) || ''),
    libraryConfigured: demo ? false : !!(library && library.root),
    detected: demo ? [] : detectedLibs,
    lastScanAt: demo ? 0 : (library ? library.lastScanAt : 0),
    scanning: demo ? false : !!(library && library.syncingCount > 0),
    counts: demo ? {} : counts,
    available: demo ? [] : (packs.available || []).filter((p) => !isHiddenCacheCopy(p)),
    localDir: demo ? '' : LOCAL_PACKS_DIR,
    cacheDir: demo ? '' : DIRS.packsCache,
    error: ''
  };
}

/** 激活形象：成功才写入 cfg；失败保留当前 active、返回具体原因（不写坏 activePackId） */
function activatePack(id, version) {
  if (typeof id !== 'string' || !id.trim()) return { ok: false, error: '形象 id 非法', pack: packSummary() };
  const iid = id.trim();
  const isLib = /^lib-/.test(iid);
  const ver = isLib ? '' : String(version || '').trim();
  packs.scan();
  const prevActive = packs.active;
  const prevFallback = packs.fallbackReason;
  const active = packs.activate(iid, ver, state);
  const ok = !!(active && active.id === iid && (ver === '' || active.version === ver));
  if (ok) {
    packApplySeq += 1;
    cfg.activePackId = iid;
    cfg.activePackVersion = ver;
    persistConfig();
    if (active.folder) state.packs.lastGoodFolder = active.folder;
    persistState();
    const summary = packSummary();
    pushPack();
    sendPacksUpdate();
    return { ok: true, pack: summary };
  }
  // 失败：保留切换前的当前形象（若之前为空则保留回退链结果）
  const reason = ((packs._attemptErrors || [])[0]) || packs.fallbackReason || '切换失败';
  if (prevActive) {
    packs.active = prevActive;
    packs.fallbackReason = prevFallback;
  }
  persistState();
  pushView(true);
  sendPacksUpdate();
  return { ok: false, error: reason, pack: packSummary() };
}

function setPackLibraryDir(dir) {
  const p = String(dir || '').trim();
  if (p && !fs.existsSync(p)) return { ok: false, error: '目录不存在' };
  cfg.packLibraryDir = p;
  persistConfig();
  if (library) library.setRoot(p);
  packs.setLibraryDir((library && library.root) || p);
  packs.scan();
  syncPacks(false);
  refreshDetectedLibs();
  const res = packSummary();
  sendPacksUpdate();
  pushView(true);
  return { ok: true, libraryDir: cfg.packLibraryDir, libraryRoot: (library && library.root) || '', pack: res };
}

function refreshPacks(forceView) {
  if (library) library.requestScan('manual');
  syncPacks(false);
  refreshDetectedLibs();
  const summary = packSummary();
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) win.webContents.send('packs:update', summary);
  if (forceView !== false) pushView(true);
  return summary;
}

// ---------------------------------------------------------------------------
// 待办
// ---------------------------------------------------------------------------
function resolveTodoDir() {
  const p = typeof cfg.todoDir === 'string' ? cfg.todoDir.trim() : '';
  if (!p) return DIRS.todos;
  return path.isAbsolute(p) ? p : path.resolve(USER_DIR, p);
}

function initTodos() {
  todos = new TodoStore({
    dir: resolveTodoDir(),
    ledgerFile: LEDGER_FILE,
    syncDir: cfg.museSyncDir || '',
    onChange: () => { pushTodos(); pushView(true); }
  });
  todos.start();
}

function pushNotice(title, body, suppressed) {
  lastNotices.push({ ts: Date.now(), title, body, suppressed: !!suppressed });
  if (lastNotices.length > 50) lastNotices.shift();
}

function checkTodoReminders() {
  if (!todos) return;
  const now = Date.now();
  const notified = state.todos.notified || (state.todos.notified = {});
  const due = todos.dueReminders(now, notified);
  if (!due.length) return;
  if (cfg.demoMode) {
    // 演示/勿扰：暂停非紧急通知，不显示标题/不标记已通知（退出后若仍到期再提醒），且不在日志里记录标题
    pushNotice('待办提醒（演示模式已静默）', '', true);
    return;
  }
  let changed = false;
  for (const d of due) {
    const label = d.item.title;
    pushNotice('待办提醒', label, false);
    try {
      if (Notification.isSupported()) {
        const n = new Notification({ title: 'muse-desktop-widget · 待办提醒', body: label, silent: false });
        n.on('click', () => {
          showWindowAndWindowOnTop();
          state.ui.drawerOpen = true;
          state.ui.settingsOpen = false;
          state.ui.dressOpen = false;
          state.ui.pinned = true;
          persistState();
          pushView(true);
        });
        n.show();
      }
    } catch (_) {}
    notified[d.key] = true;
    changed = true;
  }
  if (changed) {
    const validKeys = new Set();
    for (const it of todos.items) if (it.status === 'open') validKeys.add(`${it.id}|${it.remind_at || it.due_at}`);
    for (const k of Object.keys(notified)) if (!validKeys.has(k)) delete notified[k];
    persistState();
    pushView(true);
  }
}

function quickAddTodo() {
  showWindowAndWindowOnTop();
  state.ui.drawerOpen = true;
  state.ui.settingsOpen = false;
  state.ui.dressOpen = false;
  state.ui.pinned = true;
  persistState();
  pushView(true);
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) win.webContents.send('ui:quick-add');
}

// ---------------------------------------------------------------------------
// 统计 / 设置 / 快捷键 / 开机自启
// ---------------------------------------------------------------------------
function initStats() {
  stats = new StatsStore({ file: path.join(USER_DIR, 'stats.json'), onChange: () => { pushView(true); } });
}

function autoLaunchCommand() {
  return IS_DEV ? `"${process.execPath}" "${app.getAppPath()}"` : `"${process.execPath}"`;
}
function readAutoLaunchEntry() {
  if (process.platform !== 'win32') {
    try { return app.getLoginItemSettings().openAtLogin ? 'electron-login-item' : ''; } catch (_) { return ''; }
  }
  try {
    const out = execFileSync('reg', ['query', RUN_REG_KEY, '/v', RUN_REG_NAME], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    const m = /REG_SZ\s+(.*)/.exec(out);
    return m ? m[1].trim() : '';
  } catch (_) { return ''; }
}
function autoLaunchEffective() {
  const cmd = readAutoLaunchEntry();
  if (!cmd) return false;
  if (process.platform !== 'win32') return true;
  const exe = process.execPath.toLowerCase();
  const low = cmd.toLowerCase();
  if (!low.includes(exe)) return false;
  // 打包版必须直接指向当前 exe；开发版包含 exe + app 路径
  if (!IS_DEV && !low.includes(`"${exe}"`)) return false;
  return true;
}
/** 以真实注册结果为准；返回 {ok, autoLaunch, effective, changed} */
function applyAutoLaunch(flag) {
  const want = !!flag;
  let err = '';
  if (process.platform === 'win32') {
    try {
      if (want) {
        execFileSync('reg', ['add', RUN_REG_KEY, '/v', RUN_REG_NAME, '/t', 'REG_SZ', '/d', autoLaunchCommand(), '/f'], { windowsHide: true, timeout: 4000 });
      } else {
        try { execFileSync('reg', ['delete', RUN_REG_KEY, '/v', RUN_REG_NAME, '/f'], { windowsHide: true, timeout: 4000 }); } catch (_) {}
      }
    } catch (e) { err = e.message || String(e); }
  } else {
    try { app.setLoginItemSettings({ openAtLogin: want, path: process.execPath, args: IS_DEV ? [app.getAppPath()] : [] }); } catch (e) { err = e.message || String(e); }
  }
  const effective = autoLaunchEffective();
  autoLaunchEff = effective;
  cfg.autoLaunch = want;
  persistConfig();
  pushView(true);
  return { ok: effective === want, autoLaunch: cfg.autoLaunch, effective, error: err || '' };
}
/** 启动时：自启开启 → 若注册项缺失/指向旧路径则修复；关闭 → 清理本应用遗留注册项 */
function reconcileAutoLaunch() {
  if (process.platform === 'win32') {
    const entry = readAutoLaunchEntry();
    if (cfg.autoLaunch) {
      if (!autoLaunchEffective()) applyAutoLaunch(true);
    } else if (entry) {
      try { execFileSync('reg', ['delete', RUN_REG_KEY, '/v', RUN_REG_NAME, '/f'], { windowsHide: true, timeout: 4000 }); } catch (_) {}
    }
  }
  autoLaunchEff = autoLaunchEffective();
  if (win && !win.isDestroyed()) pushView(true);
}

function sanitizeShortcut(acc) { return normalizeAccel(acc); }

function registerShortcuts() {
  try { globalShortcut.unregisterAll(); } catch (_) {}
  shortcutStatus = {};
  const handlers = {
    toggleVisible: () => toggleVisible(),
    toggleTimer: () => timerToggle(),
    quickAdd: () => quickAddTodo()
  };
  for (const key of ['toggleVisible', 'toggleTimer', 'quickAdd']) {
    const raw = cfg.shortcuts[key] || '';
    if (!raw) { cfg.shortcuts[key] = ''; shortcutStatus[key] = { accel: '', ok: true, error: '', warning: '' }; continue; }
    const norm = normalizeAccel(raw);
    if (!norm.ok || !norm.accel) {
      shortcutStatus[key] = { accel: String(raw), ok: false, error: norm.error || '快捷键格式非法', warning: '' };
      continue;
    }
    const accel = norm.accel;
    cfg.shortcuts[key] = accel;
    let ok = false;
    let error = '';
    try { ok = globalShortcut.register(accel, handlers[key]); } catch (e) { error = e.message || String(e); }
    if (!ok) error = error || '与系统或其他程序冲突，注册失败';
    shortcutStatus[key] = { accel, ok, error, warning: norm.warning || '' };
  }
  persistConfig();
  return shortcutStatus;
}

function setShortcuts(patch) {
  if (!patch || typeof patch !== 'object') return { ok: false, error: '参数非法' };
  const next = { ...cfg.shortcuts };
  for (const key of ['toggleVisible', 'toggleTimer', 'quickAdd']) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    if (raw === null || raw === '') { next[key] = ''; continue; }
    const norm = normalizeAccel(raw);
    if (!norm.ok) return { ok: false, error: `${key}: ${norm.error || '快捷键格式非法'}`, shortcutStatus: { ...shortcutStatus } };
    next[key] = norm.accel || '';
  }
  // 规范化后查重（等价写法也算重复）
  const used = new Map();
  for (const key of ['toggleVisible', 'toggleTimer', 'quickAdd']) {
    const a = next[key];
    if (!a) continue;
    if (used.has(a)) return { ok: false, error: `快捷键重复：${key} 与 ${used.get(a)} 均为 ${a}`, shortcutStatus: { ...shortcutStatus } };
    used.set(a, key);
  }
  const handlers = {
    toggleVisible: () => toggleVisible(),
    toggleTimer: () => timerToggle(),
    quickAdd: () => quickAddTodo()
  };
  const old = { ...cfg.shortcuts };
  const status = {};
  let fail = null;
  try { globalShortcut.unregisterAll(); } catch (_) {}
  for (const key of ['toggleVisible', 'toggleTimer', 'quickAdd']) {
    const accel = next[key];
    if (!accel) { status[key] = { accel: '', ok: true, error: '', warning: '' }; continue; }
    let ok = false;
    try { ok = globalShortcut.register(accel, handlers[key]); } catch (_) {}
    const norm = normalizeAccel(accel);
    status[key] = { accel, ok, error: ok ? '' : '快捷键被占用或格式不被支持', warning: (norm.ok && norm.warning) || '' };
    if (!ok && !fail) fail = { key, accel };
  }
  if (fail) {
    // 回滚旧快捷键，并按真实注册状态显示
    try { globalShortcut.unregisterAll(); } catch (_) {}
    const rollback = {};
    for (const key of ['toggleVisible', 'toggleTimer', 'quickAdd']) {
      const accel = old[key];
      if (!accel) { rollback[key] = { accel: '', ok: true, error: '', warning: '' }; continue; }
      let reg = false;
      try { reg = globalShortcut.register(accel, handlers[key]); } catch (_) {}
      let actual = false;
      try { actual = globalShortcut.isRegistered(accel); } catch (_) {}
      rollback[key] = { accel, ok: reg && actual, error: (reg && actual) ? '' : '回滚注册失败（原快捷键可能仍被占用）', warning: '' };
    }
    shortcutStatus = rollback;
    pushView(true);
    return { ok: false, error: `${fail.key} (${fail.accel}) 注册失败，已保留原快捷键`, shortcutStatus };
  }
  cfg.shortcuts = next;
  persistConfig();
  shortcutStatus = status;
  pushView(true);
  return { ok: true, shortcutStatus };
}

function applySettings(patch) {
  if (!patch || typeof patch !== 'object') return { ok: false, error: '参数非法' };
  const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? clamp(n, lo, hi) : null; };
  if ('tier' in patch && (patch.tier === 'standard' || patch.tier === 'compact')) {
    applyTier(patch.tier);
    return { ok: true, tier: currentTier(), demoMode: !!cfg.demoMode };
  }
  let demoChanged = false;
  let shortcutsChanged = false;
  if ('autoStartNext' in patch) cfg.autoStartNext = !!patch.autoStartNext;
  if ('longBreakEnabled' in patch) cfg.longBreakEnabled = !!patch.longBreakEnabled;
  if ('longBreakMinutes' in patch) { const n = num(patch.longBreakMinutes, 1 / 60, 600); if (n != null) cfg.longBreakMinutes = n; }
  if ('longBreakEvery' in patch) { const n = num(patch.longBreakEvery, 1, 12); if (n != null) cfg.longBreakEvery = Math.round(n); }
  if ('alwaysOnTop' in patch) { cfg.alwaysOnTop = !!patch.alwaysOnTop; if (win && !win.isDestroyed()) win.setAlwaysOnTop(cfg.alwaysOnTop, cfg.alwaysOnTop ? 'floating' : 'normal'); }
  if ('dockEnabled' in patch) setDockEnabled(!!patch.dockEnabled);
  if ('demoMode' in patch) { const v = !!patch.demoMode; if (v !== cfg.demoMode) demoChanged = true; cfg.demoMode = v; }
  if ('hoverCollapseDelayMs' in patch) { const n = num(patch.hoverCollapseDelayMs, 150, 10000); if (n != null) cfg.hoverCollapseDelayMs = n; }
  if ('hoverExpandDelayMs' in patch) { const n = num(patch.hoverExpandDelayMs, 0, 2000); if (n != null) cfg.hoverExpandDelayMs = n; }
  if ('autoLaunch' in patch) {
    const r = applyAutoLaunch(!!patch.autoLaunch);
    persistConfig();
    return { ok: true, autoLaunch: r };
  }
  persistConfig();
  if (state.timer.phase === 'break' && !cfg.longBreakEnabled && state.timer.breakLong && state.timer.status !== 'running') {
    state.timer.breakLong = false;
    state.timer.remainingMs = currentDurationMs();
    persistState();
  }
  if (demoChanged) {
    // 演示模式切换：重新按脱敏/还原后的内容推送额度、待办与视图
    sendQuota(quota ? quota.snapshot : null);
    pushTodos();
    pushView(true);
  } else {
    pushTodos();
    pushView(true);
  }
  return { ok: true, demoMode: !!cfg.demoMode };
}

// ---------------------------------------------------------------------------
// 托盘
// ---------------------------------------------------------------------------
function trayStatusText() {
  const t = state.timer;
  const view = buildView();
  const mm = String(Math.floor(view.remainingSec / 60)).padStart(2, '0');
  const ss = String(view.remainingSec % 60).padStart(2, '0');
  if (t.status === 'celebrating') return '已完成一轮 ✨ 休息一下';
  if (t.status === 'running') {
    const label = t.phase === 'focus' ? '专注中' : (t.breakLong ? '长休息中' : '休息中');
    return `${label} · 剩余 ${mm}:${ss}`;
  }
  if (t.status === 'paused') return `已暂停 · 剩余 ${mm}:${ss}`;
  const label = t.phase === 'focus' ? '专注' : (t.breakLong ? '长休息' : '休息');
  return `${label}待开始 · ${mm}:${ss}`;
}

function buildTrayMenu() {
  const t = state.timer;
  const visible = !!(win && !win.isDestroyed() && win.isVisible());
  const running = t.status === 'running';
  const demo = !!cfg.demoMode;
  const openTodos = todos ? todos.state().items.filter((x) => x.status === 'open') : [];
  const masked = (s) => (demo ? '••••（演示模式）' : s);
  const todoSub = [];
  todoSub.push({ label: state.ui.drawerOpen ? '关闭待办抽屉' : '打开今日待办', click: () => { toggleDrawer(); } });
  todoSub.push({ label: '快速添加待办…', enabled: !demo, click: () => { if (!cfg.demoMode) quickAddTodo(); } });
  if (openTodos.length) todoSub.push({ type: 'separator' });
  for (const it of openTodos.slice(0, 8)) {
    let dueStr = '';
    if (!demo) {
      const due = toMs(it.due_at) || toMs(it.remind_at);
      if (due) dueStr = ` · ${new Date(due).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}`;
    }
    const label = ((!demo && state.todos.selectedId === it.id ? '● ' : '') + masked(it.title) + dueStr).slice(0, 60);
    const sub = [
      { label: '设为当前专注任务', enabled: !demo, click: () => { if (!cfg.demoMode) selectTodo(it.id); } },
      { label: '标记完成', enabled: !demo, click: () => { if (!cfg.demoMode) todoAction('complete', { id: it.id }); } },
      { type: 'separator' },
      { label: '延后 10 分钟', enabled: !demo, click: () => { if (!cfg.demoMode) todoAction('defer', { id: it.id, kind: '10m' }); } },
      { label: '延后 1 小时', enabled: !demo, click: () => { if (!cfg.demoMode) todoAction('defer', { id: it.id, kind: '1h' }); } },
      { label: '延后到明天', enabled: !demo, click: () => { if (!cfg.demoMode) todoAction('defer', { id: it.id, kind: 'tomorrow' }); } },
      { type: 'separator' },
      { label: '删除', enabled: !demo, click: () => { if (!cfg.demoMode) todoAction('delete', { id: it.id }); } }
    ];
    todoSub.push({ label, submenu: sub });
  }
  todoSub.push({ type: 'separator' });
  todoSub.push({ label: '立即刷新待办文件', click: () => { todos.load(true); pushTodos(); } });

  const summary = packSummary();
  const packSub = [];
  const originLbl = { builtin: '内置', local: '本地导入', library: '形象库', cache: '本地缓存', fallback: '占位' };
  if (demo) {
    // P1-13：托盘换装不露形象名/版本/当前标记，换装与导入写操作禁用
    packSub.push({ label: '••••（演示模式已隐藏）', enabled: false });
    if (summary.items.length) packSub.push({ type: 'separator' });
    packSub.push({ label: '换装…（带小图抽屉）', click: () => { openDress(); } });
    packSub.push({ label: '刷新形象库', click: () => { refreshPacks(true); } });
    packSub.push({ label: '导入形象包文件夹…', enabled: false });
  } else {
    for (const x of summary.items) {
      if (!x.selectable) continue;
      const missing = (x.missing && x.missing.length) ? ` · 缺${x.missing.length}` : '';
      const statusTxt = x.status === 'complete' ? '' : (x.status === 'static' ? ' · 静态' : (x.status === 'partial' || x.status === 'video-only' ? ` · 不完整${missing}` : ''));
      packSub.push({
        label: `${x.name}${x.kind === 'library' ? '' : ' v' + x.version}（${originLbl[x.origin] || x.origin}${statusTxt}）`.slice(0, 70),
        type: 'radio', checked: !!x.current,
        click: () => { if (!cfg.demoMode) activatePack(x.id, x.kind === 'library' ? '' : x.version); }
      });
    }
    if (packSub.length) packSub.push({ type: 'separator' });
    packSub.push({ label: '换装…（带小图抽屉）', click: () => { openDress(); } });
    packSub.push({ label: '刷新形象库', click: () => { refreshPacks(true); } });
    packSub.push({ label: '导入形象包文件夹…', click: () => { if (!cfg.demoMode) importPackInteractive(); } });
    if (library && library.root) {
      packSub.push({ label: '打开形象库目录', click: () => { if (!cfg.demoMode) { try { shell.openPath(library.root); } catch (_) {} } } });
    }
  }

  const items = [
    { label: visible ? '隐藏小浮窗' : '显示小浮窗', click: () => toggleVisible() },
    { type: 'separator' },
    { label: trayStatusText(), enabled: false },
    {
      label: running ? '暂停专注' : (t.status === 'paused' ? '继续专注' : (t.phase === 'focus' ? '开始专注' : '开始休息')),
      enabled: t.status !== 'celebrating',
      click: () => timerToggle()
    },
    { label: '重置当前计时', click: () => timerReset() },
    { label: t.phase === 'focus' ? '切换到休息' : '切换到专注', enabled: t.status !== 'celebrating', click: () => timerSetPhase(t.phase === 'focus' ? 'break' : 'focus') },
    { type: 'separator' },
    { label: demo ? '刷新额度（演示模式隐藏数值）' : '刷新额度', click: () => { refreshQuota(); } },
    { label: '今日待办', submenu: todoSub },
    { label: '形象 / 换装', submenu: packSub },
    { type: 'separator' },
    { label: '置顶显示', type: 'checkbox', checked: !!cfg.alwaysOnTop, click: (mi) => setAlwaysOnTop(mi.checked) },
    { label: '贴边自动收起', type: 'checkbox', checked: !!cfg.dockEnabled, click: (mi) => setDockEnabled(mi.checked) },
    { label: '收起到屏幕边缘', enabled: !!(state.ui.dockEdge && state.ui.dockState !== 'docked'), click: () => { if (state.ui.dockEdge) dockCollapse(true); } },
    { label: '恢复标准尺寸 (340)', click: () => restoreStandardSize() },
    { label: '窗口档位', submenu: [
      { label: '标准档 (340)', type: 'radio', checked: currentTier() === 'standard', click: () => applyTier('standard') },
      { label: '紧凑档 (260)', type: 'radio', checked: currentTier() === 'compact', click: () => applyTier('compact') }
    ] },
    { label: '演示 / 勿扰模式', type: 'checkbox', checked: demo, click: (mi) => { applySettings({ demoMode: mi.checked }); } },
    { label: `开机自启（当前生效：${autoLaunchEff ? '开' : '关'}）`, type: 'checkbox', checked: !!autoLaunchEff, click: (mi) => applyAutoLaunch(mi.checked) },
    { type: 'separator' },
    { label: '退出 muse-desktop-widget', click: () => quitApp() }
  ];
  return Menu.buildFromTemplate(items);
}

function menuLabels(menu) {
  const out = [];
  const walk = (items, depth) => {
    for (const it of items || []) {
      if (!it || it.type === 'separator') continue;
      out.push('  '.repeat(depth) + String(it.label == null ? '' : it.label) + (it.enabled === false ? ' [禁用]' : ''));
      if (it.submenu) walk(it.submenu.items, depth + 1);
    }
  };
  try { if (menu) walk(menu.items, 0); } catch (_) {}
  return out;
}

function refreshTray(view) {
  if (!tray || tray.isDestroyed()) return;
  const v = view || buildView();
  const todoSig = todos ? todos.state().items.map((x) => `${x.id}:${x.status}:${x.updated_at || ''}:${x.focus_rounds}:${x.focus_seconds || 0}:${x.focus_minutes || 0}`).join('|') + `|${state.todos.selectedId || ''}` : '';
  const sum = packSummary();
  const packSig = sum.items.map((p) => `${p.key}:${p.current ? 1 : 0}:${p.status}:${p.thumbUrl ? 1 : 0}`).join(',') + '|' + sum.pending.length + '|' + (sum.active ? sum.active.key + '|' + sum.fallbackReason : '');
  const sig = JSON.stringify([
    v.phase, v.status, v.breakLong, v.cycleCount,
    state.ui.dockState, state.ui.dockEdge, state.ui.pinned, state.ui.drawerOpen, state.ui.dressOpen,
    !!cfg.alwaysOnTop, !!cfg.dockEnabled, !!cfg.demoMode, !!cfg.autoLaunch, cfg.cardW, currentTier(), cfg.activePackId, cfg.activePackVersion,
    packSig, todoSig, !!(win && !win.isDestroyed() && win.isVisible())
  ]);
  if (sig !== lastTraySig) {
    lastTraySig = sig;
    const menu = buildTrayMenu();
    lastTrayMenu = menuLabels(menu);
    tray.setContextMenu(menu);
  }
  const tip = `muse-desktop-widget — ${trayStatusText()}`;
  if (tip !== lastTrayTip) { lastTrayTip = tip; tray.setToolTip(tip); }
}

function createTray() {
  let img = nativeImage.createFromPath(iconFile('tray.png'));
  if (img.isEmpty()) img = nativeImage.createFromPath(iconFile('icon.png'));
  tray = new Tray(img);
  tray.setToolTip('muse-desktop-widget');
  const initMenu = buildTrayMenu();
  lastTrayMenu = menuLabels(initMenu);
  tray.setContextMenu(initMenu);
  // 单击延迟 260ms 生效；若 260ms 内发生双击则取消单击，避免"双击先触发两次显示/隐藏"冲突
  tray.on('click', () => {
    if (trayClickTimer) return;
    trayClickTimer = setTimeout(() => { trayClickTimer = null; toggleVisible(); }, 260);
  });
  tray.on('double-click', () => {
    if (trayClickTimer) { clearTimeout(trayClickTimer); trayClickTimer = null; }
    if (win && !win.isDestroyed() && !win.isVisible()) win.showInactive();
    if (state.ui.dockState === 'docked') expandFromDock(true);
    restoreStandardSize();
  });
}

function setDockEnabled(flag) {
  cfg.dockEnabled = !!flag;
  persistConfig();
  if (!cfg.dockEnabled && state.ui.dockEdge && state.ui.dockState === 'docked') {
    state.ui.dockState = 'normal';
    state.ui.dockEdge = null;
    state.ui.pinned = false;
    clearHoverTimers();
    const wa = workAreaFor(state.ui.floatBounds);
    const dims = cardDims(currentTier(), wa);
    const nb = clampBounds({ ...state.ui.floatBounds, width: dims.winW, height: dims.winH }, wa);
    state.ui.floatBounds = nb;
    if (win && !win.isDestroyed()) setWinBounds(nb);
    persistState();
  }
  pushView(true);
}

function quitApp() {
  isQuitting = true;
  persistState();
  if (quota) quota.stop();
  if (todos) todos.stop();
  if (library) library.stop();
  if (packsTimer) clearTimeout(packsTimer);
  if (trayClickTimer) clearTimeout(trayClickTimer);
  try { globalShortcut.unregisterAll(); } catch (_) {}
  if (tray && !tray.isDestroyed()) tray.destroy();
  app.quit();
}

// ---------------------------------------------------------------------------
// 待办操作 / 抽屉 / 换装抽屉
// ---------------------------------------------------------------------------
function pinIfPreview() {
  if (state.ui.dockState === 'preview' && !state.ui.pinned) {
    state.ui.pinned = true;
    persistState();
    pushView(true);
  }
}

function selectTodo(id) {
  if (cfg.demoMode) return { ok: false, error: '演示模式已禁用任务选择' };
  if (id && !(todos.find(id) && todos.find(id).status === 'open')) state.todos.selectedId = null;
  else state.todos.selectedId = id || null;
  persistState();
  pushView(true);
  return { ok: true, selectedId: state.todos.selectedId };
}

function todoAction(action, payload) {
  const p = payload || {};
  // P1-17：演示模式全面锁定写操作（主卡勾选/抽屉/托盘/IPC 直调统一拦截）
  if (cfg.demoMode && ['add', 'complete', 'reopen', 'update', 'defer', 'delete', 'select'].includes(action)) {
    return { ok: false, error: '演示模式已锁定待办写操作（完成/重开/延后/删除/编辑/添加/选择均禁用）', state: visibleTodosState(todos ? todos.state() : null) };
  }
  try {
    let result = null;
    switch (action) {
      case 'add': result = todos.add(p); if (!result || !todos.find(result.id)) throw new Error('待办未能加入列表（写盘失败或同步异常）'); break;
      case 'complete': todos.complete(p.id); if (state.todos.selectedId === p.id) state.todos.selectedId = null; persistState(); break;
      case 'reopen': todos.reopen(p.id); break;
      case 'update': result = todos.update(p.id, p.patch || {}); break;
      case 'defer': result = todos.defer(p.id, p.kind); break;
      case 'delete': todos.remove(p.id); if (state.todos.selectedId === p.id) state.todos.selectedId = null; persistState(); break;
      case 'select': return selectTodo(p.id);
      case 'refresh': todos.load(true); break;
      default: return { ok: false, error: '未知待办操作' };
    }
    pushTodos();
    pushView(true);
    return { ok: true, result, state: visibleTodosState(todos.state()) };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function toggleDrawer() {
  state.ui.drawerOpen = !state.ui.drawerOpen;
  if (state.ui.drawerOpen) { state.ui.settingsOpen = false; state.ui.dressOpen = false; }
  pinIfPreview();
  persistState();
  pushView(true);
}

function toggleSettings() {
  state.ui.settingsOpen = !state.ui.settingsOpen;
  if (state.ui.settingsOpen) { state.ui.drawerOpen = false; state.ui.dressOpen = false; }
  pinIfPreview();
  persistState();
  pushView(true);
}

function openDress() {
  showWindowAndWindowOnTop();
  state.ui.dressOpen = true;
  state.ui.drawerOpen = false;
  state.ui.settingsOpen = false;
  state.ui.pinned = true;
  persistState();
  if (library) { try { library.requestScan('drawer'); } catch (_) {} }
  pushView(true);
}

function toggleDress() {
  state.ui.dressOpen = !state.ui.dressOpen;
  if (state.ui.dressOpen) {
    state.ui.drawerOpen = false;
    state.ui.settingsOpen = false;
    if (library) { try { library.requestScan('drawer'); } catch (_) {} }
  }
  pinIfPreview();
  persistState();
  pushView(true);
}

// ---------------------------------------------------------------------------
// 额度
// ---------------------------------------------------------------------------
function refreshQuota() {
  if (!quota) return null;
  const snap = quota.refresh(true);
  sendQuota(snap);
  return visibleQuota(snap);
}

function initQuota() {
  quota = new QuotaWatcher({
    file: resolveQuotaFile(USER_DIR, cfg),
    lastGoodFile: path.join(USER_DIR, 'quota-last-good.json'),
    refreshSeconds: cfg.quotaRefreshSeconds,
    staleHours: cfg.quotaStaleHours,
    syncDir: cfg.museSyncDir || '',
    onChange: (snap) => { sendQuota(snap); if (win && !win.isDestroyed()) pushView(false); }
  });
  quota.start();
}

/**
 * v1.4.2：切换 Muse 同步目录（任意文件夹；自动创建 inputs/outputs；扁平结构优先，兼容旧任务包结构）。
 * 目录不可写/不可访问时报错并保持原配置与数据不变（不静默切换）。保存后热重载 todos/quota，无需重启。
 */
function setMuseSyncDir(dir) {
  const d = typeof dir === 'string' ? dir.trim() : '';
  let ensured = null;
  if (d) {
    try {
      if (fs.existsSync(d) && !fs.statSync(d).isDirectory()) return { ok: false, error: '同步目录路径是文件，不是文件夹' };
    } catch (_) { return { ok: false, error: '同步目录不可访问' }; }
    ensured = ensureSyncDirs(d);
    if (!ensured.ok) {
      return { ok: false, error: ensured.error || '同步目录不可写' };
    }
  }
  cfg.museSyncDir = d;
  persistConfig();
  if (todos) { try { todos.setSyncDir(d); } catch (_) {} }
  if (quota) { try { quota.setSyncDir(d); } catch (_) {} }
  if (todos) pushTodos();
  if (quota) sendQuota(quota.snapshot);
  pushView(true);
  return { ok: true, syncDir: d, layout: ensured ? ensured.layout : 'none', created: ensured ? ensured.created : [], sync: buildSyncStatus() };
}

/** v1.4：手动重新读取同步快照（只读，不写） */
function refreshSync() {
  if (quota) { try { quota.refresh(true); } catch (_) {} }
  if (todos) { try { todos.load(true); } catch (_) {} }
  if (quota) sendQuota(quota.snapshot);
  pushTodos();
  pushView(true);
  return { ok: true, sync: buildSyncStatus() };
}

// ---------------------------------------------------------------------------
// 导入 / 路径选择
// ---------------------------------------------------------------------------
async function importPackInteractive() {
  try {
    const r = await dialog.showOpenDialog(win, { title: '选择形象包文件夹（包含 manifest.json）', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    const m = packs.importFromDir(r.filePaths[0], state);
    const res = activatePack(m.id, m.version);
    return { ok: true, pack: packSummary(), manifest: m, activated: res.ok };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

// ---------------------------------------------------------------------------
// IPC（sender 校验 + 收紧）
// ---------------------------------------------------------------------------
function senderOk(e) {
  if (!win || win.isDestroyed() || !e) return false;
  try {
    if (e.sender !== win.webContents) return false;
    const f = e.senderFrame;
    if (f && f !== win.webContents.mainFrame) return false;
    return true;
  } catch (_) { return false; }
}
function handle(ch, fn) {
  ipcMain.handle(ch, (e, ...args) => {
    if (!senderOk(e)) throw new Error('IPC sender rejected');
    return fn(e, ...args);
  });
}
function on(ch, fn) {
  ipcMain.on(ch, (e, ...args) => {
    if (!senderOk(e)) return;
    fn(e, ...args);
  });
}

function handleCommand(type) {
  switch (type) {
    case 'toggle': timerToggle(); break;
    case 'reset': timerReset(); break;
    case 'phase:focus': timerSetPhase('focus'); break;
    case 'phase:break': timerSetPhase('break'); break;
    case 'phase:toggle': timerSetPhase(state.timer.phase === 'focus' ? 'break' : 'focus'); break;
    case 'toggle-top': setAlwaysOnTop(!cfg.alwaysOnTop); break;
    case 'restore-size': restoreStandardSize(); break;
    case 'size:large': applyTier('standard'); break;
    case 'size:small': applyTier('compact'); break;
    case 'tier:toggle': toggleTier(); break;
    case 'tier:standard': applyTier('standard'); break;
    case 'tier:compact': applyTier('compact'); break;
    case 'collapse': if (state.ui.dockEdge) dockCollapse(true); break;
    case 'tab-click': expandFromDock(true); break;
    case 'unpin': state.ui.pinned = false; persistState(); pushView(true); break;
    case 'pin': pinIfPreview(); break;
    case 'drawer:toggle': toggleDrawer(); break;
    case 'drawer:open': state.ui.drawerOpen = true; state.ui.settingsOpen = false; state.ui.dressOpen = false; pinIfPreview(); persistState(); pushView(true); break;
    case 'drawer:close': state.ui.drawerOpen = false; persistState(); pushView(true); break;
    case 'settings:toggle': toggleSettings(); break;
    case 'settings:close': state.ui.settingsOpen = false; persistState(); pushView(true); break;
    case 'dress:toggle': toggleDress(); break;
    case 'dress:close': state.ui.dressOpen = false; persistState(); pushView(true); break;
    case 'dress:refresh': refreshPacks(true); break;
    case 'quota:refresh': refreshQuota(); pinIfPreview(); break;
    case 'packs:refresh': refreshPacks(true); pinIfPreview(); break;
    case 'demo:toggle': applySettings({ demoMode: !cfg.demoMode }); break;
    case 'hover:enter':
      if (state.ui.dockState === 'docked' && !animating) {
        const delay = clamp(Number(cfg.hoverExpandDelayMs) || 0, 0, 2000);
        if (delay <= 0) expandFromDock(false);
        else if (!hoverExpandTimer) hoverExpandTimer = setTimeout(() => { hoverExpandTimer = null; if (!animating && state.ui.dockState === 'docked') expandFromDock(false); }, delay);
      } else if (state.ui.dockState === 'preview') { hoverOutSince = 0; }
      break;
    case 'hover:leave':
      if (state.ui.dockState === 'preview' && !state.ui.pinned && !animating) hoverOutSince = Date.now();
      break;
    default: break;
  }
  if (state.ui.dockState === 'preview' && !state.ui.pinned && [
    'toggle', 'reset', 'phase:focus', 'phase:break', 'phase:toggle', 'toggle-top', 'restore-size',
    'size:large', 'size:small', 'tier:toggle', 'tier:standard', 'tier:compact', 'drawer:toggle', 'settings:toggle', 'dress:toggle', 'quota:refresh', 'packs:refresh', 'demo:toggle'
  ].includes(type)) pinIfPreview();
}

function debugState() {
  return {
    userDir: USER_DIR,
    dirs: DIRS,
    programDir: path.join(__dirname, '..'),
    isDev: IS_DEV,
    cfg: { ...cfg },
    state: JSON.parse(JSON.stringify(state)),
    counters: { ...counters, dockAnimSeq },
    shortcutStatus: { ...shortcutStatus },
    shortcuts: Object.fromEntries(['toggleVisible', 'toggleTimer', 'quickAdd'].map((k) => [k, { accel: cfg.shortcuts[k], registered: !!(cfg.shortcuts[k] && globalShortcut.isRegistered(cfg.shortcuts[k])) }])),
    autoLaunchEffective: autoLaunchEffective(),
    autoLaunchEntry: process.env.MUSE_DEBUG_LAUNCH === '1' ? readAutoLaunchEntry() : undefined,
    lastNotices: lastNotices.slice(-20),
    trayMenu: lastTrayMenu,
    pack: packSummary(),
    library: library ? {
      root: library.root, items: library.items.map((it) => ({ key: it.key, id: it.id, version: it.version, name: it.name, fullName: it.fullName, valid: it.valid, status: it.status, syncing: it.syncing, missing: it.missing, ambiguous: it.ambiguous, fingerprint: it.fingerprint, updatedMs: it.updatedMs, thumbKey: it.thumbKey, thumbUrl: it.thumbUrl })),
      pending: library.pending.map((p) => ({ key: p.key, name: p.name, candidates: p.candidates.map((c) => c.name) })),
      scanCount: library.scanCount, lastScanAt: library.lastScanAt
    } : null,
    quota: quota ? quota.snapshot : null,
    todos: todos ? todos.state() : null,
    stats: stats ? stats.view() : null,
    resizeSession: !!resizeSession,
    animating, visible: !!(win && !win.isDestroyed() && win.isVisible()),
    bounds: win && !win.isDestroyed() ? win.getBounds() : null,
    lastRestoreInfo
  };
}

function setupIpc() {
  handle('app:init', () => ({
    view: buildView(),
    quota: visibleQuota(quota ? quota.snapshot : null),
    todos: visibleTodosState(todos ? todos.state() : null),
    packs: packSummary(),
    appVersion: app.getVersion(),
    isDev: IS_DEV,
    userDir: cfg.demoMode ? '' : USER_DIR
  }));
  on('cmd', (_e, type) => { if (typeof type === 'string') handleCommand(type); });

  on('anim:done', (_e, payload) => {
    const type = typeof payload === 'string' ? payload : (payload && payload.type);
    const seq = payload && typeof payload === 'object' && payload.seq != null && Number.isFinite(Number(payload.seq)) ? Number(payload.seq) : null;
    if (type !== 'collapse' && type !== 'expand') return;
    if (seq == null) return; // P2：无序号回调一律拒绝（防旧/伪造回调误结束动画）
    if (seq !== dockAnimSeq) return; // 旧动画回调忽略
    if (!animating) return;
    finishDockAnim(type, seq);
  });

  handle('timer:setDuration', (_e, payload) => {
    const lk = demoLocked('修改时长');
    if (lk) return lk;
    pinIfPreview();
    const p = payload || {};
    return setDurationSeconds(p.phase, p.seconds);
  });
  handle('timer:applyPreset', (_e, payload) => {
    const lk = demoLocked('应用预设');
    if (lk) return lk;
    pinIfPreview();
    const p = payload || {};
    return applyPreset(p.focusMinutes, p.breakMinutes);
  });
  handle('quota:refresh', () => { pinIfPreview(); return refreshQuota(); });
  handle('sync:chooseDir', async () => {
    const lk = demoLocked('Muse 同步目录');
    if (lk) return lk;
    pinIfPreview();
    const r = await dialog.showOpenDialog(win, { title: '选择 Muse 同步文件夹（自动创建 inputs/outputs；兼容旧任务包结构）', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return setMuseSyncDir(r.filePaths[0]);
  });
  handle('sync:setDir', (_e, dir) => {
    const lk = demoLocked('Muse 同步目录');
    if (lk) return lk;
    pinIfPreview();
    const d = typeof dir === 'string' ? dir.trim() : '';
    if (d && !IS_TEST) return { ok: false, error: '路径只能通过对话框选择' };
    return setMuseSyncDir(d);
  });
  handle('sync:refresh', () => refreshSync());

  handle('resize:start', (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : { mode: payload };
    return onResizeStart(p.mode, p.sx, p.sy);
  });
  on('resize:move', (_e, pt) => { if (pt) onResizeMove(pt.sx, pt.sy); });
  handle('resize:end', () => onResizeEnd());

  handle('packs:get', () => packSummary());
  handle('packs:refresh', () => { pinIfPreview(); return refreshPacks(true); });
  handle('packs:activate', (_e, payload) => {
    // P1-13：演示模式锁定换装写操作
    const lk = demoLocked('切换形象');
    if (lk) return Object.assign(lk, { pack: packSummary() });
    pinIfPreview();
    const p = payload || {};
    return activatePack(p.id, p.version);
  });
  handle('packs:setLibrary', (_e, dir) => {
    const lk = demoLocked('更换形象库');
    if (lk) return lk;
    if (!IS_TEST) return { ok: false, error: '路径只能通过对话框选择' };
    pinIfPreview();
    return setPackLibraryDir(dir);
  });
  handle('packs:chooseLibrary', async () => {
    const lk = demoLocked('更换形象库');
    if (lk) return lk;
    pinIfPreview();
    const r = await dialog.showOpenDialog(win, { title: '选择「形象素材库」目录（只读）', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return setPackLibraryDir(r.filePaths[0]);
  });
  handle('packs:useDetected', (_e, dir) => {
    const lk = demoLocked('更换形象库');
    if (lk) return lk;
    pinIfPreview();
    const candidates = discoverLibraryCandidates();
    let chosen = '';
    try {
      const want = (() => { try { return fs.realpathSync(String(dir || '')); } catch (_) { return ''; } })();
      chosen = candidates.find((c) => c === want) || '';
    } catch (_) {}
    if (!chosen) return { ok: false, error: '仅可选用已检测到的形象库目录' };
    return setPackLibraryDir(chosen);
  });
  handle('packs:import', async (_e, dir) => {
    const lk = demoLocked('导入形象包');
    if (lk) return lk;
    pinIfPreview();
    if (dir && IS_TEST) {
      try {
        const m = packs.importFromDir(dir, state);
        activatePack(m.id, m.version);
        return { ok: true, manifest: m, pack: packSummary() };
      } catch (e) { return { ok: false, error: e.message || String(e) }; }
    }
    return importPackInteractive();
  });
  handle('library:saveThumb', (_e, payload) => {
    const lk = demoLocked('写入缩略图');
    if (lk) return lk;
    pinIfPreview();
    const p = payload || {};
    if (!library) return { ok: false, error: '形象库未初始化' };
    const res = library.saveThumb(p.key, p.dataUrl);
    if (res && res.ok) sendPacksUpdate();
    return res;
  });
  handle('library:scan', () => { if (library) library.requestScan('drawer'); return packSummary(); });

  for (const action of ['add', 'complete', 'reopen', 'update', 'defer', 'delete', 'select', 'refresh']) {
    handle(`todos:${action}`, (_e, payload) => {
      pinIfPreview();
      // P1-17：演示模式拦截全部写操作（仅 refresh 只读允许）
      if (cfg.demoMode && action !== 'refresh') {
        return { ok: false, error: '演示模式已锁定待办写操作', state: visibleTodosState(todos.state()) };
      }
      return todoAction(action, payload);
    });
  }

  handle('stats:get', () => stats.view());
  handle('stats:export', async (_e, targetPath) => {
    // P1-13：演示模式锁定统计导出（不弹保存框）
    const lk = demoLocked('导出统计');
    if (lk) return lk;
    try {
      let p = targetPath && String(targetPath).trim();
      if (!p || !IS_TEST) {
        // 非测试环境一律经保存对话框选择路径
        const def = path.join(DIRS.exports, `muse-focus-stats-${dayKey(new Date())}.csv`);
        const r = await dialog.showSaveDialog(win, {
          title: '导出专注统计', defaultPath: def,
          filters: [{ name: 'CSV 表格', extensions: ['csv'] }, { name: 'JSON', extensions: ['json'] }]
        });
        if (r.canceled || !r.filePath) return { ok: false, canceled: true };
        p = r.filePath;
      }
      const out = stats.exportTo(p);
      return { ok: true, path: out };
    } catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
  handle('stats:clear', async () => {
    // P1-13：演示模式锁定清空统计（不弹确认框）
    const lk = demoLocked('清空统计');
    if (lk) return lk;
    if (!IS_TEST) {
      const r = await dialog.showMessageBox(win, { type: 'question', buttons: ['取消', '清空'], defaultId: 0, cancelId: 0, message: '确定清空全部专注统计？', detail: '此操作不可撤销。' });
      if (r.response !== 1) return { ok: false, canceled: true };
    }
    stats.clear();
    return { ok: true, stats: stats.view() };
  });

  const SAFE_SETTINGS = ['autoStartNext', 'longBreakEnabled', 'longBreakMinutes', 'longBreakEvery', 'alwaysOnTop', 'dockEnabled', 'demoMode', 'hoverCollapseDelayMs', 'hoverExpandDelayMs', 'autoLaunch', 'tier'];
  handle('settings:set', (_e, patch) => {
    if (!patch || typeof patch !== 'object') return { ok: false, error: '参数非法' };
    // P1-13：演示模式锁定设置写 IPC（仅允许“关闭演示模式”这一项退出通道）
    if (cfg.demoMode) {
      const keys = Object.keys(patch);
      const exitDemo = keys.length === 1 && keys[0] === 'demoMode' && patch.demoMode === false;
      if (!exitDemo) return { ok: false, error: '演示模式已锁定设置修改（仅可关闭演示模式）' };
    }
    const safe = {};
    for (const k of SAFE_SETTINGS) if (k in patch) safe[k] = patch[k];
    return applySettings(safe);
  });
  handle('shortcuts:set', (_e, patch) => {
    const lk = demoLocked('修改快捷键');
    if (lk) return lk;
    return setShortcuts(patch);
  });
  handle('autolaunch:set', (_e, flag) => {
    const lk = demoLocked('修改开机自启');
    if (lk) return lk;
    return applyAutoLaunch(!!flag);
  });

  if (DEBUG_IPC) {
    handle('debug:state', () => debugState());
  }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
function bootstrap() {
  const loaded = loadConfig(USER_DIR);
  cfg = loaded.cfg;
  if (loaded.created) {
    try {
      const brandFile = path.join(__dirname, '..', 'default-pack.json');
      if (fs.existsSync(brandFile)) {
        const brand = JSON.parse(fs.readFileSync(brandFile, 'utf8'));
        if (brand && typeof brand.activePackId === 'string' && brand.activePackId.trim()) {
          cfg.activePackId = brand.activePackId.trim();
          persistConfig();
        }
      }
    } catch (_) {}
  }
  state = loadState(USER_DIR);
  if (typeof state.ui.dressOpen !== 'boolean') state.ui.dressOpen = false;

  initStats();
  initTimer();
  persistState();

  initPacks();
  initTodos();
  initQuota();

  setupIpc();
  createWindow();
  createTray();

  registerShortcuts();
  reconcileAutoLaunch();

  setInterval(() => {
    timerTick();
    pushView(false);
    tickCount += 1;
    pollDock();
    if (tickCount % 10 === 0) checkTodoReminders();
  }, 100);
}

app.on('second-instance', () => {
  if (win && !win.isDestroyed()) {
    if (!win.isVisible()) win.showInactive();
    if (state.ui.dockState === 'docked') expandFromDock(true);
    pushView(true);
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (state) persistState();
  try { globalShortcut.unregisterAll(); } catch (_) {}
  if (quota) quota.stop();
  if (todos) todos.stop();
  if (library) library.stop();
});

app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch (_) {} });
app.on('window-all-closed', () => { /* 托盘常驻 */ });

app.whenReady().then(bootstrap);
