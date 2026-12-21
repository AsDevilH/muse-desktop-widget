'use strict';
/**
 * 形象库适配器（v1.2）
 *
 * 用户形象库（如本地或同步盘中的「形象素材库」目录）为只读目录：
 *   <root>/<YYYY-MM-DD-名称>/current.webp
 *   <root>/<YYYY-MM-DD-名称>/candidates/*.webp
 *   <root>/<YYYY-MM-DD-名称>/animated/{idle,working,waking,milestone,making_something}.mp4
 *
 * 约束：
 *   - 绝不向形象库写任何文件（索引/虚拟 manifest/缩略图全部写用户数据目录的 packs-cache）
 *   - 只读白名单图片/视频，不读/不执行 index.md、脚本、HTML
 *   - 限制单文件大小、图片尺寸、视频时长；realpath 必须在库根内
 *   - 增量哈希缓存（路径+大小+mtime 未变则复用）；内容变化形成新版本
 *   - 稳定 ID 由相对路径+内容指纹生成；文件夹改名后凭指纹在主进程中对齐当前选择
 *   - 同步中的半成品：首次发现或大小/mtime 仍变化 → 标记 syncing，稳定后才纳入
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const IMG_EXT = ['webp', 'png', 'jpg', 'jpeg'];
const VID_EXT = ['mp4', 'webm'];
const VIDEO_ROLES = ['idle', 'working', 'waking', 'milestone'];
const POSTER_PATTERNS = [['current'], ['poster', '原图', 'selected', 'cover']];
const LIMITS = {
  imageBytes: 12 * 1024 * 1024,
  videoBytes: 80 * 1024 * 1024,
  imageMinSide: 16,
  imageMaxSide: 8192,
  videoMaxSeconds: 180,
  thumbWidth: 220
};
const STABLE_MS = 1100;
const RESCAN_MS = 5000;

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}
function sha256Text(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function safeId(s) { return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'x'; }
function extOf(name) { const m = /\.([A-Za-z0-9]+)$/.exec(name); return m ? m[1].toLowerCase() : ''; }
function stemOf(name) { return name.replace(/\.[A-Za-z0-9]+$/, ''); }
function displayNameOf(folder) { return String(folder).replace(/^\d{4}-\d{2}-\d{2}-/, '').trim() || folder; }

function isWhitelistedName(name) {
  const e = extOf(name);
  return IMG_EXT.includes(e) || VID_EXT.includes(e);
}

/** 解析图片尺寸（PNG/JPEG/WEBP），失败返回 null */
function parseImageDims(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    if (buf.length < 24) return null;
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) { o += 1; continue; }
      const marker = buf[o + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) break;
      if (o + 4 > buf.length) break;
      const segLen = buf.readUInt16BE(o + 2);
      if (segLen < 2) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && o + 9 <= buf.length) {
        return { format: 'jpeg', height: buf.readUInt16BE(o + 5), width: buf.readUInt16BE(o + 7) };
      }
      o += 2 + segLen;
    }
    return null;
  }
  // WEBP
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const fourcc = buf.toString('ascii', 12, 16);
    if (fourcc === 'VP8X') {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: 'webp', width: w, height: h };
    }
    if (fourcc === 'VP8 ') {
      if (!(buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a)) return null;
      return { format: 'webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (fourcc === 'VP8L') {
      if (buf[20] !== 0x2f) return null;
      const b1 = buf[21], b2 = buf[22], b3 = buf[23], b4 = buf[24];
      const w = 1 + (b1 | ((b2 & 0x3f) << 8));
      const h = 1 + (((b2 >> 6) & 0x3) | (b3 << 2) | ((b4 & 0xf) << 10));
      return { format: 'webp', width: w, height: h };
    }
  }
  return null;
}

function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

/** 读取 MP4 时长（秒）；失败返回 null */
function parseMp4Duration(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const readU64 = (buf, o) => buf.readUInt32BE(o) * 4294967296 + buf.readUInt32BE(o + 4);
    const scanBoxes = (start, end, target, nested) => {
      let pos = start;
      const hdr = Buffer.alloc(16);
      let guard = 0;
      while (pos + 8 <= end && guard++ < 4096) {
        const n = fs.readSync(fd, hdr, 0, 16, pos);
        if (n < 8) break;
        let bsize = hdr.readUInt32BE(0);
        const type = hdr.toString('ascii', 4, 8);
        let hlen = 8;
        if (bsize === 1 && n >= 16) { bsize = readU64(hdr, 8); hlen = 16; }
        else if (bsize === 0) bsize = end - pos;
        if (bsize < hlen) break;
        const boxEnd = Math.min(end, pos + bsize);
        if (type === target) return { start: pos + hlen, end: boxEnd };
        if (nested && type === nested) {
          const r = scanBoxes(pos + hlen, boxEnd, target, null);
          if (r) return r;
        }
        pos += bsize;
      }
      return null;
    };
    const hit = scanBoxes(0, size, 'mvhd', 'moov');
    if (!hit) return null;
    const body = Buffer.alloc(Math.min(64, hit.end - hit.start));
    fs.readSync(fd, body, 0, body.length, hit.start);
    if (body.length < 20) return null;
    const version = body[0];
    let timescale, duration;
    if (version === 1) {
      if (body.length < 36) return null;
      timescale = body.readUInt32BE(20);
      const hi = body.readUInt32BE(24), lo = body.readUInt32BE(28);
      duration = hi * 4294967296 + lo;
    } else {
      timescale = body.readUInt32BE(12);
      duration = body.readUInt32BE(16);
    }
    if (!timescale || !(duration > 0)) return null;
    return duration / timescale;
  } catch (_) { return null; }
  finally { if (fd != null) { try { fs.closeSync(fd); } catch (_) {} } }
}

