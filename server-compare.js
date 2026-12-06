/**
 * prize add by yanliang 20261110-start
 * 首页「文件夹比对」后端：把两个目录树按相对路径逐文件对照，标出相同 / 内容不同 / 只在一边，
 * 并按需双向覆盖（左边写右边、右边写左边）或删掉多出来的那一份。
 *
 * 为什么用内容哈希而不是「大小 + 修改时间」：拷来拷去的两份代码，mtime 常年对不上，
 * 只比大小又会把「改了同样多个字」蒙过去。哈希只对两边大小相同的文件算，命中的结果按
 * 路径 + 大小 + 修改时间缓存，反复比对同一个目录不用重算。
 *
 * 单文件 diff 借 git diff --no-index：二进制识别、CRLF、hunk 合并都是现成的，
 * 输出再改写头部路径，前端就能按统一格式渲染。
 * prize add by yanliang 20261110-end
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

// .git 这类元数据目录永远跳过：比对源码时它们只会刷出一堆噪声
const SKIP_DIRS = new Set(['.git', '.svn', '.hg']);
// 单边文件数上限，防止误把整个盘根当目录比对时把内存吃光
const MAX_FILES = 60000;
const DIFF_MAX_BYTES = 2 * 1024 * 1024;
const DIFF_MAX_LINES = 3000;
const STAT_POOL = 24;
const HASH_POOL = 8;
const WALK_POOL = 6;
const HASH_CACHE_MAX = 120000;

// prize add by yanliang for 文件夹比对：路径与忽略规则的解析, 20261110-start
function trimPath(raw) {
  return String(raw == null ? '' : raw)
    .replace(/^["']|["']$/g, '')
    .trim();
}

function resolveRoot(raw, label) {
  const p = trimPath(raw);
  if (!p) throw new Error(`缺少${label}目录`);
  if (p.includes('\0')) throw new Error('路径含非法字符');
  const abs = path.resolve(p);
  let st;
  try {
    st = fs.statSync(abs);
  } catch (_) {
    throw new Error(`${label}目录不存在：${abs}`);
  }
  if (!st.isDirectory()) throw new Error(`${label}不是目录：${abs}`);
  return abs;
}

// 相对路径只允许仓库内部的普通路径，挡住 ../ 与绝对路径
function safeJoin(root, rel) {
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!r) throw new Error('缺少文件相对路径');
  if (r.includes('\0')) throw new Error('路径含非法字符');
  if (r.split('/').includes('..')) throw new Error(`路径越界：${r}`);
  const abs = path.join(root, r.split('/').join(path.sep));
  const norm = path.resolve(abs);
  const base = path.resolve(root);
  if (norm !== base && !norm.startsWith(base + path.sep)) throw new Error(`路径越界：${r}`);
  return norm;
}

function globToRe(g) {
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        out += '.*';
        i++;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$');
}

// 忽略规则：逗号 / 分号 / 换行分隔，支持 * ? **，末尾带 / 表示只忽略目录
function makeIgnore(raw) {
  const rules = String(raw || '')
    .split(/[\n,;]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => {
      const dirOnly = p.endsWith('/');
      let body = dirOnly ? p.slice(0, -1) : p;
      if (body.startsWith('/')) body = body.slice(1);
      return { re: globToRe(body), dirOnly, hasSlash: body.includes('/') };
    });
  if (!rules.length) return () => false;
  return (rel, isDir) => {
    const segs = rel.split('/');
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.hasSlash) {
        if (r.re.test(rel)) return true;
      } else if (segs.some((s) => r.re.test(s))) return true;
    }
    return false;
  };
}
// prize add by yanliang for 文件夹比对：路径与忽略规则的解析, 20261110-end

async function pool(items, limit, worker) {
  let i = 0;
  const n = Math.min(limit, items.length);
  const runners = [];
  for (let k = 0; k < n; k++) {
    runners.push(
      (async () => {
        while (i < items.length) {
          const idx = i++;
          await worker(items[idx], idx);
        }
      })()
    );
  }
  await Promise.all(runners);
}

// prize add by yanliang for 文件夹比对：目录遍历与内容哈希, 20261110-start
async function collectFiles(root, ignored, onProgress) {
  const files = new Map();
  const stack = [''];
  let truncated = false;
  // 多个 worker 同时 pop 目录栈：readdir 一个等一个时，1.6 万文件的仓库
  // 光列目录就要几十秒，并行后只受磁盘队列深度限制
  let inflight = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function worker() {
    for (;;) {
      if (truncated) return;
      const rel = stack.pop();
      if (rel !== undefined) {
        inflight++;
        try {
          const abs = rel ? path.join(root, rel.split('/').join(path.sep)) : root;
          let ents;
          try {
            ents = await fs.promises.readdir(abs, { withFileTypes: true });
          } catch (_) {
            continue; // 没权限的目录直接跳过，别让整次比对挂掉
          }
          for (const e of ents) {
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
              if (SKIP_DIRS.has(e.name)) continue;
              if (ignored(childRel, true)) continue;
              stack.push(childRel);
              continue;
            }
            if (!e.isFile()) continue;
            if (ignored(childRel, false)) continue;
            if (files.size >= MAX_FILES) {
              truncated = true;
              break;
            }
            files.set(childRel, { abs: path.join(root, childRel.split('/').join(path.sep)) });
            if (onProgress && files.size % 200 === 0) onProgress(files.size);
          }
        } finally {
          inflight--;
        }
        continue;
      }
      // 栈空了：别的 worker 可能还在往里压目录，等它们收尾
      if (inflight === 0) return;
      await sleep(10);
    }
  }

  await Promise.all(Array.from({ length: WALK_POOL }, worker));
  return { files, truncated };
}

// 并行 stat：Windows 上逐个 stat 是瓶颈，串行 1.6 万个文件要十几秒
async function statAll(map, onProgress) {
  const items = [...map.entries()];
  const dead = [];
  let done = 0;
  await pool(items, STAT_POOL, async ([rel, info]) => {
    try {
      const st = await fs.promises.stat(info.abs);
      if (!st.isFile()) {
        dead.push(rel);
        return;
      }
      info.size = st.size;
      info.mtime = st.mtimeMs;
    } catch (_) {
      dead.push(rel);
    } finally {
      done++;
      if (onProgress) onProgress();
    }
  });
  for (const rel of dead) map.delete(rel);
}

const hashCache = new Map();

function hashOf(abs, size, mtime) {
  const hit = hashCache.get(abs);
  if (hit && hit.size === size && hit.mtime === mtime) return Promise.resolve(hit.hash);
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    const s = fs.createReadStream(abs);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => {
      const hash = h.digest('hex');
      if (hashCache.size >= HASH_CACHE_MAX) hashCache.clear();
      hashCache.set(abs, { size, mtime, hash });
      resolve(hash);
    });
  });
}
// prize add by yanliang for 文件夹比对：目录遍历与内容哈希, 20261110-end

// prize add by yanliang for 文件夹比对：两个目录树的逐文件对照, 20261110-start
async function compareTrees({ left, right, ignore, quick }, onProgress) {
  const t0 = Date.now();
  const ignored = makeIgnore(ignore);
  const report = (p) => {
    if (onProgress) onProgress(p);
  };

  report({ phase: 'scan' });
  const [L, R] = await Promise.all([
    collectFiles(left, ignored, (n) => report({ phase: 'scan', scanned: n })),
    collectFiles(right, ignored, (n) => report({ phase: 'scan', scanned: n })),
  ]);
  const found = L.files.size + R.files.size;
  // 两侧共用一个计数器：分开报的话，先跑完的一边会把数字拽回去，界面上看起来在倒退
  let statDone = 0;
  const statStep = () => {
    statDone++;
    if (statDone % 200 === 0) report({ phase: 'stat', scanned: found, statDone, statTotal: found });
  };
  await Promise.all([statAll(L.files, statStep), statAll(R.files, statStep)]);

  const rels = [...new Set([...L.files.keys(), ...R.files.keys()])].sort((a, b) =>
    a.localeCompare(b, 'zh-CN', { numeric: true })
  );

  const entries = [];
  const needHash = [];

  for (const rel of rels) {
    const a = L.files.get(rel);
    const b = R.files.get(rel);
    if (a && !b) {
      entries.push({ rel, status: 'left', sizeL: a.size, sizeR: null, mtimeL: a.mtime, mtimeR: null });
      continue;
    }
    if (!a && b) {
      entries.push({ rel, status: 'right', sizeL: null, sizeR: b.size, mtimeL: null, mtimeR: b.mtime });
      continue;
    }
    const row = { rel, status: 'diff', sizeL: a.size, sizeR: b.size, mtimeL: a.mtime, mtimeR: b.mtime };
    entries.push(row);
    if (a.size !== b.size) continue; // 大小都不一样，不用比内容
    if (quick && Math.round(a.mtime) === Math.round(b.mtime)) {
      row.status = 'same';
      continue;
    }
    row.status = 'pending';
    needHash.push(row);
  }

  report({ phase: 'hash', scanned: rels.length, needHash: needHash.length, hashed: 0 });

  let hashed = 0;
  await pool(needHash, HASH_POOL, async (row) => {
    const a = L.files.get(row.rel);
    const b = R.files.get(row.rel);
    try {
      const [ha, hb] = await Promise.all([
        hashOf(a.abs, a.size, a.mtime),
        hashOf(b.abs, b.size, b.mtime),
      ]);
      row.status = ha === hb ? 'same' : 'diff';
    } catch (_) {
      row.status = 'diff'; // 读不了就当有差异，保守一点
    } finally {
      hashed++;
      if (hashed % 25 === 0 || hashed === needHash.length) {
        report({ phase: 'hash', scanned: rels.length, needHash: needHash.length, hashed });
      }
    }
  });

  const stats = { same: 0, diff: 0, left: 0, right: 0 };
  for (const e of entries) stats[e.status] = (stats[e.status] || 0) + 1;

  return {
    left,
    right,
    entries,
    stats,
    truncated: L.truncated || R.truncated,
    elapsedMs: Date.now() - t0,
  };
}
// prize add by yanliang for 文件夹比对：两个目录树的逐文件对照, 20261110-end

// prize add by yanliang for 文件夹比对：单文件 diff（复用 git diff --no-index）, 20261110-start
function runGitDiff(gitBin, a, b, ignoreSpace) {
  return new Promise((resolve, reject) => {
    const args = ['-c', 'core.quotepath=false', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--unified=3'];
    if (ignoreSpace) args.push('--ignore-all-space');
    args.push('--', a, b);
    execFile(
      gitBin,
      args,
      {
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
      },
      (err, stdout, stderr) => {
        // --no-index 有差异时退出码是 1，不是错误
        if (err && err.code !== 1) {
          reject(new Error(String(stderr || err.message).trim() || 'git diff 执行失败'));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

// git 输出里的绝对路径改写回相对路径，前端只认 rel
function rewriteHeaders(patch, rel) {
  const lines = String(patch || '').split('\n');
  let inHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (inHunk) continue;
    if (l.startsWith('diff --git ')) lines[i] = `diff --git a/${rel} b/${rel}`;
    else if (l.startsWith('--- ')) lines[i] = `--- a/${rel}`;
    else if (l.startsWith('+++ ')) lines[i] = `+++ b/${rel}`;
  }
  return lines.join('\n');
}

// 单边文件：自己拼一份「新增 / 删除」补丁，行为跟工作区里的未跟踪文件一致
async function synthPatch(abs, rel, add) {
  let buf;
  try {
    buf = await fs.promises.readFile(abs);
  } catch (err) {
    throw new Error(`读取失败：${err.message}`);
  }
  const head = `diff --git a/${rel} b/${rel}\n${add ? 'new file mode 100644' : 'deleted file mode 100644'}\n`;
  if (buf.includes(0)) return `${head}Binary files ${add ? '/dev/null and b/' + rel : 'a/' + rel + ' and /dev/null'} differ\n`;

  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const shown = lines.slice(0, DIFF_MAX_LINES).map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const sign = add ? '+' : '-';
  const org = add ? '-0,0' : `-1,${shown.length}`;
  const dst = add ? `+1,${shown.length}` : '+0,0';
  const body = shown.map((l) => sign + l).join('\n');
  const more = lines.length > shown.length ? `\n${sign}\\ 超过 ${DIFF_MAX_LINES} 行，后面省略` : '';
  return (
    `${head}--- ${add ? '/dev/null' : 'a/' + rel}\n+++ ${add ? 'b/' + rel : '/dev/null'}\n` +
    `@@ ${org} ${dst} @@\n${body}${more}\n`
  );
}

async function fileDiff(gitBin, { left, right, rel, ignoreSpace }) {
  const relPath = String(rel || '').replace(/\\/g, '/');
  const a = safeJoin(left, relPath);
  const b = safeJoin(right, relPath);
  const ea = fs.existsSync(a);
  const eb = fs.existsSync(b);

  if (!ea && !eb) throw new Error('两边都没有这个文件');

  if (ea && eb) {
    const [sa, sb] = [fs.statSync(a), fs.statSync(b)];
    if (sa.size > DIFF_MAX_BYTES || sb.size > DIFF_MAX_BYTES) {
      return { rel: relPath, tooLarge: true, sizeL: sa.size, sizeR: sb.size };
    }
    const patch = await runGitDiff(gitBin, a, b, ignoreSpace);
    return { rel: relPath, patch: rewriteHeaders(patch, relPath), sizeL: sa.size, sizeR: sb.size };
  }

  const abs = ea ? a : b;
  const st = fs.statSync(abs);
  if (st.size > DIFF_MAX_BYTES) return { rel: relPath, tooLarge: true, sizeL: ea ? st.size : null, sizeR: eb ? st.size : null };
  return { rel: relPath, patch: await synthPatch(abs, relPath, ea), sizeL: ea ? st.size : null, sizeR: eb ? st.size : null };
}
// prize add by yanliang for 文件夹比对：单文件 diff（复用 git diff --no-index）, 20261110-end

// prize add by yanliang for 文件夹比对：双向覆盖 / 删除多出来的一份, 20261110-start
async function syncFiles({ left, right, rels, dir, op }) {
  const l2r = dir !== 'r2l';
  const srcRoot = l2r ? left : right;
  const dstRoot = l2r ? right : left;
  const list = Array.isArray(rels) ? rels : [rels];
  if (!list.length) throw new Error('没有选中要同步的文件');
  if (list.length > 2000) throw new Error('一次最多同步 2000 个文件');

  const failed = [];
  let done = 0;

  for (const rel of list) {
    try {
      if (op === 'delete') {
        // 删除的是「多出来的那一份」：以 from 侧为准，删掉 to 侧的同名文件
        const target = safeJoin(dstRoot, rel);
        await fs.promises.rm(target, { force: true });
      } else {
        const src = safeJoin(srcRoot, rel);
        const dst = safeJoin(dstRoot, rel);
        const st = await fs.promises.stat(src);
        if (!st.isFile()) throw new Error('源不是普通文件');
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.copyFile(src, dst);
      }
      done++;
    } catch (err) {
      failed.push({ rel, error: err.message || String(err) });
    }
  }
  return { done, failed, dir: l2r ? 'l2r' : 'r2l', op: op === 'delete' ? 'delete' : 'copy' };
}
// prize add by yanliang for 文件夹比对：双向覆盖 / 删除多出来的一份, 20261110-end

// prize add by yanliang for 文件夹比对：后台任务与进度上报, 20261110-start
// 大目录一轮比对要几十秒甚至几分钟，同步接口只会让前端干等；
// 改成「先领任务号，前端轮询进度」，扫了几个文件、比到第几个都能实时看到。
const jobs = new Map();
let jobSeq = 0;
const JOB_KEEP_MS = 10 * 60 * 1000;
const JOB_MAX = 8;

function gcJobs() {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (j.done && now - j.finishedAt > JOB_KEEP_MS) jobs.delete(id);
  }
  while (jobs.size > JOB_MAX) {
    const oldest = [...jobs.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt)[0];
    jobs.delete(oldest[0]);
  }
}

function startCompareJob(params) {
  gcJobs();
  const id = `fc${++jobSeq}-${Date.now().toString(36)}`;
  const job = {
    id,
    done: false,
    phase: 'scan',
    scanned: 0,
    statDone: 0,
    statTotal: 0,
    needHash: 0,
    hashed: 0,
    startedAt: Date.now(),
    finishedAt: 0,
  };
  jobs.set(id, job);
  compareTrees(params, (p) => Object.assign(job, p))
    .then((result) => {
      job.done = true;
      job.phase = 'done';
      job.result = result;
      job.finishedAt = Date.now();
    })
    .catch((err) => {
      job.done = true;
      job.phase = 'error';
      job.error = err.message || String(err);
      job.finishedAt = Date.now();
    });
  return { job: id };
}

function jobSnapshot(job) {
  const snap = {
    id: job.id,
    done: job.done,
    phase: job.phase,
    scanned: job.scanned,
    statDone: job.statDone,
    statTotal: job.statTotal,
    needHash: job.needHash,
    hashed: job.hashed,
    elapsedMs: (job.finishedAt || Date.now()) - job.startedAt,
  };
  if (job.done) {
    if (job.error) snap.error = job.error;
    else snap.result = job.result;
  }
  return snap;
}
// prize add by yanliang for 文件夹比对：后台任务与进度上报, 20261110-end

// prize add by yanliang for 文件夹比对：接口分发, 20261110-start
function createCompare({ gitBin, isLoopback } = {}) {
  const git = () => (typeof gitBin === 'function' ? gitBin() : gitBin) || 'git';

  async function handle(action, { req, q, body }) {
    if (action === 'fc-compare') {
      const left = resolveRoot(q.get('left'), '左侧');
      const right = resolveRoot(q.get('right'), '右侧');
      const params = {
        left,
        right,
        ignore: q.get('ignore') || '',
        quick: q.get('quick') === '1',
      };
      // async=1 时只领任务号，进度走 fc-progress；同步路径保留给脚本调用
      if (q.get('async') === '1') return startCompareJob(params);
      return compareTrees(params);
    }

    if (action === 'fc-progress') {
      const job = jobs.get(String(q.get('job') || ''));
      if (!job) throw new Error('比对任务不存在或已过期');
      return jobSnapshot(job);
    }

    if (action === 'fc-diff') {
      const left = resolveRoot(q.get('left'), '左侧');
      const right = resolveRoot(q.get('right'), '右侧');
      return fileDiff(git(), {
        left,
        right,
        rel: q.get('rel'),
        ignoreSpace: q.get('ignoreSpace') === '1',
      });
    }

    if (action === 'fc-sync') {
      if (req.method !== 'POST') throw new Error('该接口只接受 POST');
      if (typeof isLoopback === 'function' && !isLoopback(req)) {
        throw new Error('只有在运行服务的本机上才能改写文件');
      }
      const left = resolveRoot(body.left, '左侧');
      const right = resolveRoot(body.right, '右侧');
      return syncFiles({
        left,
        right,
        rels: body.rels,
        dir: String(body.dir || 'l2r'),
        op: String(body.op || 'copy'),
      });
    }

    throw new Error('未知的比对接口：' + action);
  }

  return { handle };
}

module.exports = { createCompare };
// prize add by yanliang for 文件夹比对：接口分发, 20261110-end
