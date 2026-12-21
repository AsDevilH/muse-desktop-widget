'use strict';
/**
 * 额度快照读取器（v1.4）
 *
 * 两种来源：
 *   1) 文件模式（既有 quotaPath / MUSE_QUOTA_FILE）：读单个 quota.json
 *   2) Muse 同步模式（cfg.museSyncDir 非空）：扫描 <同步目录>/inputs/quota-*.json（v1.4.2 扁平结构优先；
 *      兼容旧 <同步目录>/01_任务发布/inputs），取文件名时间戳最新一份（版本化快照，不覆盖旧文件）
 *
 * 快照字段：used_percent、reset_at、updated_at、plan、seq（单调递增）。
 * 防回滚（P1-9）：只接受 seq/updated_at 更新（或相等）的快照；旧快照被忽略，不覆盖 last-good。
 *   超过 staleHours 但版本较新的值仍正常更新并显示（标 stale「待更新」），不因过期丢弃新值。
 *
 * 输出：{
 *   status: 'ok' | 'stale' | 'waiting' | 'hidden', stale, hasData,
 *   usedPercent, resetAt, updatedAt, plan, seq, incomplete, missing, detail, checkedAt,
 *   source: 'file' | 'muse-sync', snapshotFile
 * }
 *
 * v1.2 校验规则保留：
 *   - used_percent 必须是有限数字（0-100），布尔/字符串/NaN/越界一律非法
 *   - updated_at 必填、可解析，且不能明显在未来（允许 5 分钟时钟偏差）
 *   - 缺失 reset_at 标记 incomplete（仍为有效快照，但界面标注「快照不完整」）；reset_at 存在但非法 → 非法
 *   - 无效/过期/损坏/缺失：有 last-good 保留上次成功值；从未成功才 waiting，不伪造
 */
const fs = require('fs');
const path = require('path');
const { stripBom, atomicWriteJson } = require('./config');
const { resolveSyncLayout, ensureSyncDirs, layoutInputLabel } = require('./syncpaths');

const FUTURE_SKEW_MS = 5 * 60 * 1000;