/** 校验图片文件；返回 {ok, reason, dims} */
function validateImage(file, st) {
  const ext = extOf(file);
  if (!IMG_EXT.includes(ext)) return { ok: false, reason: `不支持的图片格式 .${ext || '?'}` };
  if (st.size > LIMITS.imageBytes) return { ok: false, reason: `图片过大（${(st.size / 1048576).toFixed(1)}MB 超过 ${LIMITS.imageBytes / 1048576}MB）` };
  if (st.size < 24) return { ok: false, reason: '图片文件过小/损坏' };
  let head;
  try { head = readHead(file, 65536); } catch (_) { return { ok: false, reason: '图片不可读' }; }
  const dims = parseImageDims(head);
  if (!dims || !dims.width || !dims.height) return { ok: false, reason: '图片损坏或格式不支持（文件头无法解析）' };
  if (dims.width < LIMITS.imageMinSide || dims.height < LIMITS.imageMinSide) return { ok: false, reason: `图片尺寸过小 ${dims.width}x${dims.height}` };
  if (dims.width > LIMITS.imageMaxSide || dims.height > LIMITS.imageMaxSide) return { ok: false, reason: `图片尺寸过大 ${dims.width}x${dims.height}（上限 ${LIMITS.imageMaxSide}）` };
  const expects = ext === 'png' ? 'png' : (ext === 'jpg' || ext === 'jpeg') ? 'jpeg' : 'webp';
  if (dims.format !== expects) return { ok: false, reason: `图片扩展名 .${ext} 与内容格式 ${dims.format} 不符` };
  return { ok: true, dims };
}

/** 校验视频文件；返回 {ok, reason, duration} */
function validateVideo(file, st) {
  const ext = extOf(file);
  if (!VID_EXT.includes(ext)) return { ok: false, reason: `不支持的视频格式 .${ext || '?'}` };
  if (st.size > LIMITS.videoBytes) return { ok: false, reason: `视频过大（${(st.size / 1048576).toFixed(1)}MB 超过 ${LIMITS.videoBytes / 1048576}MB）` };
  if (st.size < 64) return { ok: false, reason: '视频文件过小/损坏' };
  if (ext === 'mp4') {
    const dur = parseMp4Duration(file);
    if (dur == null) return { ok: false, reason: '视频损坏或格式不支持（无法读取 mp4 时长）' };
    if (dur > LIMITS.videoMaxSeconds) return { ok: false, reason: `视频时长 ${dur.toFixed(0)}s 超过上限 ${LIMITS.videoMaxSeconds}s` };
    return { ok: true, duration: dur };
  }
  return { ok: true, duration: null };
}

/** 若 dir 是库根直接使用；若 dir 下含「形象素材库」则下钻；否则原样返回 */
function resolveLibraryRoot(dir) {
  const p = typeof dir === 'string' ? dir.trim() : '';
  if (!p) return '';
  try {
    if (!fs.statSync(p).isDirectory()) return '';
    const sub = path.join(p, '形象素材库');
    try { if (fs.statSync(sub).isDirectory()) return sub; } catch (_) {}
    return p;
  } catch (_) { return ''; }
}

/** 判断目录是否像形象库根：至少一个一级子目录含 current/poster 图片或 manifest.json */
function looksLikeLibraryRoot(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const sub = path.join(dir, e.name);
      try {
        const names = fs.readdirSync(sub);
        if (names.some((n) => /^(current|poster)\.(webp|png|jpe?g)$/i.test(n)) || names.includes('manifest.json')) return true;
      } catch (_) {}
    }
  } catch (_) {}
  return false;
}

/** 在程序附近寻找形象库根（不硬编码个人盘符/用户名/特定同步盘目录名） */
function discoverLibraryRoots(baseDirs) {
  const out = [];
  const push = (cand) => {
    if (!looksLikeLibraryRoot(cand)) return;
    let real;
    try { real = fs.realpathSync(cand); } catch (_) { real = cand; }
    if (!out.includes(real)) out.push(real);
  };
  for (const base of baseDirs || []) {
    if (!base) continue;
    const dirs = [base, path.dirname(base), path.dirname(path.dirname(base))];
    for (const d of dirs) {
      push(d);
      push(path.join(d, '形象素材库'));
      // 同步盘目录下任意一级子文件夹内也可放「形象素材库」
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) {}
      for (const e of ents) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const sub = path.join(d, e.name);
        push(sub);
        push(path.join(sub, '形象素材库'));
      }
    }
  }
  return out;
}

class LibraryManager {
  constructor({ root, cacheDir, indexFile, onChange }) {
    this.rawRoot = root || '';
    this.root = '';
    this.rootReal = '';
    this.cacheDir = cacheDir || '';
    this.thumbDir = path.join(cacheDir || '.', 'library-thumbs');
    this.indexFile = indexFile || path.join(cacheDir || '.', 'library-index.json');
    this.onChange = onChange || (() => {});
    this.thumbMaker = null;
    this.cache = { version: 1, root: '', files: {} };
    this.firstSeen = new Map();    // rel -> { size, mtimeMs, at }
    this.items = [];               // 正式/无效卡片（internal）
    this.pending = [];             // 待选候选组
    this.syncingCount = 0;
    this.lastScanAt = 0;
    this.scanCount = 0;
    this.running = false;
    this.debounce = null;
    this.rescanTimer = null;
    this.rootRetryTimer = null;
    this.rootOk = false;
    this.watcher = null;
    this.thumbing = false;
    this.thumbTried = new Set();
    this.thumbVersion = 0;
    if (this.cacheDir) { try { fs.mkdirSync(this.cacheDir, { recursive: true }); } catch (_) {} }
    // P1-12：先解析库根（rootReal）再载入哈希缓存，否则 _rootTag() 为空导致同库重启缓存永不命中
    if (this.rawRoot) { this.root = resolveLibraryRoot(this.rawRoot); if (this.root) { try { this.rootReal = fs.realpathSync(this.root); } catch (_) { this.root = ''; } } }
    this.rootOk = !!this.root;
    this.loadCache();
  }

  setThumbMaker(fn) { this.thumbMaker = fn || null; }

  /** P1-12：哈希缓存的库根标识（换库/换路径后不沿用旧指纹） */
  _rootTag() { return sha256Text(this.rootReal || this.root || '').slice(0, 12); }
  _cacheKey(rel) { return this._rootTag() + ':' + rel; }

