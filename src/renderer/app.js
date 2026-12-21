'use strict';
/* muse-desktop-widget v1.2 —— 渲染进程（只负责展示与本地交互，无网络请求） */
(function () {
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  const root = document.documentElement;

  const DEFAULT_POSTER = '../assets/packs/neutral/poster.webp';
  const STATUS_CLASSES = ['status-ready', 'status-running', 'status-paused', 'status-celebrating', 'phase-focus', 'phase-break', 'break-long'];
  const ROLE_LABEL = { idle: '待机', working: '工作', waking: '休息', milestone: '庆祝', poster: '主图' };
  const ORIGIN_LABEL = { library: '形象库', builtin: '内置', local: '本地导入', cache: '缓存', libraryManifest: '库内清单', fallback: '占位' };

  let view = null;
  let quota = null;
  let todos = null;
  let packsInfo = null;
  let initInfo = null;

  let editingTime = false;
  let editId = null;
  let deferOpenId = null;
  let drawerSig = '';
  let packSig = '';
  let packSelectSig = '';
  let settingsOpenPrev = false;
  let prevDemo = false;
  let prevDressOpen = false;
  let locateTodoId = null;
  let mainTodoLeaving = null;
  // bg01：主卡待办行的最近一次 HTML 签名。定时 view 推送（计时运行时高频）若内容未变就不重建 DOM，
  // 否则 mousedown→mouseup 之间按钮被 innerHTML 替换，真实鼠标单击的 click 事件会被吞掉（双击才生效）。
  let lastMainRowsHtml = null;
  let dragPreviewScale = 1;
  let handoffScale = 0;

  function roleLabel(r) { return ROLE_LABEL[r] || r; }
  function originLabel(o) { return ORIGIN_LABEL[o] || o || '—'; }

  // ---------------------------------------------------------------------------
  // 视频层（首帧真正出现前保留 poster；自动播放失败保持 poster，不空白）
  // ---------------------------------------------------------------------------
  const stage = $('stage');
  const posterEl = $('poster');
  const layers = { A: $('vidA'), B: $('vidB') };
  let activeLayer = 'A';
  let currentKey = null;
  let videoToken = 0;

  function videoKeyFor(v) {
    if (!v) return 'idle';
    if (v.status === 'celebrating') return 'milestone';
    if (v.status === 'running') return v.phase === 'break' ? 'waking' : 'working';
    return 'idle';
  }
  function showFallback() { stage.classList.add('fallback'); stage.classList.remove('video-ready'); }
  function clearFallback() { stage.classList.remove('fallback'); }
  function hideLayers() {
    for (const el of Object.values(layers)) { el.classList.remove('show'); try { el.pause(); } catch (_) {} }
    stage.classList.remove('video-ready');
  }
  function cancelVideoPending() {
    videoToken += 1;
    for (const el of Object.values(layers)) {
      el.oncanplay = null; el.onplaying = null; el.onerror = null;
      if (el._vfcCancel) { try { el.cancelVideoFrameCallback(el._vfcCancel); } catch (_) {} el._vfcCancel = null; }
    }
  }

  function setVideo(key) {
    if (!key || !view) return;
    const urls = (view.pack && view.pack.urls) || {};
    const url = urls[key] || null;
    const sig = key + '|' + (url || '');
    if (sig === currentKey) return;
    currentKey = sig;
    cancelVideoPending();
    const token = videoToken;
    const prevEl = layers[activeLayer];
    if (!url) { hideLayers(); showFallback(); return; }
    clearFallback();
    const nextEl = layers[activeLayer === 'A' ? 'B' : 'A'];
    let revealed = false;
    let vfcPending = false;
    let started = false;
    const reveal = () => {
      if (revealed || token !== videoToken) return;
      if (nextEl.error) return;
      // 必须真正在播放（已呈现帧）才隐藏 poster，暂停在 0 秒/解码慢时保持 poster
      if (nextEl.paused || nextEl.readyState < 2) return;
      revealed = true;
      nextEl.classList.add('show');
      stage.classList.add('video-ready');
      const oldPrev = prevEl;
      const oldSrc = oldPrev.getAttribute('data-src') || '';
      setTimeout(() => {
        // 仅清理仍是同一张旧画面的层：若 520ms 内该元素已被重新装填为新视频（快速切换/启动时序），
        // 绝不能隐藏或暂停它，否则会把刚显示的新视频误杀成空白（v1.2 冒烟定位）
        if (oldPrev !== nextEl && (oldPrev.getAttribute('data-src') || '') === oldSrc) {
          oldPrev.classList.remove('show');
          try { oldPrev.pause(); } catch (_) {}
          oldPrev.oncanplay = null; oldPrev.onplaying = null; oldPrev.onerror = null;
        }
      }, 520);
      activeLayer = activeLayer === 'A' ? 'B' : 'A';
    };
    const onFirstFrame = () => {
      if (token !== videoToken || revealed) return;
      vfcPending = false;
      reveal();
    };
    const attachFirstFrame = () => {
      if (token !== videoToken || revealed || vfcPending) return;
      if (typeof nextEl.requestVideoFrameCallback === 'function') {
        try {
          vfcPending = true;
          nextEl._vfcCancel = nextEl.requestVideoFrameCallback(() => { nextEl._vfcCancel = null; onFirstFrame(); });
          return;
        } catch (_) { vfcPending = false; }
      }
      reveal();
    };
    const start = (attempt = 0) => {
      if (token !== videoToken || revealed) return;
      if (!started) {
        // 只初始化一次：此前在 canplay 里反复 currentTime=0 会再次触发 canplay，形成自激循环，
        // 导致 readyState 卡在 1、工作视频永远不 reveal（v1.2 打包冒烟定位并修复）
        started = true;
        nextEl.oncanplay = null;
        try { if (nextEl.currentTime > 0.01) nextEl.currentTime = 0; } catch (_) {}
        try { nextEl.muted = true; } catch (_) {}
      }
      let p = null;
      try { p = nextEl.play(); } catch (_) { p = null; }
      if (p && typeof p.then === 'function') {
        p.then(() => { if (token === videoToken) attachFirstFrame(); })
          .catch(() => {
            // 自动播放被拦/被瞬时打断：保留 poster，并有限重试（不显示空白视频层）
            if (token !== videoToken || revealed || attempt >= 2) return;
            setTimeout(() => { if (token === videoToken && !revealed) start(attempt + 1); }, 240);
          });
      } else {
        attachFirstFrame();
      }
    };
    nextEl.oncanplay = () => { if (token === videoToken) start(); };
    nextEl.onplaying = () => { if (token === videoToken) attachFirstFrame(); };
    nextEl.onerror = () => {
      if (token !== videoToken) return;
      nextEl.oncanplay = null; nextEl.onplaying = null;
      nextEl.classList.remove('show');
      if (prevEl !== nextEl) prevEl.classList.remove('show');
      showFallback();
    };
    if (nextEl.getAttribute('data-src') !== url) {
      nextEl.setAttribute('data-src', url);
      nextEl.src = url;
      try { nextEl.load(); } catch (_) {}
    } else if (nextEl.readyState >= 2) {
      start();
    } else {
      try { nextEl.load(); } catch (_) {}
    }
  }

  function applyPack(v) {
    const p = v.pack || {};
    const urls = p.urls || {};
    const sig = [p.id, p.version, p.applySeq || 0, p.fallbackReason || '', p.sourceAvailable === false ? '0' : '1', JSON.stringify(urls)].join('|');
    if (sig === packSig) return;
    packSig = sig;
    const posterUrl = urls.poster || DEFAULT_POSTER;
    if (posterEl.getAttribute('src') !== posterUrl) posterEl.src = posterUrl;
    posterEl.onerror = () => {
      if (posterEl.getAttribute('src') !== DEFAULT_POSTER) posterEl.src = DEFAULT_POSTER;
    };
    // 提示条：回退原因 / 离线缓存 / 缺失动态
    const warn = $('packWarn');
    const q = p.quality || {};
    const miss = (q.missing || []).filter(Boolean);
    let warnText = '';
    let warnFull = '';
    if (p.sourceAvailable === false) {
      // 源文件不可用（形象库离线/更新失败）→ 当前显示本地缓存，优先提示「源文件暂不可用」
      warnText = '源文件暂不可用 · 离线';
      warnFull = p.fallbackReason ? `源文件暂不可用，正在使用本地缓存（${p.fallbackReason}）` : '源文件暂不可用，正在使用本地缓存';
    } else if (p.fallbackReason) { warnText = '形象包已回退'; warnFull = `已回退：${p.fallbackReason}`; }
    else if (q.status === 'video-only') { warnText = '缺主图 · 仅动态'; warnFull = '主图不可用，已用默认海报并播放动态（未整包拒用）'; }
    else if (miss.length) { warnText = '缺' + miss.map(roleLabel).join('、'); warnFull = `缺失动态：${miss.map(roleLabel).join('、')}（缺失状态回退主图）`; }
    warn.hidden = !warnText;
    warn.title = warnFull;
    warn.textContent = warnText;
    // 重置视频层，等待 setVideo 重新加载
    cancelVideoPending();
    currentKey = null;
    activeLayer = 'A';
    stage.classList.remove('video-ready', 'fallback');
    for (const el of Object.values(layers)) {
      el.oncanplay = null; el.onplaying = null; el.onerror = null;
      el.classList.remove('show');
      try { el.pause(); } catch (_) {}
      el.removeAttribute('data-src');
      el.removeAttribute('src');
    }
  }

  // 动画期暂停视频解码，降低合成负担
  function pauseVideos() { for (const el of Object.values(layers)) { try { el.pause(); } catch (_) {} } }
  function resumeVideos() {
    const shown = document.querySelector('.layer.show');
    if (shown && shown.getAttribute('data-src')) {
      const p = shown.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  }

  // ---------------------------------------------------------------------------
  // 音效
  // ---------------------------------------------------------------------------
  let audioCtx = null;
  function getCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  function playChime(completed) {
    try {
      const ctx = getCtx();
      const t0 = ctx.currentTime + 0.03;
      const notes = completed === 'break'
        ? [[523.25, 0.0], [659.25, 0.18], [783.99, 0.36]]
        : [[659.25, 0.0], [830.61, 0.15], [987.77, 0.30], [1318.51, 0.47]];
      const master = ctx.createGain();
      master.gain.value = 0.16;
      master.connect(ctx.destination);
      for (const [freq, at] of notes) {
        const start = t0 + at;
        const o1 = ctx.createOscillator(); o1.type = 'sine'; o1.frequency.value = freq;
        const g1 = ctx.createGain();
        g1.gain.setValueAtTime(0.0001, start);
        g1.gain.exponentialRampToValueAtTime(0.9, start + 0.012);
        g1.gain.exponentialRampToValueAtTime(0.0001, start + 1.15);
        o1.connect(g1); g1.connect(master); o1.start(start); o1.stop(start + 1.2);
        const o2 = ctx.createOscillator(); o2.type = 'sine'; o2.frequency.value = freq * 2;
        const g2 = ctx.createGain();
        g2.gain.setValueAtTime(0.0001, start);
        g2.gain.exponentialRampToValueAtTime(0.22, start + 0.01);
        g2.gain.exponentialRampToValueAtTime(0.0001, start + 0.6);
        o2.connect(g2); g2.connect(master); o2.start(start); o2.stop(start + 0.65);
      }
    } catch (_) { /* 无音频设备也不影响计时 */ }
  }
  function handleFx(payload) { playChime(payload && payload.completed ? payload.completed : 'focus'); }

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtClock(sec) { const s = Math.max(0, Math.floor(sec)); return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`; }
  function fmtDateTime(ts) {
    if (ts == null || ts === '') return '—';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function fmtPct(n) { if (!Number.isFinite(n)) return '—'; return Number.isInteger(n) ? String(n) : n.toFixed(1); }
  function planLabel(plan) {
    if (!plan) return '';
    const map = { free: '免费版', plus: 'Plus', pro: '专业版', team: '团队版', enterprise: '企业版' };
    return map[String(plan).toLowerCase()] || plan;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toLocalInput(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function fromLocalInput(val) {
    if (!val) return null;
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  function focusText(it) {
    const rounds = Number(it.focus_rounds) || 0;
    const mins = it.focus_minutes != null ? Number(it.focus_minutes) : (Number(it.focus_seconds) || 0) / 60;
    const m = Math.round(Math.max(0, mins || 0) * 10) / 10;
    return { rounds, minutes: m, text: `${rounds} 轮 · ${Number.isInteger(m) ? m : m.toFixed(1)} 分钟` };
  }

  // ---------------------------------------------------------------------------
  // 额度渲染（严格状态；演示模式不显示任何数值/时间）
  // ---------------------------------------------------------------------------
  function renderQuota() {
    const q = quota;
    const wrap = $('quota');
    if (!wrap || !q) return;
    const demo = !!(view && view.cfg.demoMode) || !!q.demoHidden || q.status === 'hidden';
    const hint = $('quotaStatusHint');
    if (demo) {
      wrap.classList.add('waiting');
      wrap.classList.remove('stale', 'incomplete');
      $('qPlan').textContent = '';
      $('qUsed').textContent = '—';
      const fill = $('qFill');
      fill.style.width = '0%'; fill.className = 'q-fill';
      $('qReset').textContent = '重置 —';
      $('qUpdated').textContent = '刷新 —';
      $('qSync').textContent = '演示模式';
      const badge = $('qStale');
      badge.hidden = true; badge.textContent = ''; badge.title = '';
      $('qDemo').textContent = '演示模式 · 额度与待办信息已隐藏';
      if (hint) { hint.textContent = '演示模式：额度数值与时间已隐藏'; hint.className = 'hint'; }
      return;
    }
    const has = !!q.hasData && Number.isFinite(q.usedPercent);
    const incomplete = !!q.incomplete;
    wrap.classList.toggle('waiting', !has);
    wrap.classList.toggle('stale', !!q.stale && has);
    wrap.classList.toggle('incomplete', incomplete);
    $('qPlan').textContent = q.plan ? planLabel(q.plan) : '';
    $('qUsed').textContent = has ? `已用 ${fmtPct(q.usedPercent)}%` : '—';
    const pct = has ? Math.max(0, Math.min(100, q.usedPercent)) : 0;
    const fill = $('qFill');
    fill.style.width = has ? pct + '%' : '0%';
    fill.className = 'q-fill' + (has && pct >= 90 ? ' hot' : (has && pct >= 70 ? ' warn' : ''));
    $('qReset').textContent = q.resetAt ? `重置 ${fmtDateTime(q.resetAt)}` : '重置 —';
    $('qUpdated').textContent = q.updatedAt ? `刷新 ${fmtDateTime(q.updatedAt)}` : '刷新 —';
    const badge = $('qStale');
    if (q.status === 'ok' && incomplete) {
      badge.hidden = false;
      badge.textContent = '不完整';
      badge.title = q.detail || '快照不完整：缺少 reset_at';
      badge.className = 'q-stale q-incomplete';
    } else if (q.status === 'ok') {
      badge.hidden = true; badge.textContent = ''; badge.title = ''; badge.className = 'q-stale';
    } else {
      const expiredNew = has && q.stale && /已过期/.test(q.detail || '');
      badge.hidden = false;
      badge.textContent = expiredNew ? '已过期' : '待更新';
      badge.title = q.detail || (q.stale ? '当前文件缺失/损坏/过期，显示上次成功值' : '尚无成功快照');
      badge.className = 'q-stale';
    }
    const expiredNewVal = has && q.status === 'stale' && q.stale && /已过期/.test(q.detail || '');
    const syncEl = $('qSync');
    if (q.status === 'ok') syncEl.textContent = incomplete ? '快照不完整' : '实时';
    else if (expiredNewVal) syncEl.textContent = '已过期快照';
    else if (q.status === 'stale') syncEl.textContent = '保留上次成功值';
    else syncEl.textContent = '从未成功更新';
    if (hint) {
      if (q.status === 'ok' && incomplete) hint.textContent = `快照不完整（${q.detail || '缺少 reset_at'}）· 已用 ${fmtPct(q.usedPercent)}% · 刷新 ${fmtDateTime(q.updatedAt)}`;
      else if (q.status === 'ok') hint.textContent = `正常 · 已用 ${fmtPct(q.usedPercent)}% · 刷新 ${fmtDateTime(q.updatedAt)}`;
      else if (expiredNewVal) hint.textContent = `已过期（${q.detail || 'updated_at 过旧'}，仍显示最新可用数值）`;
      else if (q.status === 'stale') hint.textContent = `待更新（${q.detail || '文件异常'}，保留上次成功值）`;
      else hint.textContent = `待更新（${q.detail || '尚无成功快照'}）`;
    }
  }

  // ---------------------------------------------------------------------------
  // 视图渲染
  // ---------------------------------------------------------------------------
  function renderTime(v) {
    if (editingTime) return;
    $('time').textContent = fmtClock(v.remainingSec);
  }

  // ---------------------------------------------------------------------------
  // v1.3 主窗口直显待办（2~3 条可勾选，排序：专注中置顶 → 逾期优先 → 优先级 → due → created）
  // ---------------------------------------------------------------------------
  function toMsAny(v) {
    if (v == null) return 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
  }
  function mainDueLabel(it, now) {
    const d = toMsAny(it.due_at) || toMsAny(it.remind_at);
    if (!d) return { text: '', cls: '' };
    if (d <= now) {
      const diff = now - d;
      let txt;
      if (diff >= 86400000) txt = `逾期 ${Math.floor(diff / 86400000)} 天`;
      else if (diff >= 3600000) txt = `逾期 ${Math.floor(diff / 3600000)} 小时`;
      else txt = `逾期 ${Math.max(1, Math.floor(diff / 60000))} 分钟`;
      return { text: txt, cls: 'overdue' };
    }
    const a = new Date(d), b = new Date(now);
    const sameDay = a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay) return { text: '今天', cls: 'today' };
    return { text: `${a.getMonth() + 1}/${a.getDate()}`, cls: '' };
  }
  function mainTodoSorted(items, activeId, now) {
    const rank = { high: 0, normal: 1, low: 2 };
    const open = (items || []).filter((it) => it && it.status === 'open');
    const active = activeId ? open.find((it) => it.id === activeId) : null;
    const rest = open.filter((it) => !active || it.id !== active.id);
    const dueOf = (it) => toMsAny(it.due_at) || toMsAny(it.remind_at) || 0;
    const isOverdue = (it) => { const d = dueOf(it); return !!d && d <= now; };
    rest.sort((a, b) => {
      const oa = isOverdue(a) ? 0 : 1, ob = isOverdue(b) ? 0 : 1;
      if (oa !== ob) return oa - ob;
      const da = dueOf(a), db = dueOf(b);
      if (oa === 0 && da !== db) return da - db; // 逾期组内 due 升序
      const pa = rank[a.priority] == null ? 1 : rank[a.priority];
      const pb = rank[b.priority] == null ? 1 : rank[b.priority];
      if (pa !== pb) return pa - pb;
      if (da !== db) return (da || 9e15) - (db || 9e15);
      return toMsAny(a.created_at) - toMsAny(b.created_at);
    });
    return active ? [active].concat(rest) : rest;
  }
  function renderMainTodos(v) {
    const rowsEl = $('todoRows');
    const emptyEl = $('todoEmptyLine');
    const box = $('todoBox');
    const allText = $('todoAllText');
    const moreEl = $('todoMore');
    const dueEl = $('todoAllDue');
    if (!rowsEl || !v) return;
    // 仅在行内容真正变化（增删/重排/标题/优先级/到期/专注中/淡出态）时重建行 DOM，保持勾选框节点稳定
    const setMainRows = (html) => {
      if (lastMainRowsHtml === html) return;
      rowsEl.innerHTML = html;
      lastMainRowsHtml = html;
    };
    const demo = !!(v.cfg && v.cfg.demoMode);
    const tier = v.cfg && v.cfg.tier === 'compact' ? 'compact' : 'standard';
    const t = v.todo || { openCount: 0, dueCount: 0 };
    const items = (todos && Array.isArray(todos.items)) ? todos.items : [];
    const openAll = items.filter((it) => it && it.status === 'open');
    const openCount = openAll.length;
    dueEl.hidden = !(t.dueCount > 0);
    dueEl.textContent = `到期 ${t.dueCount}`;
    if (demo) {
      // 演示模式：不渲染待办行与勾选框，只显示打码计数（P1-13：不露准确条数）
      setMainRows('');
      rowsEl.hidden = true;
      emptyEl.hidden = true;
      box.classList.remove('is-empty');
      moreEl.hidden = true;
      const demoHasOpen = !!(t && t.hasOpen) || openAll.some((x) => x && x.status === 'open');
      allText.textContent = demoHasOpen ? '今日待办 · •• 项（演示模式）' : '今日待办 · 0 项（演示模式）';
      return;
    }
    if (!openCount) {
      setMainRows('');
      rowsEl.hidden = true;
      emptyEl.hidden = false;
      box.classList.add('is-empty');
      moreEl.hidden = true;
      allText.textContent = '全部待办';
      return;
    }
    box.classList.remove('is-empty');
    emptyEl.hidden = true;
    rowsEl.hidden = false;
    const now = Date.now();
    const sorted = mainTodoSorted(items, v.todo ? v.todo.activeId : null, now);
    const limit = tier === 'compact' ? 1 : 3;
    const shown = sorted.slice(0, limit);
    const rowsHtml = shown.map((it) => {
      const active = v.todo && v.todo.activeId === it.id;
      const p = ['high', 'normal', 'low'].includes(it.priority) ? it.priority : 'normal';
      const due = mainDueLabel(it, now);
      const leaving = mainTodoLeaving === it.id ? ' leaving' : '';
      return `<div class="mt-item p-${p}${active ? ' active' : ''}${leaving}" data-id="${esc(it.id)}">
        <button class="mt-cbx" type="button" data-act="mcomplete" data-id="${esc(it.id)}" title="标记完成" aria-label="标记完成"></button>
        <span class="mt-dot p-${p}" aria-hidden="true"></span>
        <span class="mt-main">${active ? '<span class="mt-cur">专注中</span>' : ''}<span class="mt-title" title="${esc(it.title)}">${esc(it.title)}</span></span>
        ${due.text ? `<span class="mt-due ${due.cls}">${esc(due.text)}</span>` : ''}
      </div>`;
    }).join('');
    setMainRows(rowsHtml);
    const restCount = openCount - shown.length;
    moreEl.hidden = restCount <= 0;
    moreEl.textContent = restCount > 0 ? `还有 ${restCount} 条` : '';
    allText.textContent = tier === 'compact'
      ? (openCount > 1 ? `全部待办 · 共 ${openCount} 条` : '全部待办')
      : `全部待办 · ${openCount}`;
  }
  function bindMainTodos() {
    const rows = $('todoRows');
    if (!rows) return;
    rows.addEventListener('click', async (e) => {
      if (!view || view.cfg.demoMode) return;
      const btn = e.target.closest('[data-act="mcomplete"]');
      if (btn) {
        e.preventDefault(); e.stopPropagation();
        const id = btn.dataset.id;
        if (mainTodoLeaving === id) return;
        mainTodoLeaving = id;
        const row = btn.closest('.mt-item');
        if (row) row.classList.add('leaving');
        // 行淡出后提交完成；下一条由主进程推送的 todos:update 自动补位，不触碰计时器
        await new Promise((r) => setTimeout(r, 170));
        let res = null;
        try { res = await window.muse.todosComplete(id); } catch (_) { res = null; }
        mainTodoLeaving = null;
        if (!res || !res.ok) { if (row) row.classList.remove('leaving'); if (view) renderMainTodos(view); }
        return;
      }
      const row = e.target.closest('.mt-item');
      if (row) {
        e.preventDefault();
        locateTodoId = row.dataset.id;
        if (view.ui.drawerOpen) renderDrawer(true);
        else window.muse.cmd('drawer:open');
      }
    });
  }

  function renderView(v) {
    view = v;
    const prevDocked = body.classList.contains('docked');
    const wasDemo = body.classList.contains('demo-mode');

    // 状态 / 阶段 class
    body.classList.remove(...STATUS_CLASSES, 'edge-left', 'edge-right', 'edge-top');
    body.classList.add('phase-' + v.phase, 'status-' + v.status);
    if (v.phase === 'break' && v.breakLong) body.classList.add('break-long');
    body.classList.toggle('docked', v.ui.dockState === 'docked');
    if (v.ui.dockEdge) body.classList.add('edge-' + v.ui.dockEdge);
    body.classList.toggle('demo-mode', !!v.cfg.demoMode);
    body.classList.toggle('drawer-full', !!v.ui.drawerOpen);
    body.classList.toggle('settings-full', !!v.ui.settingsOpen);
    body.classList.toggle('dress-full', !!v.ui.dressOpen);
    if (v.cfg.demoMode && !wasDemo) { editId = null; deferOpenId = null; }
    if (!v.ui.settingsOpen) settingsOpenPrev = false;

    // v1.3 两档固定模板：按 tier 切换独立模板（标准 340 / 紧凑 260），不再做 220~520 连续等比缩放
    const tier = (v.cfg && v.cfg.tier === 'compact') ? 'compact' : 'standard';
    body.classList.toggle('tier-standard', tier === 'standard');
    body.classList.toggle('tier-compact', tier === 'compact');
    // P1-15：小工作区 fitScale 生效（整体按比例缩放 #root，卡片不截断）
    const fitRaw = Number(v.cfg && v.cfg.fitScale);
    const fit = Number.isFinite(fitRaw) && fitRaw > 0 && fitRaw < 1 ? fitRaw : 1;
    const dockedNow = v.ui.dockState === 'docked';
    const rootBox = $('root');
    if (rootBox) {
      if (dockedNow || fit >= 1) {
        rootBox.style.width = '';
        rootBox.style.height = '';
        rootBox.style.transform = '';
      } else {
        const baseW = tier === 'compact' ? 260 : 340;
        const baseH = tier === 'compact' ? 412 : 576;
        rootBox.style.transformOrigin = 'top left';
        rootBox.style.width = (baseW + 24) + 'px';
        rootBox.style.height = (baseH + 24) + 'px';
        rootBox.style.transform = `scale(${fit})`;
      }
    }
    root.style.setProperty('--s', String(dockedNow ? 1 : fit));
    const wrap = $('cardWrap');
    if (!body.classList.contains('animating') && !body.classList.contains('restoring') && !body.classList.contains('previewing') && v.ui.dockState !== 'docked' && !prevDocked) {
      if (wrap.style.opacity === '0') { wrap.style.transform = ''; wrap.style.opacity = ''; }
    }

    // 状态胶囊
    const chipText = $('chipText');
    if (v.status === 'celebrating') chipText.textContent = v.longBreakSuggested ? '建议长休息' : '完成 ✨';
    else if (v.status === 'running') {
      if (v.phase === 'focus') chipText.textContent = '专注中';
      else chipText.textContent = v.breakLong ? '长休息中' : '休息中';
    } else if (v.status === 'paused') chipText.textContent = '已暂停';
    else chipText.textContent = (v.phase === 'break' && v.breakLong) ? '长休息' : '待机';

    // 倒计时与进度
    renderTime(v);
    $('tFill').style.width = (Math.max(0, Math.min(1, v.progress)) * 100).toFixed(1) + '%';

    // 阶段切换
    const displayPhase = v.status === 'celebrating' ? (v.completedPhase || v.phase) : v.phase;
    $('tabFocus').classList.toggle('on', displayPhase === 'focus');
    $('tabBreak').classList.toggle('on', displayPhase === 'break');

    // 轮次 / 长休息提示
    const cycle = $('cycle');
    if (v.cfg.demoMode) {
      // P1-18：演示模式主卡同样不显示轮次计数
      cycle.textContent = v.status === 'celebrating' ? '完成一轮，休息一下' : '';
    } else if (v.status === 'celebrating') {
      cycle.textContent = v.longBreakSuggested
        ? `连续 ${v.cycleCount} 轮 · 建议长休息 ${Math.round(v.cfg.longBreakMinutes)} 分钟`
        : '完成一轮，休息一下';
    } else if (v.cycleCount > 0) {
      cycle.textContent = `已完成 ${v.cycleCount} 轮`;
    } else {
      cycle.textContent = '';
    }

    // 主按钮
    const running = v.status === 'running';
    $('icPlay').style.display = running ? 'none' : 'block';
    $('icPause').style.display = running ? 'block' : 'none';
    $('btnMain').title = running ? '暂停' : (v.status === 'paused' ? '继续' : '开始');
    $('btnMain').disabled = v.status === 'celebrating';

    // 时间编辑禁用态（庆祝中不可编辑且不取消庆祝；v1.4.1 运行中锁定编辑但不暂停，轻提示「暂停后可修改」）
    const timeEl = $('time');
    const celebrating = v.status === 'celebrating';
    const runningNow = v.status === 'running';
    if (editingTime && runningNow) endTimeEdit(); // 极端路径：外部/托盘启动计时时退出编辑，运行中不可改时长
    if (!runningNow) hideTimeHint();
    timeEl.classList.toggle('disabled', celebrating);
    timeEl.classList.toggle('locked', runningNow && !celebrating);
    timeEl.title = celebrating
      ? '完成庆祝中，暂不可修改时长'
      : (runningNow ? '计时运行中，暂停后可修改' : '点击修改当前阶段默认时长（00:01 - 599:59）');

    // 置顶 / 演示 / 换装 / 设置 / 收起
    $('btnPin').classList.toggle('active', !!v.cfg.alwaysOnTop);
    $('btnPin').title = v.cfg.alwaysOnTop ? '置顶显示：已开启（点击关闭）' : '置顶显示：已关闭（点击开启）';
    $('btnDemo').classList.toggle('active', !!v.cfg.demoMode);
    $('btnDemo').title = v.cfg.demoMode ? '演示/勿扰模式：已开启（点击关闭）' : '演示/勿扰模式（隐藏额度与待办标题）';
    $('btnDress').classList.toggle('active', !!v.ui.dressOpen);
    $('btnDress').title = v.ui.dressOpen ? '换装（点击收起换装抽屉）' : '换装（打开形象库小图抽屉）';
    $('btnGear').classList.toggle('active', !!v.ui.settingsOpen);
    $('btnCollapse').classList.toggle('hidden', !(v.ui.hasDock && v.ui.dockState !== 'docked'));

    // 主卡直显待办 + 贴边细条徽标（演示模式不露准确计数）
    const t = v.todo || { openCount: 0, dueCount: 0, activeId: null, activeTitle: '', activeRounds: 0, activeMinutes: 0 };
    const demoNow = !!v.cfg.demoMode;
    const demoHasOpen = demoNow ? ((todos && Array.isArray(todos.items)) ? todos.items.some((x) => x && x.status === 'open') : !!t.hasOpen) : false;
    const openNum = demoNow ? 0 : (Number(t.openCount) || 0);
    body.classList.toggle('todo-due', !demoNow && t.dueCount > 0);
    renderMainTodos(v);
    const badge = $('tabBadge');
    const hasOpen = demoNow ? demoHasOpen : openNum > 0;
    badge.hidden = !hasOpen;
    badge.textContent = demoNow ? (hasOpen ? '••' : '0') : (openNum > 99 ? '99+' : String(openNum));
    $('tabDue').hidden = demoNow || !(t.dueCount > 0);

    // 额度（演示模式由主进程脱敏 + 渲染端隐藏）
    renderQuota();

    // 形象包与视频
    applyPack(v);
    setVideo(videoKeyFor(v));

    // 抽屉 / 设置 / 换装 可见性与内容
    $('drawer').hidden = !v.ui.drawerOpen;
    renderDrawer(false);
    $('settings').hidden = !v.ui.settingsOpen;
    if (v.ui.settingsOpen) syncSettings(!settingsOpenPrev);
    settingsOpenPrev = !!v.ui.settingsOpen;
    renderDress(false);
    if (v.ui.dressOpen && !prevDressOpen) {
      setTimeout(() => {
        const s = $('dressSearch');
        if (s && view && view.ui.dressOpen && document.activeElement === body) { try { s.focus(); } catch (_) {} }
      }, 0);
    }
    prevDressOpen = !!v.ui.dressOpen;
    prevDemo = !!v.cfg.demoMode;
  }

  // ---------------------------------------------------------------------------
  // 贴边动画（窗口只在起止改 bounds，中间为 CSS transform/opacity；带序号防旧回调）
  // ---------------------------------------------------------------------------
  const animMetrics = [];
  window.__animMetrics = animMetrics;
  let animBusy = false;
  let dockAnimActiveSeq = 0;

  function onDockAnim(d) {
    if (!d || !view) return;
    const wrap = $('cardWrap');
    const ms = Math.max(60, Number(d.ms) || 180);
    const s = 1; // v1.3 两档固定模板：wrap 尺寸即档位尺寸，动画只做缩放预览
    const edge = d.edge || view.ui.dockEdge || 'left';
    const seq = d.seq != null ? Number(d.seq) : dockAnimActiveSeq + 1;
    dockAnimActiveSeq = seq;
    wrap.style.transformOrigin = edge === 'right' ? '100% 50%' : (edge === 'top' ? '50% 0%' : '0% 50%');
    body.classList.add('animating');
    pauseVideos();
    const fromS = d.type === 'collapse' ? s : s * 0.12;
    const toS = d.type === 'collapse' ? s * 0.12 : s;
    const fromO = d.type === 'collapse' ? 1 : 0.12;
    const toO = d.type === 'collapse' ? 0.15 : 1;

    const m = { seq, type: d.type, ms, frames: 0, maxGap: 0, dropped: 0, t0: performance.now() };
    let last = performance.now();
    let rafId = 0;
    let done = false;
    let anim = null;
    const loop = (tt) => {
      m.frames += 1;
      const gap = tt - last;
      if (m.frames > 1) {
        if (gap > m.maxGap) m.maxGap = gap;
        if (gap > 25) m.dropped += 1;
      }
      last = tt;
      if (!done) rafId = requestAnimationFrame(loop);
    };
    rafId = requestAnimationFrame(loop);

    const finish = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(rafId);
      try { if (anim) anim.cancel(); } catch (_) {}
      if (seq !== dockAnimActiveSeq) { animBusy = false; return; } // 旧动画：不干扰新动画
      body.classList.remove('animating');
      if (d.type === 'collapse') {
        // 保持隐藏直到主进程把窗口缩成细条（避免中间闪一帧整卡）
        wrap.style.transform = `scale(${s * 0.12})`;
        wrap.style.opacity = '0';
      } else {
        wrap.style.transform = '';
        wrap.style.opacity = '';
        resumeVideos();
      }
      m.duration = Math.round(performance.now() - m.t0);
      animMetrics.push(m);
      if (animMetrics.length > 100) animMetrics.shift();
      animBusy = false;
      try { window.muse.animDone({ type: d.type, seq }); } catch (_) {}
    };

    animBusy = true;
    try {
      anim = wrap.animate([
        { transform: `scale(${fromS})`, opacity: fromO },
        { transform: `scale(${toS})`, opacity: toO }
      ], { duration: ms, easing: 'cubic-bezier(.32,.72,.28,1)', fill: 'forwards' });
      anim.onfinish = finish;
      anim.oncancel = () => { if (!done) finish(); };
    } catch (_) {
      finish();
      return;
    }
    setTimeout(finish, ms + 100);
  }

  // 档位切换：主进程只 setBounds 一次，渲染端做一次 CSS 缩放过渡
  let resizeAnimCleanup = null;
  function onResizeAnim(d) {
    if (!d || !view) return;
    if (d.type !== 'restore' && d.type !== 'tier') return;
    const wrap = $('cardWrap');
    const toS = 1;
    let fromS = Number(d.from);
    if (!Number.isFinite(fromS) || fromS <= 0) fromS = toS;
    // P1-16：若刚由拖拽预览交接，起始 scale = 新档基准比 × 预览 scale，视觉连续无跳变
    if (handoffScale > 0) fromS *= handoffScale;
    handoffScale = 0;
    if (Math.abs(fromS - toS) < 0.004) { wrap.style.transform = ''; wrap.classList.remove('restoring'); body.classList.remove('previewing', 'resizing'); dragPreviewScale = 1; return; }
    if (resizeAnimCleanup) { resizeAnimCleanup(); resizeAnimCleanup = null; }
    body.classList.remove('previewing');
    wrap.style.transition = 'none';
    wrap.style.transform = `scale(${fromS})`;
    void wrap.offsetWidth;
    wrap.style.transition = '';
    wrap.classList.add('restoring');
    wrap.style.transform = '';
    const cleanup = () => {
      wrap.classList.remove('restoring');
      wrap.style.transition = '';
      wrap.style.transform = '';
      body.classList.remove('previewing');
      dragPreviewScale = 1;
      handoffScale = 0;
      wrap.removeEventListener('transitionend', te);
      resizeAnimCleanup = null;
    };
    const te = (e) => { if (e.target === wrap) cleanup(); };
    wrap.addEventListener('transitionend', te);
    resizeAnimCleanup = cleanup;
    setTimeout(() => { if (resizeAnimCleanup === cleanup) cleanup(); }, 420);
  }

  // v1.3 拖拽边缘：只做 scale 预览（不逐帧改窗口尺寸）；松手后主进程吸附最近档 + setBounds 一次
  function onResizePreview(d) {
    if (!d || !view) return;
    const wrap = $('cardWrap');
    if (d.reset) {
      // P1-16：迟滞区/未越阈值松手，从当前预览 scale 缓动回弹到 1（不瞬跳）
      const cur = Number.isFinite(dragPreviewScale) && dragPreviewScale > 0 ? dragPreviewScale : 1;
      if (resizeAnimCleanup) { resizeAnimCleanup(); resizeAnimCleanup = null; }
      body.classList.remove('previewing', 'resizing');
      wrap.style.transition = 'none';
      wrap.style.transform = `scale(${cur})`;
      void wrap.offsetWidth;
      wrap.style.transition = '';
      wrap.classList.add('restoring');
      wrap.style.transform = '';
      const cleanup = () => {
        wrap.classList.remove('restoring');
        wrap.style.transition = '';
        wrap.style.transform = '';
        dragPreviewScale = 1;
        handoffScale = 0;
        wrap.removeEventListener('transitionend', te);
        if (resizeAnimCleanup === cleanup) resizeAnimCleanup = null;
      };
      const te = (e) => { if (e.target === wrap) cleanup(); };
      wrap.addEventListener('transitionend', te);
      resizeAnimCleanup = cleanup;
      setTimeout(() => { if (resizeAnimCleanup === cleanup) cleanup(); }, 360);
      return;
    }
    if (d.handoff) {
      const sc = Number(d.scale);
      const oldW = d.fromTier === 'compact' ? 260 : 340;
      const newW = d.targetTier === 'compact' ? 260 : 340;
      const ratio = oldW && newW ? oldW / newW : 1;
      if (Number.isFinite(sc) && Math.abs(sc - 1) >= 0.004) {
        handoffScale = sc; // onResizeAnim 以 新档基准比 × 预览 scale 作为起始 scale
        wrap.style.transition = 'none';
        wrap.style.transform = `scale(${sc * ratio})`; // 窗口已切到新档尺寸：先按新旧档比例折算，视觉连续
      } else {
        handoffScale = 0;
      }
      return;
    }
    const sc = Number(d.scale);
    if (!Number.isFinite(sc)) return;
    dragPreviewScale = sc;
    wrap.style.transition = 'none';
    wrap.style.transform = `scale(${sc})`;
    body.classList.add('previewing', 'resizing');
    const tip = $('rzBR');
    if (tip) tip.title = `松手吸附：${d.targetTier === 'compact' ? '紧凑档 260' : '标准档 340'}（双击切换档位）`;
  }

  // ---------------------------------------------------------------------------
  // 时间内联编辑（预填当前阶段默认时长；庆祝中禁用；同值 Enter 不改默认时长）
  // ---------------------------------------------------------------------------
  const timeEl = $('time');
  const timeInput = $('timeInput');

  function phaseDefaultSeconds(v) {
    if (!v) return 1500;
    if (v.phase === 'break') return Math.round((v.breakLong ? Number(v.cfg.longBreakMinutes) : Number(v.cfg.breakMinutes)) * 60);
    return Math.round(Number(v.cfg.focusMinutes) * 60);
  }
  function parseTimeText(str) {
    const m = /^\s*(\d{1,3}):([0-5]\d)\s*$/.exec(String(str || ''));
    if (!m) return null;
    const total = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
    if (total < 1 || total > 35999) return null;
    return total;
  }
  // v1.4.1：轻提示（计时运行中点击数字不进入编辑、不暂停计时，只提示「暂停后可修改」）
  let timeHintTimer = 0;
  function showTimeHint(text) {
    const el = $('timeHint');
    if (!el) return;
    el.textContent = text || '暂停后可修改';
    el.hidden = false;
    void el.offsetWidth; // 重触发过渡
    el.classList.add('show');
    clearTimeout(timeHintTimer);
    timeHintTimer = setTimeout(() => { el.classList.remove('show'); el.hidden = true; }, 1800);
  }
  function hideTimeHint() {
    clearTimeout(timeHintTimer);
    const el = $('timeHint');
    if (el) { el.classList.remove('show'); el.hidden = true; }
  }
  function startTimeEdit() {
    if (!view || editingTime) return;
    if (view.status === 'celebrating') return; // 庆祝中不进入编辑，不取消庆祝
    // v1.4.1：计时运行中禁止点击数字进入编辑（不暂停计时），只给轻提示；未开始/暂停/停止后可修改
    if (view.status === 'running') { showTimeHint('暂停后可修改'); return; }
    hideTimeHint();
    window.muse.cmd('pin');
    editingTime = true;
    timeInput.value = fmtClock(phaseDefaultSeconds(view)); // 预填阶段默认时长，而非剩余时间
    timeInput.classList.remove('invalid');
    timeEl.hidden = true;
    timeInput.hidden = false;
    if (view.ui.drawerOpen) window.muse.cmd('drawer:close');
    if (view.ui.settingsOpen) window.muse.cmd('settings:close');
    if (view.ui.dressOpen) window.muse.cmd('dress:close');
    timeInput.focus();
    timeInput.select();
  }
  async function commitTimeEdit() {
    if (!editingTime) return;
    if (view && view.status === 'running') { endTimeEdit(); return; } // 防御：运行中不落盘修改
    const sec = parseTimeText(timeInput.value);
    if (sec == null) { timeInput.classList.add('invalid'); return; }
    const phase = view ? view.phase : 'focus';
    try {
      const res = await window.muse.setDuration(phase, sec);
      if (res && res.ok) endTimeEdit();
      else timeInput.classList.add('invalid');
    } catch (_) { timeInput.classList.add('invalid'); }
  }
  function cancelTimeEdit() { if (editingTime) endTimeEdit(); }
  function endTimeEdit() {
    editingTime = false;
    timeInput.hidden = true;
    timeEl.hidden = false;
    timeInput.classList.remove('invalid');
    if (view) renderTime(view);
  }

  // ---------------------------------------------------------------------------
  // 待办抽屉
  // ---------------------------------------------------------------------------
  function itemDueInfo(it, now) {
    const remind = it.remind_at ? new Date(it.remind_at).getTime() : null;
    const due = it.due_at ? new Date(it.due_at).getTime() : null;
    const t = (remind != null ? remind : null) ?? due;
    const isOverdue = it.status === 'open' && t != null && t <= now;
    return { remind, due, t, overdue: isOverdue, dueText: due ? fmtDateTime(due) : '', remindText: remind ? fmtDateTime(remind) : '' };
  }

  function renderDrawer(force) {
    if (!view) return;
    const drawerEl = $('drawer');
    if (!view.ui.drawerOpen) {
      drawerEl.hidden = true;
      // 演示/勿扰：抽屉关闭时也把上次遗留的真实待办文本从 DOM 清掉，避免隐藏节点残留标题
      if (view.cfg.demoMode) {
        if (drawerSig !== '__demo_closed__') {
          const tl = $('todoList');
          if (tl) tl.innerHTML = '<div class="todo-mask-note">演示模式：待办内容已隐藏</div>';
          const foot = $('todoSyncFoot');
          if (foot) foot.textContent = '演示模式';
          drawerSig = '__demo_closed__';
        }
      } else {
        drawerSig = '';
      }
      return;
    }
    drawerEl.hidden = false;
    if (!todos) return;
    const activeId = view.todo ? view.todo.activeId : null;
    const sig = JSON.stringify([
      todos.items, todos.lastSyncAt, todos.inboxUpdatedAt, todos.inboxError, todos.syncError,
      view.cfg.demoMode, activeId, editId, deferOpenId, view.stats ? view.stats.today : null
    ]);
    if (!force && sig === drawerSig) return;
    drawerSig = sig;

    const demo = !!view.cfg.demoMode;
    const now = Date.now();
    const openItems = todos.items.filter((x) => x.status === 'open');
    const doneItems = todos.items.filter((x) => x.status === 'done');
    $('drawerCount').textContent = demo ? '••' : String(openItems.length);
    $('quickAdd').hidden = demo;
    const qErrEl = $('quickAddErr');
    if (qErrEl && demo) { qErrEl.hidden = true; qErrEl.textContent = ''; }

    const pLabel = { high: '高', normal: '中', low: '低' };
    const renderItem = (it) => {
      const due = itemDueInfo(it, now);
      const active = it.id === activeId && it.status === 'open';
      const title = demo ? '••••（演示模式）' : it.title;
      const tags = demo ? '' : (it.tags || []).map((tg) => `<span class="tag">#${esc(tg)}</span>`).join('');
      const dateTag = demo ? '' : (
        due.overdue
          ? `<span class="tag due overdue">${it.remind_at && due.remind <= now ? '提醒 ' : '到期 '}${esc(due.dueText || due.remindText)}</span>`
          : (it.due_at ? `<span class="tag due">截止 ${esc(due.dueText)}</span>` : '')
          + (it.remind_at && !(due.overdue) ? `<span class="tag due">提醒 ${esc(due.remindText)}</span>` : '')
      );
      const ft = focusText(it);
      const rounds = (ft.rounds || ft.minutes > 0) ? `<span class="tag rounds">${esc(ft.text)}</span>` : '';
      // P1-18：演示模式不展示优先级/标签/轮次/时间
      const meta = demo ? '' : `<span class="tag p-${esc(it.priority)}">${pLabel[it.priority] || '中'}</span>${tags}${dateTag}${rounds}`;
      const acts = demo ? '' : (it.status === 'open'
        ? `<button class="act ${active ? 'on' : ''}" data-act="select" data-id="${esc(it.id)}" title="${active ? '取消当前专注任务' : '设为当前专注任务'}">◎</button>
           <button class="act" data-act="edit" data-id="${esc(it.id)}" title="编辑优先级/标签/时间">✎</button>
           <button class="act" data-act="defer" data-id="${esc(it.id)}" title="延后">⏰</button>
           <button class="act del" data-act="delete" data-id="${esc(it.id)}" title="删除">✕</button>`
        : `<button class="act" data-act="reopen" data-id="${esc(it.id)}" title="恢复为未完成">↺</button>
           <button class="act del" data-act="delete" data-id="${esc(it.id)}" title="删除">✕</button>`);
      let extra = '';
      if (!demo && editId === it.id) {
        extra += `<div class="todo-edit" data-edit-id="${esc(it.id)}">
          <div class="er"><label>标题</label><input class="fi ed-title" type="text" maxlength="120" value="${esc(it.title)}" /></div>
          <div class="er"><label>优先级</label>
            <select class="fi fi-sel ed-priority">
              <option value="high"${it.priority === 'high' ? ' selected' : ''}>高</option>
              <option value="normal"${it.priority === 'normal' ? ' selected' : ''}>中</option>
              <option value="low"${it.priority === 'low' ? ' selected' : ''}>低</option>
            </select>
            <label class="lbl-tags">标签</label><input class="fi ed-tags" type="text" placeholder="逗号分隔" value="${esc((it.tags || []).join(','))}" />
          </div>
          <div class="er"><label>截止</label><input class="fi ed-due" type="datetime-local" value="${toLocalInput(it.due_at)}" /></div>
          <div class="er"><label>提醒</label><input class="fi ed-remind" type="datetime-local" value="${toLocalInput(it.remind_at)}" /></div>
          <div class="er"><button class="mini-btn primary" data-act="saveEdit" data-id="${esc(it.id)}">保存</button><button class="mini-btn" data-act="cancelEdit" data-id="${esc(it.id)}">取消</button></div>
        </div>`;
      }
      if (!demo && deferOpenId === it.id) {
        extra += `<div class="defer-menu">
          <button data-act="defer10" data-id="${esc(it.id)}">延后 10 分钟</button>
          <button data-act="defer1h" data-id="${esc(it.id)}">延后 1 小时</button>
          <button data-act="deferTomorrow" data-id="${esc(it.id)}">延后到明天 09:00</button>
        </div>`;
      }
      return `<div class="todo-item${active ? ' active' : ''}${due.overdue ? ' overdue' : ''}${it.status === 'done' ? ' done' : ''}" data-id="${esc(it.id)}">
        <div class="todo-main">
          <button class="todo-cbx" data-act="${it.status === 'open' ? 'complete' : 'reopen'}" data-id="${esc(it.id)}"${demo ? ' disabled' : ''} title="${demo ? '演示模式已锁定写操作' : (it.status === 'open' ? '标记完成' : '恢复未完成')}">${it.status === 'open' ? '' : '✓'}</button>
          <div class="todo-body" data-id="${esc(it.id)}" title="${demo ? '演示模式' : '点击设为当前专注任务'}">
            <div class="todo-title">${esc(title)}${active && !demo ? ' <span class="todo-cur">· 当前</span>' : ''}</div>
            ${meta ? `<div class="todo-meta">${meta}</div>` : ''}
          </div>
          <div class="todo-acts">${acts}</div>
        </div>${extra}
      </div>`;
    };

    let html = '';
    if (!openItems.length && !doneItems.length) {
      html = demo
        ? '<div class="todo-empty">演示模式 · 待办标题与到期时间已隐藏</div>'
        : '<div class="todo-empty">今天还没有待办～<br/>在上面输入标题回车就能快速添加</div>';
    } else {
      html += openItems.map(renderItem).join('');
      if (doneItems.length) {
        html += `<div class="todo-done-head">已完成 · ${demo ? '••' : doneItems.length}</div>` + doneItems.map(renderItem).join('');
      }
    }
    $('todoList').innerHTML = html;
    // 点击主卡待办行：定位到抽屉中对应条目
    if (!demo && locateTodoId) {
      const targetId = locateTodoId;
      locateTodoId = null;
      try {
        const rowEl = $('todoList').querySelector(`.todo-item[data-id="${CSS.escape(targetId)}"]`);
        if (rowEl) {
          rowEl.classList.add('locate');
          rowEl.scrollIntoView({ block: 'center' });
        }
      } catch (_) {}
    }

    const statsV = view.stats || { today: { rounds: 0, minutes: 0 } };
    $('todoStatsFoot').textContent = demo ? '演示模式 · 轮次统计已隐藏' : `今日 ${statsV.today.rounds} 轮 · ${statsV.today.minutes} 分钟`;
    const syncText = todos.lastSyncAt ? `同步 ${fmtDateTime(todos.lastSyncAt)}` : '尚未同步';
    if (demo) {
      $('todoSyncFoot').textContent = '演示模式 · 已隐藏待办内容';
      $('todoSyncFoot').title = '';
    } else if (todos.syncError) {
      // P0-1：同步异常时明确标注，不宣称同步成功
      $('todoSyncFoot').textContent = '待办同步异常·保留上次';
      $('todoSyncFoot').title = `${todos.inboxError || 'todos-inbox.json 异常'}；已保留上次成功合并的任务，恢复后自动重新合并`;
    } else {
      $('todoSyncFoot').textContent = syncText;
      $('todoSyncFoot').title = todos.inboxMissing ? 'inbox 文件暂缺' : (todos.inboxError || (todos.inboxUpdatedAt ? `inbox 更新于 ${fmtDateTime(todos.inboxUpdatedAt)}` : ''));
    }
  }

  async function addTodoFromQuick() {
    if (view && view.cfg.demoMode) return;
    const input = $('todoAddInput');
    const errEl = $('quickAddErr');
    const title = input.value.trim();
    if (!title) {
      input.classList.add('invalid');
      input.focus();
      if (errEl) { errEl.hidden = false; errEl.textContent = '请输入待办标题（已保留输入）'; }
      return;
    }
    const priority = $('todoAddPriority').value;
    let res = null;
    try { res = await window.muse.todosAdd({ title, priority }); }
    catch (e) { res = { ok: false, error: (e && e.message) || '添加失败' }; }
    const added = !!(res && res.ok && res.result && res.state && Array.isArray(res.state.items)
      && res.state.items.some((x) => x && x.id === res.result.id));
    if (added) {
      input.value = '';
      input.classList.remove('invalid');
      if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
      input.focus();
    } else {
      // P0-1：写盘失败/未进列表不得假成功：明确报错且保留输入
      input.classList.add('invalid');
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = (res && res.error) || '添加失败：待办未写入，请重试（已保留输入）';
      }
      input.focus();
    }
  }

  function bindTodoDrawer() {
    $('btnTodoAdd').addEventListener('click', addTodoFromQuick);
    $('todoAddInput').addEventListener('input', () => {
      const input = $('todoAddInput');
      input.classList.remove('invalid');
      const errEl = $('quickAddErr');
      if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
    });
    $('todoAddInput').addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); addTodoFromQuick(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); window.muse.cmd('drawer:close'); }
    });
    const list = $('todoList');
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.closest('.todo-edit')) {
        e.preventDefault();
        const row = e.target.closest('.todo-edit');
        const btn = row.querySelector('[data-act="saveEdit"]');
        if (btn) saveTodoEdit(btn.dataset.id, row);
      } else if (e.key === 'Escape') {
        e.preventDefault(); editId = null; renderDrawer(true);
      }
    });
    list.addEventListener('click', async (e) => {
      if (!view) return;
      const demo = !!view.cfg.demoMode;
      // P1-17：演示模式全面锁定写操作（复选框已 disabled，这里再兜底拦截）
      if (demo) return;
      const actBtn = e.target.closest('[data-act]');
      if (!actBtn) {
        const bodyEl = e.target.closest('.todo-body');
        if (bodyEl && !demo) {
          const id = bodyEl.dataset.id;
          await window.muse.todosSelect(view.todo.activeId === id ? null : id);
        }
        return;
      }
      const act = actBtn.dataset.act;
      const id = actBtn.dataset.id;
      if (act === 'complete') await window.muse.todosComplete(id);
      else if (act === 'reopen') await window.muse.todosReopen(id);
      else if (act === 'select') await window.muse.todosSelect(view.todo.activeId === id ? null : id);
      else if (act === 'delete') { if (editId === id) editId = null; if (deferOpenId === id) deferOpenId = null; await window.muse.todosDelete(id); }
      else if (act === 'edit') { editId = editId === id ? null : id; deferOpenId = null; renderDrawer(true); if (editId) { const inp = list.querySelector(`[data-edit-id="${CSS.escape(id)}"] .ed-title`); if (inp) { inp.focus(); inp.select(); } } }
      else if (act === 'defer') { deferOpenId = deferOpenId === id ? null : id; editId = null; renderDrawer(true); }
      else if (act === 'defer10') { deferOpenId = null; await window.muse.todosDefer(id, '10m'); }
      else if (act === 'defer1h') { deferOpenId = null; await window.muse.todosDefer(id, '1h'); }
      else if (act === 'deferTomorrow') { deferOpenId = null; await window.muse.todosDefer(id, 'tomorrow'); }
      else if (act === 'saveEdit') { const row = actBtn.closest('.todo-edit'); await saveTodoEdit(id, row); }
      else if (act === 'cancelEdit') { editId = null; deferOpenId = null; renderDrawer(true); }
    });
  }

  async function saveTodoEdit(id, row) {
    if (!row || (view && view.cfg.demoMode)) return;
    const title = row.querySelector('.ed-title').value.trim();
    if (!title) { const el = row.querySelector('.ed-title'); el.classList.add('invalid'); el.focus(); return; }
    const patch = {
      title,
      priority: row.querySelector('.ed-priority').value,
      tags: row.querySelector('.ed-tags').value,
      due_at: fromLocalInput(row.querySelector('.ed-due').value),
      remind_at: fromLocalInput(row.querySelector('.ed-remind').value)
    };
    const res = await window.muse.todosUpdate(id, patch);
    if (res && res.ok) { editId = null; renderDrawer(true); }
  }

  // ---------------------------------------------------------------------------
  // 换装抽屉（形象库小图、状态徽标、搜索/排序/键盘、切换中、失败保留、离线缓存）
  // ---------------------------------------------------------------------------
  const dressState = {
    search: '', sort: 'updated', switchingKey: null, error: null,
    focusFull: '',
    cards: new Map(), pendingSig: '', lastSig: ''
  };
  const thumbUrls = new Map();
  const thumbJobs = new Set();

  function statusOf(it) {
    if (!it) return { cls: 'invalid', label: '未知' };
    if (it.offline || it.status === 'offline-cache') return { cls: 'offline', label: '离线缓存' };
    if (it.status === 'syncing') return { cls: 'syncing', label: '同步中' };
    if (it.valid === false || it.status === 'invalid') return { cls: 'invalid', label: '损坏' };
    switch (it.status) {
      case 'complete': return { cls: 'complete', label: '完整' };
      case 'static': return { cls: 'static', label: '静态' };
      case 'partial': return { cls: 'partial', label: '不完整' };
      case 'video-only': return { cls: 'video-only', label: '仅动态' };
      case 'cached': return { cls: 'complete', label: '缓存' };
      case 'placeholder': return { cls: 'static', label: '占位' };
      default: return { cls: 'partial', label: it.status || '未知' };
    }
  }
  function missingText(it) {
    const st = statusOf(it);
    if (st.cls === 'static' || st.cls === 'complete' || st.cls === 'syncing' || st.cls === 'offline') return '';
    const miss = (it.missing || []).filter(Boolean).map(roleLabel);
    if (!miss.length) return '';
    return '缺' + miss.join('、');
  }
  function thumbOf(obj) {
    if (!obj) return '';
    return thumbUrls.get(obj.thumbKey) || obj.thumbUrl || obj.thumbSrc || '';
  }
  function findDressItem(key) {
    const items = (packsInfo && Array.isArray(packsInfo.items)) ? packsInfo.items : [];
    return items.find((x) => x.key === key) || null;
  }
  function dressItems() {
    const all = (packsInfo && Array.isArray(packsInfo.items)) ? packsInfo.items.slice() : [];
    const q = dressState.search.trim().toLowerCase();
    let list = all;
    if (q) {
      list = list.filter((it) => String(it.name || '').toLowerCase().includes(q)
        || String(it.fullName || '').toLowerCase().includes(q)
        || String(it.version || '').toLowerCase().includes(q));
    }
    const rank = (it) => {
      const st = statusOf(it);
      if (it.current) return 0;
      if (st.cls === 'invalid' || st.cls === 'syncing') return 2;
      return 1;
    };
    if (dressState.sort === 'name') {
      list.sort((a, b) => rank(a) - rank(b)
        || String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN')
        || String(a.fullName || '').localeCompare(String(b.fullName || ''), 'zh-Hans-CN'));
    } else {
      list.sort((a, b) => rank(a) - rank(b)
        || (Number(b.updatedMs) || 0) - (Number(a.updatedMs) || 0)
        || String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN'));
    }
    return list;
  }
  function cardSig(it) {
    const st = statusOf(it);
    const sw = dressState.switchingKey === it.key;
    const err = dressState.error && dressState.error.key === it.key ? dressState.error.msg : '';
    return JSON.stringify([
      it.key, it.name, it.fullName, it.version, it.updatedMs || 0, it.updated_at || '',
      st.cls, st.label, missingText(it), it.ambiguous || [], it.notes || [], it.error || '',
      it.current ? 1 : 0, it.selectable ? 1 : 0, it.offline ? 1 : 0, it.origin || '',
      thumbOf(it), it.thumbKey || '', sw ? 1 : 0, err, it.focus_rounds || 0
    ]);
  }
  function cardReason(it) {
    const st = statusOf(it);
    const sw = dressState.switchingKey === it.key;
    if (sw) return { cls: 'switching', text: '切换中…' };
    if (dressState.error && dressState.error.key === it.key) return { cls: 'failed', text: `切换失败：${dressState.error.msg}（已保留当前形象）` };
    if (st.cls === 'invalid') return { cls: 'bad', text: `损坏：${it.error || (it.errors && it.errors[0]) || '媒体不可用'}` };
    if (st.cls === 'syncing') return { cls: 'wait', text: '同步中：文件仍在写入，稳定后自动纳入' };
    if (st.cls === 'offline') return { cls: 'wait', text: '源文件暂不可用，正在使用本地缓存' };
    if (it.ambiguous && it.ambiguous.length) return { cls: 'wait', text: it.ambiguous[0] };
    if (it.notes && it.notes.length) return { cls: 'wait', text: String(it.notes[0]) };
    if (it.status === 'static') return { cls: 'wait', text: '仅静态主图，无动态（缺失状态回退主图）' };
    if (st.cls === 'partial' && missingText(it)) return { cls: 'wait', text: `${missingText(it)}（缺失状态回退主图）` };
    if (st.cls === 'video-only') return { cls: 'wait', text: '无主图，仅动态（主图位置用默认海报）' };
    return null;
  }
  function cardHtml(it) {
    const demo = !!(view && view.cfg && view.cfg.demoMode);
    const st = statusOf(it);
    const dis = demo || !it.selectable || st.cls === 'invalid' || st.cls === 'syncing' || st.cls === 'offline';
    const sw = !demo && dressState.switchingKey === it.key;
    const thumb = demo ? '' : thumbOf(it);
    const cachedThumb = !!(it.thumbUrl || thumbUrls.get(it.thumbKey));
    const needThumb = !demo && !!(thumb && it.thumbKey && !cachedThumb && it.thumbSrc);
    const miss = demo ? '' : missingText(it);
    const amb = demo ? 0 : (it.ambiguous && it.ambiguous.length);
    const reason = demo ? null : cardReason(it);
    const isCurrent = !demo && !!it.current;
    const classes = ['dress-card'];
    if (isCurrent) classes.push('current');
    if (dis) classes.push('disabled');
    if (sw) classes.push('switching');
    const badges = [
      `<span class="badge b-${st.cls}">${esc(st.label)}</span>`,
      miss ? `<span class="badge b-partial">${esc(miss)}</span>` : '',
      amb ? `<span class="badge b-warn" title="${esc((it.ambiguous || []).join('；'))}">有歧义</span>` : '',
      demo ? '' : `<span class="badge b-origin">${esc(originLabel(it.origin))}</span>`
    ].filter(Boolean).join('');
    const timeText = demo ? '更新时间已隐藏' : (it.updatedMs || it.updated_at ? `更新 ${fmtDateTime(it.updatedMs || it.updated_at)}` : '更新时间未知');
    const thumbInner = thumb
      ? `<img class="dress-thumb-img" loading="lazy" decoding="async" alt="" src="${esc(thumb)}" data-thumb-key="${esc(it.thumbKey || '')}" data-need-thumb="${needThumb ? '1' : '0'}" />`
      : `<span class="dress-thumb-ph">${demo ? '••' : (st.cls === 'syncing' ? '…' : (st.cls === 'invalid' ? '!' : (st.cls === 'offline' ? '缓存' : '无图')))}</span>`;
    const subText = demo ? '演示模式已隐藏' : `${it.fullName || it.name || ''}${it.version ? ` · ${it.version}` : ''}`;
    return `<div class="${classes.join(' ')}" role="option" aria-selected="${isCurrent ? 'true' : 'false'}" data-key="${esc(it.key)}" data-full="${esc(demo ? '' : (it.fullName || it.name || ''))}" ${dis ? 'tabindex="-1"' : 'tabindex="0"'} title="${esc(demo ? '••••（演示模式）' : (it.fullName || it.name || ''))}">
      <div class="dress-thumb">
        ${thumbInner}
        ${isCurrent ? '<span class="dress-ribbon">当前</span>' : ''}
      </div>
      <div class="dress-info">
        <div class="dress-name-row"><span class="dress-name">${esc(it.name || '未命名')}</span>${isCurrent ? '<span class="dress-now">当前</span>' : ''}</div>
        <div class="dress-sub">${esc(subText)}</div>
        <div class="dress-badges">${badges}</div>
        <div class="dress-meta"><span class="dress-time">${esc(timeText)}</span>${sw ? '<span class="dress-switch-tag">切换中…</span>' : ''}</div>
        ${reason ? `<div class="dress-reason ${reason.cls}">${esc(reason.text)}</div>` : ''}
      </div>
    </div>`;
  }

  function attachThumbLoader(img, key) {
    if (!img || !key || thumbJobs.has(key) || thumbUrls.has(key)) return;
    img.addEventListener('error', () => {
      thumbJobs.add(key);
      const c = img.closest('.dress-card, .pending-item');
      if (c) c.classList.add('thumb-broken');
      img.hidden = true;
    }, { once: true });
    img.addEventListener('load', () => {
      if (thumbJobs.has(key) || thumbUrls.has(key)) return;
      thumbJobs.add(key);
      try {
        const w0 = img.naturalWidth || 0, h0 = img.naturalHeight || 0;
        if (!w0 || !h0) return;
        const MAXW = 240;
        const sc = Math.min(1, MAXW / w0);
        const w = Math.max(8, Math.round(w0 * sc));
        const h = Math.max(8, Math.round(h0 * sc));
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        const cx = cv.getContext('2d');
        cx.fillStyle = '#ffffff'; cx.fillRect(0, 0, w, h);
        cx.drawImage(img, 0, 0, w, h);
        const dataUrl = cv.toDataURL('image/jpeg', 0.82);
        window.muse.librarySaveThumb({ key, dataUrl }).then((res) => {
          if (res && res.ok && res.url) {
            thumbUrls.set(key, res.url);
            const sel = `img[data-thumb-key="${key}"]`;
            for (const el of document.querySelectorAll(sel)) {
              el.src = res.url;
              el.dataset.needThumb = '0';
            }
            const it = findDressItem && ((packsInfo && packsInfo.items) || []).find((x) => x.thumbKey === key);
            if (it) it.thumbUrl = res.url;
            for (const p of (packsInfo && packsInfo.pending) || []) for (const c of p.candidates || []) if (c.thumbKey === key) c.thumbUrl = res.url;
            renderDress(false);
          }
        }).catch(() => {});
      } catch (_) { /* 解码/画布失败：保留占位，不影响切换 */ }
    }, { once: true });
  }

  function syncPending(demo) {
    const wrap = $('dressPendingWrap');
    const pend = (packsInfo && Array.isArray(packsInfo.pending)) ? packsInfo.pending : [];
    if (!pend.length) {
      wrap.hidden = true;
      if (dressState.pendingSig !== '') { $('dressPending').innerHTML = ''; dressState.pendingSig = ''; }
      return;
    }
    wrap.hidden = false;
    const n = pend.reduce((a, p) => a + ((p.candidates && p.candidates.length) || 0), 0);
    $('dressPendingSum').textContent = demo
      ? '待选候选 · •• 组 / •• 张（演示模式已隐藏）'
      : `待选候选 · ${pend.length} 组 / ${n} 张（仅展示，不参与换装）`;
    const sig = JSON.stringify(pend.map((p) => [p.key, p.name, p.fullName, p.note || '', (p.candidates || []).map((c) => [c.name, c.thumbKey || '', thumbOf(c)])]));
    if (sig === dressState.pendingSig) return;
    dressState.pendingSig = sig;
    const box = $('dressPending');
    box.innerHTML = pend.map((p) => {
      const cands = (p.candidates || []).map((c) => {
        const th = thumbOf(c);
        const need = !!(th && c.thumbKey && !(c.thumbUrl || thumbUrls.get(c.thumbKey)) && c.thumbSrc);
        return `<figure class="pending-item"><div class="pending-thumb">${th ? `<img loading="lazy" decoding="async" alt="" src="${esc(th)}" data-thumb-key="${esc(c.thumbKey || '')}" data-need-thumb="${need ? '1' : '0'}" />` : '<span class="dress-thumb-ph">无图</span>'}</div><figcaption>${esc(c.name)}</figcaption></figure>`;
      }).join('');
      return `<div class="pending-group"><div class="pending-name" title="${esc(p.fullName || p.name || '')}">${esc(p.name || p.fullName || '')}</div><div class="pending-thumbs">${cands || '<span class="hint">暂无可用小图</span>'}</div></div>`;
    }).join('');
    for (const img of box.querySelectorAll('img[data-need-thumb="1"]')) {
      const k = img.dataset.thumbKey;
      if (k) attachThumbLoader(img, k);
    }
  }

  function renderDress(force) {
    if (!view) return;
    const el = $('dress');
    if (!view.ui.dressOpen) { el.hidden = true; dressState.lastSig = ''; dressState.focusFull = ''; return; }
    el.hidden = false;
    const demo = !!view.cfg.demoMode;
    // 搜索/排序控件（不抢焦点，不覆盖用户正在输入的内容）
    const sortEl = $('dressSort');
    if (document.activeElement !== sortEl && sortEl.value !== dressState.sort) sortEl.value = dressState.sort;
    const searchEl = $('dressSearch');
    if (document.activeElement !== searchEl && searchEl.value !== dressState.search) searchEl.value = dressState.search;

    const listEl = $('dressList');
    const list = dressItems();
    const prevScroll = listEl.scrollTop;
    const oldEmpty = listEl.querySelector('.dress-empty');
    if (oldEmpty) oldEmpty.remove();
    const ae = document.activeElement;
    const focusedCard = ae && ae.closest ? ae.closest('.dress-card') : null;
    const activeInList = !!(focusedCard && listEl.contains(focusedCard));
    const focusKey = activeInList ? focusedCard.dataset.key : null;
    const focusFull = activeInList
      ? (focusedCard.dataset.full || focusedCard.getAttribute('title') || '')
      : (dressState.focusFull || '');
    // 窗口未处于系统焦点时 focus() 可能不触发 focusin：每次重绘都把当前/记忆的卡片名落回状态，供节点替换（同步中→完整）后还原焦点
    if (focusFull) dressState.focusFull = focusFull;
    // 窗口未处于系统焦点时 focus() 可能不触发 focusin：每次重绘都把当前/记忆的卡片名落回状态，供节点替换（同步中→完整）后还原焦点
    if (focusFull) dressState.focusFull = focusFull;
    // 只有焦点原本在卡片上，或焦点因上一次自动刷新替换/禁用节点而落回 body 时才恢复（用户点到别处不抢焦点）
    const focusLostToAuto = !activeInList && !!focusFull && (!ae || ae === document.body || ae === document.documentElement || listEl.contains(ae));
    const hadListFocus = activeInList || focusLostToAuto;
    const focusIdx = activeInList ? Array.from(listEl.querySelectorAll('.dress-card')).indexOf(focusedCard) : -1;

    const keep = new Set();
    let cursor = listEl.firstElementChild;
    for (const it of list) {
      keep.add(it.key);
      const sig = cardSig(it);
      let rec = dressState.cards.get(it.key);
      let fresh = false;
      if (!rec || rec.sig !== sig) {
        const tpl = document.createElement('template');
        tpl.innerHTML = cardHtml(it).trim();
        const node = tpl.content.firstElementChild;
        if (rec && rec.node) {
          if (cursor === rec.node) cursor = node; // 旧节点将被原位替换：游标同步指向新节点，避免引用已脱离的节点
          if (rec.node.parentNode === listEl) listEl.replaceChild(node, rec.node);
        }
        rec = { sig, node };
        dressState.cards.set(it.key, rec);
        fresh = true;
        if (node.dataset && focusKey && it.key === focusKey) rec.wasFocused = true;
      }
      if (cursor === rec.node) {
        cursor = cursor.nextElementSibling;
      } else {
        const before = cursor && cursor.parentNode === listEl ? cursor : null;
        listEl.insertBefore(rec.node, before);
      }
      if (fresh) {
        const img = rec.node.querySelector('img.dress-thumb-img');
        if (img && img.dataset.needThumb === '1' && img.dataset.thumbKey) attachThumbLoader(img, img.dataset.thumbKey);
      }
    }
    for (const [k, rec] of Array.from(dressState.cards)) {
      if (!keep.has(k)) {
        if (rec.node && rec.node.parentNode === listEl) listEl.removeChild(rec.node);
        dressState.cards.delete(k);
      }
    }
    listEl.scrollTop = prevScroll;

    // 键盘焦点保持（节点被替换/移动/删除时尽量不丢）
    if (hadListFocus) {
      let target = null;
      if (focusKey && dressState.cards.has(focusKey)) target = dressState.cards.get(focusKey).node;
      if (!target && focusFull) {
        // 卡片原地更新（版本/ID 变化）时按文件夹名找到同一项的新节点，保持键盘焦点不丢
        const same = list.find((x) => (x.fullName || x.name || '') === focusFull);
        if (same && dressState.cards.has(same.key)) target = dressState.cards.get(same.key).node;
      }
      if (!target && list.length) {
        const idx = Math.max(0, Math.min(list.length - 1, focusIdx));
        const rec = dressState.cards.get(list[idx].key);
        target = rec ? rec.node : null;
      }
      if (target && listEl.contains(target)) {
        if (target.getAttribute('tabindex') !== '-1') {
          try { target.focus({ preventScroll: true }); } catch (_) { try { target.focus(); } catch (_) {} }
        }
        // 目标暂时不可聚焦（如正在同步中）→ 保留 focusFull，待其恢复为可切换卡片后的下一次刷新再还原
      } else if (!focusFull) {
        try { searchEl.focus(); } catch (_) {}
      }
    }

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'dress-empty';
      const total = (packsInfo && Array.isArray(packsInfo.items)) ? packsInfo.items.length : 0;
      let msg;
      if (dressState.search.trim()) msg = `没有匹配「${dressState.search.trim()}」的形象，试试其它关键词或清空搜索`;
      else if (!packsInfo || !packsInfo.libraryConfigured) msg = total
        ? '尚未设置形象库：点击右上角「形象库…」选择含多套形象的「形象素材库」根目录；下方仍可使用已有 manifest 形象包。'
        : '尚未设置形象库且没有可用形象包：点击右上角「形象库…」选择「形象素材库」根目录，或在设置页导入 manifest 包。';
      else if (packsInfo.counts && packsInfo.counts.syncing) msg = '形象库正在同步中，稳定后会自动出现在这里…';
      else msg = '形象库当前没有可用形象（新放入的形象会在数秒内自动出现）';
      empty.textContent = msg;
      listEl.appendChild(empty);
    }

    // 错误条（若错误指向已不在选项中的条目——例如无来源的缓存副本已被清理——不再保留悬空提示）
    if (dressState.error && dressState.error.key && !findDressItem(dressState.error.key)) dressState.error = null;
    const errEl = $('dressErr');
    if (dressState.error) {
      const it = dressState.error.key ? findDressItem(dressState.error.key) : null;
      errEl.hidden = false;
      errEl.textContent = `切换失败${it ? `（${it.name}）` : ''}：${dressState.error.msg}。已保留当前形象。`;
    } else {
      errEl.hidden = true;
      errEl.textContent = '';
    }

    // 头部数量 / 底部状态
    const items = (packsInfo && Array.isArray(packsInfo.items)) ? packsInfo.items : [];
    const counts = (packsInfo && packsInfo.counts) || {};
    $('dressCount').textContent = demo ? '••' : String(list.length);
    let foot = demo ? '共 •• 套（演示模式已隐藏）' : `共 ${items.length} 套`;
    if (!demo && dressState.search.trim()) foot += ` · 匹配 ${list.length}`;
    const extra = [];
    if (!demo) {
      if (counts.static) extra.push(`静态 ${counts.static}`);
      if (counts.partial) extra.push(`不完整 ${counts.partial}`);
      if (counts.invalid) extra.push(`损坏 ${counts.invalid}`);
      if (counts.syncing) extra.push(`同步中 ${counts.syncing}`);
    }
    if (extra.length) foot += ` · ${extra.join(' / ')}`;
    $('dressFoot').textContent = foot;
    let foot2 = '';
    if (demo) foot2 = '演示模式：形象库路径、名称与计数已隐藏';
    else if (!packsInfo || !packsInfo.libraryConfigured) foot2 = '未设置形象库';
    else if (packsInfo.scanning || counts.syncing) foot2 = '同步中…';
    else if (packsInfo.lastScanAt) foot2 = `扫描 ${fmtDateTime(packsInfo.lastScanAt)}`;
    if (!demo && packsInfo && packsInfo.fallbackReason) foot2 = `已回退：${packsInfo.fallbackReason}`;
    $('dressFoot2').textContent = foot2;
    $('dressFoot2').title = demo ? '演示模式' : (packsInfo && packsInfo.libraryRoot ? '形象库只读（不写入任何文件）' : '');

    syncPending(demo);

    // 抽屉整体签名（用于测试/调试，不参与 DOM 重建判断）
    dressState.lastSig = JSON.stringify([items.map((x) => [x.key, x.version, x.current ? 1 : 0, statusOf(x).label]), dressState.search, dressState.sort]).slice(0, 4096);
  }

  async function activateDressCard(it) {
    if (!it || !view || dressState.switchingKey) return;
    if (it.current) return;
    const st = statusOf(it);
    if (!it.selectable || st.cls === 'invalid' || st.cls === 'syncing' || st.cls === 'offline') {
      let msg;
      if (st.cls === 'invalid') msg = `损坏：${it.error || '媒体不可用'}`;
      else if (st.cls === 'syncing') msg = '同步中：文件仍在写入，稳定后再切换';
      else if (st.cls === 'offline') msg = '源文件暂不可用：暂不能切换，可继续使用当前本地缓存';
      else msg = it.error || '该条目暂不可用';
      dressState.error = { key: it.key, msg };
      renderDress(true);
      return;
    }
    dressState.switchingKey = it.key;
    dressState.error = null;
    renderDress(true);
    let res = null;
    try {
      // 切换不重启、不重置计时/待办/额度；主进程先完整校验并写入缓存，成功后才提交配置
      res = await window.muse.packsActivate(it.id, it.version || '');
    } catch (e) {
      res = { ok: false, error: (e && e.message) || '切换请求失败' };
    }
    if (dressState.switchingKey === it.key) dressState.switchingKey = null;
    if (res && res.ok) {
      dressState.error = null;
      if (res.pack) packsInfo = res.pack;
      else { try { packsInfo = await window.muse.packsGet(); } catch (_) {} }
    } else {
      dressState.error = { key: it.key, msg: (res && res.error) || '切换失败' };
      if (res && res.pack) packsInfo = res.pack;
    }
    packSelectSig = '';
    renderDress(true);
    if (view) syncSettings(false);
  }

  function bindDress() {
    $('btnDress').addEventListener('click', () => window.muse.cmd('dress:toggle'));
    // 记住键盘聚焦的卡片（按完整文件夹名），自动刷新时卡片被替换/暂时禁用（同步中）后也能把焦点还回来
    $('dressList').addEventListener('focusin', (e) => {
      const c = e.target && e.target.closest ? e.target.closest('.dress-card') : null;
      if (c) dressState.focusFull = c.dataset.full || '';
    });
    $('dress').addEventListener('focusin', (e) => {
      const c = e.target && e.target.closest ? e.target.closest('.dress-card') : null;
      if (!c) dressState.focusFull = '';
    });
    $('btnDressClose').addEventListener('click', () => window.muse.cmd('dress:close'));
    $('btnDressRefresh').addEventListener('click', async () => {
      try {
        const s = await window.muse.packsRefresh();
        if (s && s.active !== undefined) packsInfo = s;
        else packsInfo = await window.muse.packsGet();
        dressState.error = null;
      } catch (_) {}
      packSelectSig = '';
      renderDress(true);
      if (view) syncSettings(false);
    });
    $('btnDressLib').addEventListener('click', async () => {
      try {
        const res = await window.muse.packsChooseLibrary();
        if (res && res.ok) {
          dressState.error = null;
          packsInfo = res.pack || await window.muse.packsGet();
          try { packsInfo = await window.muse.packsGet(); } catch (_) {}
        } else if (res && res.error) {
          dressState.error = { key: '', msg: res.error };
        }
      } catch (e) {
        dressState.error = { key: '', msg: (e && e.message) || '选择形象库失败' };
      }
      packSelectSig = '';
      renderDress(true);
      if (view) syncSettings(false);
    });
    $('dressSearch').addEventListener('input', (e) => {
      dressState.search = e.target.value || '';
      renderDress(true);
    });
    $('dressSearch').addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); window.muse.cmd('dress:close'); return; }
      if (e.key === 'ArrowDown' || e.key === 'Enter') {
        e.preventDefault();
        const first = $('dressList').querySelector('.dress-card');
        if (first && first.getAttribute('tabindex') !== '-1') first.focus();
      }
    });
    $('dressSort').addEventListener('change', (e) => {
      dressState.sort = e.target.value === 'name' ? 'name' : 'updated';
      renderDress(true);
    });
    const listEl = $('dressList');
    listEl.addEventListener('click', (e) => {
      const card = e.target.closest('.dress-card');
      if (!card) return;
      const it = findDressItem(card.dataset.key);
      if (it) activateDressCard(it);
    });
    listEl.addEventListener('keydown', (e) => {
      const cards = Array.from(listEl.querySelectorAll('.dress-card'));
      if (!cards.length) return;
      const cur = e.target.closest ? e.target.closest('.dress-card') : null;
      const idx = cur ? cards.indexOf(cur) : -1;
      const focusAt = (i) => {
        const c = cards[Math.max(0, Math.min(cards.length - 1, i))];
        if (c && c.getAttribute('tabindex') !== '-1') c.focus();
        else if (c) { try { c.focus(); } catch (_) {} }
        e.preventDefault();
      };
      if (e.key === 'ArrowDown') { e.preventDefault(); focusAt(idx + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); if (idx <= 0) $('dressSearch').focus(); else focusAt(idx - 1); }
      else if (e.key === 'Home') { e.preventDefault(); focusAt(0); }
      else if (e.key === 'End') { e.preventDefault(); focusAt(cards.length - 1); }
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation();
        if (cur) { const it = findDressItem(cur.dataset.key); if (it) activateDressCard(it); }
      } else if (e.key === 'Escape') {
        e.preventDefault(); window.muse.cmd('dress:close');
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 设置面板
  // ---------------------------------------------------------------------------
  const SC_KEYS = [['toggleVisible', '显示/隐藏'], ['toggleTimer', '开始/暂停'], ['quickAdd', '快速加待办']];

  function syncSettings(force) {
    if (!view) return;
    const c = view.cfg;
    const demo = !!c.demoMode;
    const setChk = (id, val) => { const el = $(id); if (el && (force || document.activeElement !== el)) el.checked = !!val; };
    const setVal = (id, val) => { const el = $(id); if (el && (force || document.activeElement !== el)) el.value = val; };
    setChk('optAutoNext', c.autoStartNext);
    setChk('optLongBreak', c.longBreakEnabled);
    setVal('optLongEvery', String(c.longBreakEvery));
    setVal('optLongMin', String(Math.round(c.longBreakMinutes)));
    setChk('optAlwaysTop', c.alwaysOnTop);
    setChk('optDock', c.dockEnabled);
    setChk('optDemo', c.demoMode);
    setChk('optAutoLaunch', c.autoLaunchEffective != null ? c.autoLaunchEffective : c.autoLaunch);

    const is25 = Math.abs(c.focusMinutes - 25) < 1e-6 && Math.abs(c.breakMinutes - 5) < 1e-6;
    const is50 = Math.abs(c.focusMinutes - 50) < 1e-6 && Math.abs(c.breakMinutes - 10) < 1e-6;
    $('preset25').classList.toggle('on', is25);
    $('preset50').classList.toggle('on', is50);
    const curTier = (c.tier === 'compact' || (c.cardW && c.cardW <= 300)) ? 'compact' : 'standard';
    $('btnTierStd').classList.toggle('on', curTier === 'standard');
    $('btnTierCmp').classList.toggle('on', curTier === 'compact');
    $('sizeHint').textContent = curTier === 'compact'
      ? '当前：紧凑档 260×412（独立紧凑模板；双击右下角或拖动边缘吸附切换）'
      : '当前：标准档 340×576（独立标准模板；双击右下角或拖动边缘吸附切换）';

    // 快捷键（以规范化 + 真实注册状态为准）
    const st = view.shortcutStatus || {};
    setVal('scToggleVisible', (st.toggleVisible && st.toggleVisible.accel != null) ? st.toggleVisible.accel : (c.shortcuts.toggleVisible || ''));
    setVal('scToggleTimer', (st.toggleTimer && st.toggleTimer.accel != null) ? st.toggleTimer.accel : (c.shortcuts.toggleTimer || ''));
    setVal('scQuickAdd', (st.quickAdd && st.quickAdd.accel != null) ? st.quickAdd.accel : (c.shortcuts.quickAdd || ''));
    const fails = SC_KEYS.filter(([k]) => st[k] && st[k].ok === false);
    const warns = SC_KEYS.filter(([k]) => st[k] && st[k].ok && st[k].warning);
    const scHint = $('scHint');
    if (!scHint.dataset.msg) {
      if (fails.length) {
        scHint.textContent = `未注册：${fails.map(([k, lb]) => `${lb}（${st[k].error || '失败'}）`).join('；')}`;
        scHint.className = 'hint err';
      } else if (warns.length) {
        scHint.textContent = `已注册；提示：${warns.map(([k]) => st[k].warning).join('；')}`;
        scHint.className = 'hint warn';
      } else {
        scHint.textContent = '当前快捷键均已注册';
        scHint.className = 'hint ok';
      }
    }

    // 形象包（统一 items：内置/本地/形象库/manifest 缓存）
    const p = view.pack || {};
    const q = p.quality || {};
    const miss = (q.missing || []).filter(Boolean);
    let phtml;
    if (demo) {
      // P1-18：演示态隐藏当前形象名与版本、回退原因
      phtml = '当前：<b>••••（演示模式已隐藏）</b><br/><span class="pack-ok-txt">演示模式：形象名、版本与路径已隐藏</span>';
    } else {
      phtml = `当前：<b>${esc(p.name || '—')}</b> v${esc(p.version || '—')} · ${esc(originLabel(p.origin))}`;
      if (p.updated_at) phtml += `<br/>更新：${esc(fmtDateTime(p.updated_at))}`;
      if (p.sourceAvailable === false) phtml += '<br/><span class="pack-warn-txt">源文件暂不可用，正在使用本地缓存</span>';
      if (p.fallbackReason) phtml += `<br/><span class="pack-warn-txt">已回退：${esc(p.fallbackReason)}</span>`;
      else if (miss.length) phtml += `<br/><span class="pack-warn-txt">缺动态：${esc(miss.map(roleLabel).join('、'))}（缺失状态回退主图）</span>`;
      else phtml += '<br/><span class="pack-ok-txt">状态正常（已校验 SHA-256，本地缓存离线可用）</span>';
    }
    $('packInfo').innerHTML = phtml;

    const items = (!demo && packsInfo && Array.isArray(packsInfo.items)) ? packsInfo.items : [];
    const list = items.filter((x) => x.valid && x.selectable && x.status !== 'syncing').slice()
      .sort((a, b) => (a.current ? 0 : 1) - (b.current ? 0 : 1) || String(a.name || '').localeCompare(String(b.name || ''), 'zh-Hans-CN') || String(a.version || '').localeCompare(String(b.version || '')));
    const selSig = (demo ? 'demo|' : '') + list.map((x) => `${x.key}|${x.current ? 1 : 0}|${statusOf(x).label}|${x.name}`).join('|') + `#${p.id}@${p.version}`;
    if (selSig !== packSelectSig) {
      packSelectSig = selSig;
      const sel = $('packSelect');
      let opts = '';
      if (demo) {
        opts = '<option value="">••••（演示模式已隐藏）</option>';
      } else {
        for (const x of list) {
          const stx = statusOf(x);
          const suffix = stx.cls === 'complete' ? '' : ` · ${stx.label}${missingText(x) ? '·' + missingText(x) : ''}`;
          opts += `<option value="${esc(x.id + '@@' + (x.version || ''))}"${x.current ? ' selected' : ''}>${esc(x.name)} v${esc(x.version || '')}（${esc(originLabel(x.origin))}）${esc(suffix)}</option>`;
        }
        if (!opts) opts = '<option value="">（无可用形象包）</option>';
      }
      sel.innerHTML = opts;
    }
    const libRoot = packsInfo ? packsInfo.libraryRoot : '';
    const det = (packsInfo && Array.isArray(packsInfo.detected)) ? packsInfo.detected : [];
    const libHint = $('packLibHint');
    if (demo) {
      libHint.textContent = '演示模式：形象库路径与检测结果已隐藏';
    } else if (libRoot) {
      libHint.textContent = `形象库（只读，不写入、不执行其中任何文件）：${libRoot}${det.length ? `；另检测到 ${det.length} 处可用形象库` : ''}`;
    } else if (det.length) {
      libHint.textContent = `未设置形象库；检测到 ${det.length} 处「形象素材库」，可点击「使用检测到的形象库」一键选用（只读）。`;
    } else {
      libHint.textContent = '未设置形象库：可点「选择形象库文件夹…」指向同步盘里的「形象素材库」根目录（每个日期-名称子文件夹含 current.webp、animated/*.mp4），只读适配。';
    }
    const detBtn = $('btnPackUseDetected');
    detBtn.hidden = demo || !det.length;
    detBtn.title = !demo && det.length ? '仅选用已检测到的形象库目录（只读）' : '';

    // 待办目录
    $('todoDirHint').textContent = demo
      ? '演示模式：待办目录路径与具体条目已隐藏'
      : (todos ? `待办目录：${todos.dir}（todos-inbox.json + todos-events.jsonl；本地另有 todos-ledger.jsonl）` : '');
    $('todoSyncHint').textContent = demo
      ? '演示模式'
      : (todos && todos.lastSyncAt ? `最后同步 ${fmtDateTime(todos.lastSyncAt)}` : '尚未同步');

    // v1.4 Muse 同步目录与同步状态（演示模式脱敏）
    const syn = view.sync || {};
    const syncDir = typeof syn.dir === 'string' ? syn.dir : '';
    const syncLayout = typeof syn.layout === 'string' ? syn.layout : '';
    const qS = syn.quota || {};
    const tS = syn.todos || {};
    const layoutLabel = syncLayout === 'legacy'
      ? '旧任务包结构（01_任务发布/inputs + 02_WB交付/outputs）'
      : `新版扁平结构（inputs + outputs${syncLayout === 'flat' ? '' : '，将自动创建'}）`;
    const syncDirHint = $('syncDirHint');
    if (syncDirHint) {
      if (demo) syncDirHint.textContent = '同步目录：••••（演示模式已隐藏）';
      else if (syncDir) syncDirHint.textContent = `同步目录：${syncDir}（当前：${layoutLabel}。只读扫描 inputs/quota-*.json、inputs/todos-*.json 最新快照；事件回读写入 outputs/todos-events.jsonl；兼容旧结构 01_任务发布/inputs 与 02_WB交付/outputs）`;
      else syncDirHint.textContent = '未设置 Muse 同步目录：额度回退 quota.json / quotaPath，待办使用本地 todos-inbox.json。点击「选择同步目录…」选择任意文件夹（自动创建 inputs/outputs；新版扁平结构优先，兼容旧任务包结构），保存后热生效无需重启。';
    }
    const syncStatus = $('syncStatus');
    const syncErr = $('syncErr');
    if (syncStatus) {
      syncStatus.className = 'hint hint-wrap';
      if (demo) {
        syncStatus.textContent = '演示模式 · 同步状态与计数已隐藏';
      } else if (!syncDir) {
        syncStatus.textContent = '同步状态：未启用 Muse 同步目录（本地文件模式）';
      } else {
        const qWhen = qS.snapshotAt || qS.updatedAt
          ? `${qS.snapshotAt ? fmtDateTime(qS.snapshotAt) : '—'}${qS.updatedAt ? `（数据更新 ${fmtDateTime(qS.updatedAt)}）` : ''}${qS.snapshotFile ? ` · ${qS.snapshotFile}` : ''}`
          : '尚无额度快照';
        const tWhen = tS.snapshotAt || tS.updatedAt
          ? `${tS.snapshotAt ? fmtDateTime(tS.snapshotAt) : '—'}${tS.updatedAt ? `（数据更新 ${fmtDateTime(tS.updatedAt)}）` : ''}${tS.snapshotFile ? ` · ${tS.snapshotFile}` : ''}`
          : '尚有待办快照';
        const lines = [
          `目录结构：${layoutLabel}`,
          `最近额度快照：${qWhen}${qS.stale ? '（已过期，保留并标注）' : ''}`,
          `最近待办快照：${tWhen}`,
          tS.readbackFile ? `事件回读：${tS.readbackFile}` : ''
        ].filter(Boolean);
        syncStatus.textContent = lines.join('；');
      }
    }
    if (syncErr) {
      const errs = [];
      if (demo) {
        errs.length = 0;
      } else if (syncDir) {
        if (qS.error) errs.push(`额度：${qS.error}`);
        else if (qS.available === false) errs.push('额度：同步目录暂不可用');
        if (tS.error) errs.push(`待办：${tS.error}`);
        else if (tS.available === false) errs.push('待办：同步目录暂不可用');
        if (tS.readbackError) errs.push(`事件回读：${tS.readbackError}`);
      }
      syncErr.hidden = !errs.length;
      syncErr.className = 'hint hint-wrap err';
      syncErr.textContent = errs.length ? `同步异常（已保留上次数据，不清任务、不冻结本地添加）：${errs.join('；')}` : '';
    }
    const sbC = $('btnSyncChoose'), sbX = $('btnSyncClear'), sbR = $('btnSyncRefresh');
    for (const b of [sbC, sbX, sbR]) {
      if (!b) continue;
      b.disabled = demo;
      b.title = demo ? '演示模式已锁定同步设置写操作' : (b === sbX ? '清除 Muse 同步目录（恢复本地文件模式）' : (b === sbR ? '立即重新读取额度与待办快照' : '选择 Muse 同步文件夹（自动创建 inputs/outputs；兼容旧任务包结构）'));
    }
    if (sbX) sbX.disabled = demo || !syncDir;

    // 统计（DOM 方式设置高度，避免内联 style 触发 CSP）；演示模式隐藏统计
    const sv = view.stats || { today: { rounds: 0, minutes: 0 }, week: [] };
    const maxMin = Math.max(1, ...(sv.week || []).map((d) => d.minutes));
    const barsEl = $('statsBars');
    barsEl.textContent = '';
    if (demo) {
      $('statsTodayHint').textContent = '演示模式 · 统计已隐藏';
      $('btnStatsExport').disabled = true;
      $('btnStatsClear').disabled = true;
    } else {
      $('statsTodayHint').textContent = `今日 ${sv.today.rounds} 轮 · ${sv.today.minutes} 分钟`;
      $('btnStatsExport').disabled = false;
      $('btnStatsClear').disabled = false;
      for (const d of sv.week || []) {
        const h = d.minutes > 0 ? Math.max(6, Math.round((d.minutes / maxMin) * 100)) : 2;
        const bar = document.createElement('div');
        bar.className = 's-bar' + (d.date === sv.today.date ? ' today' : '');
        bar.title = `${d.date}：${d.rounds} 轮 / ${d.minutes} 分钟`;
        const fill = document.createElement('div');
        fill.className = 'bar';
        fill.style.height = h + '%';
        const lbl = document.createElement('div');
        lbl.className = 'lbl';
        lbl.textContent = d.label;
        bar.appendChild(fill); bar.appendChild(lbl);
        barsEl.appendChild(bar);
      }
    }

    // 额度 / 关于
    const qh = $('quotaHint');
    if (qh) qh.textContent = '额度优先读取「Muse 同步目录」下 quota-*.json 最新且 seq/updated_at 更新的快照（v1.4.2 起扁平结构优先：inputs/quota-*.json，兼容旧结构 01_任务发布/inputs/quota-*.json；旧快照忽略、过期仍标过期）；未设置同步目录时回退用户数据目录 quota.json（可用 config.json 的 quotaPath 指向同步位置）。缺失/损坏/字段非法时保留上次成功值并标「待更新」，缺少 reset_at 标「快照不完整」。本项目无额度公开接口，应用不索取任何账号凭据。';
    const udir = demo ? '（演示模式已隐藏）' : ((initInfo && initInfo.userDir) || '');
    $('aboutHint').innerHTML = `muse-desktop-widget v${esc((initInfo && initInfo.appVersion) || view.version || '')} · 数据目录：${esc(udir)}<br/>程序目录只读，配置/状态/缓存/待办/统计均保存在用户数据目录；额度与待办文件可放同步网盘。`;
  }

  function bindSettings() {
    const set = (patch) => window.muse.settingsSet(patch);
    $('preset25').addEventListener('click', () => { window.muse.cmd('pin'); window.muse.applyPreset(25, 5); });
    $('preset50').addEventListener('click', () => { window.muse.cmd('pin'); window.muse.applyPreset(50, 10); });
    $('optAutoNext').addEventListener('change', (e) => set({ autoStartNext: e.target.checked }));
    $('optLongBreak').addEventListener('change', (e) => set({ longBreakEnabled: e.target.checked }));
    $('optLongEvery').addEventListener('change', (e) => set({ longBreakEvery: Number(e.target.value) }));
    $('optLongMin').addEventListener('change', (e) => set({ longBreakMinutes: Number(e.target.value) }));
    $('optAlwaysTop').addEventListener('change', (e) => set({ alwaysOnTop: e.target.checked }));
    $('optDock').addEventListener('change', (e) => set({ dockEnabled: e.target.checked }));
    $('optDemo').addEventListener('change', (e) => set({ demoMode: e.target.checked }));
    $('btnRestoreSize') && $('btnRestoreSize').addEventListener('click', () => window.muse.cmd('restore-size'));
    $('btnTierStd').addEventListener('click', () => window.muse.cmd('tier:standard'));
    $('btnTierCmp').addEventListener('click', () => window.muse.cmd('tier:compact'));
    $('optAutoLaunch').addEventListener('change', async (e) => {
      let res = null;
      try { res = await window.muse.setAutoLaunch(e.target.checked); } catch (_) { res = null; }
      // 以真实生效值为准
      e.target.checked = !!(res && (res.effective != null ? res.effective : res.autoLaunch));
      if (res && !res.ok) window.muse.cmd('pin');
    });
    $('btnSaveShortcuts').addEventListener('click', async () => {
      const hint = $('scHint');
      hint.textContent = '保存中…'; hint.className = 'hint';
      hint.dataset.msg = '1';
      let res = null;
      try {
        res = await window.muse.shortcutsSet({
          toggleVisible: $('scToggleVisible').value.trim(),
          toggleTimer: $('scToggleTimer').value.trim(),
          quickAdd: $('scQuickAdd').value.trim()
        });
      } catch (e) { res = { ok: false, error: (e && e.message) || '保存失败' }; }
      const sst = (res && res.shortcutStatus) || {};
      if (res && res.ok) {
        const ws = SC_KEYS.filter(([k]) => sst[k] && sst[k].warning).map(([k]) => sst[k].warning);
        if (ws.length) { hint.textContent = `已保存并注册；提示：${ws.join('；')}`; hint.className = 'hint warn'; }
        else { hint.textContent = '已保存并注册成功'; hint.className = 'hint ok'; }
      } else {
        hint.textContent = (res && res.error) || '保存失败（可能冲突），已保留原快捷键'; hint.className = 'hint err';
      }
      if (view && res) { view.shortcutStatus = sst; syncSettings(true); hint.dataset.msg = '1'; }
      setTimeout(() => { delete hint.dataset.msg; }, 2600);
    });
    $('btnDressFromSettings').addEventListener('click', () => window.muse.cmd('dress:toggle'));
    $('btnPackSwitch').addEventListener('click', async () => {
      const val = $('packSelect').value;
      if (!val) return;
      const idx = val.indexOf('@@');
      const id = idx >= 0 ? val.slice(0, idx) : val;
      const version = idx >= 0 ? val.slice(idx + 2) : '';
      let res = null;
      try { res = await window.muse.packsActivate(id, version || ''); } catch (e) { res = { ok: false, error: (e && e.message) || '切换失败' }; }
      packSelectSig = '';
      if (res && res.pack) { packsInfo = res.pack; syncSettings(true); }
      if (res && !res.ok && res.error) { dressState.error = { key: '', msg: res.error }; }
      renderDress(true);
    });
    $('btnPackRefresh').addEventListener('click', async () => {
      try {
        const s = await window.muse.packsRefresh();
        packsInfo = (s && s.active !== undefined) ? s : await window.muse.packsGet();
      } catch (_) {}
      packSelectSig = '';
      syncSettings(true);
      renderDress(true);
    });
    $('btnPackImport').addEventListener('click', async () => {
      try {
        const res = await window.muse.packsImport();
        if (res && res.ok) {
          packsInfo = res.pack || await window.muse.packsGet();
          packSelectSig = '';
          syncSettings(true);
          renderDress(true);
        }
      } catch (_) {}
    });
    $('btnPackLib').addEventListener('click', async () => {
      try {
        const res = await window.muse.packsChooseLibrary();
        if (res && res.ok) {
          packsInfo = res.pack || await window.muse.packsGet();
          try { packsInfo = await window.muse.packsGet(); } catch (_) {}
          packSelectSig = '';
          syncSettings(true);
          renderDress(true);
        }
      } catch (_) {}
    });
    $('btnPackUseDetected').addEventListener('click', async () => {
      const det = (packsInfo && Array.isArray(packsInfo.detected)) ? packsInfo.detected : [];
      if (!det.length) return;
      try {
        const res = await window.muse.packsUseDetected(det[0]);
        if (res && res.ok) {
          packsInfo = res.pack || await window.muse.packsGet();
          try { packsInfo = await window.muse.packsGet(); } catch (_) {}
          packSelectSig = '';
          syncSettings(true);
          renderDress(true);
        } else if (res && res.error) {
          dressState.error = { key: '', msg: res.error };
          renderDress(true);
        }
      } catch (_) {}
    });
    $('btnTodosRefresh').addEventListener('click', () => window.muse.todosRefresh());
    $('btnTodoRefresh2').addEventListener('click', () => window.muse.todosRefresh());
    $('btnQuotaRefresh2').addEventListener('click', () => window.muse.cmd('quota:refresh'));
    // v1.4 Muse 同步目录设置：保存后主进程热重载 todos/quota，无需重启
    const showSyncErr = (msg) => {
      const el = $('syncErr');
      if (!el) return;
      el.hidden = !msg;
      el.className = 'hint hint-wrap err';
      el.textContent = msg || '';
    };
    $('btnSyncChoose').addEventListener('click', async () => {
      let res = null;
      try { res = await window.muse.syncChooseDir(); } catch (e) { res = { ok: false, error: (e && e.message) || '选择同步目录失败' }; }
      if (res && res.canceled) return;
      if (res && res.ok) {
        if (view && res.sync) view.sync = res.sync;
        showSyncErr('');
        syncSettings(true);
      } else {
        showSyncErr(`同步目录设置失败：${(res && res.error) || '未知错误'}`);
      }
    });
    $('btnSyncClear').addEventListener('click', async () => {
      let res = null;
      try { res = await window.muse.syncSetDir(''); } catch (e) { res = { ok: false, error: (e && e.message) || '清除同步目录失败' }; }
      if (res && res.ok) {
        if (view && res.sync) view.sync = res.sync;
        showSyncErr('');
        syncSettings(true);
      } else {
        showSyncErr(`清除同步目录失败：${(res && res.error) || '未知错误'}`);
      }
    });
    $('btnSyncRefresh').addEventListener('click', async () => {
      let res = null;
      try { res = await window.muse.syncRefresh(); } catch (e) { res = { ok: false, error: (e && e.message) || '刷新同步失败' }; }
      if (res && res.ok) {
        if (view && res.sync) view.sync = res.sync;
        showSyncErr('');
        syncSettings(true);
      } else {
        showSyncErr(`刷新同步失败：${(res && res.error) || '未知错误'}`);
      }
    });
    $('btnStatsExport').addEventListener('click', async () => {
      const res = await window.muse.statsExport();
      const hint = $('statsHint');
      if (res && res.ok) { hint.textContent = '已导出'; hint.className = 'hint ok'; }
      else if (res && res.canceled) { hint.textContent = ''; }
      else { hint.textContent = (res && res.error) || '导出失败'; hint.className = 'hint err'; }
    });
    $('btnStatsClear').addEventListener('click', async () => {
      // 确认弹窗由主进程原生对话框完成（渲染端不拦路径、不自行确认）
      let res = null;
      try { res = await window.muse.statsClear(); } catch (_) { res = null; }
      const hint = $('statsHint');
      if (res && res.ok) { hint.textContent = '统计已清空'; hint.className = 'hint ok'; }
      else if (res && res.canceled) { hint.textContent = ''; }
      else { hint.textContent = (res && res.error) || '清空失败'; hint.className = 'hint err'; }
    });
  }

  // ---------------------------------------------------------------------------
  // 自由缩放
  // ---------------------------------------------------------------------------
  function bindResize(el, mode) {
    let active = false;
    let pending = null;
    let rafId = 0;
    el.addEventListener('pointerdown', async (e) => {
      if (e.button !== 0) return;
      if (!view || view.ui.dockState === 'docked') return;
      e.preventDefault();
      active = true;
      body.classList.add('resizing');
      try { el.setPointerCapture(e.pointerId); } catch (_) {}
      try { await window.muse.resizeStart({ mode, sx: e.screenX, sy: e.screenY }); } catch (_) {}
    });
    el.addEventListener('pointermove', (e) => {
      if (!active) return;
      pending = { sx: e.screenX, sy: e.screenY };
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (pending && active) window.muse.resizeMove(pending.sx, pending.sy);
        });
      }
    });
    const end = async (e) => {
      if (!active) return;
      active = false;
      pending = null;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      body.classList.remove('resizing');
      try { el.releasePointerCapture(e.pointerId); } catch (_) {}
      await window.muse.resizeEnd();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', (e) => { if (active) end(e); });
  }

  // ---------------------------------------------------------------------------
  // 交互绑定
  // ---------------------------------------------------------------------------
  function bind() {
    const cmd = (t) => () => window.muse.cmd(t);
    $('btnMain').addEventListener('click', cmd('toggle'));
    $('btnReset').addEventListener('click', cmd('reset'));
    $('tabFocus').addEventListener('click', cmd('phase:focus'));
    $('tabBreak').addEventListener('click', cmd('phase:break'));
    $('chip').addEventListener('click', cmd('phase:toggle'));
    $('btnPin').addEventListener('click', cmd('toggle-top'));
    $('btnDemo').addEventListener('click', cmd('demo:toggle'));
    $('btnGear').addEventListener('click', cmd('settings:toggle'));
    $('btnCollapse').addEventListener('click', cmd('collapse'));
    $('tab').addEventListener('click', cmd('tab-click'));
    $('todoAll').addEventListener('click', cmd('drawer:toggle'));
    bindMainTodos();
    $('btnQuotaRefresh').addEventListener('click', cmd('quota:refresh'));
    $('btnDrawerClose').addEventListener('click', cmd('drawer:close'));
    $('btnSettingsClose').addEventListener('click', cmd('settings:close'));

    // 时间内联编辑
    timeEl.addEventListener('click', (e) => { e.stopPropagation(); startTimeEdit(); });
    timeEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); startTimeEdit(); } });
    timeInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitTimeEdit(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelTimeEdit(); }
      else if (e.key.length === 1 && !/[0-9:]/.test(e.key) && !e.ctrlKey && !e.metaKey) e.preventDefault();
    });
    timeInput.addEventListener('input', () => timeInput.classList.remove('invalid'));
    timeInput.addEventListener('blur', () => {
      if (!editingTime) return;
      const sec = parseTimeText(timeInput.value);
      if (sec != null) commitTimeEdit();
      else cancelTimeEdit();
    });

    // 缩放
    bindResize($('rzRight'), 'right');
    bindResize($('rzBottom'), 'bottom');
    bindResize($('rzBR'), 'br');
    $('rzBR').addEventListener('dblclick', (e) => { e.preventDefault(); e.stopPropagation(); window.muse.cmd('tier:toggle'); });

    // 贴边悬停
    root.addEventListener('mouseenter', () => { if (view && view.ui.dockState !== 'normal') window.muse.cmd('hover:enter'); });
    root.addEventListener('mouseleave', () => { if (view && view.ui.dockState === 'preview') window.muse.cmd('hover:leave'); });

    document.addEventListener('dragstart', (e) => e.preventDefault());
    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === ' ' || e.key === 'Enter') e.preventDefault();
      if (e.key === 'Escape') {
        if (!view) return;
        if (view.ui.settingsOpen) window.muse.cmd('settings:close');
        else if (view.ui.drawerOpen) window.muse.cmd('drawer:close');
        else if (view.ui.dressOpen) window.muse.cmd('dress:close');
      }
    });

    bindTodoDrawer();
    bindSettings();
    bindDress();
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  bind();
  window.muse.onView((v) => renderView(v));
  window.muse.onQuota((q) => { quota = q; renderQuota(); if (view) syncSettings(false); });
  window.muse.onFx(handleFx);
  window.muse.onDockAnim(onDockAnim);
  window.muse.onResizeAnim(onResizeAnim);
  if (typeof window.muse.onResizePreview === 'function') window.muse.onResizePreview(onResizePreview);
  window.muse.onTodos((t) => { todos = t; if (view) renderMainTodos(view); renderDrawer(false); if (view) syncSettings(false); });
  window.muse.onPacks((p) => {
    packsInfo = p;
    packSelectSig = '';
    if (view) { syncSettings(false); renderDress(false); }
  });
  window.muse.onQuickAdd(() => {
    if (!view || view.cfg.demoMode) return;
    $('todoAddInput').focus();
  });

  window.muse.init().then((d) => {
    initInfo = d;
    view = d.view;
    quota = d.quota;
    todos = d.todos;
    packsInfo = d.packs;
    renderView(view);
    renderQuota();
    renderDrawer(true);
    if (view.ui.settingsOpen) syncSettings(true);
    renderDress(true);
    window.__dressState = dressState;
  }).catch(() => {
    // 主进程未就绪时兜底
    setVideo('idle');
  });
})();