function parseTime(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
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

/** 纯函数：解析单份额度快照文本（quota.json 或 quota-*.json） */
function parseQuotaText(text, now, staleHours) {
  let raw;
  try {
    raw = JSON.parse(stripBom(text));
  } catch (_) {
    return { ok: false, reason: 'JSON 解析失败' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: '结构非法' };

  const usedRaw = raw.used_percent;
  if (typeof usedRaw !== 'number' || !Number.isFinite(usedRaw) || usedRaw < 0 || usedRaw > 100) {
    return { ok: false, reason: 'used_percent 非法（须为 0-100 有限数字）' };
  }
  const usedPercent = Math.round(usedRaw * 10) / 10;

  if (raw.updated_at == null || raw.updated_at === '') return { ok: false, reason: '缺少 updated_at' };
  const updatedAt = parseTime(raw.updated_at);
  if (updatedAt == null) return { ok: false, reason: 'updated_at 非法' };
  if (updatedAt > now + FUTURE_SKEW_MS) return { ok: false, reason: 'updated_at 在未来（时间异常）' };

  // v1.4：seq 可选，但存在时必须是有限非负数字（单调递增版本号）
  let seq = null;
  if (raw.seq !== undefined && raw.seq !== null && raw.seq !== '') {
    const sv = typeof raw.seq === 'number' ? raw.seq : (typeof raw.seq === 'string' && /^\d+$/.test(raw.seq.trim()) ? Number(raw.seq.trim()) : NaN);
    if (!Number.isFinite(sv) || sv < 0) return { ok: false, reason: 'seq 非法（须为非负有限数字）' };
    seq = sv;
  }

  let resetAt = null;
  const missing = [];
  if (raw.reset_at == null || raw.reset_at === '') {
    missing.push('reset_at');
  } else {
    resetAt = parseTime(raw.reset_at);
    if (resetAt == null) return { ok: false, reason: 'reset_at 非法' };
  }
  const incomplete = missing.length > 0;
  const plan = typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan.trim().slice(0, 24) : '';

  if (updatedAt != null) {
    const ageMs = now - updatedAt;
    if (ageMs > staleHours * 3600 * 1000) {
      return { ok: true, stale: true, usedPercent, resetAt, updatedAt, plan, seq, incomplete, missing };
    }
  }
  return { ok: true, stale: false, usedPercent, resetAt, updatedAt, plan, seq, incomplete, missing };
}

/**
 * 纯函数：判断候选快照是否不比 last-good 旧（防回滚）。
 * 两者都有 seq 时以 seq 为主、seq 相同看 updatedAt；否则看 updatedAt。
 * 候选或 last-good 缺失版本信息时保守接受（由调用方处理）。
 */
function quotaVersionCmp(cand, lg) {
  if (!lg) return 1;
  const cs = Number.isFinite(cand && cand.seq) ? cand.seq : null;
  const ls = Number.isFinite(lg && lg.seq) ? lg.seq : null;
  if (cs != null && ls != null) {
    if (cs !== ls) return cs > ls ? 1 : -1;
  }
  const cu = Number.isFinite(cand && cand.updatedAt) ? cand.updatedAt : 0;
  const lu = Number.isFinite(lg && lg.updatedAt) ? lg.updatedAt : 0;
  if (cu !== lu) return cu > lu ? 1 : -1;
  return 0;
}

/**
 * 扫描同步目录下版本化额度快照，取文件名时间戳最新一份。
 * v1.4.2：扁平结构优先（<同步目录>/inputs），兼容旧结构（01_任务发布/inputs）。
 */
function scanQuotaSnapshot(syncDir) {
  const lay = resolveSyncLayout(syncDir);
  const dir = lay.inputDir;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return { ok: false, missing: !!(e && e.code === 'ENOENT'), error: '同步目录不可用（' + layoutInputLabel(lay.layout) + ' 不可读）', dir, file: '', name: '', stamp: 0, text: '', layout: lay.layout };
  }
  const list = names
    .filter((n) => /^quota-.*\.json$/i.test(n))
    .map((n) => ({ name: n, stamp: parseStampFromName(n) }))
    .sort((a, b) => b.stamp - a.stamp || b.name.localeCompare(a.name));
  if (!list.length) {
    return { ok: false, empty: true, error: '同步目录暂无额度快照', dir, file: '', name: '', stamp: 0, text: '', layout: lay.layout };
  }
  const pick = list[0];
  const file = path.join(dir, pick.name);
  try {
    return { ok: true, dir, file, name: pick.name, stamp: pick.stamp || 0, text: fs.readFileSync(file, 'utf8'), candidates: list.map((x) => x.name), layout: lay.layout };
  } catch (e) {
    return { ok: false, error: '额度快照不可读: ' + ((e && e.code) || 'ERR'), dir, file, name: pick.name, stamp: pick.stamp || 0, text: '', layout: lay.layout };
  }
}

function emptySnapshot(status, detail, source) {
  return {
    status, stale: false, hasData: false,
    usedPercent: null, resetAt: null, updatedAt: null, plan: '', seq: null,
    incomplete: false, missing: [], detail: detail || '', checkedAt: Date.now(),
    source: source || 'file', snapshotFile: ''
  };
}

class QuotaWatcher {
  constructor({ file, lastGoodFile, refreshSeconds, staleHours, onChange, syncDir }) {
    this.file = file;
    this.lastGoodFile = lastGoodFile || null;
    this.refreshMs = Math.max(2, Number(refreshSeconds) || 60) * 1000;
    this.staleHours = Number(staleHours) || 24;
    this.onChange = onChange;
    this.syncDir = typeof syncDir === 'string' ? syncDir.trim() : '';
    this.lastGood = this.loadLastGood();
    this._syncMeta = { name: '', stamp: null, available: true, error: '', layout: '', ensureError: '' };
    this.snapshot = this.buildStaleOrWaiting(this.lastGood ? 'stale' : 'waiting', '');
    this.timer = null;
    this.dirWatcher = null;
    this.watchTarget = '';
    this.debounce = null;
    this.running = false;
  }

  loadLastGood() {
    if (!this.lastGoodFile) return null;
    try {
      const raw = JSON.parse(stripBom(fs.readFileSync(this.lastGoodFile, 'utf8')));
      if (!raw || typeof raw !== 'object') return null;
      // P2：last-good 也要过与实时快照同口径的范围校验（0-100 有限数字；updatedAt 不得明显在未来），
      // 防止被手改/损坏的 last-good 绕过严格校验后以「待更新」名义显示越界数值
      if (typeof raw.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent) || raw.usedPercent < 0 || raw.usedPercent > 100) return null;
      if (raw.updatedAt != null && (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt > Date.now() + FUTURE_SKEW_MS)) return null;
      if (raw.resetAt != null && (typeof raw.resetAt !== 'number' || !Number.isFinite(raw.resetAt))) return null;
      if (raw.seq != null && (typeof raw.seq !== 'number' || !Number.isFinite(raw.seq) || raw.seq < 0)) return null;
      return {
        usedPercent: Math.round(raw.usedPercent * 10) / 10,
        resetAt: Number.isFinite(raw.resetAt) ? raw.resetAt : null,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
        plan: typeof raw.plan === 'string' ? raw.plan : '',
        seq: Number.isFinite(raw.seq) ? raw.seq : null,
        incomplete: !!raw.incomplete,
        missing: Array.isArray(raw.missing) && raw.missing.length ? raw.missing.filter((x) => x === 'reset_at') : (raw.resetAt == null ? ['reset_at'] : []),
        savedAt: Number.isFinite(raw.savedAt) ? raw.savedAt : null
      };
    } catch (_) { return null; }
  }

  saveLastGood(g) {
    if (!this.lastGoodFile || !g) return;
    try {
      atomicWriteJson(this.lastGoodFile, {
        usedPercent: g.usedPercent, resetAt: g.resetAt, updatedAt: g.updatedAt,
        plan: g.plan, seq: g.seq == null ? null : g.seq,
        incomplete: !!g.incomplete, missing: g.missing || [], savedAt: Date.now()
      });
    } catch (_) { /* ignore */ }
  }

  _source() { return this.syncDir ? 'muse-sync' : 'file'; }

  buildStaleOrWaiting(status, detail) {
    if (this.lastGood) {
      return {
        status: 'stale', stale: true, hasData: true,
        usedPercent: this.lastGood.usedPercent,
        resetAt: this.lastGood.resetAt,
        updatedAt: this.lastGood.updatedAt,
        plan: this.lastGood.plan,
        seq: this.lastGood.seq == null ? null : this.lastGood.seq,
        incomplete: !!this.lastGood.incomplete,
        missing: this.lastGood.missing || [],
        detail: detail || '',
        checkedAt: Date.now(),
        source: this._source(),
        snapshotFile: this._syncMeta.name || ''
      };
    }
    const snap = emptySnapshot('waiting', detail, this._source());
    snap.snapshotFile = this._syncMeta.name || '';
    return snap;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.refresh(true);
    this.timer = setInterval(() => this.refresh(false), this.refreshMs);
    if (this.timer.unref) this.timer.unref();
    this._rearmWatch();
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = null;
    this.debounce = null;
    if (this.dirWatcher) { try { this.dirWatcher.close(); } catch (_) {} this.dirWatcher = null; }
    this.watchTarget = '';
  }

  reconfigure({ file, refreshSeconds, staleHours, syncDir }) {
    const fileChanged = file !== this.file;
    const syncChanged = (typeof syncDir === 'string' ? syncDir.trim() : this.syncDir) !== this.syncDir;
    this.file = file;
    if (typeof syncDir === 'string') this.syncDir = syncDir.trim();
    this.refreshMs = Math.max(2, Number(refreshSeconds) || 60) * 1000;
    this.staleHours = Number(staleHours) || 24;
    if (!this.running) return this.snapshot;
    clearInterval(this.timer);
    this.timer = setInterval(() => this.refresh(false), this.refreshMs);
    if (this.timer.unref) this.timer.unref();
    if (fileChanged || syncChanged) {
      if (this.dirWatcher) { try { this.dirWatcher.close(); } catch (_) {} this.dirWatcher = null; }
      this.watchTarget = '';
      this._rearmWatch();
      return this.refresh(true);
    }
    return this.snapshot;
  }

  /** v1.4：切换 Muse 同步目录并立即刷新（热生效） */
  setSyncDir(dir) {
    const d = typeof dir === 'string' ? dir.trim() : '';
    if (d === this.syncDir) return this.refresh(true);
    this.syncDir = d;
    this._syncMeta = { name: '', stamp: null, available: true, error: '', layout: '', ensureError: '' };
    this._rearmWatch();
    return this.refresh(true);
  }

  _syncInputsDir() {
    return this.syncDir ? resolveSyncLayout(this.syncDir).inputDir : '';
  }

  _desiredWatchDir() {
    if (this.syncDir) {
      const lay = resolveSyncLayout(this.syncDir);
      const cands = [lay.inputDir, lay.base, path.dirname(lay.base || '.')];
      for (const c of cands) {
        try { if (c && fs.statSync(c).isDirectory()) return c; } catch (_) {}
      }
      return '';
    }
    try { const d = path.dirname(this.file); if (fs.statSync(d).isDirectory()) return d; } catch (_) {}
    return '';
  }

  _rearmWatch() {
    if (!this.running) return;
    const target = this._desiredWatchDir();
    if (target && target === this.watchTarget && this.dirWatcher) return;
    if (this.dirWatcher) { try { this.dirWatcher.close(); } catch (_) {} this.dirWatcher = null; }
    this.watchTarget = '';
    if (!target) return;
    try {
      const base = this.syncDir ? '' : path.basename(this.file);
      this.dirWatcher = fs.watch(target, { persistent: false }, (_evt, fname) => {
        if (base && fname && String(fname) !== base && String(fname) !== base + '.tmp') return;
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => {
          this.refresh(false);
          this._rearmWatch();
        }, 180);
      });
      this.dirWatcher.on('error', () => { /* 监听失败不影响定时重读 */ });
      this.watchTarget = target;
    } catch (_) { /* ignore */ }
  }

  /** 手动/定时/监听统一入口；force=true 时即使快照未变也通知渲染端 */
  refresh(force) {
    const now = Date.now();
    let next = null;
    const src = this._source();

    if (this.syncDir) {
      // v1.4.2：自动建 inputs/outputs（扁平优先/兼容旧结构）；不可写时保留 last-good 并标异常
      const ens = ensureSyncDirs(this.syncDir);
      if (!ens.ok) {
        this._syncMeta = { name: '', stamp: null, available: false, error: ens.error, layout: ens.layout || '', ensureError: ens.error };
        next = this.buildStaleOrWaiting('stale', ens.error);
        this._rearmWatch();
      } else {
        const info = scanQuotaSnapshot(this.syncDir);
        this._syncMeta = {
          name: info.name || '',
          stamp: info.stamp || null,
          available: info.ok === true || !!info.empty,
          error: info.ok ? '' : (info.error || '同步目录异常'),
          layout: info.layout || ens.layout || '',
          ensureError: ''
        };
        if (!info.ok) {
          next = this.buildStaleOrWaiting('stale', info.error || '同步目录异常');
        } else {
          next = this._applyCandidate(info.text, info.name, now, info.error);
        }
        this._rearmWatch();
      }
    } else {
      let text = null;
      let readErr = '';
      try {
        text = fs.readFileSync(this.file, 'utf8');
      } catch (e) {
        readErr = e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'quota.json 不存在' : '读取失败: ' + (e && e.code ? e.code : 'unknown');
      }
      if (readErr) next = this.buildStaleOrWaiting('stale', readErr);
      else next = this._applyCandidate(text, '', now, '');
    }

    const changed = JSON.stringify(next) !== JSON.stringify(this.snapshot);
    this.snapshot = next;
    if ((changed || force) && typeof this.onChange === 'function') this.onChange(this.snapshot);
    return this.snapshot;
  }

  /** 解析候选文本、防回滚比较 last-good，返回规范化快照 */
  _applyCandidate(text, snapName, now, readErr) {
    const src = this._source();
    const r = parseQuotaText(text, now, this.staleHours);
    if (!r.ok) {
      if (this.syncDir) this._syncMeta.error = '额度快照损坏：' + r.reason;
      return this.buildStaleOrWaiting('stale', '解析失败: ' + r.reason);
    }
    const cand = {
      usedPercent: r.usedPercent, resetAt: r.resetAt, updatedAt: r.updatedAt,
      plan: r.plan, seq: r.seq, incomplete: r.incomplete, missing: r.missing, savedAt: now
    };
    // P1-9 防回滚：只接受不比 last-good 旧的快照
    if (this.lastGood && quotaVersionCmp(cand, this.lastGood) < 0) {
      if (this.syncDir) this._syncMeta.error = '忽略旧快照（seq/updated_at 较旧，保留 last-good）';
      return this.buildStaleOrWaiting('stale', '忽略旧快照（seq/updated_at 较旧）');
    }
    this.lastGood = cand;
    this.saveLastGood(cand);
    if (r.stale) {
      // 超 staleHours 但版本较新的值：正常更新并显示为已过期（不丢新值）
      return {
        status: 'stale', stale: true, hasData: true,
        usedPercent: r.usedPercent, resetAt: r.resetAt, updatedAt: r.updatedAt,
        plan: r.plan, seq: r.seq, incomplete: r.incomplete, missing: r.missing,
        detail: r.incomplete ? '快照已过期且不完整：缺少 reset_at' : '快照已过期（updated_at 超过 ' + this.staleHours + ' 小时）',
        checkedAt: now, source: src, snapshotFile: snapName || ''
      };
    }
    return {
      status: 'ok', stale: false, hasData: true,
      usedPercent: r.usedPercent, resetAt: r.resetAt, updatedAt: r.updatedAt,
      plan: r.plan, seq: r.seq, incomplete: r.incomplete, missing: r.missing,
      detail: r.incomplete ? '快照不完整：缺少 reset_at' : '',
      checkedAt: now, source: src, snapshotFile: snapName || ''
    };
  }

  /** 同步状态（v1.4 设置页/主卡展示；demo 下由渲染端脱敏） */
  syncInfo() {
    const snap = this.snapshot || {};
    return {
      enabled: !!this.syncDir,
      mode: this.syncDir ? 'muse-sync' : 'file',
      dir: this.syncDir || '',
      layout: this.syncDir ? (this._syncMeta.layout || resolveSyncLayout(this.syncDir).layout) : 'none',
      snapshotFile: this._syncMeta.name || '',
      snapshotAt: this._syncMeta.stamp || null,
      available: this._syncMeta.available !== false,
      error: this._syncMeta.error || '',
      updatedAt: snap.hasData ? (snap.updatedAt || null) : (this.lastGood ? this.lastGood.updatedAt || null : null),
      seq: snap.seq == null ? null : snap.seq,
      status: snap.status || 'waiting',
      stale: !!snap.stale,
      detail: snap.detail || ''
    };
  }
}

function resolveQuotaFile(userDir, cfg) {
  const env = process.env.MUSE_QUOTA_FILE;
  const p = (env && env.trim()) || (typeof cfg.quotaPath === 'string' && cfg.quotaPath.trim()) || 'quota.json';
  return path.isAbsolute(p) ? p : path.resolve(userDir, p);
}

module.exports = { parseQuotaText, QuotaWatcher, resolveQuotaFile, scanQuotaSnapshot, quotaVersionCmp };
