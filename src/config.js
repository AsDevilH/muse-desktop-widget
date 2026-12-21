'use strict';
/**
 * 配置与状态持久化（v1.1 数据分层）
 *
 *   程序目录       只读（exe + resources/app + 内置素材包），运行期不向这里写任何文件
 *   用户数据目录   默认 %LOCALAPPDATA%\MuseDesktopWidget
 *                  config.json / state.json / stats.json / quota.json / quota-last-good.json
 *                  todos/（todos-inbox.json、todos-events.jsonl）
 *                  packs-cache/（形象包本地缓存）  data/（Chromium 缓存）
 *   形象库目录     只读的本地/同步网盘目录，仅读取 manifest.json 与媒体文件，不执行其中代码
 *   quota.json     默认在用户数据目录，可用 quotaPath 指向同步位置
 *
 * 所有路径均可由环境变量 MUSE_HOME 覆盖（测试/便携模式用）。
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG = {
  // 番茄时钟
  focusMinutes: 25,          // 专注时长（分钟，可填小数，如 0.1 = 6 秒，便于测试）
  breakMinutes: 5,           // 休息时长（分钟）
  longBreakEnabled: true,    // 每 N 轮专注后建议长休息
  longBreakMinutes: 15,      // 长休息时长
  longBreakEvery: 4,         // 每几轮专注触发长休息
  autoStartNext: false,      // 一轮结束后是否自动开始下一阶段
  milestoneSeconds: 6,       // 完成一轮后的庆祝动画时长（秒）

  // 界面与窗口
  alwaysOnTop: true,         // 默认置顶
  tier: 'standard',          // v1.3 窗口两档固定模板：standard(340) | compact(260)
  cardW: 340,                // 旧字段（v1.2 及以前）；仅作迁移输入，v1.3 以 tier 决定宽度
  dockEnabled: true,         // 拖到屏幕边缘自动缩成贴边细条
  hoverExpandDelayMs: 90,    // 悬停展开意图延迟（防经过时抖动）
  hoverCollapseDelayMs: 700, // 鼠标离开后多久自动收回贴边条
  demoMode: false,           // 演示/勿扰模式：隐藏额度与待办标题，暂停非紧急通知

  // 额度快照
  quotaPath: 'quota.json',   // 相对用户数据目录；也可写绝对路径（如同步网盘文件）
  quotaRefreshSeconds: 60,   // 定时重读间隔（秒）
  quotaStaleHours: 24,       // updated_at 超过多少小时视为过期

  // 形象包
  packLibraryDir: '',        // 本地/同步网盘形象库目录（含 <pack>/manifest.json）；空 = 仅内置包
  activePackId: 'neutral',   // 公开源码默认内置默认形象包（元宝·抱纸箱）；个人打包版由 default-pack.json 指定内置示例包
  activePackVersion: '',     // 可选：锁定到某版本；空 = 取库中最新版本

  // 今日待办
  todoDir: '',               // todos-inbox.json / todos-events.jsonl 所在目录；空 = 用户数据目录/todos

  // v1.4 Muse 同步目录（同步包文件夹，内含 01_任务发布/inputs/quota-*.json 与 todos-*.json）
  museSyncDir: '',           // 空 = 未启用（额度/待办走本地 quotaPath / todoDir）

  // 全局快捷键
  shortcuts: {
    toggleVisible: 'CommandOrControl+Alt+X',
    toggleTimer: 'CommandOrControl+Alt+P',
    quickAdd: 'CommandOrControl+Alt+T'
  },

  // 开机自启
  autoLaunch: false
};

const CONFIG_SCHEMA = {
  focusMinutes: { type: 'number', min: 1 / 60, max: 600 },
  breakMinutes: { type: 'number', min: 1 / 60, max: 600 },
  longBreakEnabled: { type: 'boolean' },
  longBreakMinutes: { type: 'number', min: 1 / 60, max: 600 },
  longBreakEvery: { type: 'number', min: 1, max: 12 },
  autoStartNext: { type: 'boolean' },
  milestoneSeconds: { type: 'number', min: 0, max: 60 },
  alwaysOnTop: { type: 'boolean' },
  tier: { type: 'string', oneOf: ['standard', 'compact'] },
  cardW: { type: 'number', min: 220, max: 520 },
  dockEnabled: { type: 'boolean' },
  hoverExpandDelayMs: { type: 'number', min: 0, max: 2000 },
  hoverCollapseDelayMs: { type: 'number', min: 150, max: 10000 },
  demoMode: { type: 'boolean' },
  quotaPath: { type: 'string' },
  quotaRefreshSeconds: { type: 'number', min: 2, max: 3600 },
  quotaStaleHours: { type: 'number', min: 0.1, max: 8760 },
  packLibraryDir: { type: 'string' },
  activePackId: { type: 'string' },
  activePackVersion: { type: 'string' },
  todoDir: { type: 'string' },
  museSyncDir: { type: 'string' },
  autoLaunch: { type: 'boolean' }
};

const SHORTCUT_KEYS = ['toggleVisible', 'toggleTimer', 'quickAdd'];

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* ignore */ }
}

function atomicWriteJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function coerce(key, value, fallback) {
  const rule = CONFIG_SCHEMA[key];
  if (!rule || value === undefined || value === null) return fallback;
  if (rule.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(rule.max, Math.max(rule.min, n));
  }
  if (rule.type === 'boolean') {
    if (typeof value === 'boolean') return value;
    return fallback;
  }
  if (rule.type === 'string') {
    if (typeof value !== 'string') return fallback;
    if (rule.oneOf && !rule.oneOf.includes(value)) return fallback;
    return value;
  }
  return fallback;
}

function coerceShortcuts(raw) {
  const out = { ...DEFAULT_CONFIG.shortcuts };
  if (raw && typeof raw === 'object') {
    for (const k of SHORTCUT_KEYS) {
      if (typeof raw[k] === 'string') out[k] = raw[k].trim().slice(0, 80);
    }
  }
  return out;
}

/** 解析用户数据目录（绝不在程序目录内） */
function resolveUserDir(env, localAppData) {
  if (env && env.MUSE_HOME && String(env.MUSE_HOME).trim()) {
    return path.resolve(String(env.MUSE_HOME).trim());
  }
  const base = (localAppData && String(localAppData).trim())
    || path.join(env.LOCALAPPDATA || env.APPDATA || require('os').homedir(), 'AppData', 'Local');
  return path.join(base, 'MuseDesktopWidget');
}

/** 建立并返回分层目录（用户数据目录下） */
function ensureLayout(userDir) {
  const dirs = {
    root: userDir,
    data: path.join(userDir, 'data'),
    todos: path.join(userDir, 'todos'),
    packsCache: path.join(userDir, 'packs-cache'),
    exports: path.join(userDir, 'exports')
  };
  for (const k of Object.keys(dirs)) ensureDir(dirs[k]);
  return dirs;
}

/**
 * 读取 config.json；不存在则写默认；坏文件改名备份后重建，绝不因配置损坏而启动失败。
 */
function loadConfig(userDir) {
  const file = path.join(userDir, 'config.json');
  const cfg = { ...DEFAULT_CONFIG, shortcuts: { ...DEFAULT_CONFIG.shortcuts } };
  if (!fs.existsSync(file)) {
    try { atomicWriteJson(file, cfg); } catch (_) { /* 只读目录也不阻塞启动 */ }
    return { cfg, file, created: true };
  }
  let raw;
  try {
    raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
  } catch (_) {
    try {
      fs.renameSync(file, path.join(userDir, `config.corrupt-${Date.now()}.json`));
      atomicWriteJson(file, cfg);
    } catch (_e) { /* ignore */ }
    return { cfg, file, created: false, recovered: true };
  }
  if (!raw || typeof raw !== 'object') return { cfg, file };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (key === 'shortcuts') { cfg.shortcuts = coerceShortcuts(raw.shortcuts); continue; }
    cfg[key] = coerce(key, raw[key], DEFAULT_CONFIG[key]);
  }
  // 兼容 v1.0：size -> cardW
  if (raw.size === 'small' && raw.cardW === undefined) cfg.cardW = 230;
  else if (raw.size === 'large' && raw.cardW === undefined) cfg.cardW = 340;
  // v1.3：旧 cardW 就近迁移到两档（<=300 紧凑、>300 标准）；显式 tier 优先
  const rawTierValid = raw.tier === 'standard' || raw.tier === 'compact';
  if (!rawTierValid) {
    const legacyW = Number.isFinite(Number(raw.cardW)) ? Number(raw.cardW) : (raw.size === 'small' ? 230 : 340);
    cfg.tier = legacyW <= 300 ? 'compact' : 'standard';
  }
  cfg.cardW = cfg.tier === 'compact' ? 260 : 340;
  return { cfg, file };
}