  loadCache() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      if (raw && raw.version === 1 && raw.files && typeof raw.files === 'object') {
        const tag = this._rootTag();
        const prefix = tag + ':';
        const files = {};
        // P1-12：缓存按库根 tag 命名隔离；同一索引文件可保留多个形象库的哈希，切回旧库直接命中不重哈希
        for (const k of Object.keys(raw.files)) {
          if (k.startsWith(prefix)) files[k] = raw.files[k];
        }
        this.cache = { version: 1, root: this.rootReal || this.root || raw.root || '', rootTag: tag, files };
      }
    } catch (_) { /* 无缓存 */ }
  }

  saveCache() {
    try {
      // 仅裁剪当前库中已不存在的路径；其他形象库的缓存条目原样保留，避免切换形象库后重复全量哈希
      const tag = this._rootTag();
      const keep = new Set();
      const files = {};
      try {
        const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
        if (raw && raw.version === 1 && raw.files && typeof raw.files === 'object') {
          for (const k of Object.keys(raw.files)) if (!k.startsWith(tag + ':')) files[k] = raw.files[k];
        }
      } catch (_) {}
      const walk = (dir, depth) => {
        if (depth > 3) return;
        let ents = [];
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
        for (const ent of ents) {
          if (ent.name.startsWith('.')) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) { if (depth < 3) walk(full, depth + 1); }
          else if (isWhitelistedName(ent.name) && this.root) {
            const rel = path.relative(this.root, full).replace(/\\/g, '/');
            const ck = tag + ':' + rel;
            if (this.cache.files[ck]) keep.add(ck);
          }
        }
      };
      if (this.root) walk(this.root, 0);
      for (const k of keep) files[k] = this.cache.files[k];
      this.cache = { version: 1, root: this.rootReal || this.root, rootTag: tag, files };
      const tmp = this.indexFile + '.tmp';
      fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.cache, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.indexFile);
    } catch (_) { /* 索引写失败不阻塞 */ }
  }

  setRoot(dir) {
    this.rawRoot = dir || '';
    this.stopWatchers();
    this.firstSeen.clear();
    this.items = [];
    this.pending = [];
    this.thumbTried.clear();
    this.cache = { version: 1, root: '', files: {} };
    this.root = resolveLibraryRoot(this.rawRoot);
    this.rootReal = '';
    if (this.root) { try { this.rootReal = fs.realpathSync(this.root); } catch (_) { this.root = ''; } }
    this.rootOk = !!this.root;
    if (this.root) this.loadCache();
    if (this.running) { if (this.root) this.startWatchers(); this.scan(); }
    else if (this.rawRoot) this.scan();
  }

  /** P1-14：库根缺失时持续重试恢复；就绪后自动恢复 watcher 与扫描（不需重选目录/重启） */
  _ensureRoot() {
    if (!this.rawRoot) return false;
    const r = resolveLibraryRoot(this.rawRoot);
    if (!r) return false;
    let rr = '';
    try { if (!fs.statSync(r).isDirectory()) return false; rr = fs.realpathSync(r); } catch (_) { return false; }
    if (this.rootReal !== rr) {
      this.root = r;
      this.rootReal = rr;
      this.firstSeen.clear();
      this.thumbTried.clear();
      this.cache = { version: 1, root: '', files: {} };
      this.loadCache();
    } else if (!this.root) {
      this.root = r;
    }
    return true;
  }

  _startRootRetry() {
    if (this.rootRetryTimer) return;
    this.rootRetryTimer = setInterval(() => {
      if (!this.running) return;
      const wasOk = this.rootOk;
      const ok = this._ensureRoot();
      this.rootOk = ok;
      if (ok && (!wasOk || !this.watcher)) {
        this._stopWatchHandles();
        this.startWatchers();
        const r = this.scan();
        if (r && (r.changed || !wasOk)) this.onChange({ reason: wasOk ? 'root-restored' : 'scan' });
      } else if (!ok && wasOk) {
        // 库根暂时不可用：保留上一轮结果（离线缓存继续显示），停止监听并继续重试
        this.rootOk = false;
        this._stopWatchHandles();
      }
    }, 1500);
    if (this.rootRetryTimer.unref) this.rootRetryTimer.unref();
  }

  start() {
    if (this.running) return;
    this.running = true;
    const ok = this._ensureRoot();
    this.rootOk = ok;
    if (this.root) { this.startWatchers(); this.scan(); }
    this._startRootRetry();
  }

  stop() {
    this.running = false;
    this._stopWatchHandles();
    if (this.rootRetryTimer) { clearInterval(this.rootRetryTimer); this.rootRetryTimer = null; }
  }

  _stopWatchHandles() {
    if (this.debounce) { clearTimeout(this.debounce); this.debounce = null; }
    if (this.rescanTimer) { clearInterval(this.rescanTimer); this.rescanTimer = null; }
    if (this.watcher) { try { this.watcher.close(); } catch (_) {} this.watcher = null; }
  }

  stopWatchers() { this._stopWatchHandles(); }

  startWatchers() {
    if (!this.root) return;
    try {
      this.watcher = fs.watch(this.root, { recursive: true, persistent: false }, () => this.scheduleScan(650));
      this.watcher.on('error', () => {});
    } catch (_) { this.watcher = null; /* 递归监听不可用时靠低频重扫兜底 */ }
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    // P1-13：兜底重扫发现变化必须通知 UI（删除/改名/manifest 增删后抽屉即时刷新）
    this.rescanTimer = setInterval(() => {
      if (!this.running) return;
      const r = this.scan();
      if (r && r.changed) this.onChange({ reason: 'rescan' });
    }, RESCAN_MS);
    if (this.rescanTimer.unref) this.rescanTimer.unref();
  }

  scheduleScan(ms) {
    if (!this.running) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => { this.debounce = null; const r = this.scan(); if (r && r.changed) this.onChange({ reason: 'watch' }); }, ms || 650);
  }

  _resolveInside(abs) {
    if (!this.rootReal) return null;
    try {
      const real = fs.realpathSync(abs);
      if (real !== this.rootReal && !real.startsWith(this.rootReal + path.sep)) return null;
      return real;
    } catch (_) { return null; }
  }

  _stat(abs) {
    try { const s = fs.statSync(abs); if (!s.isFile()) return null; return s; } catch (_) { return null; }
  }

  /** 取文件哈希（增量缓存，key 带库根标识）；返回 {sha} 或 {unstable:true} */
  _hashCached(abs, rel, st, now) {
    const ck = this._cacheKey(rel);
    const rec = this.cache.files[ck];
    if (rec && rec.size === st.size && Math.abs(rec.mtimeMs - st.mtimeMs) < 0.5 && /^[a-f0-9]{64}$/.test(rec.sha256 || '')) {
      this.firstSeen.delete(ck);
      return { sha: rec.sha256 };
    }
    const fsRec = this.firstSeen.get(ck);
    if (!fsRec || fsRec.size !== st.size || Math.abs(fsRec.mtimeMs - st.mtimeMs) >= 0.5) {
      this.firstSeen.set(ck, { size: st.size, mtimeMs: st.mtimeMs, at: now });
      return { unstable: true };
    }
    if (now - fsRec.at < STABLE_MS) return { unstable: true };
    // 再 stat 一次确认稳定
    const st2 = this._stat(abs);
    if (!st2 || st2.size !== fsRec.size || Math.abs(st2.mtimeMs - fsRec.mtimeMs) >= 0.5) {
      this.firstSeen.set(ck, { size: st2 ? st2.size : 0, mtimeMs: st2 ? st2.mtimeMs : 0, at: now });
      return { unstable: true };
    }
    const sha = sha256File(abs);
    const st3 = this._stat(abs);
    if (!st3 || st3.size !== st.size || Math.abs(st3.mtimeMs - st.mtimeMs) >= 0.5) {
      this.firstSeen.set(ck, { size: st3 ? st3.size : 0, mtimeMs: st3 ? st3.mtimeMs : 0, at: now });
      return { unstable: true };
    }
    this.cache.files[ck] = { size: st3.size, mtimeMs: st3.mtimeMs, sha256: sha };
    this.firstSeen.delete(ck);
    return { sha };
  }

  /** 扫描形象库（同步；大库首次哈希会阻塞 ~百毫秒级） */
  scan() {
    const now = Date.now();
    const out = { items: [], pending: [] };
    const manifestSig = [];
    this.scanCount += 1;
    if (!this.root || !this.rootReal) {
      const changed = this.items.length > 0 || this.pending.length > 0 || this.lastScanAt === 0;
      this.items = []; this.pending = []; this.lastScanAt = now;
      this._scanChanged = changed;
      return { items: [], pending: [], changed, rootMissing: true };
    }
    let ents = [];
    try { ents = fs.readdirSync(this.root, { withFileTypes: true }); } catch (_) {
      // 库目录暂时不可用：保留上一轮结果（离线缓存可继续显示），由重试定时器恢复
      return { items: this.items, pending: this.pending, changed: false, rootMissing: true };
    }
    let needLater = false;
    for (const ent of ents) {
      const folder = ent.name;
      if (!folder || folder.startsWith('.') || folder.startsWith('~$') || /\.(tmp|part|crdownload|download)$/i.test(folder)) continue;
      // P0-3：符号链接/junction 一级文件夹也要检查（越界由 _resolveInside 拒绝并给 invalid 卡）
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue; // 根级文件（zip 等）忽略
      const dirAbs = path.join(this.root, folder);
      const dirReal = this._resolveInside(dirAbs);
      if (!dirReal) {
        manifestSig.push(`${folder}:escaped`);
        out.items.push(this._invalidItem(folder, '目录路径越界或符号链接/junction 指向库外（已拒绝读取）'));
        continue;
      }
      let dirSt = null;
      try { dirSt = fs.statSync(dirAbs); } catch (_) {}
      if (!dirSt || !dirSt.isDirectory()) continue;
      // 枚举根目录与 animated / candidates 的文件名（符号链接文件也纳入，稍后逐文件校验 realpath）
      const listFiles = (abs) => {
        try {
          return fs.readdirSync(abs, { withFileTypes: true })
            .filter((e) => e.isFile() || e.isSymbolicLink())
            .map((e) => e.name);
        } catch (_) { return []; }
      };
      const escapeFiles = [];
      const guardSubdir = (name) => {
        const subAbs = path.join(dirAbs, name);
        let st = null;
        try { st = fs.statSync(subAbs); } catch (_) { return { abs: subAbs, ok: false, exists: false }; }
        if (!st || !st.isDirectory()) return { abs: subAbs, ok: false, exists: false };
        const real = this._resolveInside(subAbs);
        if (!real) {
          escapeFiles.push(`${folder}/${name}/ → 库根之外`);
          return { abs: subAbs, ok: false, exists: true, escaped: true };
        }
        return { abs: subAbs, ok: true, exists: true };
      };
      const animInfo = guardSubdir('animated');
      const candInfo = guardSubdir('candidates');
      const rootFiles = listFiles(dirAbs);
      const animFiles = animInfo.ok ? listFiles(animInfo.abs) : [];
      const candFiles = candInfo.ok ? listFiles(candInfo.abs) : [];
      // 逐文件校验 realpath 位于库根内：越界文件不读、不哈希、不展示
      const checkFileEscapes = (baseAbs, names, where) => {
        for (const fn of names) {
          if (!isWhitelistedName(fn)) continue;
          const real = this._resolveInside(path.join(baseAbs, fn));
          if (!real) escapeFiles.push(`${folder}/${where ? where + '/' : ''}${fn} → 库根之外`);
        }
      };
      checkFileEscapes(dirAbs, rootFiles, '');
      if (animInfo.ok) checkFileEscapes(animInfo.abs, animFiles, 'animated');
      if (candInfo.ok) checkFileEscapes(candInfo.abs, candFiles, 'candidates');
      if (escapeFiles.length) {
        out.items.push(this._invalidItem(
          folder,
          `越界媒体已拒绝（符号链接/junction 指向库根之外，未读取/未哈希/未展示）：${escapeFiles.join('；')}`,
          ['越界文件：' + escapeFiles.join('、')]
        ));
        continue;
      }

      // 旧式 manifest 形象包由 PackManager 处理，此处跳过以免重复/误判；
      // P1-11：但仍纳入变化签名（增删/修改 manifest 包需触发抽屉刷新）
      if (rootFiles.includes('manifest.json')) {
        let ms = 'missing';
        try {
          const mst = fs.statSync(path.join(dirAbs, 'manifest.json'));
          ms = `${mst.size}:${Math.round(mst.mtimeMs)}`;
        } catch (_) {}
        manifestSig.push(`${folder}:${ms}`);
        continue;
      }
      const isPendingDir = /^_?待选/.test(folder) || /^candidates-only/i.test(folder) || /待选/.test(folder);
      const notes = [];
      // poster 选择
      const posterPick = this._pickPoster(dirAbs, rootFiles, notes);
      // 动态选择
      const rolePicks = {};
      const futureRoles = [];
      for (const role of VIDEO_ROLES) rolePicks[role] = this._pickVideo(dirAbs, rootFiles, animFiles, role, notes);
      if (animFiles.some((f) => /^making_something\.(mp4|webm)$/i.test(f))) futureRoles.push('making_something');

      // P1-11：待选判定要求「无 current/poster 且无动态」——放了 current/poster 后按正式形象处理
      const hasFormalPick = !!posterPick || VIDEO_ROLES.some((r) => rolePicks[r]);
      if (isPendingDir && !hasFormalPick) {
        // 待选目录：不作为正式形象，收集 candidates/ 里的候选图放折叠区
        const picked = [];
        for (const fn of candFiles.filter((f) => IMG_EXT.includes(extOf(f))).sort()) {
          const abs = path.join(candInfo.abs, fn);
          const real = this._resolveInside(abs);
          const st = this._stat(abs);
          if (!real || !st) continue;
          const relP = path.relative(this.root, abs).replace(/\\/g, '/');
          const tk = 'p-' + sha256Text(`${relP}:${st.size}:${Math.round(st.mtimeMs)}`).slice(0, 20);
          picked.push({ name: fn, rel: relP, size: st.size, mtimeMs: st.mtimeMs, thumbKey: tk, thumbUrl: this._existingThumb(tk), _abs: real });
        }
        if (!picked.length && posterPick) {
          const st = this._stat(posterPick.abs);
          if (st) {
            const tk = 'p-' + sha256Text(`${posterPick.rel}:${st.size}:${Math.round(st.mtimeMs)}`).slice(0, 20);
            picked.push({ name: posterPick.name, rel: posterPick.rel, size: st.size, mtimeMs: st.mtimeMs, thumbKey: tk, thumbUrl: this._existingThumb(tk), _abs: posterPick.abs });
          }
        }
        out.pending.push({
          key: 'pending:' + folder, fullName: folder, name: displayNameOf(folder), candidates: picked,
          note: picked.length ? '候选目录，仅供挑选，不作为正式形象' : '候选目录暂无可用小图'
        });
        continue;
      }

      // 收集选中的媒体文件（poster + 各动态）
      const chosen = [];
      if (posterPick) chosen.push({ role: 'poster', ...posterPick });
      for (const role of VIDEO_ROLES) if (rolePicks[role]) chosen.push({ role, ...rolePicks[role] });

      // 素材包容器（根无媒体、下有完整形象子目录）不算损坏形象，直接跳过
      if (!chosen.length && this._isContainerFolder(dirAbs, rootFiles, animFiles, candFiles)) continue;

      if (!chosen.length) {
        // 目录里可能有非白名单媒体或完全无媒体
        const all = [...rootFiles, ...animFiles.filter(() => false)];
        if (!all.some(isWhitelistedName) && !candFiles.length) {
          out.items.push(this._invalidItem(folder, '无可用图片/视频（未发现 current/poster 或动态）', notes));
        } else {
          out.items.push(this._invalidItem(folder, '未发现可用的主图或动态媒体（candidates/ 不作为正式形象）', notes));
        }
        continue;
      }

      // 稳定性检查：任一选中文件首次出现/仍在变化 → 同步中
      let unstable = false;
      const stats = [];
      for (const c of chosen) {
        const st = this._stat(c.abs);
        if (!st) { unstable = true; break; }
        const rel = path.relative(this.root, c.abs).replace(/\\/g, '/');
        const ck = this._cacheKey(rel);
        const rec = this.cache.files[ck];
        const same = rec && rec.size === st.size && Math.abs(rec.mtimeMs - st.mtimeMs) < 0.5 && /^[a-f0-9]{64}$/.test(rec.sha256 || '');
        if (!same) {
          const fsRec = this.firstSeen.get(ck);
          if (!fsRec || fsRec.size !== st.size || Math.abs(fsRec.mtimeMs - st.mtimeMs) >= 0.5) {
            this.firstSeen.set(ck, { size: st.size, mtimeMs: st.mtimeMs, at: now });
            unstable = true;
          } else if (now - fsRec.at < STABLE_MS) unstable = true;
          if (unstable) { needLater = true; stats.push({ c, rel, st }); continue; }
        }
        stats.push({ c, rel, st });
      }
      if (unstable) {
        out.items.push(this._syncingItem(folder, notes));
        needLater = true;
        continue;
      }

      // 校验 + 哈希
      const roles = {};
      const errors = [];
      for (const { c, rel, st } of stats) {
        if (c.role === 'poster') {
          const v = validateImage(c.abs, st);
          if (!v.ok) { errors.push({ role: 'poster', rel, reason: v.reason }); continue; }
          const h = this._hashCached(c.abs, rel, st, now);
          if (h.unstable) { unstable = true; needLater = true; break; }
          roles.poster = { abs: c.abs, rel, ext: '.' + extOf(c.abs), size: st.size, mtimeMs: st.mtimeMs, sha256: h.sha, dims: v.dims };
        } else {
          const v = validateVideo(c.abs, st);
          if (!v.ok) { errors.push({ role: c.role, rel, reason: v.reason }); continue; }
          const h = this._hashCached(c.abs, rel, st, now);
          if (h.unstable) { unstable = true; needLater = true; break; }
          roles[c.role] = { abs: c.abs, rel, ext: '.' + extOf(c.abs), size: st.size, mtimeMs: st.mtimeMs, sha256: h.sha, duration: v.duration };
        }
      }
      if (unstable) { out.items.push(this._syncingItem(folder, notes)); needLater = true; continue; }

      const validRoles = Object.keys(roles);
      if (!validRoles.length) {
        out.items.push(this._invalidItem(folder, errors.map((e) => e.reason).join('；') || '媒体不可用', notes, errors));
        continue;
      }
      const roleOrder = ['poster', ...VIDEO_ROLES];
      const present = roleOrder.filter((r) => roles[r]);
      const missing = roleOrder.filter((r) => !roles[r]);
      // 指纹（改名保持选择）：只依赖内容哈希，不含文件夹名
      const fingerprint = sha256Text(present.map((r) => `${r}:${roles[r].sha256}`).join('|')).slice(0, 32);
      // 版本：入选文件大小、mtime、哈希
      const versionHash = sha256Text(roleOrder.filter((r) => roles[r]).map((r) => `${r}:${roles[r].size}:${Math.round(roles[r].mtimeMs)}:${roles[r].sha256}`).join('|')).slice(0, 10);
      const id = 'lib-' + sha256Text(`${folderRealKey(folder)}|${fingerprint}`).slice(0, 12);
      const version = 'v-' + versionHash;
      const updatedMs = Math.max(...present.map((r) => roles[r].mtimeMs || 0));
      let status = 'partial';
      if (roles.poster && VIDEO_ROLES.every((r) => roles[r])) status = 'complete';
      else if (roles.poster && !VIDEO_ROLES.some((r) => roles[r])) status = 'static';
      else if (!roles.poster && VIDEO_ROLES.some((r) => roles[r])) status = 'video-only';
      else status = 'partial';
      // 歧义说明
      const ambiguous = notes.filter((n) => n.startsWith('歧义'));
      const item = {
        key: `${id}@${version}`,
        id, version, origin: 'library', valid: true, syncing: false,
        folder, name: displayNameOf(folder), fullName: folder,
        sourceAbs: dirAbs,
        roles, fingerprint, status, missing, ambiguous, notes, errors,
        futureRoles,
        updatedMs, updated_at: new Date(updatedMs || now).toISOString(),
        thumbKey: 't-' + (roles.poster ? roles.poster.sha256.slice(0, 24) : (roles.idle ? roles.idle.sha256.slice(0, 24) : sha256Text(folder).slice(0, 24))),
        thumbPath: '',
        thumbUrl: '',
        // P0-3：thumbSrc 仅在 realpath 校验通过（位于库根内）时下发
        thumbSrc: roles.poster && this._resolveInside(roles.poster.abs) ? pathToFileURL(roles.poster.abs).href : '',
        reason: errors.length ? errors.map((e) => e.reason).join('；') : ''
      };
      item.thumbUrl = this._existingThumb(item.thumbKey);
      out.items.push(item);
    }

    // 待选候选排序
    out.pending.sort((a, b) => a.fullName.localeCompare(b.fullName, 'zh-Hans-CN'));
    // 正式：按更新时间倒序；无效卡片放后面
    out.items.sort((a, b) => {
      const av = a.valid ? 0 : 1, bv = b.valid ? 0 : 1;
      if (av !== bv) return av - bv;
      return (b.updatedMs || 0) - (a.updatedMs || 0) || a.fullName.localeCompare(b.fullName, 'zh-Hans-CN');
    });

    const sigOf = (list) => JSON.stringify(list.map((it) => [it.key || it.fullName, it.status || it.valid, it.name, it.updatedMs, (it.missing || []).join(','), (it.errors || []).length]));
    const msig = manifestSig.slice().sort();
    const manifestChanged = JSON.stringify(msig) !== JSON.stringify(this._manifestSig || []);
    const changed = sigOf(out.items) !== sigOf(this.items) || JSON.stringify(out.pending.map((p) => [p.key, p.candidates.map((c) => c.rel + c.mtimeMs)])) !== JSON.stringify(this.pending.map((p) => [p.key, p.candidates.map((c) => c.rel + c.mtimeMs)])) || manifestChanged;
    const firstScan = this.lastScanAt === 0;
    this.items = out.items;
    this.pending = out.pending;
    this._manifestSig = msig;
    this.syncingCount = out.items.filter((x) => x.syncing).length;
    this.lastScanAt = now;
    this._scanChanged = changed || firstScan;
    if (changed) this.saveCache();
    if (needLater) {
      if (this.laterTimer) clearTimeout(this.laterTimer);
      this.laterTimer = setTimeout(() => { this.laterTimer = null; if (this.running) { const r = this.scan(); if (r.changed) this.onChange({ reason: 'stable' }); } }, STABLE_MS + 120);
      if (this.laterTimer.unref) this.laterTimer.unref();
    }
    return { items: this.items, pending: this.pending, changed: this._scanChanged };
  }

  _invalidItem(folder, reason, notes, errors) {
    return {
      key: 'invalid:' + folder, id: 'invalid:' + folder, version: '', origin: 'library', valid: false, syncing: false,
      folder, name: displayNameOf(folder), fullName: folder, roles: {}, fingerprint: '', status: 'invalid',
      missing: [], ambiguous: [], notes: notes || [], errors: errors || [], updatedMs: 0, updated_at: '',
      reason, thumbKey: '', thumbPath: ''
    };
  }

  _syncingItem(folder, notes) {
    return {
      key: 'syncing:' + folder, id: 'syncing:' + folder, version: '', origin: 'library', valid: false, syncing: true,
      folder, name: displayNameOf(folder), fullName: folder, roles: {}, fingerprint: '', status: 'syncing',
      missing: [], ambiguous: [], notes: notes || [], errors: [], updatedMs: 0, updated_at: '',
      reason: '同步中：文件仍在写入，稳定后自动纳入', thumbKey: '', thumbPath: ''
    };
  }

  /** 素材包容器目录：根级没有任何媒体/动态/候选，但下一级子目录本身是一套形象或清单包
      （如解压后的素材包根）。仅作分组忽略，不生成「损坏」卡片，也不递归纳入。 */
  _isContainerFolder(dirAbs, rootFiles, animFiles, candFiles) {
    if (rootFiles.some(isWhitelistedName) || animFiles.some(isWhitelistedName) || candFiles.some(isWhitelistedName)) return false;
    const hasPackMedia = (abs) => {
      let files = [];
      try { files = fs.readdirSync(abs, { withFileTypes: true }).filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => e.name); } catch (_) { return false; }
      if (files.includes('manifest.json')) return true;
      if (files.some((fn) => {
        const st = stemOf(fn).toLowerCase();
        return (IMG_EXT.includes(extOf(fn)) && (st === 'current' || st === 'poster')) || VID_EXT.includes(extOf(fn));
      })) return true;
      const anim = path.join(abs, 'animated');
      if (!this._resolveInside(anim)) return false;
      try {
        return fs.readdirSync(anim, { withFileTypes: true }).some((e) => (e.isFile() || e.isSymbolicLink()) && VID_EXT.includes(extOf(e.name)));
      } catch (_) { return false; }
    };
    let subs = [];
    try { subs = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (_) { return false; }
    for (const ent of subs) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const name = ent.name;
      if (!name || name.startsWith('.') || name.startsWith('_') || name === 'animated' || name === 'candidates' || /\.(tmp|part|crdownload|download)$/i.test(name)) continue;
      const subAbs = path.join(dirAbs, name);
      if (!this._resolveInside(subAbs)) continue;
      if (hasPackMedia(subAbs)) return true;
    }
    return false;
  }

  _pickPoster(dirAbs, rootFiles, notes) {
    let foundAny = null;
    for (let gi = 0; gi < POSTER_PATTERNS.length; gi++) {
      const patterns = POSTER_PATTERNS[gi];
      const hits = [];
      for (const pat of patterns) {
        const lower = pat.toLowerCase();
        for (const fn of rootFiles) {
          const ext = extOf(fn);
          if (!IMG_EXT.includes(ext)) continue;
          const stem = stemOf(fn).toLowerCase();
          if (stem === lower) hits.push(fn);
        }
        if (hits.length) break; // 同一优先级内依次匹配；先 current 再 poster/原图/...
      }
      if (hits.length) {
        hits.sort((a, b) => IMG_EXT.indexOf(extOf(a)) - IMG_EXT.indexOf(extOf(b)) || a.localeCompare(b));
        if (hits.length > 1) notes.push(`歧义：存在多个同级主图（${hits.join('、')}），已按 ${hits[0]} 入选`);
        const fn = hits[0];
        const abs = path.join(dirAbs, fn);
        return { name: fn, abs, rel: path.relative(this.root, abs).replace(/\\/g, '/') };
      }
    }
    return null;
  }

  _pickVideo(dirAbs, rootFiles, animFiles, role, notes) {
    const exts = VID_EXT;
    const inAnim = animFiles.filter((fn) => { const s = stemOf(fn).toLowerCase(); return s === role && exts.includes(extOf(fn)); });
    const inRoot = rootFiles.filter((fn) => { const s = stemOf(fn).toLowerCase(); return s === role && exts.includes(extOf(fn)); });
    const pickFrom = (names, base) => {
      names.sort((a, b) => exts.indexOf(extOf(a)) - exts.indexOf(extOf(b)) || a.localeCompare(b));
      if (names.length > 1) notes.push(`歧义：${role} 存在多个候选（${names.join('、')}），已按 ${names[0]} 入选`);
      const fn = names[0];
      const abs = path.join(base, fn);
      return { name: fn, abs, rel: path.relative(this.root, abs).replace(/\\/g, '/') };
    };
    if (inAnim.length) return pickFrom(inAnim, path.join(dirAbs, 'animated'));
    if (inRoot.length) return pickFrom(inRoot, dirAbs);
    return null;
  }

  _existingThumb(key) {
    try {
      const p = path.join(this.thumbDir, safeId(key) + '.jpg');
      const st = fs.statSync(p);
      if (!st.isFile()) return '';
      return pathToFileURL(p).href + '?t=' + Math.round(st.mtimeMs);
    } catch (_) { return ''; }
  }

  /** 渲染端懒生成的缩略图（dataURL）保存到用户数据缓存目录 */
  saveThumb(key, dataUrl) {
    const k = String(key || '');
    if (!/^(t-[a-f0-9]{16,24}|p-[a-f0-9]{8,24})$/.test(k)) return { ok: false, error: '缩略图 key 非法' };
    let target = null;
    for (const it of this.items) if (it.thumbKey === k) target = it;
    for (const p of this.pending) for (const c of p.candidates || []) if (c.thumbKey === k) target = c;
    if (!target) return { ok: false, error: '未知缩略图目标' };
    const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) return { ok: false, error: '缩略图数据非法' };
    let buf;
    try { buf = Buffer.from(m[2], 'base64'); } catch (_) { return { ok: false, error: '缩略图解码失败' }; }
    if (buf.length < 64 || buf.length > 400 * 1024) return { ok: false, error: '缩略图大小异常' };
    try {
      fs.mkdirSync(this.thumbDir, { recursive: true });
      const dest = path.join(this.thumbDir, safeId(k) + '.jpg');
      const tmp = dest + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dest);
      target.thumbPath = dest;
      target.thumbUrl = pathToFileURL(dest).href + '?t=' + Date.now();
      this.thumbVersion += 1;
      return { ok: true, key: k, url: target.thumbUrl };
    } catch (e) { return { ok: false, error: e.message || String(e) }; }
  }

  /** 抽屉关闭/缩略图不再需要时无操作（缩略图由渲染端按需生成） */
  drainThumbs() {}

  /** 生成标准化虚拟 manifest 并复制校验到本地缓存（user data 目录） */
  prepare(item) {
    if (!item || !item.valid || !item.roles) throw new Error((item && item.reason) || '形象不可用');
    if (item.syncing) throw new Error('同步中，尚未稳定');
    const destDir = path.join(this.cacheDir, 'library', safeId(item.id), safeId(item.version));
    fs.mkdirSync(destDir, { recursive: true });
    const roleOrder = ['poster', ...VIDEO_ROLES];
    const urls = {};
    const filesOut = {};
    const notes = [];
    for (const role of roleOrder) {
      const f = item.roles[role];
      if (!f) continue;
      const destName = role === 'poster' ? 'poster' + f.ext : role + f.ext;
      const destPath = path.join(destDir, destName);
      try {
        const real = fs.realpathSync(f.abs);
        if (!this.rootReal || (!real.startsWith(this.rootReal + path.sep) && real !== this.rootReal)) throw new Error('路径越界');
        const st = fs.statSync(real);
        if (st.size !== f.size || Math.abs(st.mtimeMs - f.mtimeMs) >= 0.5) throw new Error('源文件已变化（版本过期）');
        // 本地缓存校验：存在且哈希一致则复用
        let cacheOk = false;
        if (fs.existsSync(destPath)) {
          try { cacheOk = sha256File(destPath) === f.sha256; } catch (_) { cacheOk = false; }
        }
        if (!cacheOk) {
          const tmp = destPath + '.tmp';
          const h = crypto.createHash('sha256');
          const src = fs.openSync(real, 'r');
          const dst = fs.openSync(tmp, 'w');
          let copyOk = false;
          try {
            const buf = Buffer.allocUnsafe(1 << 20);
            let n;
            while ((n = fs.readSync(src, buf, 0, buf.length, null)) > 0) { h.update(buf.subarray(0, n)); fs.writeSync(dst, buf, 0, n); }
            copyOk = true;
          } finally { fs.closeSync(src); fs.closeSync(dst); }
          try {
            if (!copyOk || h.digest('hex') !== f.sha256) throw new Error('哈希校验失败（源文件可能正在同步）');
            fs.renameSync(tmp, destPath);
          } catch (e) {
            try { fs.unlinkSync(tmp); } catch (_) {}
            throw e;
          }
        }
        urls[role] = pathToFileURL(destPath).href + '?h=' + f.sha256.slice(0, 8);
        filesOut[role] = { file: destName, sha256: f.sha256 };
      } catch (e) {
        // 单角色失败：海报失败不整包杀（若仍有视频可降级视频），视频失败记录缺失
        if (role === 'poster' && !VIDEO_ROLES.some((r) => item.roles[r])) throw new Error(e.message || '海报不可用');
        notes.push(`${role}: ${e.message || '校验失败'}`);
        if (role === 'poster') {
          // 降级为无海报（渲染端将使用中性占位），不用坏文件充当海报
          delete urls.poster;
        } else if (Object.keys(urls).length === 0) {
          throw new Error(`${role}: ${e.message || '校验失败'}`);
        }
      }
    }
    if (!Object.keys(urls).length) throw new Error(notes.join('；') || '无可用媒体');
    const present = roleOrder.filter((r) => urls[r]);
    const missing = roleOrder.filter((r) => !urls[r]);
    let status = 'partial';
    if (urls.poster && VIDEO_ROLES.every((r) => urls[r])) status = 'complete';
    else if (urls.poster && !VIDEO_ROLES.some((r) => urls[r])) status = 'static';
    else if (!urls.poster && VIDEO_ROLES.some((r) => urls[r])) status = 'video-only';
    // P1-16：降级（本应可用但校验失败/比扫描时缺角色）不覆盖旧的完整缓存 manifest，也不更新 last-good
    const degraded = notes.length > 0 || (item.status && status !== item.status);
    // 虚拟 manifest 只写用户数据缓存目录，绝不回写形象库
    try {
      const mfPath = path.join(destDir, 'manifest.json');
      let skipWrite = false;
      if (degraded) {
        try {
          const old = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
          if (old && old.files && typeof old.files === 'object') {
            const covers = Object.keys(filesOut).every((r) => old.files[r] && old.files[r].sha256 === filesOut[r].sha256);
            if (covers && Object.keys(old.files).length > Object.keys(filesOut).length) skipWrite = true;
          }
        } catch (_) {}
      }
      if (!skipWrite) {
        fs.writeFileSync(mfPath, JSON.stringify({
          schema: 1, source: 'library', id: item.id, name: item.name, fullName: item.fullName,
          version: item.version, updated_at: item.updated_at, folder: item.fullName,
          generated_at: new Date().toISOString(), files: filesOut
        }, null, 2) + '\n', 'utf8');
      }
    } catch (_) {}
    return {
      id: item.id, name: item.name, fullName: item.fullName, folder: item.fullName, version: item.version,
      updated_at: item.updated_at, origin: 'library', dir: destDir, urls, cached: true,
      files: filesOut, quality: { status, missing, present, notes: notes.concat(item.notes || []), degraded: !!degraded },
      fingerprint: item.fingerprint, description: ''
    };
  }

  /** P1-14：下发前复检 poster/thumb 路径仍在库根内（被换成库外符号链接返回空） */
  safeThumbSrc(item) {
    try {
      const f = item && item.roles && item.roles.poster;
      if (!f || !f.abs) return '';
      const real = fs.realpathSync(f.abs);
      if (!this.rootReal || (real !== this.rootReal && !real.startsWith(this.rootReal + path.sep))) return '';
      return pathToFileURL(f.abs).href;
    } catch (_) { return ''; }
  }

  /** 供 PackManager 使用的候选列表（内部对象） */
  candidates() {
    return this.items.filter((it) => it.valid && !it.syncing).map((it) => ({
      id: it.id, name: it.name, version: it.version, updated_at: it.updated_at,
      origin: 'library', valid: true, error: '', kind: 'library', item: it
    }));
  }

  /** 打开抽屉/窗口获焦/手动刷新时的轻量触发 */
  requestScan(reason) {
    if (!this.running) return;
    const r = this.scan();
    if (r && r.changed) this.onChange({ reason: reason || 'manual' });
  }
}

function folderRealKey(folder) { return String(folder); }

module.exports = {
  LibraryManager, resolveLibraryRoot, discoverLibraryRoots,
  parseImageDims, parseMp4Duration, validateImage, validateVideo,
  sha256File, sha256Text, displayNameOf, IMG_LIMITS: LIMITS, IMG_EXT, VID_EXT, VIDEO_ROLES, STABLE_MS
};
