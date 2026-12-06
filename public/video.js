/**
 * prize add by yanliang 20261105-start
 * 顶栏「视频逐帧」整页版：左边是视频库——选一个目录自动列出里面全部视频（带首帧缩略图），
 * 点哪个右边播哪个；右边是播放器——一帧一帧走、跳指定帧号、把当前帧存成 PNG。
 *
 * 目录记忆：☆按钮把当前目录设为默认，下次打开页面自动加载；没设过就用上次打开的目录。
 * 缩略图：不生成图片文件，直接用 <video preload="metadata" src="…#t=0.5"> 借 Range 接口
 * 取首帧当封面，滚动到可视区才发请求（IntersectionObserver），列表很长也不怕。
 *
 * 逐帧的做法：视频暂停后把 currentTime 拖到「自维护浮点游标 ± 1/fps」。
 * 浏览器不暴露源帧率，fps 靠下拉预设 + 播放时用 requestVideoFrameCallback 实测；
 * 游标不反复回读 currentTime，避免浏览器帧对齐抖动把帧跳丢。
 * 视频字节走 /api/video-stream 的 Range 分段，几百 MB 的录屏拖进度也不用整份下载。
 * prize add by yanliang 20261105-end
 */
'use strict';

(function () {
  const FPS_PRESETS = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 90, 120];
  const RECENT_KEY = 'gdv.video.recents';
  const FPS_KEY = 'gdv.video.fps';
  const DIR_KEY = 'gdv.video.lastDir';
  const DEF_KEY = 'gdv.video.defaultDir';
  const MAX_RECENT = 12;

  const S = {
    open: false,
    hasVideo: false,
    path: '',
    name: '',
    size: 0,
    duration: 0,
    cursor: 0,
    fps: 30,
    customFps: false,
    rvfc: false,
    samples: [],
    lastMedia: -1,
    measured: 0,
    mode: '', // path | blob | url
    list: null, // 当前目录的列举结果
    dir: '', // 视频库当前所在目录
    observer: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function fmtSize(n) {
    if (!n) return '';
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }

  function fmtTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const ms = Math.round((s % 1) * 1000);
    const total = Math.floor(s);
    return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}.${String(ms).padStart(3, '0')}`;
  }

  function fmtMtime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function toast(msg, bad) {
    if (typeof window.toast === 'function') window.toast(msg, bad);
  }

  async function apiGet(action, params) {
    const qs = new URLSearchParams(params || {});
    const res = await fetch(`/api/${action}?${qs}`);
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || '请求失败');
    return data;
  }

  function fps() {
    const v = Number(S.fps) || 30;
    return v > 0.1 && v < 1000 ? v : 30;
  }

  /* ---------------- 本地记忆：最近打开 / fps / 默认目录 ---------------- */

  function loadJson(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(key) || 'null');
      return v == null ? fallback : v;
    } catch (_) {
      return fallback;
    }
  }

  function loadRecent() {
    const v = loadJson(RECENT_KEY, []);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, MAX_RECENT) : [];
  }

  function pushRecent(p) {
    if (!p) return;
    const list = loadRecent().filter((x) => x !== p);
    list.unshift(p);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
    } catch (_) {}
    paintRecent();
  }

  function paintRecent() {
    const dl = $('vdRecents');
    if (!dl) return;
    dl.innerHTML = loadRecent()
      .map((p) => `<option value="${esc(p)}"></option>`)
      .join('');
  }

  function loadFpsPref() {
    try {
      const v = Number(localStorage.getItem(FPS_KEY) || 0);
      if (v > 0.1 && v < 1000) S.fps = v;
    } catch (_) {}
  }

  function saveFpsPref() {
    try {
      localStorage.setItem(FPS_KEY, String(fps()));
    } catch (_) {}
  }

  function lastDir() {
    try {
      return localStorage.getItem(DIR_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  function saveLastDir(p) {
    try {
      localStorage.setItem(DIR_KEY, p || '');
    } catch (_) {}
  }

  function defaultDir() {
    try {
      return localStorage.getItem(DEF_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  /* ---------------- 整页骨架 ---------------- */

  function shell() {
    const opts = FPS_PRESETS.map((v) => `<option value="${v}">${v}</option>`).join('');
    return `
      <div class="video-bar">
        <span class="video-brand">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2.5" y="5.5" width="14" height="13" rx="2"></rect>
            <path d="M16.5 10.6l5-2.7v8.2l-5-2.7z"></path>
          </svg>
          视频逐帧
          <em class="video-name" id="vdName">未选择视频</em>
        </span>
        <input id="vdPath" class="vd-in vd-path" list="vdRecents" spellcheck="false"
          placeholder="视频文件或目录路径，例如 D:\\录屏（回车打开目录）" />
        <datalist id="vdRecents"></datalist>
        <button class="btn small primary" id="vdOpen">打开</button>
        <button class="btn small" id="vdPick" title="按文件选择（走浏览器上传，适合临时看一份）">选择文件…</button>
        <input type="file" id="vdFile" accept="video/*,.mkv,.ts,.m2ts" class="hidden" />
        <button class="btn small vd-def" id="vdDefault" title="把当前目录设为默认：以后打开这个页面直接显示它">☆ 默认目录</button>
        <button class="btn small ghost" id="vdClose" title="关闭（Esc）">关闭</button>
      </div>

      <div class="video-body">
        <aside class="video-lib">
          <div class="vd-lib-head">
            <span class="vd-list-dir" id="vdDirPath" title="">未选择目录</span>
            <span class="vd-list-count" id="vdCount"></span>
          </div>
          <div class="vd-crumbs" id="vdCrumbs"></div>
          <div class="vd-grid" id="vdGrid"></div>
        </aside>

        <div class="video-main">
          <div class="video-stage" id="vdStage">
            <video id="vdVideo" playsinline controls preload="metadata"></video>
            <div class="video-empty" id="vdEmpty">
              <strong>从左边点一个视频开始播放</strong>
              <span>上方路径框填目录回车，会列出该目录下所有视频；也可以直接填文件路径或把视频拖进来。</span>
            </div>
          </div>

          <div class="video-ctrl">
            <button class="btn small vd-play" id="vdPlay" title="播放 / 暂停（空格）">▶</button>
            <span class="vd-group">
              <button class="btn small" id="vdPrev" title="上一帧（← ，Shift 一次 10 帧）">◀ 帧</button>
              <button class="btn small" id="vdNext" title="下一帧（→ ，Shift 一次 10 帧）">帧 ▶</button>
            </span>
            <span class="vd-group">
              <label class="vd-lbl" for="vdFpsSel">fps</label>
              <select id="vdFpsSel" class="vd-sel" title="源帧率。浏览器给不出，按录制设置选；不确定就用实测值">
                ${opts}
                <option value="custom">自定义…</option>
              </select>
              <input id="vdFpsNum" class="vd-in vd-num hidden" type="number" min="1" max="240" step="0.001" />
            </span>
            <span class="vd-group">
              <label class="vd-lbl" for="vdFrame">帧号</label>
              <input id="vdFrame" class="vd-in vd-num vd-frame" type="number" min="0" step="1" value="0"
                title="输入帧号回车直接跳过去" />
            </span>
            <span class="vd-time" id="vdTime">00:00:00.000</span>
            <span class="vd-meas" id="vdMeas" title="播放一小段后按实际出帧间隔算出来的帧率，点一下采用"></span>
            <span class="vd-spacer"></span>
            <button class="btn small" id="vdSave" title="把当前这一帧存成 PNG">保存帧</button>
          </div>

          <div class="video-foot">
            <span class="vd-keys">← → 一帧 · Shift+← → 十帧 · 空格 播放/暂停 · Home / End 首尾</span>
            <span class="vd-meta" id="vdMeta"></span>
          </div>
        </div>
      </div>`;
  }

  /* ---------------- 打开 / 关闭整页 ---------------- */

  function openPage() {
    const page = $('videoPage');
    if (!page || S.open) return;
    S.open = true;
    page.innerHTML = shell();
    page.classList.remove('hidden');
    document.body.classList.add('video-open');
    loadFpsPref();
    bind();
    paintRecent();
    paintFps();
    paint();

    // 自动加载：默认目录优先，其次上次打开的目录
    const dir = defaultDir() || lastDir();
    if (dir) {
      const inp = $('vdPath');
      if (inp) inp.value = dir;
      openPath(dir);
    } else {
      const inp = $('vdPath');
      if (inp) setTimeout(() => inp.focus(), 30);
    }
  }

  function closePage() {
    if (!S.open) return;
    S.open = false;
    const video = $('vdVideo');
    if (video) {
      try {
        video.pause();
      } catch (_) {}
      video.removeAttribute('src');
      try {
        video.load();
      } catch (_) {}
    }
    if (S.observer) {
      S.observer.disconnect();
      S.observer = null;
    }
    S.hasVideo = false;
    S.rvfc = false;
    S.samples = [];
    S.lastMedia = -1;
    S.measured = 0;
    S.list = null;
    S.dir = '';
    const page = $('videoPage');
    if (page) {
      page.classList.add('hidden');
      page.innerHTML = '';
    }
    document.body.classList.remove('video-open');
    if (window.gdvPanel && window.gdvPanel.is('video')) window.gdvPanel.closeWindow();
  }

  /* ---------------- 载入视频 ---------------- */

  function streamUrl(p, mtime) {
    return `/api/video-stream?path=${encodeURIComponent(p)}&v=${mtime || 0}`;
  }

  function setEmpty(html) {
    const el = $('vdEmpty');
    if (!el) return;
    if (html === null) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    el.classList.remove('hidden');
    el.innerHTML = html;
  }

  function loadSrc(src, meta) {
    const video = $('vdVideo');
    if (!video) return;
    S.hasVideo = false;
    S.duration = 0;
    S.cursor = 0;
    S.samples = [];
    S.lastMedia = -1;
    S.measured = 0;
    S.path = meta.path || '';
    S.name = meta.name || '视频';
    S.size = meta.size || 0;
    S.mode = meta.mode || 'path';

    setEmpty('<strong>正在读取…</strong><span>' + esc(S.name) + '</span>');
    paintMeta();
    markCardActive(S.path);

    video.src = src;
    try {
      video.load();
    } catch (_) {}
    paint();
  }

  async function openPath(raw) {
    const p = String(raw || '').trim();
    if (!p) {
      toast('先填视频路径或目录', true);
      return;
    }

    // http(s) 地址直接交给 video 元素，不经过本地服务
    if (/^https?:\/\//i.test(p) || /^blob:/i.test(p)) {
      pushRecent(p);
      loadSrc(p, { name: p.split('/').pop().split('?')[0] || '网络视频', mode: 'url' });
      return;
    }

    let r = null;
    try {
      r = await apiGet('video-open', { path: p });
    } catch (err) {
      toast(err.message, true);
      return;
    }

    if (r.file) {
      // 直接给了文件：播它，视频库顺手切到它所在目录
      pushRecent(r.file.path);
      saveLastDir(r.file.dir || '');
      const inp = $('vdPath');
      if (inp) inp.value = r.file.path;
      renderLibrary(
        { path: r.file.dir, parent: null, videos: [r.file], dirs: [], drives: [], truncated: false },
        r.file.path
      );
      loadSrc(streamUrl(r.file.path, r.file.mtime), {
        name: r.file.name,
        size: r.file.size,
        path: r.file.path,
        mode: 'path',
      });
      S.dir = r.file.dir || '';
      paintDefaultBtn();
      return;
    }

    // 目录：只刷视频库，点哪个播哪个（不自动播放）
    S.dir = r.path;
    saveLastDir(r.path);
    renderLibrary(r, '');
    paintDefaultBtn();
  }

  function pickFile() {
    const f = $('vdFile');
    if (f) f.click();
  }

  function loadBlobFile(file) {
    if (!file) return;
    const isVideo = /^video\//i.test(file.type) || /\.(mp4|m4v|webm|ogv|mov|mkv|avi|flv|ts|m2ts|3gp|wmv)$/i.test(file.name);
    if (!isVideo) {
      toast('这不是视频文件', true);
      return;
    }
    const url = URL.createObjectURL(file);
    loadSrc(url, { name: file.name, size: file.size, mode: 'blob' });
    toast('已载入：' + file.name);
  }

  /* ---------------- 视频库 ---------------- */

  function renderLibrary(r, activePath) {
    const grid = $('vdGrid');
    const crumbs = $('vdCrumbs');
    const dirEl = $('vdDirPath');
    const countEl = $('vdCount');
    if (!grid) return;

    S.list = r;
    if (dirEl) {
      dirEl.textContent = r.path || '';
      dirEl.title = r.path || '';
    }
    if (countEl) {
      countEl.textContent = `${(r.videos || []).length} 个视频${r.truncated ? '（已截断）' : ''}`;
    }

    const chips = [];
    if (r.parent) chips.push(`<button class="vd-crumb" data-dir="${esc(r.parent)}" title="上一级">↑ 上一级</button>`);
    (r.drives || []).forEach((d) => {
      chips.push(`<button class="vd-crumb" data-dir="${esc(d)}">💽 ${esc(d)}</button>`);
    });
    (r.dirs || []).forEach((d) => {
      chips.push(`<button class="vd-crumb" data-dir="${esc(d.path)}" title="${esc(d.path)}">📁 ${esc(d.name)}</button>`);
    });
    if (crumbs) crumbs.innerHTML = chips.join('');

    if (!r.videos || !r.videos.length) {
      grid.innerHTML = '<div class="vd-lib-none">这个目录没有视频文件</div>';
      return;
    }

    grid.innerHTML = r.videos
      .map(
        (v) => `
        <div class="vd-card" data-file="${esc(v.path)}" data-mtime="${v.mtime || 0}" data-name="${esc(v.name)}"
          data-size="${v.size || 0}" data-playable="${v.playable ? 1 : 0}" title="${esc(v.path)}">
          <div class="vd-thumb-wrap">
            <video class="vd-thumb" data-src="${esc(streamUrl(v.path, v.mtime))}" muted preload="none" playsinline></video>
            <div class="vd-thumb-none hidden"><span>🎞</span></div>
            ${v.playable ? '' : '<span class="vd-item-warn" title="Chrome / Edge 多半解不了这个封装，建议转成 mp4">可能放不了</span>'}
          </div>
          <div class="vd-card-name">${esc(v.name)}</div>
          <div class="vd-card-meta">${fmtSize(v.size)} · ${fmtMtime(v.mtime)}</div>
        </div>`
      )
      .join('');

    markCardActive(activePath || '');
    lazyThumbs(grid);
  }

  // 滚到可视区才去取首帧，列表长时不至于一次发几百个请求
  function lazyThumbs(grid) {
    if (S.observer) S.observer.disconnect();
    if (!('IntersectionObserver' in window)) {
      grid.querySelectorAll('video.vd-thumb').forEach((v) => {
        v.src = v.dataset.src + '#t=0.6';
        v.preload = 'metadata';
      });
      return;
    }
    S.observer = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          const v = en.target;
          if (v.dataset.src && !v.getAttribute('src')) {
            v.src = v.dataset.src + '#t=0.6';
            v.preload = 'metadata';
          }
          S.observer.unobserve(v);
        }
      },
      { root: grid, rootMargin: '300px' }
    );
    grid.querySelectorAll('video.vd-thumb').forEach((v) => {
      v.addEventListener('error', () => {
        const none = v.parentElement && v.parentElement.querySelector('.vd-thumb-none');
        if (none) none.classList.remove('hidden');
      });
      S.observer.observe(v);
    });
  }

  function markCardActive(p) {
    document.querySelectorAll('#vdGrid .vd-card').forEach((el) => {
      el.classList.toggle('active', el.dataset.file === p);
    });
  }

  function paintDefaultBtn() {
    const btn = $('vdDefault');
    if (!btn) return;
    const isDef = !!S.dir && S.dir === defaultDir();
    btn.textContent = isDef ? '★ 默认目录' : '☆ 默认目录';
    btn.classList.toggle('on', isDef);
    btn.title = isDef
      ? '这个目录已是默认；点一下取消'
      : '把当前目录设为默认：以后打开这个页面直接显示它';
  }

  /* ---------------- 逐帧核心 ---------------- */

  function seekTo(t, keepCursor) {
    const video = $('vdVideo');
    if (!video || !S.hasVideo) return;
    const dur = S.duration || video.duration || 0;
    let target = Number(t) || 0;
    if (target < 0) target = 0;
    if (dur > 0 && target > dur) target = Math.max(0, dur - 0.001);
    S.cursor = keepCursor ? S.cursor : target;
    video.currentTime = target;
    paint();
  }

  function step(n) {
    const video = $('vdVideo');
    if (!video || !S.hasVideo) return;
    if (!video.paused) video.pause();
    seekTo(S.cursor + n / fps());
  }

  function jumpToFrame(idx) {
    const n = Number(idx);
    if (!Number.isFinite(n) || n < 0) return;
    seekTo(n / fps());
  }

  function togglePlay() {
    const video = $('vdVideo');
    if (!video || !S.hasVideo) return;
    if (video.paused) {
      // 从尾帧再按播放就从头来，省得没反应
      if (S.duration && S.cursor >= S.duration - 0.05) seekTo(0);
      video.play().catch((e) => toast('放不了：' + (e.message || '未知原因'), true));
    } else {
      video.pause();
    }
  }

  function frameNo() {
    return Math.max(0, Math.round(S.cursor * fps()));
  }

  /* ---------------- 画面刷新 ---------------- */

  function paint() {
    const video = $('vdVideo');
    const playing = video && !video.paused && !video.ended;
    const btn = $('vdPlay');
    if (btn) btn.textContent = playing ? '❚❚' : '▶';

    const tEl = $('vdTime');
    if (tEl) tEl.textContent = fmtTime(S.cursor);

    const fEl = $('vdFrame');
    // 正在输入帧号时别抢它
    if (fEl && document.activeElement !== fEl) fEl.value = String(frameNo());

    const mMeta = $('vdMeta');
    if (mMeta) {
      const parts = [];
      if (S.name) parts.push(S.name);
      if (S.duration) parts.push(fmtTime(S.duration));
      if (S.size) parts.push(fmtSize(S.size));
      if (video && video.videoWidth) parts.push(`${video.videoWidth}×${video.videoHeight}`);
      mMeta.textContent = parts.join('  ·  ');
    }

    const meas = $('vdMeas');
    if (meas) {
      if (S.measured) {
        meas.textContent = `实测 ≈ ${S.measured.toFixed(2)} fps`;
        meas.classList.add('on');
        meas.title = '点一下用这个帧率';
      } else {
        meas.textContent = '';
        meas.classList.remove('on');
      }
    }
  }

  function paintMeta() {
    const m = $('vdMeta');
    if (m) {
      const parts = [];
      if (S.name) parts.push(S.name);
      if (S.size) parts.push(fmtSize(S.size));
      m.textContent = parts.join('  ·  ');
    }
    const name = $('vdName');
    if (name) name.textContent = S.name || '未选择视频';
  }

  function paintFps() {
    const sel = $('vdFpsSel');
    const num = $('vdFpsNum');
    if (!sel || !num) return;
    const v = fps();
    const preset = FPS_PRESETS.find((p) => Math.abs(p - v) < 0.0005);
    if (preset) {
      sel.value = String(preset);
      S.customFps = false;
    } else {
      sel.value = 'custom';
      S.customFps = true;
    }
    num.classList.toggle('hidden', !S.customFps);
    num.value = String(v);
  }

  function setFps(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0.1 || n > 1000) return;
    S.fps = n;
    saveFpsPref();
    paintFps();
    paint();
  }

  function startFrameLoop() {
    const video = $('vdVideo');
    if (!video || S.rvfc || !video.requestVideoFrameCallback) return;
    S.rvfc = true;
    const tick = (now, meta) => {
      if (!S.open || video.paused) {
        S.rvfc = false;
        return;
      }
      const mt = meta.mediaTime;
      if (S.lastMedia >= 0) {
        const dt = mt - S.lastMedia;
        // 只收正常的帧间隔，跳变（拖进度、卡住）不要
        if (dt > 0.0015 && dt < 0.2) {
          S.samples.push(dt);
          if (S.samples.length > 15) S.samples.shift();
          if (S.samples.length >= 8) {
            const sorted = S.samples.slice().sort((a, b) => a - b);
            S.measured = 1 / sorted[Math.floor(sorted.length / 2)];
          }
        }
      }
      S.lastMedia = mt;
      S.cursor = mt;
      paint();
      video.requestVideoFrameCallback(tick);
    };
    video.requestVideoFrameCallback(tick);
  }

  function saveFrame() {
    const video = $('vdVideo');
    if (!video || !S.hasVideo) {
      toast('先播放一个视频', true);
      return;
    }
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) {
      toast('还没有画面，等它加载完', true);
      return;
    }
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    let url = '';
    try {
      ctx.drawImage(video, 0, 0, w, h);
      url = c.toDataURL('image/png');
    } catch (e) {
      toast('跨域视频不允许导出画面', true);
      return;
    }
    const base = (S.name || 'frame').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]+/g, '_');
    const stamp = `${base}_f${String(frameNo()).padStart(6, '0')}_${fmtTime(S.cursor).replace(/[:.]/g, '-')}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = stamp + '.png';
    a.click();
    toast('已存成 PNG：' + stamp + '.png');
  }

  /* ---------------- 事件 ---------------- */

  function bind() {
    const close = $('vdClose');
    if (close) close.addEventListener('click', closePage);

    const openBtn = $('vdOpen');
    if (openBtn)
      openBtn.addEventListener('click', () => {
        const p = $('vdPath');
        openPath(p ? p.value : '');
      });

    const pathIn = $('vdPath');
    if (pathIn)
      pathIn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          openPath(pathIn.value);
        }
      });

    const pick = $('vdPick');
    if (pick) pick.addEventListener('click', pickFile);

    const file = $('vdFile');
    if (file)
      file.addEventListener('change', () => {
        if (file.files && file.files[0]) loadBlobFile(file.files[0]);
        file.value = '';
      });

    const defBtn = $('vdDefault');
    if (defBtn)
      defBtn.addEventListener('click', () => {
        if (!S.dir) {
          toast('先打开一个目录', true);
          return;
        }
        if (S.dir === defaultDir()) {
          try {
            localStorage.removeItem(DEF_KEY);
          } catch (_) {}
          toast('已取消默认目录');
        } else {
          try {
            localStorage.setItem(DEF_KEY, S.dir);
          } catch (_) {}
          toast('已设为默认目录：' + S.dir);
        }
        paintDefaultBtn();
      });

    const lib = document.querySelector('.video-lib');
    if (lib)
      lib.addEventListener('click', (e) => {
        const crumb = e.target.closest('.vd-crumb');
        if (crumb) {
          const p = $('vdPath');
          if (p) p.value = crumb.dataset.dir;
          openPath(crumb.dataset.dir);
          return;
        }
        const card = e.target.closest('.vd-card');
        if (!card) return;
        const path = card.dataset.file;
        markCardActive(path);
        pushRecent(path);
        const p = $('vdPath');
        if (p) p.value = path;
        loadSrc(streamUrl(path, Number(card.dataset.mtime) || 0), {
          name: card.dataset.name,
          size: Number(card.dataset.size) || 0,
          path,
          mode: 'path',
        });
      });

    const play = $('vdPlay');
    if (play) play.addEventListener('click', togglePlay);

    const prev = $('vdPrev');
    if (prev) prev.addEventListener('click', (e) => step(e.shiftKey ? -10 : -1));

    const next = $('vdNext');
    if (next) next.addEventListener('click', (e) => step(e.shiftKey ? 10 : 1));

    const fpsSel = $('vdFpsSel');
    if (fpsSel)
      fpsSel.addEventListener('change', () => {
        if (fpsSel.value === 'custom') {
          S.customFps = true;
          const num = $('vdFpsNum');
          if (num) {
            num.classList.remove('hidden');
            num.value = String(fps());
            num.focus();
            num.select();
          }
          return;
        }
        S.customFps = false;
        const num = $('vdFpsNum');
        if (num) num.classList.add('hidden');
        setFps(fpsSel.value);
      });

    const fpsNum = $('vdFpsNum');
    if (fpsNum)
      fpsNum.addEventListener('change', () => {
        setFps(fpsNum.value);
        paintFps();
      });

    const frameIn = $('vdFrame');
    if (frameIn) frameIn.addEventListener('change', () => jumpToFrame(frameIn.value));

    const meas = $('vdMeas');
    if (meas)
      meas.addEventListener('click', () => {
        if (!S.measured) return;
        setFps(Math.round(S.measured * 1000) / 1000);
        toast('帧率已设为 ' + fps());
      });

    const save = $('vdSave');
    if (save) save.addEventListener('click', saveFrame);

    const stage = $('vdStage');
    if (stage)
      stage.addEventListener('click', (e) => {
        // 点在原生控件上（进度条、音量）不拦
        if (e.target.closest('video') !== e.target) return;
        if (!S.hasVideo) return;
        const rect = e.target.getBoundingClientRect();
        const y = e.clientY - rect.top;
        if (y > rect.height - 34) return; // 底部那一排原生控件
        togglePlay();
      });

    bindVideo();
  }

  function bindVideo() {
    const video = $('vdVideo');
    if (!video) return;

    video.addEventListener('loadedmetadata', () => {
      S.hasVideo = true;
      S.duration = video.duration || 0;
      S.cursor = video.currentTime || 0;
      setEmpty(null);
      paint();
    });

    video.addEventListener('seeked', () => {
      // 用户拖了进度条：currentTime 跟我们记的游标差得远，才把游标拉回来。
      // 差半帧内的别动，否则浏览器对齐帧边界时的抖动会让游标来回被改。
      const ct = video.currentTime;
      if (Math.abs(ct - S.cursor) > 1.5 / fps()) S.cursor = ct;
      paint();
    });

    video.addEventListener('timeupdate', () => {
      // 没有 requestVideoFrameCallback 的老浏览器，用 timeupdate 兜底
      if (!video.paused && !video.requestVideoFrameCallback) {
        S.cursor = video.currentTime;
        paint();
      }
    });

    video.addEventListener('play', () => {
      S.lastMedia = -1;
      S.samples = [];
      paint();
      startFrameLoop();
    });

    video.addEventListener('pause', () => {
      S.cursor = video.currentTime;
      paint();
    });

    video.addEventListener('ended', () => {
      S.cursor = S.duration || video.currentTime;
      paint();
    });

    video.addEventListener('error', () => {
      const code = video.error ? video.error.code : 0;
      const map = {
        1: '加载被中断',
        2: '读取视频时出错',
        3: '解码失败：这个封装 / 编码浏览器不支持',
        4: '地址打不开，或格式不支持',
      };
      const msg = map[code] || '加载失败';
      setEmpty(
        '<strong>' +
          esc(msg) +
          '</strong><span>常见原因：mkv / avi / h264 以外的编码。转成 mp4（H.264）最稳；远程地址还要允许跨域。</span>'
      );
      toast('视频打不开：' + msg, true);
    });

    // 拖文件 / 拖文本路径进页面
    const page = $('videoPage');
    if (page) {
      ['dragover', 'dragenter'].forEach((t) =>
        page.addEventListener(t, (e) => {
          e.preventDefault();
          page.classList.add('dragging');
        })
      );
      ['dragleave', 'dragend'].forEach((t) =>
        page.addEventListener(t, (e) => {
          if (e.target === page) page.classList.remove('dragging');
        })
      );
      page.addEventListener('drop', (e) => {
        e.preventDefault();
        page.classList.remove('dragging');
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) {
          loadBlobFile(f);
          return;
        }
        const txt = e.dataTransfer && e.dataTransfer.getData('text/plain');
        if (txt) {
          const p = $('vdPath');
          if (p) p.value = txt.trim();
          openPath(txt.trim());
        }
      });
    }
  }

  function onKey(e) {
    if (!S.open) return;
    const tag = (e.target && e.target.tagName) || '';
    const typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
    if (typing) return; // 输入框里按方向键不动画面
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const k = e.key;
    if (k === 'ArrowLeft' || k === ',' || k === '，') {
      e.preventDefault();
      step(e.shiftKey ? -10 : -1);
    } else if (k === 'ArrowRight' || k === '.' || k === '。') {
      e.preventDefault();
      step(e.shiftKey ? 10 : 1);
    } else if (k === ' ' || k === 'Spacebar') {
      e.preventDefault();
      togglePlay();
    } else if (k === 'Home') {
      e.preventDefault();
      seekTo(0);
    } else if (k === 'End') {
      e.preventDefault();
      seekTo(S.duration || 0);
    }
  }

  /* ---------------- 入口 ---------------- */

  function bindEntry() {
    const btn = $('videoBtn');
    if (btn)
      btn.addEventListener('click', () => {
        if (!window.gdvPanel || !window.gdvPanel.open('video')) openPage();
      });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && S.open) {
        const active = document.activeElement;
        // 输入框里按 Esc 先退聚焦，再按才关页面
        if (active && (active.tagName === 'INPUT' || active.tagName === 'SELECT')) {
          active.blur();
          return;
        }
        closePage();
        return;
      }
      onKey(e);
    });
    if (window.gdvPanel && window.gdvPanel.is('video')) openPage();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindEntry);
  else bindEntry();

  // 给控制台 / 自动化检查用
  window.gshowVideo = {
    open: openPage,
    close: closePage,
    openPath: (p) => {
      if (!S.open) openPage();
      setTimeout(() => openPath(p), 30);
    },
    state: () => ({
      open: S.open,
      fps: fps(),
      cursor: S.cursor,
      frame: frameNo(),
      name: S.name,
      duration: S.duration,
      dir: S.dir,
      cards: document.querySelectorAll('#vdGrid .vd-card').length,
    }),
  };
})();
// prize add by yanliang 20261105-end