function saveConfig(userDir, cfg) {
  try { atomicWriteJson(path.join(userDir, 'config.json'), cfg); } catch (_) { /* ignore */ }
}

function stripBom(s) {
  if (typeof s === 'string' && s.charCodeAt(0) === 0xfeff) return s.slice(1);
  return s;
}

const DEFAULT_STATE = {
  timer: {
    phase: 'focus',        // 'focus' | 'break'
    status: 'ready',       // 'ready' | 'running' | 'paused' | 'celebrating'
    breakLong: false,      // 当前 break 是否为长休息
    remainingMs: null,
    endAt: null,
    celebrateEndAt: null,
    completedPhase: null,
    completedTotalMs: null,
    cycleCount: 0
  },
  ui: {
    floatBounds: null,
    dockEdge: null,
    dockState: 'normal',
    pinned: false,
    drawerOpen: false,
    settingsOpen: false,
    dressOpen: false
  },
  todos: {
    selectedId: null,
    notified: {}           // `${id}|${remind_at}` -> true 防止重复通知
  },
  packs: {
    lastGoodId: null,
    lastGoodVersion: '',
    lastGoodFingerprint: '',
    lastGoodFolder: ''
  }
};

function loadState(userDir) {
  const file = path.join(userDir, 'state.json');
  const state = JSON.parse(JSON.stringify(DEFAULT_STATE));
  if (!fs.existsSync(file)) return state;
  try {
    const raw = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    if (raw && typeof raw === 'object') {
      if (raw.timer && typeof raw.timer === 'object') Object.assign(state.timer, raw.timer);
      if (raw.ui && typeof raw.ui === 'object') Object.assign(state.ui, raw.ui);
      if (raw.todos && typeof raw.todos === 'object') {
        if (typeof raw.todos.selectedId === 'string' || raw.todos.selectedId === null) state.todos.selectedId = raw.todos.selectedId;
        if (raw.todos.notified && typeof raw.todos.notified === 'object' && !Array.isArray(raw.todos.notified)) state.todos.notified = raw.todos.notified;
      }
      if (raw.packs && typeof raw.packs === 'object') Object.assign(state.packs, raw.packs);
    }
  } catch (_) { /* 状态损坏 → 以默认状态启动 */ }
  const t = state.timer;
  if (!['focus', 'break'].includes(t.phase)) t.phase = 'focus';
  if (!['ready', 'running', 'paused', 'celebrating'].includes(t.status)) t.status = 'ready';
  t.breakLong = !!t.breakLong;
  if (!Number.isFinite(t.remainingMs) || t.remainingMs < 0) t.remainingMs = null;
  if (!Number.isFinite(t.endAt)) t.endAt = null;
  if (!Number.isFinite(t.celebrateEndAt)) t.celebrateEndAt = null;
  if (!Number.isFinite(t.cycleCount) || t.cycleCount < 0) t.cycleCount = 0;
  const u = state.ui;
  if (!['left', 'right', 'top'].includes(u.dockEdge)) u.dockEdge = null;
  if (!['normal', 'docked', 'preview'].includes(u.dockState)) u.dockState = 'normal';
  u.pinned = !!u.pinned;
  const b = u.floatBounds;
  if (!b || !['x', 'y', 'width', 'height'].every((k) => Number.isFinite(b[k])) || b.width <= 0 || b.height <= 0) u.floatBounds = null;
  if (!u.dockEdge) { u.dockState = 'normal'; u.pinned = false; }
  if (typeof state.ui.drawerOpen !== 'boolean') state.ui.drawerOpen = false;
  if (typeof state.ui.settingsOpen !== 'boolean') state.ui.settingsOpen = false;
  if (typeof state.ui.dressOpen !== 'boolean') state.ui.dressOpen = false;
  if (typeof state.packs.lastGoodFingerprint !== 'string') state.packs.lastGoodFingerprint = '';
  if (typeof state.packs.lastGoodFolder !== 'string') state.packs.lastGoodFolder = '';
  return state;
}

function saveState(userDir, state) {
  try { atomicWriteJson(path.join(userDir, 'state.json'), state); } catch (_) { /* ignore */ }
}

module.exports = {
  DEFAULT_CONFIG,
  DEFAULT_STATE,
  SHORTCUT_KEYS,
  ensureDir,
  ensureLayout,
  resolveUserDir,
  loadConfig,
  saveConfig,
  loadState,
  saveState,
  atomicWriteJson,
  stripBom
};
