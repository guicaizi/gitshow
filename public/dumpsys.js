/**
 * prize add by yanliang 20261118-start
 * 实时日志页「抓 SysUI Dump」的展示层：调 server-dumpsys 抓 dump，
 * 按「段 / 字段 / 值 / 中文说明」四列摊开，支持字段名下拉 + 关键字 + 只看已收录说明。
 * 原文落盘路径在页脚常驻，切到「原始文本」能看没拆过的输出。
 */
'use strict';

(function () {
  const S = {
    open: false,
    busy: false,
    serial: '',
    data: null,
    error: '',
    kw: '',
    field: '',
    module: '',
    knownOnly: false,
    raw: false,
  };

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  }

  function fmtClock(ms) {
    if (!ms) return '-';
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function toast(msg, bad) {
    if (typeof window.toast === 'function') window.toast(msg, bad);
  }

  async function apiPost(action, payload) {
    const res = await fetch(`/api/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || '请求失败');
    return data;
  }

  /* ---------------- 页面 ---------------- */

  function shell() {
    return `
      <div class="dump-head">
        <button class="btn icon dump-back" id="dumpBack" title="返回实时日志">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M15 5l-7 7 7 7"></path>
          </svg>
        </button>
        <span class="log-title">SysUI Dump<em class="log-cmd" id="dumpCmd"></em></span>
        <span class="dump-meta" id="dumpMeta">未抓取</span>
        <button class="btn small primary" id="dumpRun">重新抓取</button>
        <button class="btn small" id="dumpRaw" title="看未经拆解的原始 dumpsys 文本">原始文本</button>
        <button class="btn small" id="dumpSave" title="把原始 dump 下载成 .txt">保存</button>
      </div>
      <div class="dump-bar">
        <span class="log-lbl">模块</span>
        <select id="dumpModule" class="log-dev dump-module" title="按 SystemUI 模块筛（dump 里的类名分段）"><option value="">全部模块</option></select>
        <button class="btn small hidden" id="dumpModClear" title="清掉模块筛选">清除模块</button>
        <span class="log-sep"></span>
        <span class="log-lbl">字段筛选</span>
        <input id="dumpKw" class="log-in dump-kw" spellcheck="false" placeholder="字段名 / 值 / 说明 / 原文，空格=且，| =或（可带 =）" />
        <select id="dumpField" class="log-dev dump-field" title="按字段名筛（去重后的字段清单）"><option value="">全部字段</option></select>
        <label class="adb-chk" title="隐藏未收录进词库的字段"><input type="checkbox" id="dumpKnown" />只看有说明</label>
        <span class="log-sep"></span>
        <span class="log-stat" id="dumpStat"></span>
      </div>
      <div class="dump-body" id="dumpBody"></div>
      <div class="dump-foot">
        <span class="dump-path" id="dumpPath">落盘：TEMP\\sysui_dump.txt（与手动命令同一份）</span>
        <span class="log-foot-hint">点段名展开 / 收起 · 点「只看此模块」直接筛模块 · 说明来自内置词库，未收录的按原始字段名理解</span>
      </div>`;
  }

  function openPanel(serial) {
    const page = $('dumpPage');
    if (!page) return;
    if (serial) S.serial = serial;
    S.open = true;
    page.classList.remove('hidden');
    document.body.classList.add('dump-open');
    page.innerHTML = shell();
    bind();
    capture();
  }

  function closePanel() {
    S.open = false;
    const page = $('dumpPage');
    if (page) {
      page.classList.add('hidden');
      page.innerHTML = '';
    }
    document.body.classList.remove('dump-open');
  }

  /* ---------------- 抓取 ---------------- */

  async function capture() {
    if (S.busy) return;
    if (!S.serial) {
      const sel = $('logDev');
      S.serial = (sel && sel.value) || '';
    }
    if (!S.serial) {
      S.error = '没有可用的设备，先在实时日志页连上 USB 调试';
      renderStatus();
      return;
    }
    S.busy = true;
    S.error = '';
    renderStatus();
    const run = $('dumpRun');
    if (run) {
      run.disabled = true;
      run.textContent = '抓取中…';
    }
    try {
      S.data = await apiPost('dumpsys-capture', { serial: S.serial });
      S.raw = false;
      buildModuleOptions();
      buildFieldOptions();
      render();
      toast('SysUI dump 已抓到：' + S.data.fields + ' 个字段');
    } catch (err) {
      S.error = err.message || String(err);
      render();
      toast(S.error, true);
    } finally {
      S.busy = false;
      const b = $('dumpRun');
      if (b) {
        b.disabled = false;
        b.textContent = '重新抓取';
      }
      renderStatus();
    }
  }

  /* ---------------- 筛选 / 渲染 ---------------- */

  function tokenHit(tok, hay) {
    return hay.indexOf(tok) >= 0;
  }

  function matchFilter(name, value, explain, sectionTitle, raw) {
    if (S.field && name !== S.field) return false;
    if (S.knownOnly && !explainKnown(name)) return false;
    if (!S.kw) return true;
    // raw 也放进来：从 dump 原文复制的 "mExpandedFraction=0.0" 这类带等号的关键字也能命中
    const hay = `${name} ${value} ${explain} ${sectionTitle} ${raw || ''}`.toLowerCase();
    return String(S.kw)
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .every((g) =>
        g
          .split('|')
          .map((a) => a.replace(/=$/, '').trim())
          .filter(Boolean)
          .some((a) => tokenHit(a, hay))
      );
  }

  // 缓存字段名 -> 是否有说明，避免每行再查 sections
  let knownMap = null;
  function explainKnown(name) {
    if (!knownMap) return false;
    return !!knownMap.get(name);
  }

  function buildModuleOptions() {
    const sel = $('dumpModule');
    if (!sel) return;
    const mods = (S.data && S.data.modules) || [];
    const sorted = [...mods].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
    const names = sorted.map((m) => m.name);
    sel.innerHTML =
      '<option value="">全部模块</option>' +
      sorted
        .map((m) => `<option value="${esc(m.name)}">${esc(m.name)} (${m.count})</option>`)
        .join('');
    sel.value = names.indexOf(S.module) >= 0 ? S.module : '';
    if (sel.value !== S.module) S.module = '';
  }

  function buildFieldOptions() {
    knownMap = new Map();
    const names = new Map();
    (S.data && S.data.sections ? S.data.sections : []).forEach((sec) => {
      (sec.fields || []).forEach((f) => {
        names.set(f.name, (names.get(f.name) || 0) + 1);
        knownMap.set(f.name, !!f.known);
      });
    });
    const sel = $('dumpField');
    if (!sel) return;
    const list = [...names.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    sel.innerHTML =
      '<option value="">全部字段</option>' +
      list
        .slice(0, 400)
        .map((n) => `<option value="${esc(n)}">${esc(n)}${names.get(n) > 1 ? ' (' + names.get(n) + ')' : ''}</option>`)
        .join('');
    sel.value = list.indexOf(S.field) >= 0 ? S.field : '';
    if (sel.value !== S.field) S.field = '';
  }

  function renderStatus() {
    const meta = $('dumpMeta');
    if (meta) {
      if (S.busy) meta.textContent = '正在抓…';
      else if (S.data) meta.textContent = `${S.data.serial} · ${fmtClock(S.data.at)} · ${S.data.fields} 字段`;
      else meta.textContent = S.error ? '抓取失败' : '未抓取';
    }
    const path = $('dumpPath');
    if (path && S.data) path.textContent = `落盘：${S.data.tempFile} · 副本：${S.data.file}`;
    const stat = $('dumpStat');
    if (stat) {
      if (S.busy) stat.textContent = '抓取中…';
      else if (S.error) {
        stat.textContent = S.error;
        stat.classList.add('bad');
      } else if (S.data) {
        stat.classList.remove('bad');
        stat.textContent = `显示 ${S.shown || 0} / 共 ${S.data.fields} 字段 · ${S.module ? S.module + ' · ' : ''}${(S.data.modules || []).length} 个模块${S.data.truncated ? '（字段已截断）' : ''}`;
      } else stat.textContent = '';
    }
    const rawBtn = $('dumpRaw');
    if (rawBtn) {
      rawBtn.classList.toggle('primary', S.raw);
      rawBtn.textContent = S.raw ? '字段视图' : '原始文本';
    }
    const clearMod = $('dumpModClear');
    if (clearMod) clearMod.classList.toggle('hidden', !S.module || S.raw);
  }

  function render() {
    const body = $('dumpBody');
    if (!body) return;
    if (S.error) {
      body.innerHTML = `<div class="dump-empty bad">抓取失败：${esc(S.error)}<br />先确认设备已连接、USB 调试已授权，再点「重新抓取」。</div>`;
      renderStatus();
      return;
    }
    if (!S.data) {
      body.innerHTML = '<div class="dump-empty">正在抓 SystemUI dump…</div>';
      renderStatus();
      return;
    }
    if (S.raw) {
      body.innerHTML = `<pre class="dump-raw">${esc(S.data.raw)}${S.data.rawTruncated ? '\n\n…（原文超过 4MB，完整内容见落盘文件）' : ''}</pre>`;
      S.shown = 0;
      renderStatus();
      return;
    }

    let shown = 0;
    const parts = [];
    for (let si = 0; si < S.data.sections.length; si++) {
      const sec = S.data.sections[si];
      if (S.module && sec.title !== S.module && sec.top !== S.module) continue;
      const rows = [];
      for (const f of sec.fields) {
        if (!matchFilter(f.name, f.value, f.explain, sec.title, f.raw)) continue;
        shown += 1;
        rows.push(
          `<div class="dump-row">` +
            `<span class="dump-name" title="${esc(f.name)}">${esc(f.name)}</span>` +
            `<span class="dump-val" title="${esc(f.value)}">${esc(f.value || '—')}</span>` +
            `<span class="dump-doc${f.known ? '' : ' unknown'}" title="${esc(f.explain)}">${esc(f.explain)}</span>` +
            `</div>`
        );
      }
      if (!rows.length) continue;
      parts.push(
        `<div class="dump-sec${si === 0 ? ' open' : ''}">` +
          `<div class="dump-sec-head" data-sec="${si}">` +
          `<span class="dump-caret">▸</span><span class="dump-sec-title">${esc(sec.title)}</span>` +
          (sec.desc ? `<span class="dump-sec-desc">${esc(sec.desc)}</span>` : '') +
          (sec.module
            ? `<button class="dump-only" data-only="${esc(sec.title)}" title="只看这个模块的字段">只看此模块</button>`
            : '') +
          `<span class="dump-sec-count">${rows.length}</span>` +
          `</div><div class="dump-sec-body">${rows.join('')}</div></div>`
      );
    }
    body.innerHTML = parts.length
      ? parts.join('')
      : '<div class="dump-empty">当前筛选条件下没有匹配的字段，换个关键字，或清掉模块 / 字段名筛选。</div>';
    S.shown = shown;
    renderStatus();
  }

  function download() {
    if (!S.data) return;
    const name = `sysui_dump_${S.data.serial.replace(/[^\w.-]/g, '_')}_${new Date(S.data.at).toISOString().slice(0, 19).replace(/[:T]/g, '')}.txt`;
    const blob = new Blob(['\ufeff' + S.data.raw], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('已保存 ' + name);
  }

  /* ---------------- 交互 ---------------- */

  function bind() {
    const back = $('dumpBack');
    if (back) back.addEventListener('click', closePanel);
    const run = $('dumpRun');
    if (run) run.addEventListener('click', capture);
    const save = $('dumpSave');
    if (save) save.addEventListener('click', download);
    const raw = $('dumpRaw');
    if (raw) raw.addEventListener('click', () => { S.raw = !S.raw; render(); });

    let t = 0;
    const kw = $('dumpKw');
    if (kw)
      kw.addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(() => { S.kw = kw.value.trim(); render(); }, 150);
      });
    const mod = $('dumpModule');
    if (mod)
      mod.addEventListener('change', () => { S.module = mod.value; render(); });
    const modClear = $('dumpModClear');
    if (modClear)
      modClear.addEventListener('click', () => {
        S.module = '';
        const sel = $('dumpModule');
        if (sel) sel.value = '';
        render();
      });
    const field = $('dumpField');
    if (field)
      field.addEventListener('change', () => { S.field = field.value; render(); });
    const known = $('dumpKnown');
    if (known)
      known.addEventListener('change', () => { S.knownOnly = known.checked; render(); });

    const body = $('dumpBody');
    if (body)
      body.addEventListener('click', (e) => {
        const only = e.target.closest('.dump-only');
        if (only) {
          S.module = only.getAttribute('data-only') || '';
          const sel = $('dumpModule');
          if (sel) sel.value = S.module;
          render();
          return;
        }
        const head = e.target.closest('.dump-sec-head');
        if (!head) return;
        head.parentElement.classList.toggle('open');
      });
  }

  function bindEntry() {
    // 入口按钮由 log.js 绑定并传入当前设备号，这里只接键盘退出
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && S.open) closePanel();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindEntry);
  else bindEntry();

  window.gshowDump = { open: openPanel, close: closePanel };
})();
// prize add by yanliang 20261118-end
