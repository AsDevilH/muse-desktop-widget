'use strict';
/**
 * 形象包管理器（v1.2）
 *
 * 统一入口：内置 manifest 包、本地导入包、manifest 形象库包、旧式缓存、以及 LibraryManager 提供的
 * 「形象库」新结构候选。媒体只读、校验 SHA-256 后复制到用户数据目录 packs-cache 离线使用。
 *
 * v1.2 修复：
 *   - 同 ID/版本多来源保留候选顺序，逐个尝试，不再用 Map 去重覆盖
 *   - 回退链：请求包 → 上次成功包(last-good，可来自缓存) → 内置包(neutral 优先) → 任意缓存 → 占位
 *   - 只有请求包真正成功时才更新 last-good；回退/兜底不覆盖 last-good
 *   - poster 损坏但视频可用 → 降级使用视频（渲染端中性占位海报），不整包误杀
 *   - 缺失动态明确记录 quality.missing / quality.status
 *   - 坏 activePackId 不提前写配置（由 main.activatePack 在成功后提交）
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const ROLES = ['poster', 'idle', 'working', 'waking', 'milestone'];
const VIDEO_ROLES = ['idle', 'working', 'waking', 'milestone'];
const PRIORITY = { library: 5, local: 4, libraryManifest: 3, builtin: 2, cache: 1 };
const MAX_MANIFEST_BYTES = 256 * 1024;
const IMG_EXT = ['webp', 'png', 'jpg', 'jpeg'];
const VID_EXT = ['mp4', 'webm'];
let _libValidators = null;
function libValidators() {
  if (_libValidators) return _libValidators;
  try {
    const lib = require('./library');
    _libValidators = { validateImage: lib.validateImage, validateVideo: lib.validateVideo, IMG_LIMITS: lib.IMG_LIMITS };
  } catch (_) { _libValidators = {}; }
  return _libValidators;
}
function extOf(name) { const m = /\.([A-Za-z0-9]+)$/.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; }

/** 读取 manifest.json（带大小上限，P1-15）：返回 {ok, text, error} */
function readManifestFile(mf) {
  let st;
  try { st = fs.statSync(mf); } catch (_) { return { ok: false, error: '缺少 manifest.json' }; }
  if (!st.isFile()) return { ok: false, error: 'manifest.json 不是文件' };
  if (st.size > MAX_MANIFEST_BYTES) return { ok: false, error: `manifest.json 过大（${(st.size / 1024).toFixed(0)}KB 超过上限 ${MAX_MANIFEST_BYTES / 1024}KB）` };
  try { return { ok: true, text: fs.readFileSync(mf, 'utf8'), error: '' }; }
  catch (e) { return { ok: false, error: 'manifest.json 不可读' }; }
}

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
function safeName(s) { return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60) || 'x'; }
function cmpVersion(a, b) {
  const pa = String(a || '').split(/[.\-+_]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split(/[.\-+_]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return String(a || '').localeCompare(String(b || ''));
}

/** 校验 manifest 结构，返回规范化对象或 null */
function parseManifest(text) {
  const r = validateManifestText(text);
  return r.manifest;
}

/** P1-15：结构 + 扩展名 + manifest.json 文本大小上限；返回 {manifest, error} */
function validateManifestText(text) {
  const s = String(text == null ? '' : text);
  if (Buffer.byteLength(s, 'utf8') > MAX_MANIFEST_BYTES) return { manifest: null, error: `manifest.json 过大（超过上限 ${MAX_MANIFEST_BYTES / 1024}KB）` };
  let raw;
  try { raw = JSON.parse(s.replace(/^\uFEFF/, '')); } catch (_) { return { manifest: null, error: 'manifest.json 不是合法 JSON' }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { manifest: null, error: 'manifest.json 结构非法' };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!id || !name || !version) return { manifest: null, error: 'manifest.json 缺少 id/name/version' };
  const files = raw.files && typeof raw.files === 'object' ? raw.files : null;
  if (!files) return { manifest: null, error: 'manifest.json 缺少 files' };
  const out = {};
  for (const role of ROLES) {
    const f = files[role];
    if (f == null) continue;
    if (typeof f !== 'object' || typeof f.file !== 'string' || typeof f.sha256 !== 'string') return { manifest: null, error: `${role} 条目缺少 file/sha256` };
    if (!/^[a-f0-9]{64}$/i.test(f.sha256)) return { manifest: null, error: `${role} 的 sha256 非法` };
    const base = path.basename(f.file);
    if (!base || base === '.' || base === '..' || base !== f.file) return { manifest: null, error: `${role} 文件名必须是包内单层文件名` }; // 只允许包目录内单层文件名
    const ext = extOf(base);
    if (role === 'poster') {
      if (!IMG_EXT.includes(ext)) return { manifest: null, error: `poster 扩展名 .${ext || '?'} 不支持（仅 ${IMG_EXT.join('/')}）` };
    } else if (!VID_EXT.includes(ext)) {
      return { manifest: null, error: `${role} 扩展名 .${ext || '?'} 不支持（仅 ${VID_EXT.join('/')}）` };
    }
    const entry = { file: base, sha256: f.sha256.toLowerCase() };
    if (Number.isFinite(Number(f.size)) && Number(f.size) > 0) entry.size = Number(f.size);
    out[role] = entry;
  }
  if (!out.poster && !VIDEO_ROLES.some((r) => out[r])) return { manifest: null, error: 'manifest.json 未声明任何可用媒体' };
  return {
    manifest: {
      schema: Number(raw.schema) || 1,
      id, name, version,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
      description: typeof raw.description === 'string' ? raw.description.slice(0, 200) : '',
      files: out
    },
    error: ''
  };
}

function qualityFromManifest(m, urls) {
  const declaredVideos = VIDEO_ROLES.filter((r) => m.files[r]);
  const presentVideos = VIDEO_ROLES.filter((r) => urls[r]);
  const missing = VIDEO_ROLES.filter((r) => !urls[r] && declaredVideos.includes(r));
  let status = 'partial';
  if (!urls.poster && presentVideos.length) status = 'video-only';
  else if (!declaredVideos.length && urls.poster && !presentVideos.length) status = 'static';
  else if (urls.poster && VIDEO_ROLES.every((r) => urls[r])) status = 'complete';
  else if (urls.poster && !presentVideos.length) status = 'static';
  return { status, missing, present: ROLES.filter((r) => urls[r]) };
}

class PackManager {
  constructor({ builtinDir, localDir, cacheDir, libraryDir, onChange }) {
    this.builtinDir = builtinDir || '';
    this.localDir = localDir || '';
    this.cacheDir = cacheDir || '';
    this.libraryDir = libraryDir || '';
    this.onChange = onChange || (() => {});
    this.library = null;          // LibraryManager（可选）
    this.active = null;
    this.requestedId = '';
    this.fallbackReason = '';
    this.available = [];
    this.lastScan = 0;
    this._cands = [];
    this._attemptErrors = [];
  }

  setLibraryProvider(lib) { this.library = lib || null; }
  setLibraryDir(dir) { this.libraryDir = dir || ''; this.scan(); }

  _manifestCandidates() {
    const list = [];
    const addDir = (root, origin) => {
      if (!root) return;
      let rootReal = '';
      try { rootReal = fs.realpathSync(root); } catch (_) { return; }
      let entries = [];
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return; }
      for (const ent of entries) {
        if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
        const dir = path.join(root, ent.name);
        // P0-3：manifest 包文件夹 junction / 符号链接必须落在本类根目录内（以库根 realpath 为基准）
        let dirReal = '';
        try { dirReal = fs.realpathSync(dir); } catch (_) { continue; }
        if (dirReal !== rootReal && !dirReal.startsWith(rootReal + path.sep)) {
          list.push({
            kind: 'manifest', origin, id: ent.name, name: ent.name, version: '', updated_at: '', dir, valid: false,
            error: 'manifest 包目录越界（符号链接/junction 指向库根之外，已拒绝读取）', manifest: null, priority: PRIORITY[origin] || 0, rootReal
          });
          continue;
        }
        const mf = path.join(dir, 'manifest.json');
        let mfReal = '';
        try { mfReal = fs.realpathSync(mf); } catch (_) { continue; }
        if (mfReal !== rootReal && !mfReal.startsWith(rootReal + path.sep)) {
          list.push({
            kind: 'manifest', origin, id: ent.name, name: ent.name, version: '', updated_at: '', dir, valid: false,
            error: 'manifest.json 越界（符号链接/junction 指向库根之外，已拒绝读取）', manifest: null, priority: PRIORITY[origin] || 0, rootReal
          });
          continue;
        }
        const rd = readManifestFile(mf);
        if (!rd.ok) {
          list.push({
            kind: 'manifest', origin, id: ent.name, name: ent.name, version: '', updated_at: '', dir, valid: false,
            error: rd.error || 'manifest.json 不可读', manifest: null, priority: PRIORITY[origin] || 0, rootReal
          });
          continue;
        }
        const v = validateManifestText(rd.text);
        const m = v.manifest;
        list.push({
          kind: 'manifest', origin, id: m ? m.id : ent.name, name: m ? m.name : ent.name,
          version: m ? m.version : '', updated_at: m ? m.updated_at : '', dir, valid: !!m,
          error: m ? '' : (v.error || 'manifest.json 格式非法'), manifest: m, priority: PRIORITY[origin] || 0, rootReal
        });
      }
    };
    addDir(this.builtinDir, 'builtin');
    addDir(this.localDir, 'local');
    addDir(this.libraryDir, 'libraryManifest');
    // 缓存目录：cacheDir/<id>/<ver>/manifest.json 与 cacheDir/library/<id>/<ver>/manifest.json
    const addCacheSub = (root) => {
      let rootReal = '';
      try { rootReal = fs.realpathSync(root); } catch (_) { return; }
      let idEnts = [];
      try { idEnts = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return; }
      for (const idEnt of idEnts) {
        if ((!idEnt.isDirectory() && !idEnt.isSymbolicLink()) || idEnt.name === 'library-thumbs') continue;
        const idDir = path.join(root, idEnt.name);
        let idReal = '';
        try { idReal = fs.realpathSync(idDir); } catch (_) { continue; }
        if (idReal !== rootReal && !idReal.startsWith(rootReal + path.sep)) continue;
        let verEnts = [];
        try { verEnts = fs.readdirSync(idDir, { withFileTypes: true }); } catch (_) { continue; }
        for (const vEnt of verEnts) {
          if (!vEnt.isDirectory() && !vEnt.isSymbolicLink()) continue;
          const dir = path.join(idDir, vEnt.name);
          let dirReal = '';
          try { dirReal = fs.realpathSync(dir); } catch (_) { continue; }
          if (dirReal !== rootReal && !dirReal.startsWith(rootReal + path.sep)) continue;
          const rd = readManifestFile(path.join(dir, 'manifest.json'));
          if (!rd.ok) continue;
          const m = parseManifest(rd.text);
          if (!m) continue;
          list.push({
            kind: 'manifest', origin: 'cache', id: m.id, name: m.name, version: m.version, updated_at: m.updated_at,
            dir, valid: true, error: '', manifest: m, priority: PRIORITY.cache, rootReal
          });
        }
      }
    };
    if (this.cacheDir) {
      addCacheSub(this.cacheDir);
      addCacheSub(path.join(this.cacheDir, 'library'));
    }
    return list;
  }

  /** 扫描全部候选（只读 manifest / 索引），不复制媒体 */
  scan() {
    const list = this._manifestCandidates();
    if (this.library) {
      for (const c of this.library.candidates()) {
        list.push({
          kind: 'library', origin: 'library', id: c.id, name: c.name, version: c.version,
          updated_at: c.updated_at, dir: '', valid: true, error: '', manifest: null, item: c.item,
          priority: PRIORITY.library
        });
      }
    }
    list.sort((a, b) => (PRIORITY[b.origin] || 0) - (PRIORITY[a.origin] || 0) || a.id.localeCompare(b.id) || cmpVersion(b.version, a.version));
    this._cands = list;
    this.lastScan = Date.now();
    this.available = this.listPackages();
    return list;
  }

  _pick(id, version, opts) {
    const o = opts || {};
    const all = this._cands || [];
    const nonCache = all.filter((c) => c.valid && c.id === id && c.origin !== 'cache');
    const cache = all.filter((c) => c.valid && c.id === id && c.origin === 'cache');
    const matchVer = (c) => !version || c.version === version;
    if (!version) {
      // 最新：优先非缓存来源；若只有缓存则由 last-good / 兜底链处理
      const picks = nonCache.filter(matchVer);
      picks.sort((a, b) => cmpVersion(b.version, a.version) || (b.priority - a.priority));
      return picks;
    }
    const picks = nonCache.filter(matchVer).sort((a, b) => b.priority - a.priority);
    if (o.includeCache) {
      const cp = cache.filter(matchVer).sort((a, b) => b.priority - a.priority);
      return picks.concat(cp);
    }
    return picks;
  }

  _allValid() { return (this._cands || []).filter((c) => c.valid); }

  /** 校验并准备：校验哈希后落本地缓存；返回带 urls 的 active 对象 */
  prepare(candidate, state) {
    if (candidate.kind === 'library') {
      if (!this.library) throw new Error('形象库未初始化');
      const res = this.library.prepare(candidate.item);
      return { ...res, sourceAvailable: true };
    }
    const m = candidate.manifest;
    if (!candidate.valid || !m) throw new Error(candidate.error || 'manifest 非法');
    const fromCache = candidate.origin === 'cache';
    const cachePackDir = fromCache ? candidate.dir : path.join(this.cacheDir, safeName(m.id), `${safeName(m.version)}-${sha256Text(JSON.stringify(m.files)).slice(0, 8)}`);
    fs.mkdirSync(cachePackDir, { recursive: true });
    // P0-3：以候选所属根（builtin/local/library/cache 各自 realpath）为边界，不因 junction 放宽
    let rootReal = candidate.rootReal || '';
    if (!rootReal) { try { rootReal = fs.realpathSync(candidate.dir); } catch (_) { rootReal = ''; } }
    const val = libValidators();
    const urls = {};
    const notes = [];
    const filesOut = {};
    for (const role of ROLES) {
      const f = m.files[role];
      if (!f) continue;
      try {
        const srcPath = path.join(candidate.dir, f.file);
        let srcReal;
        try { srcReal = fs.realpathSync(srcPath); } catch (_) { throw new Error(`缺少文件 ${f.file}`); }
        if (!rootReal || (srcReal !== rootReal && !srcReal.startsWith(rootReal + path.sep))) {
          throw new Error(`路径越界 ${f.file}（符号链接/junction 指向库根之外）`);
        }
        let st;
        try { st = fs.statSync(srcReal); } catch (_) { throw new Error(`无法读取 ${f.file}`); }
        if (!st.isFile()) throw new Error(`${f.file} 不是文件`);
        // P1-15：文件大小 / 图片尺寸 / 视频时长限制（扩展名已在 manifest 解析时校验）
        if (role === 'poster') {
          if (val.validateImage) { const v = val.validateImage(srcReal, st); if (!v.ok) throw new Error(v.reason); }
          else if (st.size > 12 * 1024 * 1024) throw new Error('图片过大');
        } else {
          if (val.validateVideo) { const v = val.validateVideo(srcReal, st); if (!v.ok) throw new Error(v.reason); }
          else if (st.size > 80 * 1024 * 1024) throw new Error('视频过大');
        }
        const cachePath = path.join(cachePackDir, f.file);
        let cacheOk = false;
        try { cacheOk = fs.existsSync(cachePath) && sha256File(cachePath) === f.sha256; } catch (_) { cacheOk = false; }
        if (!cacheOk) {
          const srcHash = sha256File(srcReal);
          if (srcHash !== f.sha256) throw new Error(`哈希不符 ${f.file}`);
          const tmp = cachePath + '.tmp';
          fs.copyFileSync(srcReal, tmp);
          try {
            if (sha256File(tmp) !== f.sha256) throw new Error(`复制校验失败 ${f.file}`);
            fs.renameSync(tmp, cachePath);
          } catch (e2) { try { fs.unlinkSync(tmp); } catch (_) {} throw e2; }
        }
        urls[role] = pathToFileURL(cachePath).href + '?h=' + f.sha256.slice(0, 8);
        filesOut[role] = { file: f.file, sha256: f.sha256 };
      } catch (e) {
        notes.push(`${role}: ${e.message || '不可用'}`);
        // 海报失败不立刻杀包：若视频可用则降级；视频失败跳过并在 quality.missing 中标注
        continue;
      }
    }
    if (!Object.keys(urls).length) throw new Error(notes.join('；') || '包内无可用媒体');
    const quality = qualityFromManifest(m, urls);
    quality.notes = notes;
    // P1-16：降级版（有角色失败/缺失）不覆盖旧的完整缓存 manifest，激活时也不更新 last-good
    const declaredCount = ROLES.filter((r) => m.files[r]).length;
    quality.degraded = notes.length > 0 || Object.keys(urls).length < declaredCount;
    // 缓存目录写入规范化 manifest（仅记录缓存内可用的角色），供离线时候选识别
    try {
      const mfPath = path.join(cachePackDir, 'manifest.json');
      let skipWrite = fromCache;
      if (!skipWrite && quality.degraded) {
        const old = readManifestFile(mfPath);
        if (old.ok) {
          const om = parseManifest(old.text);
          if (om) {
            const covers = Object.keys(filesOut).every((r) => om.files[r] && om.files[r].sha256 === filesOut[r].sha256);
            const oldCount = ROLES.filter((r) => om.files[r]).length;
            if (covers && oldCount > Object.keys(filesOut).length) skipWrite = true; // 保留旧完整缓存可回退
          }
        }
      }
      if (!skipWrite) {
        fs.writeFileSync(mfPath, JSON.stringify({
          schema: 1, id: m.id, name: m.name, version: m.version, updated_at: m.updated_at,
          description: m.description || '', files: filesOut
        }, null, 2) + '\n', 'utf8');
      }
    } catch (_) {}
    return {
      id: m.id, name: m.name, version: m.version, updated_at: m.updated_at,
      description: m.description || '', origin: candidate.origin === 'libraryManifest' ? 'library' : candidate.origin,
      dir: cachePackDir, urls, cached: true, files: filesOut, quality,
      sourceAvailable: !fromCache
    };
  }

  /**
   * 激活：请求包 → last-good → 内置(neutral 优先) → 任意缓存 → 占位。
   * 返回 active；fallbackReason 说明回退原因；_attemptErrors 记录每次失败原因（供 UI）。
   */
  activate(id, version, state) {
    this.requestedId = id || '';
    this.fallbackReason = '';
    this._attemptErrors = [];
    let chosen = null;
    let requestedOk = false;
    const errors = this._attemptErrors;
    const tryCands = (cands) => {
      for (const cand of cands) {
        try {
          return this.prepare(cand, state);
        } catch (e) {
          errors.push(`${cand.origin} ${cand.id}@${cand.version}: ${e.message || e}`);
        }
      }
      return null;
    };

    if (id) {
      const cands = this._pick(id, version || '');
      chosen = tryCands(cands);
      if (chosen) requestedOk = true;
      else if (!errors.length) errors.push(`未找到形象「${id}」${version ? '@' + version : ''}`);
    }

    if (!requestedOk) {
      const firstErr = errors[0] || '';
      // 2) last-good（携带版本，可用缓存）
      const lgId = state && state.packs && state.packs.lastGoodId;
      const lgVer = state && state.packs && state.packs.lastGoodVersion;
      const sameAsRequest = id && lgId === id && (!version || !lgVer || lgVer === version);
      if (lgId) {
        let lg = null;
        if (sameAsRequest) {
          // 同 id/版本的非缓存候选刚失败：只再试离线缓存副本，绝不因此跳过缓存直接回退内置/占位
          const cacheCands = (this._cands || []).filter((c) => c.valid && c.origin === 'cache' && c.id === lgId && (!lgVer || c.version === lgVer));
          lg = tryCands(cacheCands);
        } else {
          lg = tryCands(this._pick(lgId, lgVer || '', { includeCache: true }));
        }
        if (lg) {
          chosen = lg;
          this.fallbackReason = `${id ? `「${id}」不可用（${firstErr}），` : ''}已回退上一套「${lg.name}」${(lg.sourceAvailable === false || lg.origin === 'cache') ? '（本地缓存）' : ''}`;
        }
      }
      // 3) 内置包：neutral 优先
      if (!chosen) {
        const built = this._allValid().filter((c) => c.origin === 'builtin')
          .sort((a, b) => (a.id === 'neutral' ? 0 : 1) - (b.id === 'neutral' ? 0 : 1) || cmpVersion(b.version, a.version));
        const b = tryCands(built);
        if (b) {
          chosen = b;
          if (id) this.fallbackReason = `「${id}」不可用（${firstErr}），已回退内置「${b.name}」`;
        }
      }
      // 4) 其余任意缓存（非 lib-，避免误用旧形象库缓存顶替）
      if (!chosen) {
        const caches = this._allValid().filter((c) => c.origin === 'cache' && !/^lib-/.test(c.id));
        const c = tryCands(caches.slice(0, 8));
        if (c) {
          chosen = c;
          if (id) this.fallbackReason = `「${id}」不可用（${firstErr}），已回退本地缓存「${c.name}」`;
        }
      }
      if (!chosen) {
        chosen = { id: 'fallback', name: '占位海报', version: '0', updated_at: '', description: '', origin: 'fallback', dir: '', urls: {}, cached: false, files: {}, quality: { status: 'placeholder', missing: [], present: [], notes: [] }, sourceAvailable: false };
        if (!this.fallbackReason) this.fallbackReason = (id ? `「${id}」不可用：` : '') + (firstErr || '无可用形象包');
      }
    }

    this.active = chosen;
    // 只有请求包成功且未降级才更新 last-good（P1-16：降级版不覆盖 last-good）
    const isDegraded = !!(chosen.quality && chosen.quality.degraded === true);
    if (requestedOk && !isDegraded && state && state.packs && chosen.id !== 'fallback') {
      state.packs.lastGoodId = chosen.id;
      state.packs.lastGoodVersion = chosen.version;
      if (chosen.fingerprint) state.packs.lastGoodFingerprint = chosen.fingerprint;
    }
    return chosen;
  }

  /** P1-14：每次下发前复检 manifest 包 poster 的 realpath 仍在包根/库根内（库外符号链接返回空） */
  _safeThumb(c) {
    try {
      if (!c || !c.valid || !c.manifest || !c.manifest.files) return '';
      const pf = c.manifest.files.poster;
      if (!pf || !pf.file || !c.dir) return '';
      const abs = path.join(c.dir, pf.file);
      const real = fs.realpathSync(abs);
      const baseReal = c.rootReal || fs.realpathSync(c.dir);
      if (real === baseReal || real.startsWith(baseReal + path.sep)) return pathToFileURL(abs).href;
    } catch (_) {}
    return '';
  }

  /** 按包 id/version 找到候选后重新复检 thumbSrc（供每次下发 packSummary 使用） */
  recheckThumb(p) {
    if (!p) return '';
    const all = this._cands || [];
    const c = all.find((x) => x.valid && x.manifest && x.id === p.id && x.version === p.version)
      || all.find((x) => x.valid && x.manifest && x.id === p.id);
    return c ? this._safeThumb(c) : '';
  }

  rescan() { this.scan(); return this.available; }

  /** 给设置页/托盘/抽屉用的统一列表（manifest 包，不含 library 新结构项） */
  listPackages() {
    const all = this._cands || [];
    const seen = new Map();
    const nonCacheKeys = new Set();
    for (const c of all) if (c.origin !== 'cache' && c.valid) nonCacheKeys.add(`${c.id}@${c.version}`);
    for (const c of all) {
      if (c.origin === 'cache') {
        if (nonCacheKeys.has(`${c.id}@${c.version}`)) continue;
        if (/^lib-/.test(c.id)) continue; // 形象库缓存不作为独立卡片
        if (seen.has(`${c.id}@${c.version}`)) continue;
      }
      const key = `${c.id}@${c.version}`;
      if (seen.has(key)) continue;
      seen.set(key, c);
    }
    const out = [];
    for (const c of seen.values()) {
      if (c.kind === 'library') continue;
      let status = 'invalid';
      let missing = [];
      if (c.valid && c.manifest) {
        const declaredVideos = VIDEO_ROLES.filter((r) => c.manifest.files[r]);
        const declaredPoster = !!c.manifest.files.poster;
        if (!declaredVideos.length && declaredPoster) status = 'static';
        else if (declaredPoster && declaredVideos.length === 4) status = 'complete';
        else if (!declaredPoster && declaredVideos.length) status = 'video-only';
        else status = 'partial';
        missing = VIDEO_ROLES.filter((r) => !c.manifest.files[r] && declaredVideos.length > 0);
      }
      const thumbSrc = this._safeThumb(c);
      out.push({
        kind: 'manifest', id: c.id, name: c.name, version: c.version, updated_at: c.updated_at || '',
        origin: c.origin === 'libraryManifest' ? 'library' : c.origin, valid: c.valid,
        error: c.error || '', status: c.valid ? (c.origin === 'cache' ? 'cached' : status) : 'invalid',
        missing, reason: c.error || '', thumbSrc,
        hasPoster: !!(c.valid && c.manifest && c.manifest.files && c.manifest.files.poster)
      });
    }
    out.sort((a, b) => (a.valid === b.valid ? 0 : a.valid ? -1 : 1) || a.name.localeCompare(b.name, 'zh-Hans-CN') || cmpVersion(b.version, a.version));
    return out;
  }

  /** 导入 manifest 包目录：只复制 manifest 声明的媒体文件，不复制/执行任何脚本 */
  importFromDir(srcDir, state) {
    const dir = path.resolve(String(srcDir || ''));
    const mf = path.join(dir, 'manifest.json');
    const rd = readManifestFile(mf);
    if (!rd.ok) throw new Error(rd.error || '所选文件夹缺少 manifest.json');
    const v = validateManifestText(rd.text);
    const m = v.manifest;
    if (!m) throw new Error(v.error || 'manifest.json 格式非法');
    if (!this.localDir) throw new Error('未配置本地包目录');
    const dstDir = path.join(this.localDir, `${safeName(m.id)}@${safeName(m.version)}`);
    fs.mkdirSync(dstDir, { recursive: true });
    const realRoot = fs.realpathSync(dir);
    const val = libValidators();
    for (const role of ROLES) {
      const f = m.files[role];
      if (!f) continue;
      const src = path.join(dir, f.file);
      let real;
      try { real = fs.realpathSync(src); } catch (_) { throw new Error(`导入失败：缺少 ${f.file}`); }
      if (!real.startsWith(realRoot + path.sep)) throw new Error(`导入失败：${f.file} 路径越界（符号链接/junction 指向包目录之外）`);
      let st;
      try { st = fs.statSync(real); } catch (_) { throw new Error(`导入失败：无法读取 ${f.file}`); }
      if (!st.isFile()) throw new Error(`导入失败：${f.file} 不是文件`);
      // P1-15：大小/图片尺寸/视频时长限制
      if (role === 'poster') {
        if (val.validateImage) { const vv = val.validateImage(real, st); if (!vv.ok) throw new Error(`导入失败：${f.file} ${vv.reason}`); }
        else if (st.size > 12 * 1024 * 1024) throw new Error(`导入失败：${f.file} 过大`);
      } else {
        if (val.validateVideo) { const vv = val.validateVideo(real, st); if (!vv.ok) throw new Error(`导入失败：${f.file} ${vv.reason}`); }
        else if (st.size > 80 * 1024 * 1024) throw new Error(`导入失败：${f.file} 过大`);
      }
      if (sha256File(real) !== f.sha256) throw new Error(`导入失败：${f.file} 哈希不符`);
      const tmp = path.join(dstDir, f.file + '.tmp');
      fs.copyFileSync(real, tmp);
      fs.renameSync(tmp, path.join(dstDir, f.file));
    }
    fs.writeFileSync(path.join(dstDir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n', 'utf8');
    this.scan();
    return m;
  }
}

module.exports = { PackManager, parseManifest, validateManifestText, readManifestFile, sha256File, ROLES, VIDEO_ROLES, qualityFromManifest, cmpVersion, MAX_MANIFEST_BYTES };
