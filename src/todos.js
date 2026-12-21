'use strict';
/**
 * 今日待办存储（v1.4）
 *
 * 数据协议（todoDir 默认 用户数据目录/todos，可配置到同步网盘）：
 *   todos-inbox.json   Muse / 脚本写入（浮窗只读，不覆盖）：
 *                      { updated_at?, cleared?:true, cleared_at?, items:[ {id,title,status,priority,tags,due_at,remind_at,source,created_at,updated_at,completed_at,focus_rounds,focus_minutes,focus_seconds,recreate?,recreated_at?} ] }
 *                      也兼容直接数组或 { todos: [...] }
 *   todos-events.jsonl 浮窗只追加事件（不重写 inbox）：
 *                      {"event_id":"uuid","ts":ISO,"type":"add|complete|reopen|defer|update|delete|focus","id":"...","payload":{...}}
 *
 * v1.4 合并规则（对应 v1.3 审核 P0/P1）：
 *   - P0-1 inbox 缺失 / 空文本 / 截断 / JSON 损坏 / 结构缺失 / 无清空标记空列表 / 全部条目无效：
 *     不再早退；以「上次持久化的外部基底 + 回放本地事件」合并（从未成功同步时按空基底合并），
 *     本地 add 立即进入 items、重启后凭本地事件账本仍可见；add 未进 items 或写盘失败抛错。
 *   - P0-2 冲突裁决结果持久化：外部胜出的字段/事件记录进 todos-merge-state.json 的 wins，
 *     重启/重复加载同一 inbox 不会翻转为本地旧编辑/旧 complete。
 *   - P0-3 recreate/cleared 屏障持久化：重建屏障（recreateBarriers）与清空屏障（clearedBarrier）落盘，
 *     后续 inbox 不带标记时旧事件仍不回灌、已清条目不会复活。
 *   - P1-5 inbox 条目全部无效按损坏处理（保留任务、不清屏、不记 external-delete 墓碑）。
 *   - P1-6 appendEvent 写盘失败抛错（不再静默假成功）。
 *   - P1-7 ledger 压缩保留存活条目的全部事件（含 add）与墓碑。
 *   - P1-8 source:'widget' 本地条目不受外部删除保护；外部条目（muse）省略=删除。
 *   - v1.4 Muse 同步：todos-*.json 版本化快照（只管理 source:'muse'；合法空列表只清 muse；
 *     同 id 重新出现按新条目 + 持久化屏障；本地 complete 与快照 updated_at 裁决并落盘冲突），
 *     事件回读追加到 <同步目录>/outputs/todos-events.jsonl（>1MB 轮换，全量保留不丢事件）。
 *   - v1.4.2：同步目录扁平新结构优先（inputs/、outputs/），兼容旧结构（01_任务发布/inputs + 02_WB交付/outputs）；
 *     同步目录自动创建 inputs/outputs；目录不可写报错并保留本地数据；修复同 id 删除后重现时旧 complete 事件回放。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveSyncLayout, ensureSyncDirs, layoutInputLabel } = require('./syncpaths');

const PRIORITIES = ['high', 'normal', 'low'];
const STATUSES = ['open', 'done'];
const EPOCH = '1970-01-01T00:00:00.000Z';
const MAX_LEDGER_LINES = 4000;
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const SYNC_ERR_TEXT = '待办同步异常·保留上次';
const DEFAULT_READBACK_LIMIT = 1024 * 1024;

function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v > 0 && v < 1e11) return Math.round(v * 1000);
    return v;
  }
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    if (/^\d+(\.\d+)?$/.test(s)) return toMs(Number(s));
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}
function toIso(v) {
  const t = toMs(v);
  return t ? new Date(t).toISOString() : null;
}
function clampFuture(ms, nowMs) {
  if (!ms || !Number.isFinite(ms)) return ms || 0;
  const cap = nowMs + FUTURE_TOLERANCE_MS;
  return ms > cap ? cap : ms;
}
function cleanTitle(s) {
  return String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);
}
function cleanTags(v) {
  let arr = [];
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string') arr = v.split(/[,，\s]+/);
  const out = [];
  for (const t of arr) {
    const s = String(t).trim().replace(/^#/, '').slice(0, 16);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 6) break;
  }
  return out;
}
function cleanPriority(v) { return PRIORITIES.includes(v) ? v : 'normal'; }
function cleanStatus(v, fallback) { return STATUSES.includes(v) ? v : (fallback || 'open'); }
function round1(n) { return Math.round(n * 10) / 10; }
function focusMinutesOf(seconds) { return round1(Math.max(0, Number(seconds) || 0) / 60); }
function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }

function normalizeItem(raw, fallbackSource, baselineMs) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : '';
  const title = cleanTitle(raw.title);
  if (!id || !title) return null;
  const baseIso = baselineMs ? new Date(baselineMs).toISOString() : EPOCH;
  const created = toIso(raw.created_at) || baseIso;
  const updated = toIso(raw.updated_at) || created;
  const roundsRaw = Number(raw.focus_rounds);
  let secondsRaw = Number(raw.focus_seconds);
  if (!Number.isFinite(secondsRaw)) {
    const mins = Number(raw.focus_minutes);
    secondsRaw = Number.isFinite(mins) ? mins * 60 : 0;
  }
  const focusSeconds = Math.max(0, Math.round(secondsRaw * 10) / 10);
  const dueRaw = raw.due_at !== undefined ? raw.due_at : raw.due;
  const remindRaw = raw.remind_at !== undefined ? raw.remind_at : raw.remind;
  return {
    id, title,
    status: cleanStatus(raw.status),
    priority: cleanPriority(raw.priority),
    tags: cleanTags(raw.tags),
    due_at: toIso(dueRaw),
    remind_at: toIso(remindRaw),
    original_due_at: toIso(raw.original_due_at),
    original_remind_at: toIso(raw.original_remind_at),
    deferred_at: toIso(raw.deferred_at),
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 24) : (fallbackSource || 'muse'),
    created_at: created,
    updated_at: updated,
    completed_at: toIso(raw.completed_at),
    focus_rounds: Number.isFinite(roundsRaw) ? Math.max(0, Math.floor(roundsRaw)) : 0,
    focus_seconds: focusSeconds,
    focus_minutes: focusMinutesOf(focusSeconds)
  };
}

const INBOX_BAD_BASE = { ok: false, list: [], updatedAt: null, headerMs: 0, cleared: false, clearedAt: 0, source: '' };

/**
 * P0-1：只有合法 JSON 且结构完整才 ok。
 * 空文本 / 截断 / 损坏 / 缺 items / 无清空标记的空列表 → ok:false（按同步中间态处理，不清空任务）。
 * 明确清空标记：cleared:true 或 clear:true。
 * v1.4: Muse 同步快照（source:'muse'，{updated_at, source, items}）允许合法空列表 items:[]（只清 muse 条目）。
 */
function parseInbox(inboxText, opts) {
  const o = opts || {};
  const rawText = String(inboxText == null ? '' : inboxText).replace(/^\uFEFF/, '');
  if (!rawText.trim()) {
    return Object.assign({}, INBOX_BAD_BASE, { error: 'todos-inbox.json 为空（同步未就绪）', reason: 'empty' });
  }
  let raw;
  try { raw = JSON.parse(rawText); } catch (_) {
    return Object.assign({}, INBOX_BAD_BASE, { error: 'todos-inbox.json 解析失败（可能截断或损坏）', reason: 'truncated' });
  }
  if (!raw || typeof raw !== 'object') {
    return Object.assign({}, INBOX_BAD_BASE, { error: 'todos-inbox.json 结构非法', reason: 'structure' });
  }
  let list = null;
  let clearedFlag = false;
  let source = '';
  if (Array.isArray(raw)) list = raw;
  else {
    clearedFlag = raw.cleared === true || raw.clear === true;
    source = typeof raw.source === 'string' ? raw.source : '';
    if (Array.isArray(raw.items)) list = raw.items;
    else if (Array.isArray(raw.todos)) list = raw.todos;
    else if (clearedFlag) list = [];
  }
  if (!list) {
    return Object.assign({}, INBOX_BAD_BASE, { error: 'todos-inbox.json 缺少 items 数组', reason: 'structure' });
  }
  const header = typeof raw.updated_at === 'string' ? raw.updated_at : null;
  const headerMs = toMs(header) || toMs(raw.cleared_at) || 0;
  const museSnapshot = o.allowEmpty === true || source === 'muse';
  if (list.length === 0 && !clearedFlag && !museSnapshot) {
    return Object.assign({}, INBOX_BAD_BASE, {
      updatedAt: header, headerMs,
      error: 'todos-inbox.json 为空列表且无清空标记（视为同步中间态）', reason: 'unmarked-empty'
    });
  }
  return {
    ok: true, list, updatedAt: header, headerMs,
    cleared: clearedFlag && list.length === 0,
    clearedAt: clearedFlag ? (toMs(raw.cleared_at) || headerMs) : 0,
    source,
    museEmpty: list.length === 0 && !clearedFlag && museSnapshot,
    error: '', reason: ''
  };
}

