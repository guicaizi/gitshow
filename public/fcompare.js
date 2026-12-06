/**
 * prize add by yanliang 20261110-start
 * 首页「文件夹比对」整页版：左右各选一个目录，逐文件列出相同 / 不同 / 只在一边，
 * 点一行看这段 diff，按行或按批把左边覆盖到右边、右边覆盖到左边，多出来的那份也能删掉。
 *
 * 设计取舍：
 * - 列表按「路径 + 状态」平铺而不是树：比对结果本来就是扁平的，树只会多一层折叠负担；
 *   目录前缀压成灰色小字，扫起来比缩进更省眼。
 * - 同步只做「整文件覆盖」不做逐行合并：两边都改过的文件硬合会丢代码，宁可让人看 diff 自己选。
 * - 覆盖 / 删除都走服务端 fc-sync，前端不改本地状态，成功后只把这一行就地改成「相同」，
 *   想重新核对整棵树再点「比对」。
 * prize add by yanliang 20261110-end
 */
'use strict';

(function () {
  const LS = {
    left: 'gdv.fc.left',
    right: 'gdv.fc.right',
    ignore: 'gdv.fc.ignore',
    onlyDiff: 'gdv.fc.onlyDiff',
    quick: 'gdv.fc.quick',
    width: 'gdv.fc.listW',
  };
  // prize add by yanliang for 左右目录默认值（本地源码 vs Y 盘副本）+ 旧键迁移, 20261110-start
  const DEFAULT_LEFT = 'D:\\ksdemo\\PriSystemUI';
  const DEFAULT_RIGHT = 'Y:\\PriApp\\PriSystemUi_s';
  // prize add by yanliang for 左右目录默认值（本地源码 vs Y 盘副本）+ 旧键迁移, 20261110-end
  const MAX_ROWS = 3000;
  const MAX_DIFF_LINES = 6000;

  const S = {
    open: false,
    left: '',
    right: '',
    ignore: '',
    quick: false,
    onlyDiff: false,
    filter: '',
    entries: [],
    stats: null,
    truncated: false,
    comparing: false,
    active: '', // 当前详情对应的 rel
    pickerTarget: '', // 'left' | 'right'
    pickerPath: '',
    pickerParent: '',
    pickerDrives: null,
  };

  const STATUS_TEXT = { same: '相同', diff: '内容不同', left: '只在左侧', right: '只在右侧' };
  const STATUS_MARK = { same: '=', diff: '≠', left: '−', right: '+' };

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

  function fmtSize(n) {
    if (n == null) return '—';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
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

  async function apiPost(action, body) {
    const res = await fetch(`/api/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || '请求失败');
    return data;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function ls(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v == null ? fallback : v;
    } catch (_) {
      return fallback;
    }
  }

  function lsSet(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch (_) {}
  }

  /* ---------------- 页面骨架 ---------------- */

  function shell() {
    return `
      <div class="fc-bar">
        <div class="fc-brand">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 9.3v1.2"></path>
            <path d="M3 9.5h13.5A1.5 1.5 0 0 1 18 11v6.5A1.5 1.5 0 0 1 16.5 19h-12A1.5 1.5 0 0 1 3 17.5z"></path>
            <path d="M19.5 7.5v6"></path>
          </svg>
          <span>文件夹比对</span>
        </div>

        <div class="fc-paths">
          <div class="fc-side">
            <span class="fc-tag">左</span>
            <input id="fcLeft" class="fc-in" spellcheck="false" placeholder="左侧目录，例如 D:\\proj\\v1" />
            <button id="fcPickL" class="fc-pick" type="button" title="浏览磁盘，选择左侧目录" aria-label="选择左侧目录">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h7A1.5 1.5 0 0 1 19 9.5v8A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z"></path>
              </svg>
            </button>
          </div>
          <button id="fcSwap" class="fc-swap" type="button" title="交换左右两侧" aria-label="交换左右">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 8h13l-3-3M20 16H7l3 3"></path>
            </svg>
          </button>
          <div class="fc-side">
            <span class="fc-tag">右</span>
            <input id="fcRight" class="fc-in" spellcheck="false" placeholder="右侧目录，例如 D:\\proj\\v2" />
            <button id="fcPickR" class="fc-pick" type="button" title="浏览磁盘，选择右侧目录" aria-label="选择右侧目录">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h7A1.5 1.5 0 0 1 19 9.5v8A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z"></path>
              </svg>
            </button>
          </div>
        </div>

        <button id="fcRun" class="btn primary small" type="button">比对</button>
        <button id="fcClose" class="btn icon" type="button" title="关闭（Esc）" aria-label="关闭">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <path d="M6 6l12 12M18 6L6 18"></path>
          </svg>
        </button>
      </div>

      <div class="fc-tools">
        <div class="fc-chips" id="fcChips"></div>
        <input id="fcFilter" class="fc-in fc-filter" spellcheck="false" placeholder="筛选路径，支持 / 分段" />
        <input id="fcIgnore" class="fc-in fc-ignore" spellcheck="false" placeholder="忽略：*.log, build/, node_modules/" title="逗号分隔；* ? 通配，末尾带 / 只忽略目录" />
        <label class="fc-check"><input id="fcOnlyDiff" type="checkbox" />只看差异</label>
        <label class="fc-check" title="同大小 + 同修改时间就当相同，不读内容；大目录首轮能快很多"><input id="fcQuick" type="checkbox" />快速模式</label>
        <span class="fc-spacer"></span>
        <button id="fcAllL2R" class="btn small" type="button" title="把有差异和只在左侧的文件，全部用左侧覆盖到右侧">全部 → 右侧</button>
        <button id="fcAllR2L" class="btn small" type="button" title="把有差异和只在右侧的文件，全部用右侧覆盖到左侧">全部 → 左侧</button>
      </div>

      <div class="fc-body">
        <aside class="fc-list" id="fcList">
          <div class="fc-list-head">
            <span class="fc-list-title">文件</span>
            <span class="fc-list-count" id="fcCount">0</span>
          </div>
          <ul class="fc-rows" id="fcRows"></ul>
        </aside>
        <div class="fc-resizer" id="fcResizer" title="拖动调整列表宽度，双击复位"></div>
        <section class="fc-detail" id="fcDetailPane">
          <div class="fc-detail-empty" id="fcDetailEmpty">
            <strong>两侧各选一个目录，点「比对」</strong>
            <span>列表里 <b>≠</b> 内容不同、<b>−</b> 只在左侧、<b>+</b> 只在右侧；点一行看差异，行尾按钮可直接覆盖或删除。</span>
          </div>
          <div class="fc-detail-body hidden" id="fcDetailBody"></div>
        </section>
      </div>

      <!-- prize add by yanliang for 文件夹比对：页内目录选择器, 20261110-start -->
      <div class="fc-picker hidden" id="fcPicker">
        <div class="fc-picker-box">
          <div class="fc-picker-head">
            <span id="fcPickerTitle">选择目录</span>
            <button id="fcPickerClose" class="fc-picker-x" type="button" aria-label="关闭">×</button>
          </div>
          <div class="fc-picker-path" id="fcPickerPath"></div>
          <div class="fc-picker-drives hidden" id="fcPickerDrives"></div>
          <ul class="fc-picker-list" id="fcPickerList"></ul>
          <div class="fc-picker-foot">
            <button id="fcPickerUp" class="btn small" type="button">上一级</button>
            <span class="fc-spacer"></span>
            <button id="fcPickerPick" class="btn primary small" type="button">用这个目录</button>
          </div>
        </div>
      </div>
      <!-- prize add by yanliang for 文件夹比对：页内目录选择器, 20261110-end -->
    `;
  }

  /* ---------------- 打开 / 关闭 ---------------- */

  // prize add by yanliang for 默认路径改为 D盘源码 vs Y盘副本，旧键一次性迁移（设置保留，路径换成新默认）, 20261110-start
  function migrateKeys() {
    try {
      if (localStorage.getItem(LS.left) !== null && localStorage.getItem('gdv.fc.migrated') !== '1') {
        localStorage.setItem(LS.left, DEFAULT_LEFT);
        localStorage.setItem(LS.right, DEFAULT_RIGHT);
        localStorage.setItem('gdv.fc.migrated', '1');
      }
    } catch (_) {}
  }
  // prize add by yanliang for 默认路径改为 D盘源码 vs Y盘副本，旧键一次性迁移（设置保留，路径换成新默认）, 20261110-end

  function openPage() {
    const page = $('fcPage');
    if (!page || S.open) return;
    S.open = true;
    page.innerHTML = shell();
    page.classList.remove('hidden');
    document.body.classList.add('fc-open');

    migrateKeys();

    S.ignore = ls(LS.ignore, '');
    S.onlyDiff = ls(LS.onlyDiff, '') === '1';
    S.quick = ls(LS.quick, '') === '1';
    S.left = ls(LS.left, DEFAULT_LEFT);
    S.right = ls(LS.right, DEFAULT_RIGHT);

    const li = $('fcLeft');
    const ri = $('fcRight');
    const ig = $('fcIgnore');
    const od = $('fcOnlyDiff');
    const qk = $('fcQuick');
    if (li) li.value = S.left;
    if (ri) ri.value = S.right;
    if (ig) ig.value = S.ignore;
    if (od) od.checked = S.onlyDiff;
    if (qk) qk.checked = S.quick;

    bindPage();
    paintChips();
    // 上次的两个目录都在，直接重跑一次，省得每次进来还得点一下
    if (S.left && S.right) runCompare();
  }

  function closePage() {
    if (!S.open) return;
    S.open = false;
    const picker = $('fcPicker');
    if (picker) picker.classList.add('hidden');
    const page = $('fcPage');
    if (page) {
      page.classList.add('hidden');
      page.innerHTML = '';
    }
    document.body.classList.remove('fc-open');
    if (window.gdvPanel && window.gdvPanel.is('fc')) window.gdvPanel.closeWindow();
  }

  /* ---------------- 事件绑定 ---------------- */

  function bindPage() {
    $('fcClose').addEventListener('click', closePage);
    $('fcRun').addEventListener('click', runCompare);

    $('fcPickL').addEventListener('click', () => openPicker('left'));
    $('fcPickR').addEventListener('click', () => openPicker('right'));

    $('fcSwap').addEventListener('click', () => {
      const l = $('fcLeft').value.trim();
      const r = $('fcRight').value.trim();
      $('fcLeft').value = r;
      $('fcRight').value = l;
      if (r && l) runCompare();
    });

    ['fcLeft', 'fcRight'].forEach((id) => {
      $(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') runCompare();
      });
    });

    $('fcIgnore').addEventListener('change', () => {
      S.ignore = $('fcIgnore').value.trim();
      lsSet(LS.ignore, S.ignore);
    });
    $('fcIgnore').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        S.ignore = $('fcIgnore').value.trim();
        lsSet(LS.ignore, S.ignore);
        runCompare();
      }
    });

    $('fcOnlyDiff').addEventListener('change', () => {
      S.onlyDiff = $('fcOnlyDiff').checked;
      lsSet(LS.onlyDiff, S.onlyDiff ? '1' : '0');
      renderRows();
    });

    $('fcQuick').addEventListener('change', () => {
      S.quick = $('fcQuick').checked;
      lsSet(LS.quick, S.quick ? '1' : '0');
    });

    $('fcFilter').addEventListener('input', () => {
      S.filter = $('fcFilter').value.trim().toLowerCase();
      renderRows();
    });

    $('fcAllL2R').addEventListener('click', () => syncAll('l2r'));
    $('fcAllR2L').addEventListener('click', () => syncAll('r2l'));

    $('fcRows').addEventListener('click', onRowClick);

    $('fcPickerClose').addEventListener('click', closePicker);
    $('fcPickerUp').addEventListener('click', () => {
      if (S.pickerParent) loadPicker(S.pickerParent);
    });
    $('fcPickerPick').addEventListener('click', () => {
      applyPicker(S.pickerPath);
      closePicker();
    });
    $('fcPickerList').addEventListener('click', (e) => {
      const li = e.target.closest('li[data-path]');
      if (li) loadPicker(li.dataset.path);
    });
    $('fcPickerDrives').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-path]');
      if (b) loadPicker(b.dataset.path);
    });

    bindResizer();
    bindKeys();
  }

  function bindKeys() {
    if (bindKeys.done) return;
    bindKeys.done = true;
    document.addEventListener('keydown', (e) => {
      if (!S.open) return;
      if (e.key === 'Escape') {
        const picker = $('fcPicker');
        if (picker && !picker.classList.contains('hidden')) {
          closePicker();
          return;
        }
        const active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'SELECT')) {
          active.blur();
          return;
        }
        closePage();
      }
    });
  }

  /* ---------------- 比对 ---------------- */

  async function runCompare() {
    if (S.comparing) return;
    const left = $('fcLeft').value.trim();
    const right = $('fcRight').value.trim();
    if (!left || !right) {
      toast('两侧目录都要填', true);
      return;
    }

    S.comparing = true;
    const btn = $('fcRun');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '比对中…';
    }
    const startedAt = Date.now();
    $('fcRows').innerHTML = '<li class="fc-row fc-loading">正在启动比对…</li>';
    $('fcChips').innerHTML = '<span class="fc-chip">读取中</span>';

    try {
      // 大目录比一遍要几十秒：先领任务号，再轮进度，界面上能看到扫到哪了
      const { job } = await apiGet('fc-compare', {
        left,
        right,
        ignore: $('fcIgnore').value.trim(),
        quick: $('fcQuick').checked ? '1' : '0',
        async: '1',
      });

      let data = null;
      for (;;) {
        await sleep(300);
        if (!S.open || !$('fcRun')) return; // 页面已关闭，服务端任务自己会收尾
        const p = await apiGet('fc-progress', { job });
        paintProgress(p, startedAt);
        if (p.done) {
          if (p.error) throw new Error(p.error);
          data = p.result;
          break;
        }
      }

      S.left = data.left;
      S.right = data.right;
      S.entries = data.entries || [];
      S.stats = data.stats || null;
      S.truncated = !!data.truncated;
      S.active = '';
      lsSet(LS.left, data.left);
      lsSet(LS.right, data.right);
      $('fcLeft').value = data.left;
      $('fcRight').value = data.right;

      paintChips();
      renderRows();
      showDetailEmpty(
        `<strong>比对完成，用时 ${(data.elapsedMs / 1000).toFixed(1)} s</strong>
         <span>${S.entries.length} 个文件：${STATUS_TEXT.diff} ${data.stats.diff}、${STATUS_TEXT.left} ${data.stats.left}、${STATUS_TEXT.right} ${data.stats.right}、${STATUS_TEXT.same} ${data.stats.same}</span>`
      );
    } catch (err) {
      $('fcRows').innerHTML = `<li class="fc-row fc-loading">${esc(err.message)}</li>`;
      toast(err.message, true);
    } finally {
      S.comparing = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = '比对';
      }
    }
  }

  // 把服务端阶段性进度写成一行字，让人知道它没死
  function paintProgress(p, startedAt) {
    const row = document.querySelector('#fcRows .fc-loading');
    if (!row) return;
    const sec = Math.round((Date.now() - startedAt) / 1000);
    const n = (x) => Number(x || 0).toLocaleString('zh-CN');
    let text;
    if (p.phase === 'scan') {
      text = `正在遍历两个目录… 已发现 ${n(p.scanned)} 个文件（${sec}s）`;
    } else if (p.phase === 'stat') {
      text = `读取文件信息… ${n(p.statDone)} / ${n(p.statTotal)}（${sec}s）`;
    } else if (p.phase === 'hash') {
      text = `内容比对中… ${n(p.hashed)} / ${n(p.needHash)}，共扫描 ${n(p.scanned)} 个文件（${sec}s）`;
      // 内容比对是大头：两侧是直接拷贝来的（修改时间一致），快速模式能把这步整个跳过
      if (p.needHash > 2000) {
        text += `\n文件多，这步要读两边的内容。若两侧是直接拷贝来的副本，勾上「快速模式」再点比对能快很多。`;
      }
    } else {
      text = `比对中…（${sec}s）`;
    }
    row.textContent = text;
  }

  function paintChips() {
    const el = $('fcChips');
    if (!el) return;
    const st = S.stats;
    if (!st) {
      el.innerHTML = '<span class="fc-chip">还没比对</span>';
      return;
    }
    el.innerHTML = `
      <span class="fc-chip c-diff">${STATUS_TEXT.diff} ${st.diff}</span>
      <span class="fc-chip c-left">${STATUS_TEXT.left} ${st.left}</span>
      <span class="fc-chip c-right">${STATUS_TEXT.right} ${st.right}</span>
      <span class="fc-chip c-same">${STATUS_TEXT.same} ${st.same}</span>
      ${S.truncated ? '<span class="fc-chip c-warn">文件太多，已截断</span>' : ''}
    `;
  }

  /* ---------------- 列表 ---------------- */

  function visibleEntries() {
    const out = [];
    for (const e of S.entries) {
      if (S.onlyDiff && e.status === 'same') continue;
      if (S.filter && !e.rel.toLowerCase().includes(S.filter)) continue;
      out.push(e);
    }
    return out;
  }

  function rowHtml(e) {
    const dir = e.rel.includes('/') ? e.rel.slice(0, e.rel.lastIndexOf('/') + 1) : '';
    const name = e.rel.slice(dir.length);
    const ops = [];

    if (e.status === 'diff') {
      ops.push(`<button class="fc-op" data-op="l2r" title="用左侧覆盖右侧">→</button>`);
      ops.push(`<button class="fc-op" data-op="r2l" title="用右侧覆盖左侧">←</button>`);
    } else if (e.status === 'left') {
      ops.push(`<button class="fc-op" data-op="l2r" title="复制到右侧">→</button>`);
      ops.push(`<button class="fc-op danger" data-op="del-l" title="删掉左侧这一份">×</button>`);
    } else if (e.status === 'right') {
      ops.push(`<button class="fc-op" data-op="r2l" title="复制到左侧">←</button>`);
      ops.push(`<button class="fc-op danger" data-op="del-r" title="删掉右侧这一份">×</button>`);
    }

    return `<li class="fc-row st-${e.status}${S.active === e.rel ? ' active' : ''}" data-rel="${esc(e.rel)}">
      <span class="fc-badge">${STATUS_MARK[e.status] || '?'}</span>
      <span class="fc-name">${esc(name)}${dir ? `<span class="fc-dir">${esc(dir)}</span>` : ''}</span>
      <span class="fc-ops">${ops.join('')}</span>
    </li>`;
  }

  function renderRows() {
    const list = $('fcRows');
    if (!list) return;
    const rows = visibleEntries();
    const total = rows.length;
    const shown = rows.slice(0, MAX_ROWS);
    let html = shown.map(rowHtml).join('');
    if (total > shown.length) {
      html += `<li class="fc-row fc-loading">还有 ${total - shown.length} 项没渲染，用筛选缩小范围</li>`;
    }
    if (!total) {
      html = `<li class="fc-row fc-loading">${S.entries.length ? '没有符合筛选条件的文件' : '还没有比对结果'}</li>`;
    }
    list.innerHTML = html;
    const cnt = $('fcCount');
    if (cnt) cnt.textContent = String(total);
  }

  function onRowClick(e) {
    const opBtn = e.target.closest('button[data-op]');
    const li = e.target.closest('li[data-rel]');
    if (!li) return;
    const rel = li.dataset.rel;
    if (opBtn) {
      e.stopPropagation();
      doRowOp(li, rel, opBtn.dataset.op);
      return;
    }
    openDiff(rel);
  }

  /* ---------------- 详情 / diff ---------------- */

  function showDetailEmpty(html) {
    const empty = $('fcDetailEmpty');
    const body = $('fcDetailBody');
    if (!empty || !body) return;
    empty.classList.remove('hidden');
    body.classList.add('hidden');
    if (html) empty.innerHTML = html;
  }

  function findEntry(rel) {
    return S.entries.find((x) => x.rel === rel) || null;
  }

  async function openDiff(rel) {
    const entry = findEntry(rel);
    if (!entry) return;
    S.active = rel;
    renderRows();

    const empty = $('fcDetailEmpty');
    const body = $('fcDetailBody');
    if (empty) empty.classList.add('hidden');
    if (!body) return;
    body.classList.remove('hidden');

    const ops = [];
    if (entry.status === 'diff') {
      ops.push('<button class="btn small primary" data-op="l2r" type="button">用左侧覆盖右侧</button>');
      ops.push('<button class="btn small" data-op="r2l" type="button">用右侧覆盖左侧</button>');
    } else if (entry.status === 'left') {
      ops.push('<button class="btn small primary" data-op="l2r" type="button">复制到右侧</button>');
      ops.push('<button class="btn small" data-op="del-l" type="button">删掉左侧这一份</button>');
    } else if (entry.status === 'right') {
      ops.push('<button class="btn small primary" data-op="r2l" type="button">复制到左侧</button>');
      ops.push('<button class="btn small" data-op="del-r" type="button">删掉右侧这一份</button>');
    }

    body.innerHTML = `
      <div class="fc-detail-head">
        <div class="fc-detail-path" title="${esc(rel)}">${esc(rel)}</div>
        <div class="fc-detail-meta">${STATUS_TEXT[entry.status]} · 左 ${fmtSize(entry.sizeL)} · 右 ${fmtSize(entry.sizeR)}</div>
        <div class="fc-detail-ops">${ops.join('')}</div>
      </div>
      <div class="fc-detail-scroll" id="fcDiffScroll"><div class="fc-detail-tip">读取差异…</div></div>
    `;

    body.querySelectorAll('button[data-op]').forEach((b) => {
      b.addEventListener('click', () => {
        const li = document.querySelector(`#fcRows li[data-rel="${cssEscape(rel)}"]`);
        doRowOp(li, rel, b.dataset.op);
      });
    });

    if (entry.status === 'same') {
      const sc = $('fcDiffScroll');
      if (sc) sc.innerHTML = '<div class="fc-detail-tip">两边内容一致，没有差异。</div>';
      return;
    }

    try {
      const d = await apiGet('fc-diff', {
        left: S.left,
        right: S.right,
        rel,
        ignoreSpace: '0',
      });
      if (S.active !== rel) return;
      const sc = $('fcDiffScroll');
      if (!sc) return;
      if (d.tooLarge) {
        sc.innerHTML = `<div class="fc-detail-tip">文件太大（左 ${fmtSize(d.sizeL)}，右 ${fmtSize(d.sizeR)}），不适合在页面里比。可以直接用上面的按钮覆盖，或用系统里的对比工具打开。</div>`;
        return;
      }
      sc.innerHTML = renderPatch(d.patch || '');
    } catch (err) {
      const sc = $('fcDiffScroll');
      if (sc) sc.innerHTML = `<div class="fc-detail-tip">读取失败：${esc(err.message)}</div>`;
    }
  }

  function cssEscape(s) {
    return String(s).replace(/["\\]/g, '\\$&');
  }

  // 把 unified diff 摊成 .drow 行：行号列在左，前缀用底色区分增删
  function renderPatch(patch) {
    const lines = String(patch || '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();

    const out = [];
    let oldNo = 0;
    let newNo = 0;
    let inHunk = false;
    let shown = 0;

    for (const line of lines) {
      if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file') || line.startsWith('similarity index') || line.startsWith('rename ')) {
        continue;
      }
      if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
      if (line.startsWith('@@')) {
        const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
        if (m) {
          oldNo = Number(m[1]);
          newNo = Number(m[2]);
        }
        inHunk = true;
        out.push(`<div class="hunk-head">${esc(line)}</div>`);
        continue;
      }
      if (!inHunk) continue;
      if (shown++ > MAX_DIFF_LINES) {
        out.push('<div class="fc-detail-tip">差异行太多，后面省略了。用覆盖按钮直接处理吧。</div>');
        break;
      }

      if (line.startsWith('+')) {
        out.push(`<div class="drow"><span class="ln r-add">${newNo++}</span><span class="code r-add">${esc(line.slice(1))}</span></div>`);
      } else if (line.startsWith('-')) {
        out.push(`<div class="drow"><span class="ln r-del">${oldNo++}</span><span class="code r-del">${esc(line.slice(1))}</span></div>`);
      } else if (line.startsWith('\\')) {
        out.push(`<div class="drow r-note"><span class="note">${esc(line.slice(1))}</span></div>`);
      } else {
        oldNo++;
        out.push(`<div class="drow"><span class="ln">${newNo++}</span><span class="code">${esc(line.slice(1))}</span></div>`);
      }
    }

    if (!out.length) return '<div class="fc-detail-tip">没有可显示的差异（可能是空文件）。</div>';
    return `<div class="drows inline">${out.join('')}</div>`;
  }

  /* ---------------- 同步 ---------------- */

  function markSame(rel, dir) {
    const e = findEntry(rel);
    if (e) {
      e.status = 'same';
      // 覆盖之后两边大小就是源侧的大小，方向别搞反
      if (dir === 'l2r') e.sizeR = e.sizeL;
      else if (dir === 'r2l') e.sizeL = e.sizeR;
    }
    recount();
  }

  function dropRow(rel) {
    S.entries = S.entries.filter((x) => x.rel !== rel);
    recount();
  }

  function recount() {
    const st = { same: 0, diff: 0, left: 0, right: 0 };
    for (const e of S.entries) st[e.status] = (st[e.status] || 0) + 1;
    S.stats = st;
    paintChips();
    renderRows();
  }

  async function doRowOp(li, rel, op) {
    const entry = findEntry(rel);
    if (!entry) return;

    let payload;
    if (op === 'del-l') payload = { rels: [rel], dir: 'r2l', op: 'delete' };
    else if (op === 'del-r') payload = { rels: [rel], dir: 'l2r', op: 'delete' };
    else payload = { rels: [rel], dir: op, op: 'copy' };

    const verb =
      op === 'del-l' ? '删除左侧这一份' : op === 'del-r' ? '删除右侧这一份' : op === 'l2r' ? '用左侧覆盖右侧' : '用右侧覆盖左侧';
    if (!confirm(`${verb}？\n${rel}`)) return;

    if (li) li.classList.add('busy');
    try {
      const r = await apiPost('fc-sync', { left: S.left, right: S.right, ...payload });
      const fail = (r.failed || [])[0];
      if (fail) throw new Error(fail.error || '同步失败');
      if (op.startsWith('del')) dropRow(rel);
      else markSame(rel, op);
      // 同步完把详情里的按钮收回，避免对着旧 diff 再点一次
      if (S.active === rel) {
        S.active = '';
        showDetailEmpty(
          `<strong>${verb}：${esc(rel)}</strong><span>这一行已按同步结果更新，要重新核对整棵树就再点一次「比对」。</span>`
        );
      }
      toast(verb + '：' + rel);
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (li) li.classList.remove('busy');
    }
  }

  async function syncAll(dir) {
    const pick = dir === 'l2r' ? ['diff', 'left'] : ['diff', 'right'];
    const list = S.entries.filter((e) => pick.includes(e.status));
    if (!list.length) {
      toast('没有需要同步的文件');
      return;
    }
    const word = dir === 'l2r' ? '左侧 → 右侧' : '右侧 → 左侧';
    if (!confirm(`${word}：共 ${list.length} 个文件将被覆盖，确定继续？`)) return;

    const btn = dir === 'l2r' ? $('fcAllL2R') : $('fcAllR2L');
    if (btn) btn.disabled = true;
    try {
      const r = await apiPost('fc-sync', {
        left: S.left,
        right: S.right,
        rels: list.map((e) => e.rel),
        dir,
        op: 'copy',
      });
      for (const e of list) e.status = 'same';
      recount();
      const ok = r.done || 0;
      const bad = (r.failed || []).length;
      toast(`已同步 ${ok} 个文件${bad ? `，${bad} 个失败` : ''}`, bad > 0);
      if (bad) {
        showDetailEmpty(
          `<strong>有 ${bad} 个文件没同步成功</strong><span>${esc(
            (r.failed || []).slice(0, 5).map((f) => f.rel + '：' + f.error).join('\n')
          )}</span>`
        );
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ---------------- 目录选择器 ---------------- */

  function openPicker(target) {
    S.pickerTarget = target;
    const picker = $('fcPicker');
    if (!picker) return;
    picker.classList.remove('hidden');
    $('fcPickerTitle').textContent = target === 'left' ? '选择左侧目录' : '选择右侧目录';
    const cur = target === 'left' ? $('fcLeft').value.trim() : $('fcRight').value.trim();
    loadPicker(cur || S.pickerPath || '');
  }

  function closePicker() {
    const picker = $('fcPicker');
    if (picker) picker.classList.add('hidden');
  }

  async function loadPicker(path) {
    const list = $('fcPickerList');
    if (list) list.innerHTML = '<li class="fc-picker-tip">读取中…</li>';
    try {
      const d = await apiGet('ls', { path: path || '' });
      S.pickerPath = d.path;
      S.pickerParent = d.parent || '';
      S.pickerDrives = d.drives || null;
      $('fcPickerPath').textContent = d.path;
      $('fcPickerPath').title = d.path;

      const up = $('fcPickerUp');
      if (up) up.disabled = !d.parent;

      const drivesBox = $('fcPickerDrives');
      if (drivesBox) {
        if (d.drives && d.drives.length) {
          drivesBox.classList.remove('hidden');
          drivesBox.innerHTML = d.drives
            .map((x) => `<button class="btn small" data-path="${esc(x.path)}" type="button">${esc(x.name || x.path)}</button>`)
            .join('');
        } else {
          drivesBox.classList.add('hidden');
          drivesBox.innerHTML = '';
        }
      }

      if (!list) return;
      const dirs = d.dirs || [];
      list.innerHTML = dirs.length
        ? dirs
            .map(
              (x) => `<li data-path="${esc(x.path)}" title="${esc(x.path)}">
                <span class="fc-picker-ico">
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l2 2h7A1.5 1.5 0 0 1 19 9.5v8A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z"></path>
                  </svg>
                </span>
                <span class="fc-picker-name">${esc(x.name)}</span>
                ${x.isRepo ? '<span class="fc-picker-tag">git</span>' : ''}
              </li>`
            )
            .join('')
        : '<li class="fc-picker-tip">这里没有子目录</li>';
    } catch (err) {
      if (list) list.innerHTML = `<li class="fc-picker-tip">${esc(err.message)}</li>`;
    }
  }

  function applyPicker(path) {
    if (!path) return;
    if (S.pickerTarget === 'left') {
      $('fcLeft').value = path;
      S.left = path;
      lsSet(LS.left, path);
    } else {
      $('fcRight').value = path;
      S.right = path;
      lsSet(LS.right, path);
    }
  }

  /* ---------------- 列表宽度拖拽 ---------------- */

  function bindResizer() {
    const bar = $('fcResizer');
    const aside = $('fcList');
    if (!bar || !aside) return;

    const saved = Number(ls(LS.width, ''));
    if (saved > 200) aside.style.width = saved + 'px';

    let dragging = false;
    bar.addEventListener('mousedown', (e) => {
      dragging = true;
      e.preventDefault();
      document.body.style.cursor = 'col-resize';
    });
    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const rect = aside.getBoundingClientRect();
      const w = Math.max(240, Math.min(e.clientX - rect.left, window.innerWidth - 320));
      aside.style.width = w + 'px';
    });
    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = '';
      const w = parseInt(aside.style.width, 10);
      if (w > 0) lsSet(LS.width, String(w));
    });
    bar.addEventListener('dblclick', () => {
      aside.style.width = '';
      lsSet(LS.width, '');
    });
  }

  /* ---------------- 入口 ---------------- */

  function bindEntry() {
    const btn = $('fcBtn');
    if (btn)
      btn.addEventListener('click', () => {
        if (!window.gdvPanel || !window.gdvPanel.open('fc')) openPage();
      });
    if (window.gdvPanel && window.gdvPanel.is('fc')) openPage();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindEntry);
  else bindEntry();

  // 给控制台 / 自动化检查用
  window.gshowCompare = {
    open: openPage,
    close: closePage,
    compare: (l, r) => {
      if (!S.open) openPage();
      setTimeout(() => {
        $('fcLeft').value = l;
        $('fcRight').value = r;
        runCompare();
      }, 40);
    },
    state: () => ({
      open: S.open,
      left: S.left,
      right: S.right,
      stats: S.stats,
      rows: document.querySelectorAll('#fcRows li[data-rel]').length,
      active: S.active,
    }),
  };
})();
