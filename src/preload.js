'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, ...args) => ipcRenderer.invoke(ch, ...args);

contextBridge.exposeInMainWorld('muse', {
  // 初始化与推送
  init: () => invoke('app:init'),
  cmd: (type) => ipcRenderer.send('cmd', type),
  onView: (cb) => ipcRenderer.on('view:update', (_e, v) => cb(v)),
  onQuota: (cb) => ipcRenderer.on('quota:update', (_e, q) => cb(q)),
  onFx: (cb) => ipcRenderer.on('fx:complete', (_e, d) => cb(d)),
  onDockAnim: (cb) => ipcRenderer.on('dock:anim', (_e, d) => cb(d)),
  onResizeAnim: (cb) => ipcRenderer.on('resize:anim', (_e, d) => cb(d)),
  onResizePreview: (cb) => ipcRenderer.on('resize:preview', (_e, d) => cb(d)),
  onTodos: (cb) => ipcRenderer.on('todos:update', (_e, d) => cb(d)),
  onPacks: (cb) => ipcRenderer.on('packs:update', (_e, d) => cb(d)),
  onQuickAdd: (cb) => ipcRenderer.on('ui:quick-add', () => cb()),
  animDone: (payload) => ipcRenderer.send('anim:done', payload),

  // 计时
  setDuration: (phase, seconds) => invoke('timer:setDuration', { phase, seconds }),
  applyPreset: (focusMinutes, breakMinutes) => invoke('timer:applyPreset', { focusMinutes, breakMinutes }),
  refreshQuota: () => invoke('quota:refresh'),

  // 自由缩放（指针事件 → 屏幕坐标）
  resizeStart: (payload) => invoke('resize:start', payload),
  resizeMove: (sx, sy) => ipcRenderer.send('resize:move', { sx, sy }),
  resizeEnd: () => invoke('resize:end'),

  // 形象包 / 形象库（只读；缓存与缩略图只写用户数据目录）
  packsGet: () => invoke('packs:get'),
  packsRefresh: () => invoke('packs:refresh'),
  packsActivate: (id, version) => invoke('packs:activate', { id, version }),
  packsSetLibrary: (dir) => invoke('packs:setLibrary', dir),
  packsChooseLibrary: () => invoke('packs:chooseLibrary'),
  packsUseDetected: (dir) => invoke('packs:useDetected', dir),
  packsImport: (dir) => invoke('packs:import', dir),
  librarySaveThumb: (payload) => invoke('library:saveThumb', payload),
  libraryScan: () => invoke('library:scan'),

  // 待办
  todosAdd: (input) => invoke('todos:add', input),
  todosComplete: (id) => invoke('todos:complete', { id }),
  todosReopen: (id) => invoke('todos:reopen', { id }),
  todosUpdate: (id, patch) => invoke('todos:update', { id, patch }),
  todosDefer: (id, kind) => invoke('todos:defer', { id, kind }),
  todosDelete: (id) => invoke('todos:delete', { id }),
  todosSelect: (id) => invoke('todos:select', { id }),
  todosRefresh: () => invoke('todos:refresh'),

  // 统计
  statsGet: () => invoke('stats:get'),
  statsExport: (targetPath) => invoke('stats:export', targetPath),
  statsClear: () => invoke('stats:clear'),

  // 设置 / 快捷键 / 自启
  settingsSet: (patch) => invoke('settings:set', patch),
  shortcutsSet: (patch) => invoke('shortcuts:set', patch),
  setAutoLaunch: (flag) => invoke('autolaunch:set', flag),

  // v1.4 Muse 同步目录（额度 + 提醒待办版本化快照；保存后热重载）
  syncChooseDir: () => invoke('sync:chooseDir'),
  syncSetDir: (dir) => invoke('sync:setDir', dir),
  syncRefresh: () => invoke('sync:refresh'),

  // 调试（仅开发模式 / 显式开关时主进程才注册，生产环境不存在）
  debugState: () => invoke('debug:state')
});