function parseEvents(eventsText) {
  const lines = String(eventsText || '').split(/\r?\n/);
  const seen = new Set();
  const out = [];
  let badLines = 0;
  let duplicateEvents = 0;
  let order = 0;
  for (const rawLine of lines) {
    const s = rawLine.trim();
    if (!s) continue;
    let ev;
    try { ev = JSON.parse(s); } catch (_) { badLines += 1; continue; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) { badLines += 1; continue; }
    const type = String(ev.type || '');
    const id = typeof ev.id === 'string' ? ev.id : '';
    if (!type || !id) { badLines += 1; continue; }
    let eid = typeof ev.event_id === 'string' && ev.event_id.trim() ? ev.event_id.trim() : '';
    if (!eid) eid = 'legacy-' + sha1(JSON.stringify(ev)).slice(0, 20);
    if (seen.has(eid)) { duplicateEvents += 1; continue; }
    seen.add(eid);
    const tsMs = toMs(ev.ts) || toMs(ev.updated_at) || 0;
    out.push({ ev, eid, type, id, tsMs, payload: ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload) ? ev.payload : {}, order: order++ });
  }
  out.sort((a, b) => a.tsMs - b.tsMs || a.order - b.order);
  return { events: out, badLines, duplicateEvents, total: out.length };
}

const UPDATE_FIELDS = ['title', 'priority', 'tags', 'due_at', 'remind_at'];
function fieldEqual(field, a, b) {
  if (field === 'tags') return JSON.stringify(cleanTags(a)) === JSON.stringify(cleanTags(b));
  if (field === 'priority') return cleanPriority(a) === cleanPriority(b);
  if (field === 'status') return cleanStatus(a) === cleanStatus(b);
  if (field === 'title') return cleanTitle(a) === cleanTitle(b);
  if (field === 'due_at' || field === 'remind_at') return (toIso(a) || null) === (toIso(b) || null);
  if (field === 'focus_rounds') return (Number(a) || 0) === (Number(b) || 0);
  if (field === 'focus_seconds') return (Number(a) || 0) === (Number(b) || 0);
  return true;
}

/** 从文件名提取时间戳（YYYYMMDD[THHMM[SS]] / ISO 片段），解析失败返回 0 */
function parseStampFromName(name) {
  const s = String(name || '');
  const m = /(\d{4})[-_.]?(\d{2})[-_.]?(\d{2})(?:[T_\-. ]?(\d{2})(?:[-_.:]?(\d{2}))?(?:[-_.:]?(\d{2}))?)?/.exec(s);
  if (!m) return 0;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const h = Number(m[4] || 0), mi = Number(m[5] || 0), sec = Number(m[6] || 0);
  if (!(y >= 1970 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return 0;
  const t = Date.UTC(y, mo - 1, d, h, mi, sec);
  return Number.isFinite(t) ? t : 0;
}

function cleanBaseItem(it) {
  const out = {
    id: it.id, title: it.title, status: it.status, priority: it.priority, tags: (it.tags || []).slice(),
    due_at: it.due_at, remind_at: it.remind_at,
    original_due_at: it.original_due_at || null, original_remind_at: it.original_remind_at || null,
    deferred_at: it.deferred_at || null,
    source: it.source || 'muse', created_at: it.created_at, updated_at: it.updated_at,
    completed_at: it.completed_at || null,
    focus_rounds: Number(it.focus_rounds) || 0, focus_seconds: Number(it.focus_seconds) || 0,
    focus_minutes: focusMinutesOf(it.focus_seconds)
  };
  return out;
}

/**
 * 纯函数：inbox 与 events 合并。
 * opts: { baselineMs, now, priorExternal, priorTombstones, base:{items,updatedAt}, wins, recreateBarriers,
 *         clearedBarrier, syncMode }
 * 返回 { items, inboxOk, inboxError, conflicts, tombstones, externalSnapshot, base, wins,
 *        recreateBarriers, clearedBarrier, stats, cleared }
 */
function mergeTodos(inboxText, eventsText, opts) {
  const o = opts || {};
  const nowMs = Number.isFinite(Number(o.now)) && Number(o.now) > 0 ? Number(o.now) : Date.now();
  const syncMode = !!o.syncMode;
  const parsedEvents = parseEvents(eventsText);
  const { events, badLines, duplicateEvents } = parsedEvents;
  const effTs = (raw) => clampFuture(raw || 0, nowMs);
  // v1.4.2 W10b：同 id 重建屏障须覆盖该 id 已有的全部旧事件时间（防旧 complete 在快照时间之后仍被回放）
  const maxEvTsById = new Map();
  for (const e of events) {
    const t = effTs(e.tsMs || 0);
    if (t > (maxEvTsById.get(e.id) || 0)) maxEvTsById.set(e.id, t);
  }
  const conflicts = [];
  const addConflict = (e, prev, resolution, extra) => {
    const rec = {
      id: e.id, event_id: e.eid, type: e.type,
      event_ts: effTs(e.tsMs),
      inbox_updated_at: prev && prev._inboxTs ? prev._inboxTs : null,
      resolution
    };
    if (extra) Object.assign(rec, extra);
    conflicts.push(rec);
  };
  const priorExt = o.priorExternal && typeof o.priorExternal === 'object' ? o.priorExternal : {};

  // P0-2 冲突裁决持久化：记录上次已裁定为「外部胜出」的事件字段，重放时保持裁决不翻转
  const priorWins = o.wins && typeof o.wins === 'object' ? o.wins : {};
  const wins = {};
  for (const k of Object.keys(priorWins)) if (priorWins[k]) wins[k] = priorWins[k];
  const winsFor = (eid) => (wins[eid] && Array.isArray(wins[eid].fields) ? wins[eid].fields : null);
  const recordWin = (e, fields) => {
    const prev = wins[e.eid] && Array.isArray(wins[e.eid].fields) ? wins[e.eid].fields.slice() : [];
    for (const f of fields || []) if (!prev.includes(f)) prev.push(f);
    wins[e.eid] = { id: e.id, ts: effTs(e.tsMs), fields: prev };
  };

  // 1) 预扫描墓碑（删除事件），时间做未来钳制
  const tombs = new Map();
  for (const e of events) {
    if (e.type !== 'delete') continue;
    const t = effTs(e.tsMs);
    const prev = tombs.get(e.id);
    if (!prev || t >= prev.ts) tombs.set(e.id, { ts: t, event_id: e.eid });
  }
  // 1b) P1-8 外部删除墓碑跨轮持久化
  for (const t of (Array.isArray(o.priorTombstones) ? o.priorTombstones : [])) {
    if (!t || typeof t.id !== 'string' || !t.id) continue;
    const ts = effTs(Number(t.ts) || 0);
    if (!(ts > 0)) continue;
    const cur = tombs.get(t.id);
    if (!cur || ts > cur.ts) tombs.set(t.id, { ts, event_id: t.event_id || 'external-delete' });
  }

  // 1c) P0-3 持久化 recreate 屏障 / cleared 屏障
  const barriers = {};
  if (o.recreateBarriers && typeof o.recreateBarriers === 'object') {
    for (const k of Object.keys(o.recreateBarriers)) {
      const v = Number(o.recreateBarriers[k]);
      if (Number.isFinite(v) && v > 0) barriers[k] = v;
    }
  }

  // 2) inbox 基底（含全部条目无效按损坏处理）
  const inbox = parseInbox(inboxText, { allowEmpty: syncMode });
  let inboxOk = inbox.ok;
  let inboxError = inbox.ok ? '' : (inbox.error || 'todos-inbox.json 不可读');
  const baseline = inbox.headerMs || (Number.isFinite(Number(o.baselineMs)) && Number(o.baselineMs) > 0 ? Number(o.baselineMs) : 0);
  const map = new Map();
  const inboxIds = new Set();
  const inboxRawById = new Map();
  const newBaseItems = [];
  let ignored = 0;
  let duplicateInboxIds = 0;
  let allInvalid = 0;
  const priorBase = o.base && Array.isArray(o.base.items) ? o.base.items : (Array.isArray(o.base) ? o.base : []);

  if (inboxOk) {
    let validCount = 0;
    for (const r of inbox.list) {
      if (!normalizeItem(r, 'muse', baseline)) { allInvalid += 1; continue; }
      validCount += 1;
    }
    if (inbox.list.length > 0 && validCount === 0) {
      // P1-5：inbox 条目全部无效 → 按损坏处理：使用上次外部基底、不清屏、不记 external-delete 墓碑
      inboxOk = false;
      inboxError = 'todos-inbox.json 条目全部无效（按损坏处理）';
    }
  }

  const snapshotTs = inbox.headerMs || baseline || 0;
  if (inboxOk) {
    for (const r of inbox.list) {
      const it = normalizeItem(r, 'muse', baseline);
      if (!it) continue;
      const itemTs = effTs(toMs(r.updated_at) || baseline || 0);
      const inboxTs = syncMode ? Math.max(itemTs, effTs(snapshotTs)) : itemTs;
      // 记录原始外部字段，供下次合并判断「外部是否真的改了这个字段」
      inboxRawById.set(it.id, {
        id: it.id,
        title: it.title,
        priority: it.priority,
        tags: it.tags,
        due_at: it.due_at,
        remind_at: it.remind_at,
        status: it.status,
        source: it.source,
        focus_rounds: it.focus_rounds,
        focus_seconds: it.focus_seconds,
        updated_at: inboxTs
      });
      // P1-10 inbox 重复 ID：按时间取新
      if (map.has(it.id)) {
        duplicateInboxIds += 1;
        const cur = map.get(it.id);
        if (inboxTs >= (cur._inboxTs || 0)) {
          map.delete(it.id);
        } else {
          conflicts.push({ id: it.id, event_id: 'inbox-duplicate', type: 'inbox', event_ts: inboxTs, inbox_updated_at: cur._inboxTs || null, resolution: 'inbox-duplicate-older-ignored' });
          ignored += 1;
          continue;
        }
      }
      // 删除墓碑：旧快照不能复活已删除 ID；显式 recreate:true 或 Muse 快照重新出现视为新条目（带重建屏障）
      const tomb = tombs.get(it.id);
      let recreateBarrier = barriers[it.id] || 0;
      if (tomb) {
        let accepted = false;
        if (r && r.recreate === true && inboxTs > tomb.ts) accepted = true;
        else if (syncMode && tomb.event_id === 'external-delete' && inboxTs >= tomb.ts) accepted = true;
        else if (syncMode && inboxTs > tomb.ts) accepted = true;
        if (!accepted) {
          ignored += 1;
          conflicts.push({ id: it.id, event_id: tomb.event_id, type: 'delete', event_ts: tomb.ts, inbox_updated_at: inboxTs, resolution: 'local-delete-keeps-tombstone' });
          continue;
        }
        tombs.delete(it.id);
        // v1.4.2 W10b：快照来源的时间项仍钳制到 nowMs（避免未来快照误伤重现后的真实本地事件），
        // 但屏障必须同时覆盖该 id 已有的旧事件最大时间（旧 complete/update 不得回放到新条目）
        const snapPart = Math.min(nowMs, Math.max(tomb.ts, effTs(toMs(r.recreated_at) || 0), inboxTs));
        // 显式 recreate:true 明确以 recreated_at 为界：recreated_at 之后的新事件（如完赛 complete）应正常生效，不纳入旧事件最大时间；
        // 快照省略后同 id 隐式重现（无 recreate 标记，外部删除墓碑驱动）才用 maxEvTsById 覆盖旧生命周期遗留事件
        if (r && r.recreate === true) recreateBarrier = Math.max(recreateBarrier, snapPart);
        else recreateBarrier = Math.max(recreateBarrier, snapPart, maxEvTsById.get(it.id) || 0);
      } else if (r && r.recreate === true) {
        const ra = effTs(toMs(r.recreated_at) || 0);
        if (ra) recreateBarrier = Math.max(recreateBarrier, Math.min(nowMs, Math.max(ra, inboxTs)));
      }
      if (recreateBarrier > 0) {
        barriers[it.id] = recreateBarrier;
        it._recreateBarrier = recreateBarrier;
      }
      it.updated_at = toMs(r && r.updated_at) ? new Date(itemTs).toISOString() : it.updated_at;
      it._srcAt = inboxTs;
      it._inboxTs = inboxTs;
      it._inboxRaw = inboxRawById.get(it.id);
      map.set(it.id, it);
      inboxIds.add(it.id);
      newBaseItems.push(cleanBaseItem(it));
    }
  } else {
    // P0-1：inbox 异常/全部无效 → 用持久化的上次外部基底（从未成功同步时为空基底）
    for (const r of priorBase) {
      const it = normalizeItem(r, 'muse', baseline);
      if (!it) continue;
      const bt = effTs(toMs(r.updated_at) || baseline || 0);
      const rawSnap = {
        id: it.id, title: it.title, priority: it.priority, tags: it.tags, due_at: it.due_at,
        remind_at: it.remind_at, status: it.status, source: it.source,
        focus_rounds: it.focus_rounds, focus_seconds: it.focus_seconds, updated_at: bt
      };
      it.updated_at = toMs(r.updated_at) ? new Date(bt).toISOString() : it.updated_at;
      it._srcAt = bt;
      it._inboxTs = bt;
      it._inboxRaw = rawSnap;
      if (barriers[it.id]) it._recreateBarrier = barriers[it.id];
      map.set(it.id, it);
      inboxIds.add(it.id);
      inboxRawById.set(it.id, rawSnap);
      newBaseItems.push(cleanBaseItem(it));
    }
  }

  // 3) 清空屏障（cleared:true 或持久化 clearedBarrier）
  const clearBarrierIn = inboxOk && inbox.cleared ? effTs(inbox.clearedAt || inbox.headerMs || baseline || nowMs) : 0;
  const clearBarrier = Math.max(Number(o.clearedBarrier) || 0, clearBarrierIn, 0);

  // 4) P1-8 外部删除统一墓碑（仅 inbox 正常时执行；source:'widget' 本地条目受保护）
  let externalDeletes = 0;
  if (inboxOk) {
    const extDelTs = effTs(inbox.headerMs || baseline || nowMs);
    for (const pid of Object.keys(priorExt)) {
      if (inboxIds.has(pid)) continue;
      const existing = map.get(pid);
      const priorItem = priorExt[pid] || {};
      if ((existing && existing.source === 'widget') || priorItem.source === 'widget') continue;
      externalDeletes += 1;
      const cur = tombs.get(pid);
      if (!cur || extDelTs > cur.ts) tombs.set(pid, { ts: extDelTs, event_id: 'external-delete' });
      if (existing) map.delete(pid);
    }
  }

  // 5) 事件回放
  let applied = 0;
  for (const e of events) {
    const { type, id, payload, eid } = e;
    const tsMs = effTs(e.tsMs);
    const tsIso = tsMs ? new Date(tsMs).toISOString() : EPOCH;

    if (type === 'delete') {
      const prev = map.get(id);
      if (prev) {
        if (prev._recreateBarrier && tsMs <= prev._recreateBarrier) {
          addConflict(e, prev, 'old-delete-ignored-after-recreate');
          continue;
        }
        if (tsMs < (prev._srcAt || 0)) {
          addConflict(e, prev, 'old-delete-ignored-after-recreate');
          continue;
        }
        map.delete(id);
        applied += 1;
      } else {
        applied += 1;
      }
      const curT = tombs.get(id);
      if (!curT || tsMs >= curT.ts) tombs.set(id, { ts: tsMs, event_id: eid });
      continue;
    }

    // P0-1 清空屏障：清空时刻及之前的事件不再回放（清空后新事件正常生效）
    if (clearBarrier && tsMs <= clearBarrier) {
      ignored += 1;
      conflicts.push({ id, event_id: eid, type, event_ts: tsMs, inbox_updated_at: clearBarrier, resolution: 'pre-clear-event-ignored' });
      continue;
    }

    const prev = map.get(id);
    const tomb = tombs.get(id);

    if (type === 'add') {
      if (tomb) {
        if (!(tsMs > tomb.ts && payload.recreate === true) && !(syncMode && tsMs > tomb.ts)) {
          ignored += 1;
          conflicts.push({ id, event_id: eid, type: 'add', event_ts: tsMs, inbox_updated_at: prev ? (prev._inboxTs || null) : null, resolution: 'local-add-after-delete-ignored' });
          continue;
        }
        tombs.delete(id);
      }
      const merged = normalizeItem({
        ...payload, id,
        created_at: payload.created_at || tsIso,
        updated_at: tsIso
      }, payload.source || 'widget', baseline || tsMs);
      if (!merged) { ignored += 1; continue; }
      merged._srcAt = tsMs;
      if (prev) {
        const older = tsMs < (prev._srcAt || 0) || (prev._recreateBarrier && tsMs <= prev._recreateBarrier);
        if (older) addConflict(e, prev, 'inbox-kept-over-older-add');
        const keep = {
          ...prev,
          title: older ? prev.title : (merged.title || prev.title),
          priority: older ? prev.priority : merged.priority,
          tags: older ? prev.tags : (merged.tags.length ? merged.tags : prev.tags),
          due_at: older ? prev.due_at : (merged.due_at || prev.due_at),
          remind_at: older ? prev.remind_at : (merged.remind_at || prev.remind_at),
          original_due_at: prev.original_due_at || merged.original_due_at,
          original_remind_at: prev.original_remind_at || merged.original_remind_at,
          status: prev.status,
          completed_at: prev.completed_at,
          focus_rounds: Math.max(prev.focus_rounds, merged.focus_rounds),
          focus_seconds: Math.max(prev.focus_seconds, merged.focus_seconds),
          focus_minutes: focusMinutesOf(Math.max(prev.focus_seconds, merged.focus_seconds)),
          updated_at: (!older && tsMs >= (prev._srcAt || 0)) ? tsIso : prev.updated_at,
          _srcAt: prev._srcAt
        };
        map.set(id, keep);
      } else {
        if (tomb || payload.recreate === true) {
          const rbAdd = Math.max(tsMs, maxEvTsById.get(id) || 0);
          merged._recreateBarrier = rbAdd;
          barriers[id] = Math.max(barriers[id] || 0, rbAdd);
        }
        map.set(id, merged);
      }
      applied += 1;
      continue;
    }

    // 以下类型需要已有条目；带完整 payload.title 的 update/complete 可自建（但不得绕过墓碑）
    if (!prev) {
      if (tomb && !(tsMs > tomb.ts && payload.recreate === true)) {
        ignored += 1;
        conflicts.push({ id, event_id: eid, type, event_ts: tsMs, inbox_updated_at: null, resolution: 'external-delete-blocks-local-edit' });
        continue;
      }
      if (payload.title && (type === 'update' || type === 'complete' || type === 'reopen')) {
        const created = normalizeItem({ ...payload, id, updated_at: tsIso, created_at: payload.created_at || tsIso }, payload.source || 'widget', baseline || tsMs);
        if (created) {
          created._srcAt = tsMs;
          if (tomb) {
            tombs.delete(id);
            const rbNew = Math.max(tsMs, maxEvTsById.get(id) || 0);
            created._recreateBarrier = rbNew;
            barriers[id] = Math.max(barriers[id] || 0, rbNew);
          }
          map.set(id, created);
          applied += 1;
        }
      } else ignored += 1;
      continue;
    }

    // P0-3 重建屏障（含持久化）：重建时刻之前（含）的事件不得改新条目
    const effBarrier = Math.max(prev._recreateBarrier || 0, barriers[id] || 0);
    if (effBarrier && tsMs <= effBarrier) {
      addConflict(e, prev, 'pre-recreate-event-ignored');
      ignored += 1;
      continue;
    }

    const inboxTs = prev._inboxTs || prev._srcAt || 0;
    const inboxRaw = prev._inboxRaw || null;
    const prior = priorExt[id] || null;
    // 外部是否真的改了某字段（相对上次外部快照）；无快照则保守视为「可能已改」，按时间戳裁决
    const extChanged = (field) => {
      if (!prior) return true;
      const curV = inboxRaw ? inboxRaw[field] : undefined;
      if (curV === undefined) return true;
      return !fieldEqual(field, curV, prior[field]);
    };
    const inboxNewer = tsMs < inboxTs;
    const next = { ...prev };
    const persisted = winsFor(eid);

    if (type === 'complete') {
      // v1.4 Muse 同步：本地完成事件与仍为 open 的 muse 快照冲突时，以完成事件时间与快照 updated_at 裁决，
      // 本地完成优先（已完成条目不因后续快照仍含 id 且 status=open 而复活），冲突记录落盘。
      const snapFromInbox = !!(prev._inboxTs && prev._inboxRaw && prev.source !== 'widget');
      const snapStillOpen = syncMode && snapFromInbox && prev.status === 'open';
      if (persisted && persisted.includes('status')) {
        // P0-2：上次已裁定外部胜出，重复加载/重启保持外部结果（不复活本地旧 complete）
        addConflict(e, prev, 'external-newer-status-wins');
      } else if (snapStillOpen) {
        addConflict(e, prev, 'local-complete-kept-done', {
          fields: ['status'],
          snapshot_updated_at: prev._inboxTs || null,
          local_completed_ts: tsMs,
          local_newer: tsMs >= (prev._inboxTs || 0)
        });
        next.status = 'done';
        next.completed_at = toIso(payload.completed_at) || prev.completed_at || tsIso;
        if (payload.title) next.title = cleanTitle(payload.title) || next.title;
        next.updated_at = tsIso;
        next._srcAt = Math.max(tsMs, prev._srcAt || 0);
      } else if (!inboxNewer) {
        next.status = 'done';
        next.completed_at = toIso(payload.completed_at) || prev.completed_at || tsIso;
        if (payload.title) next.title = cleanTitle(payload.title) || next.title;
        next.updated_at = tsIso;
      } else if (extChanged('status') && prev.status !== 'done') {
        addConflict(e, prev, 'external-newer-status-wins');
        recordWin(e, ['status']);
      } else {
        addConflict(e, prev, 'local-complete-kept-done');
        next.status = 'done';
        next.completed_at = toIso(payload.completed_at) || prev.completed_at || tsIso;
        if (payload.title) next.title = cleanTitle(payload.title) || next.title;
      }
      applied += 1;
    } else if (type === 'reopen') {
      if (persisted && persisted.includes('status')) {
        addConflict(e, prev, 'external-newer-status-wins');
      } else if (!inboxNewer) {
        next.status = 'open';
        next.completed_at = null;
        next.updated_at = tsIso;
      } else if (extChanged('status') && prev.status !== 'open') {
        addConflict(e, prev, 'external-newer-status-wins');
        recordWin(e, ['status']);
      } else {
        addConflict(e, prev, 'local-reopen-kept-open');
        next.status = 'open';
        next.completed_at = null;
      }
      applied += 1;
    } else if (type === 'defer') {
      const dueFields = ['due_at', 'remind_at'].filter((f) => f in payload);
      const extWin = (persisted && persisted.some((f) => dueFields.includes(f)))
        || (inboxNewer && (extChanged('due_at') || extChanged('remind_at')));
      let anyApplied = false;
      if (!inboxNewer && !(persisted && persisted.length)) {
        anyApplied = true;
      } else if (extWin) {
        addConflict(e, prev, 'external-newer-due-wins');
        recordWin(e, dueFields.length ? dueFields : ['due_at', 'remind_at']);
      } else {
        addConflict(e, prev, 'local-defer-kept');
        anyApplied = true;
      }
      if (anyApplied) {
        if ('due_at' in payload) next.due_at = toIso(payload.due_at);
        if ('remind_at' in payload) next.remind_at = toIso(payload.remind_at);
        next.original_due_at = payload.original_due_at !== undefined ? toIso(payload.original_due_at) : (prev.original_due_at || prev.due_at);
        next.original_remind_at = payload.original_remind_at !== undefined ? toIso(payload.original_remind_at) : (prev.original_remind_at || prev.remind_at);
        next.deferred_at = toIso(payload.deferred_at) || tsIso;
        next.updated_at = tsIso;
      }
      applied += 1;
    } else if (type === 'focus') {
      if (inboxNewer) addConflict(e, prev, 'local-focus-accumulated');
      const addRraw = Number(payload.add);
      const roundsAdd = Number.isFinite(addRraw) && addRraw > 0 ? Math.floor(addRraw) : 1;
      let addSec = Number(payload.add_seconds);
      if (!Number.isFinite(addSec)) {
        const am = Number(payload.add_minutes);
        addSec = Number.isFinite(am) ? am * 60 : 0;
      }
      addSec = Math.max(0, addSec);
      const baseR = Number.isFinite(Number(payload.prev_rounds)) ? Number(payload.prev_rounds) : prev.focus_rounds;
      const baseS = Number.isFinite(Number(payload.prev_seconds)) ? Number(payload.prev_seconds) : prev.focus_seconds;
      const expectR = baseR + roundsAdd;
      const expectS = baseS + addSec;
      next.focus_rounds = Math.max(prev.focus_rounds, expectR, Number(payload.focus_rounds) >= 0 ? Number(payload.focus_rounds) : 0);
      next.focus_seconds = Math.round(Math.max(prev.focus_seconds, expectS) * 10) / 10;
      next.focus_minutes = focusMinutesOf(next.focus_seconds);
      next.updated_at = tsMs >= inboxTs ? tsIso : prev.updated_at;
      applied += 1;
    } else if (type === 'update') {
      // 普通字段编辑：按时间戳裁决；外部只刷 updated_at 没改字段时，本地编辑保留
      let anyLocal = false;
      const pers = persisted || [];
      if (!inboxNewer && !pers.length) {
        anyLocal = true;
        applyUpdateFields(next, payload);
        next.updated_at = tsIso;
        next._srcAt = tsMs;
      } else {
        const winning = [];
        const overridden = [];
        for (const f of UPDATE_FIELDS) {
          if (!(f in payload)) continue;
          if (pers.includes(f) || (inboxNewer && extChanged(f))) overridden.push(f);
          else winning.push(f);
        }
        const statusIn = 'status' in payload;
        const statusOverridden = statusIn && (pers.includes('status') || (inboxNewer && extChanged('status')));
        for (const f of winning) {
          applyUpdateField(next, f, payload[f]);
          anyLocal = true;
        }
        if (statusIn && !statusOverridden) {
          next.status = cleanStatus(payload.status, next.status);
          if (next.status === 'done') next.completed_at = toIso(payload.completed_at) || tsIso;
          if (next.status === 'open') next.completed_at = null;
          anyLocal = true;
        }
        if (overridden.length) {
          conflicts.push({
            id: e.id, event_id: e.eid, type: 'update', event_ts: tsMs,
            inbox_updated_at: inboxTs || null, resolution: 'external-newer-edit-wins',
            fields: overridden
          });
          recordWin(e, overridden);
        }
        if (statusOverridden) {
          conflicts.push({
            id: e.id, event_id: e.eid, type: 'update', event_ts: tsMs,
            inbox_updated_at: inboxTs || null, resolution: 'external-newer-edit-wins',
            fields: ['status']
          });
          recordWin(e, ['status']);
        }
        if (winning.length || anyLocal) {
          conflicts.push({
            id: e.id, event_id: e.eid, type: 'update', event_ts: tsMs,
            inbox_updated_at: inboxTs || null, resolution: 'local-edit-kept-inbox-unchanged',
            fields: winning
          });
        }
        if (!winning.length && !overridden.length && !statusIn) {
          conflicts.push({ id: e.id, event_id: e.eid, type: 'update', event_ts: tsMs, inbox_updated_at: inboxTs || null, resolution: 'external-newer-edit-wins', fields: [] });
        }
        if (anyLocal) {
          next.updated_at = tsIso;
          next._srcAt = tsMs;
        }
      }
      applied += 1;
    } else {
      ignored += 1;
      continue;
    }
    map.set(id, next);
  }

  // 6) 输出规范化
  const items = [...map.values()].map((it) => {
    const out = { ...it };
    delete out._srcAt;
    delete out._inboxTs;
    delete out._inboxRaw;
    delete out._recreateBarrier;
    out.focus_minutes = focusMinutesOf(out.focus_seconds);
    return out;
  });
  items.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
    const pa = PRIORITIES.indexOf(a.priority), pb = PRIORITIES.indexOf(b.priority);
    if (pa !== pb) return pa - pb;
    const ta = toMs(a.due_at) || toMs(a.remind_at) || 9e15;
    const tb = toMs(b.due_at) || toMs(b.remind_at) || 9e15;
    if (ta !== tb) return ta - tb;
    return (toMs(b.created_at) - toMs(a.created_at));
  });
  const externalSnapshot = {};
  if (inboxOk) for (const [id, raw] of inboxRawById.entries()) externalSnapshot[id] = raw;
  else for (const k of Object.keys(priorExt)) externalSnapshot[k] = priorExt[k];
  // wins 限长（按最近事件时间保留）
  const winKeys = Object.keys(wins);
  let winsOut = wins;
  if (winKeys.length > 2000) {
    winKeys.sort((a, b) => (Number(wins[b].ts) || 0) - (Number(wins[a].ts) || 0));
    winsOut = {};
    for (const k of winKeys.slice(0, 2000)) winsOut[k] = wins[k];
  }
  const barrierKeys = Object.keys(barriers);
  let barriersOut = barriers;
  if (barrierKeys.length > 2000) {
    barrierKeys.sort((a, b) => Number(barriers[b]) - Number(barriers[a]));
    barriersOut = {};
    for (const k of barrierKeys.slice(0, 2000)) barriersOut[k] = barriers[k];
  }

  return {
    items,
    inboxUpdatedAt: inboxOk ? inbox.updatedAt : null,
    inboxOk,
    inboxError: inboxOk ? '' : inboxError,
    cleared: !!clearBarrierIn,
    clearedAt: clearBarrierIn || 0,
    clearedBarrier: clearBarrier || 0,
    conflicts,
    tombstones: [...tombs.entries()].map(([id, t]) => ({ id, ts: t.ts, event_id: t.event_id })),
    externalSnapshot,
    base: {
      items: inboxOk ? newBaseItems : priorBase.slice(),
      updatedAt: inboxOk ? inbox.updatedAt : ((o.base && o.base.updatedAt) || null)
    },
    wins: winsOut,
    recreateBarriers: barriersOut,
    stats: {
      appliedEvents: applied, duplicateEvents, badLines, ignored,
      conflicts: conflicts.length, totalEvents: events.length,
      duplicateInboxIds, externalDeletes, allInvalid
    }
  };
}

function applyUpdateField(next, f, v) {
  if (f === 'title') { const t = cleanTitle(v); if (t) next.title = t; }
  else if (f === 'priority') next.priority = cleanPriority(v);
  else if (f === 'tags') next.tags = cleanTags(v);
  else if (f === 'due_at') next.due_at = toIso(v);
  else if (f === 'remind_at') next.remind_at = toIso(v);
}
function applyUpdateFields(next, payload) {
  for (const f of UPDATE_FIELDS) if (f in payload) applyUpdateField(next, f, payload[f]);
  if ('status' in payload) {
    next.status = cleanStatus(payload.status, next.status);
    if (next.status === 'done') next.completed_at = toIso(payload.completed_at) || next.completed_at || new Date().toISOString();
    if (next.status === 'open') next.completed_at = null;
  }
}

/** 追加一行前确保既有文件以换行结尾，避免半行拼行（P1-9） */
function appendLineSafe(file, line) {
  let prefix = '';
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(1);
        fs.readSync(fd, buf, 0, 1, st.size - 1);
        if (buf[0] !== 0x0a) prefix = '\n';
      } finally { fs.closeSync(fd); }
    }
  } catch (_) {}
  fs.appendFileSync(file, (prefix ? prefix : '') + line, 'utf8');
}

class TodoStore {
  constructor({ dir, ledgerFile, onChange, syncDir, readbackLimitBytes }) {
    this.dir = dir;
    this.ledgerFile = ledgerFile || '';
    this.onChange = onChange || (() => {});
    this.syncDir = typeof syncDir === 'string' ? syncDir.trim() : '';
    this.readbackLimitBytes = Math.max(64, Number(readbackLimitBytes) || DEFAULT_READBACK_LIMIT);
    this.inboxFile = path.join(dir, 'todos-inbox.json');
    this.eventsFile = path.join(dir, 'todos-events.jsonl');
    this.metaDir = this.ledgerFile ? path.dirname(this.ledgerFile) : dir;
    this.baselineFile = path.join(this.metaDir, 'todos-baseline.json');
    this.mergeStateFile = path.join(this.metaDir, 'todos-merge-state.json');
    this.conflictLogFile = path.join(this.metaDir, 'todos-conflicts.jsonl');
    this.items = [];
    this.lastSyncAt = null;     // 仅成功读取并合并后更新（持久化于 merge state）
    this.inboxUpdatedAt = null;
    this.inboxError = '';
    this.inboxMissing = false;
    this.syncError = '';
    this.conflicts = [];
    this.tombstones = [];
    this.eventStats = { appliedEvents: 0, duplicateEvents: 0, badLines: 0, conflicts: 0 };
    this.initialized = false;
    this.baselineMs = 0;
    this.priorExternal = {};
    this.priorTombstones = [];
    this.mergeBase = { items: [], updatedAt: null };
    this.wins = {};
    this.recreateBarriers = {};
    this.clearedBarrier = 0;
    this._mergeLoaded = false;
    this._snapInfo = null;
    this._lastSnapFile = '';
    this._syncEnsure = null;
    this._lastEventTs = 0;
    this.readbackError = '';
    this.readbackAt = 0;
    this.timer = null;
    this.watcher = null;
    this.debounce = null;
    this.lastRaw = '';
    this.running = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (_) {}
    this.load(true);
    this.timer = setInterval(() => this.loadIfChanged(), 2000);
    if (this.timer.unref) this.timer.unref();
    try {
      this.watcher = fs.watch(this.dir, { persistent: false }, (_e, fname) => {
        if (fname && !/todos-(inbox\.json|events\.jsonl)/.test(String(fname))) return;
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => this.loadIfChanged(), 200);
      });
      this.watcher.on('error', () => {});
    } catch (_) {}
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    if (this.watcher) { try { this.watcher.close(); } catch (_) {} }
    this.timer = null; this.debounce = null; this.watcher = null;
  }

  setDir(dir) {
    this.stop();
    this.dir = dir;
    this.inboxFile = path.join(dir, 'todos-inbox.json');
    this.eventsFile = path.join(dir, 'todos-events.jsonl');
    this.metaDir = this.ledgerFile ? path.dirname(this.ledgerFile) : dir;
    this.lastRaw = '';
    this.initialized = false;
    this.items = [];
    this.start();
  }

  /** v1.4：切换 Muse 同步目录（热重载，不清任务：以持久化基底 + 本地事件继续合并） */
  setSyncDir(dir) {
    const d = typeof dir === 'string' ? dir.trim() : '';
    if (d === this.syncDir) { this.lastRaw = ''; this.load(true); return; }
    this.syncDir = d;
    this.lastRaw = '';
    this._snapInfo = null;
    this.readbackError = '';
    this.load(true);
  }

  _syncInputsDir() {
    return this.syncDir ? resolveSyncLayout(this.syncDir).inputDir : '';
  }

  _readbackPath() {
    if (!this.syncDir) return '';
    return path.join(resolveSyncLayout(this.syncDir).outputDir, 'todos-events.jsonl');
  }

  /**
   * 取同步目录 inputs 中文件名时间戳最新的 todos-*.json。
   * v1.4.2：扁平结构优先（<同步目录>/inputs），兼容旧结构（01_任务发布/inputs）；未存在目录自动创建。
   */
  _todoSnapshotInfo() {
    if (!this.syncDir) return null;
    const ens = ensureSyncDirs(this.syncDir);
    this._syncEnsure = ens;
    if (!ens.ok) {
      return { available: false, error: ens.error, name: '', stamp: 0, text: '', layout: ens.layout || '' };
    }
    const lay = resolveSyncLayout(this.syncDir);
    const dir = lay.inputDir;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) {
      return { available: false, error: '同步目录不可用（' + layoutInputLabel(lay.layout) + ' 不可读）', name: '', stamp: 0, text: '', layout: lay.layout };
    }
    const cands = names
      .filter((n) => /^todos-.*\.json$/i.test(n))
      .map((n) => ({ name: n, stamp: parseStampFromName(n) }))
      .sort((a, b) => b.stamp - a.stamp || b.name.localeCompare(a.name));
    if (!cands.length) return { available: true, error: '同步目录暂无待办快照', name: '', stamp: 0, text: '', layout: lay.layout };
    const file = path.join(dir, cands[0].name);
    try {
      const text = fs.readFileSync(file, 'utf8');
      return { available: true, error: '', name: cands[0].name, stamp: cands[0].stamp || 0, text, layout: lay.layout };
    } catch (e) {
      return { available: true, error: '待办快照不可读', name: cands[0].name, stamp: cands[0].stamp || 0, text: '', layout: lay.layout };
    }
  }

  _readText(file) {
    try { return { ok: true, text: fs.readFileSync(file, 'utf8') }; }
    catch (e) { return { ok: false, missing: e && e.code === 'ENOENT', text: '', code: e && e.code ? e.code : 'ERR' }; }
  }

  _loadJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
  }
  _saveJson(file, obj) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      fs.renameSync(tmp, file);
    } catch (_) {}
  }
  _loadBaseline() {
    if (this.baselineMs > 0) return this.baselineMs;
    const j = this._loadJson(this.baselineFile, null);
    if (j && Number.isFinite(Number(j.firstSeenAt)) && Number(j.firstSeenAt) > 0) {
      this.baselineMs = Number(j.firstSeenAt);
    }
    return this.baselineMs || 0;
  }
  _saveBaseline(ms) {
    if (!(ms > 0)) return;
    this.baselineMs = ms;
    this._saveJson(this.baselineFile, { firstSeenAt: ms });
  }

  _loadMergeState() {
    if (this._mergeLoaded) return;
    this._mergeLoaded = true;
    const j = this._loadJson(this.mergeStateFile, null);
    if (!j || typeof j !== 'object') return;
    // 合并状态按待办目录隔离：账本目录相同但 dir 变化（含测试/切换目录）时不沿用旧屏障
    if (j.scope && j.scope !== this.dir) return;
    if (j.external && typeof j.external === 'object') this.priorExternal = j.external;
    if (Array.isArray(j.tombstones)) this.priorTombstones = j.tombstones;
    if (j.base && Array.isArray(j.base.items)) this.mergeBase = { items: j.base.items, updatedAt: j.base.updatedAt || null };
    if (j.wins && typeof j.wins === 'object') this.wins = j.wins;
    if (j.recreateBarriers && typeof j.recreateBarriers === 'object') this.recreateBarriers = j.recreateBarriers;
    if (Number.isFinite(Number(j.clearedBarrier))) this.clearedBarrier = Number(j.clearedBarrier) || 0;
    if (Number.isFinite(Number(j.lastSyncAt))) this.lastSyncAt = Number(j.lastSyncAt) || null;
  }

  _saveMergeState(merged) {
    this.priorExternal = merged.externalSnapshot || {};
    this.priorTombstones = Array.isArray(merged.tombstones) ? merged.tombstones.slice(-2000) : [];
    this.mergeBase = merged.base || { items: [], updatedAt: null };
    this.wins = merged.wins || {};
    this.recreateBarriers = merged.recreateBarriers || {};
    this.clearedBarrier = Number(merged.clearedBarrier) || 0;
    this._saveJson(this.mergeStateFile, {
      scope: this.dir,
      savedAt: new Date().toISOString(),
      external: this.priorExternal,
      tombstones: this.priorTombstones,
      base: this.mergeBase,
      wins: this.wins,
      recreateBarriers: this.recreateBarriers,
      clearedBarrier: this.clearedBarrier,
      lastSyncAt: this.lastSyncAt || null
    });
  }

  _persistConflicts(list) {
    if (!list || !list.length) return;
    try {
      fs.mkdirSync(path.dirname(this.conflictLogFile), { recursive: true });
      const nowIso = new Date().toISOString();
      const lines = list.map((c) => JSON.stringify(Object.assign({ logged_at: nowIso }, c))).join('\n') + '\n';
      fs.appendFileSync(this.conflictLogFile, lines, 'utf8');
      const st = fs.statSync(this.conflictLogFile);
      if (st.size > 1024 * 1024) {
        const all = fs.readFileSync(this.conflictLogFile, 'utf8').split(/\r?\n/).filter(Boolean);
        const kept = all.slice(-2000);
        const tmp = this.conflictLogFile + '.tmp';
        fs.writeFileSync(tmp, kept.join('\n') + '\n', 'utf8');
        fs.renameSync(tmp, this.conflictLogFile);
      }
    } catch (_) {}
  }

  readRaw() {
    const eventsR = this._readText(this.eventsFile);
    const ledgerR = this.ledgerFile ? this._readText(this.ledgerFile) : { ok: false, text: '' };
    const events = (ledgerR.ok ? ledgerR.text : '') + '\n' + (eventsR.ok ? eventsR.text : '');
    if (this.syncDir) {
      const info = this._todoSnapshotInfo();
      this._snapInfo = info;
      const inboxText = info && info.text ? info.text : '';
      return {
        syncMode: true,
        inboxOk: !!(info && info.text),
        inboxText,
        inboxMissing: !info || !info.text,
        snapError: info ? (info.error || '') : '',
        eventsText: events, eventsFileText: eventsR.ok ? eventsR.text : '', ledgerText: ledgerR.ok ? ledgerR.text : '',
        eventsOk: eventsR.ok, eventsMissing: !!eventsR.missing,
        raw: 'S\u0001' + this.syncDir + '\u0001' + (info ? info.name + '\u0001' + (info.error || '') + '\u0001' + info.text : 'none') + '\u0000' + (eventsR.ok ? eventsR.text : '') + '\u0001' + (ledgerR.ok ? ledgerR.text.length : 0)
      };
    }
    const inboxR = this._readText(this.inboxFile);
    this._snapInfo = null;
    return {
      syncMode: false,
      inboxOk: inboxR.ok, inboxText: inboxR.ok ? inboxR.text : '', inboxMissing: !!inboxR.missing,
      snapError: '',
      eventsText: events, eventsFileText: eventsR.ok ? eventsR.text : '', ledgerText: ledgerR.ok ? ledgerR.text : '',
      eventsOk: eventsR.ok, eventsMissing: !!eventsR.missing,
      raw: (inboxR.ok ? inboxR.text : '\u0001missing') + '\u0000' + (eventsR.ok ? eventsR.text : '') + '\u0001' + (ledgerR.ok ? ledgerR.text.length : 0)
    };
  }

  loadIfChanged() {
    try {
      const r = this.readRaw();
      if (r.raw !== this.lastRaw) this.load(false);
    } catch (_) {}
  }

  /** 把他机写入 events 文件、但尚未进入本地 ledger 的有效事件归档进 ledger，防 events 轮换丢事件（P1-9） */
  _archiveForeignEvents(eventsFileText) {
    if (!this.ledgerFile || !eventsFileText || !eventsFileText.trim()) return false;
    const ledgerIds = new Set();
    let ledgerText = '';
    try { ledgerText = fs.readFileSync(this.ledgerFile, 'utf8'); } catch (_) {}
    for (const line of ledgerText.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try { const ev = JSON.parse(s); if (ev && ev.event_id) ledgerIds.add(String(ev.event_id)); } catch (_) {}
    }
    let changed = false;
    const toAdd = [];
    for (const line of eventsFileText.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        const ev = JSON.parse(s);
        if (!ev || typeof ev !== 'object') continue;
        const eid = ev.event_id ? String(ev.event_id) : '';
        if (!eid || ledgerIds.has(eid)) continue;
        ledgerIds.add(eid);
        toAdd.push(s);
      } catch (_) {}
    }
    if (toAdd.length) {
      try {
        fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true });
        appendLineSafe(this.ledgerFile, toAdd.join('\n') + '\n');
        changed = true;
      } catch (_) {}
    }
    return changed;
  }

  load(force) {
    let r;
    try { r = this.readRaw(); } catch (_) { return; }
    if (!force && r.raw === this.lastRaw) return;

    const probe = parseInbox(r.inboxText, { allowEmpty: r.syncMode });
    // P1-7：基线 = 文件头 updated_at 优先；其次持久化首次基线（不随 mtime 翻转）
    const stored = this._loadBaseline();
    let baselineMs = probe.headerMs || stored || 0;
    if (!baselineMs) {
      baselineMs = Date.now();
      this._saveBaseline(baselineMs);
    }
    this._loadMergeState();
    const merged = mergeTodos(r.inboxText, r.eventsText, {
      baselineMs,
      priorExternal: this.priorExternal,
      priorTombstones: this.priorTombstones,
      base: this.mergeBase,
      wins: this.wins,
      recreateBarriers: this.recreateBarriers,
      clearedBarrier: this.clearedBarrier,
      syncMode: r.syncMode,
      now: Date.now()
    });

    if (merged.inboxOk) {
      this.lastSyncAt = Date.now();
      this.inboxUpdatedAt = merged.inboxUpdatedAt;
      this.inboxError = '';
      this.inboxMissing = false;
      this.syncError = '';
    } else {
      // P0-1：异常时保留上次同步时间与任务（基底 + 本地事件），并标异常
      const err = (r.snapError && r.snapError) || merged.inboxError || (r.inboxMissing
        ? (r.syncMode ? '同步目录暂无待办快照' : 'todos-inbox.json 缺失（同步中间态）')
        : 'todos-inbox.json 无法读取');
      this.inboxError = err;
      this.inboxMissing = r.inboxMissing && !r.snapError;
      this.syncError = SYNC_ERR_TEXT;
    }
    this.initialized = true;
    this.items = merged.items;
    this.conflicts = merged.conflicts;
    this.tombstones = merged.tombstones || [];
    this.eventStats = merged.stats;
    this._saveMergeState(merged);
    this._persistConflicts(merged.conflicts);
    let archived = false;
    try { archived = this._archiveForeignEvents(r.eventsFileText); } catch (_) {}
    if (archived) { try { this.lastRaw = this.readRaw().raw; } catch (_) { this.lastRaw = r.raw; } }
    else this.lastRaw = r.raw;
    this.onChange(this.state());
  }

  _compressLedger() {
    if (!this.ledgerFile) return;
    try {
      const st = fs.statSync(this.ledgerFile);
      if (st.size <= 1.5 * 1024 * 1024) return;
      const lines = fs.readFileSync(this.ledgerFile, 'utf8').split(/\r?\n/).filter((s) => s.trim());
      if (lines.length <= MAX_LEDGER_LINES) return;
      // P1-7：保留全部 delete 墓碑 + 存活条目的全部事件（含 add）+ 墓碑 id 的事件 + 最近尾部事件
      const survive = new Set((this.items || []).map((x) => x.id));
      const tombIds = new Set((this.tombstones || []).map((x) => x.id));
      const keepIdx = new Set();
      lines.forEach((l, i) => {
        try {
          const o = JSON.parse(l);
          if (!o || typeof o !== 'object') return;
          if (o.type === 'delete' || survive.has(o.id) || tombIds.has(o.id)) keepIdx.add(i);
        } catch (_) {}
      });
      const tailBudget = Math.max(200, MAX_LEDGER_LINES - keepIdx.size);
      for (let i = lines.length - 1, added = 0; i >= 0 && added < tailBudget; i--) {
        if (!keepIdx.has(i)) { keepIdx.add(i); added += 1; }
      }
      const kept = [...keepIdx].sort((a, b) => a - b).map((i) => lines[i]);
      const tmp = this.ledgerFile + '.tmp';
      fs.writeFileSync(tmp, kept.join('\n') + '\n', 'utf8');
      fs.renameSync(tmp, this.ledgerFile);
    } catch (_) {}
  }

  _appendLedger(line) {
    if (!this.ledgerFile) return;
    try {
      fs.mkdirSync(path.dirname(this.ledgerFile), { recursive: true });
      appendLineSafe(this.ledgerFile, line);
      this._compressLedger();
    } catch (e) {
      throw new Error('待办账本写入失败：' + ((e && e.message) || e));
    }
  }

  /**
   * v1.4 事件回读（v1.4.2 扁平优先）：追加到 <同步目录>/outputs/todos-events.jsonl；
   * >1MB 轮换，事件不丢；目录不可写时记录错误并保留本地事件账本（不抛错、不清数据）。
   */
  _appendReadback(line) {
    if (!this.syncDir) return;
    const ens = ensureSyncDirs(this.syncDir);
    if (!ens.ok) {
      this.readbackError = '事件回读写入失败：' + ens.error;
      return;
    }
    const outDir = ens.outputDir;
    const file = path.join(outDir, 'todos-events.jsonl');
    try {
      let st = null;
      try { st = fs.statSync(file); } catch (_) {}
      const limit = this.readbackLimitBytes;
      const len = Buffer.byteLength(line, 'utf8');
      if (st && st.isFile() && st.size > 0 && st.size + len > limit) {
        const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        let rot = path.join(outDir, `todos-events-${ts}.jsonl`);
        let n = 1;
        while (fs.existsSync(rot)) rot = path.join(outDir, `todos-events-${ts}-${n++}.jsonl`);
        fs.renameSync(file, rot);
      }
      appendLineSafe(file, line);
      this.readbackError = '';
      this.readbackAt = Date.now();
    } catch (e) {
      this.readbackError = '事件回读写入失败：' + ((e && (e.code || e.message)) || 'ERR');
    }
  }

  appendEvent(type, id, payload) {
    try { fs.mkdirSync(this.dir, { recursive: true }); }
    catch (e) { throw new Error('待办目录不可写：' + ((e && e.message) || e)); }
    // v1.4.2：同进程事件时间戳严格递增（毫秒），保证重建屏障能区分重现前/后的本地事件
    const evMs = Math.max(Date.now(), (this._lastEventTs || 0) + 1);
    this._lastEventTs = evMs;
    const ev = { event_id: crypto.randomUUID(), ts: new Date(evMs).toISOString(), type, id, payload: payload || {} };
    const line = JSON.stringify(ev) + '\n';
    try { appendLineSafe(this.eventsFile, line); }
    catch (e) { throw new Error('待办事件写入失败：' + ((e && e.message) || e)); }
    this._appendLedger(line);
    this._appendReadback(line);
    return ev;
  }

  syncInfo() {
    const info = this._snapInfo || {};
    const lay = this.syncDir ? resolveSyncLayout(this.syncDir) : { layout: 'none', inputDir: '', outputDir: '' };
    const ensureErr = this._syncEnsure && this._syncEnsure.ok === false ? this._syncEnsure.error : '';
    return {
      enabled: !!this.syncDir,
      mode: this.syncDir ? 'muse-sync' : 'file',
      dir: this.syncDir || '',
      layout: this.syncDir ? (info.layout || (this._syncEnsure && this._syncEnsure.layout) || lay.layout) : 'none',
      inputDir: lay.inputDir || '',
      outputDir: lay.outputDir || '',
      snapshotFile: info.name || '',
      snapshotAt: info.stamp || null,
      snapshotUpdatedAt: this.inboxUpdatedAt || null,
      available: info.available !== false && !ensureErr,
      error: ensureErr || (info.error || '') || this.inboxError || this.readbackError || '',
      readbackFile: this._readbackPath(),
      readbackError: this.readbackError || ''
    };
  }

  state() {
    return {
      items: this.items,
      lastSyncAt: this.lastSyncAt,
      inboxUpdatedAt: this.inboxUpdatedAt,
      inboxError: this.inboxError,
      inboxMissing: this.inboxMissing,
      syncError: this.syncError,
      syncOk: !this.syncError && !this.readbackError && !(this._syncEnsure && this._syncEnsure.ok === false),
      sync: this.syncInfo(),
      conflicts: this.conflicts.slice(-10),
      tombstones: this.tombstones.slice(),
      eventStats: this.eventStats,
      dir: this.dir
    };
  }

  find(id) { return this.items.find((t) => t.id === id) || null; }

  add(input) {
    const title = cleanTitle(input && input.title);
    if (!title) throw new Error('待办标题不能为空');
    const now = new Date();
    const id = 'todo-' + now.getTime().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const item = {
      id, title,
      status: 'open',
      priority: cleanPriority(input && input.priority),
      tags: cleanTags(input && input.tags),
      due_at: toIso(input && input.due_at),
      remind_at: toIso(input && input.remind_at),
      original_due_at: null,
      original_remind_at: null,
      source: 'widget',
      created_at: now.toISOString(),
      completed_at: null,
      focus_rounds: 0,
      focus_seconds: 0,
      updated_at: now.toISOString()
    };
    if (input && input.recreate === true) item.recreate = true;
    this.appendEvent('add', id, item);
    this.load(true);
    const found = this.find(id);
    if (!found) throw new Error('待办未能加入列表（同步异常，已保留原数据）');
    return found;
  }

  complete(id) {
    if (!this.find(id)) throw new Error('待办不存在');
    this.appendEvent('complete', id, { completed_at: new Date().toISOString() });
    this.load(true);
  }

  reopen(id) {
    if (!this.find(id)) throw new Error('待办不存在');
    this.appendEvent('reopen', id, {});
    this.load(true);
  }

  update(id, patch) {
    const cur = this.find(id);
    if (!cur) throw new Error('待办不存在');
    const p = {};
    if (patch && 'title' in patch) { const t = cleanTitle(patch.title); if (!t) throw new Error('标题不能为空'); p.title = t; }
    if (patch && 'priority' in patch) p.priority = cleanPriority(patch.priority);
    if (patch && 'tags' in patch) p.tags = cleanTags(patch.tags);
    if (patch && 'due_at' in patch) p.due_at = toIso(patch.due_at);
    if (patch && 'remind_at' in patch) p.remind_at = toIso(patch.remind_at);
    if (!Object.keys(p).length) return cur;
    this.appendEvent('update', id, p);
    this.load(true);
    return this.find(id);
  }

  /** 延后：due/remind 顺延；保留原始截止/提醒时间 original_due_at / original_remind_at */
  defer(id, kind) {
    const cur = this.find(id);
    if (!cur) throw new Error('待办不存在');
    const now = new Date();
    let target;
    if (kind === '10m') target = new Date(now.getTime() + 10 * 60000);
    else if (kind === '1h') target = new Date(now.getTime() + 60 * 60000);
    else if (kind === 'tomorrow') target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0, 0, 0);
    else throw new Error('未知的延后选项');
    const iso = target.toISOString();
    const payload = {
      due_at: iso, remind_at: iso, kind,
      original_due_at: cur.original_due_at || cur.due_at,
      original_remind_at: cur.original_remind_at || cur.remind_at
    };
    this.appendEvent('defer', id, payload);
    this.load(true);
    return this.find(id);
  }

  remove(id) {
    if (!this.find(id)) throw new Error('待办不存在');
    this.appendEvent('delete', id, {});
    this.load(true);
  }

  /** 完成一轮专注：累计轮数与秒数（由 merge 折算分钟） */
  addFocusRound(id, minutes) {
    const cur = this.find(id);
    if (!cur) return false;
    const sec = Math.max(1, Math.round((Number(minutes) || 0) * 60));
    this.appendEvent('focus', id, { add: 1, add_seconds: sec, prev_rounds: cur.focus_rounds, prev_seconds: cur.focus_seconds });
    this.load(true);
    return true;
  }

  /** 到期提醒候选：返回 [{id,key,item}]，不修改状态 */
  dueReminders(now, notified) {
    const out = [];
    for (const it of this.items) {
      if (it.status !== 'open') continue;
      const t = toMs(it.remind_at) || toMs(it.due_at);
      if (!t || t > now) continue;
      const key = `${it.id}|${it.remind_at || it.due_at}`;
      if (notified && notified[key]) continue;
      out.push({ id: it.id, key, item: it });
    }
    return out;
  }
}

module.exports = {
  TodoStore, mergeTodos, parseInbox, parseEvents, cleanTitle, cleanTags, toMs, focusMinutesOf,
  appendLineSafe, parseStampFromName, FUTURE_TOLERANCE_MS, SYNC_ERR_TEXT
};
