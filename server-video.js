/**
 * prize add by yanliang 20261105-start
 * 首页「视频逐帧」用的本地视频读取：只做两件事——列目录里的视频、按 HTTP Range 流式吐文件。
 *
 * 为什么不用 <input type="file">：浏览器拿到的是 blob，路径对不上本机文件，也没法在地址栏复现。
 * 走本地服务的 206 分段，拖进度条和逐帧跳都只读附近那一段，几百 MB 的录屏也不用等整份下载。
 * 只放行视频扩展名，避免这个接口变成任意文件读取。
 * prize add by yanliang 20261105-end
 */
'use strict';

const fs = require('fs');
const path = require('path');

// 浏览器原生能放的和放不了的都列出来：放不了的照样能列，界面上单独标一下
const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.3gp': 'video/3gpp',
};

// Chrome / Edge 这几个容器里只有前四种基本能解（.ts 看编码，先当能放）
const PLAYABLE = new Set(['.mp4', '.m4v', '.webm', '.ogv', '.ogg', '.mov', '.ts', '.m2ts', '.3gp']);

const MAX_LIST = 300;
const MAX_DIRS = 60;

function extOf(p) {
  return path.extname(String(p || '')).toLowerCase();
}

function isVideo(p) {
  return Object.prototype.hasOwnProperty.call(VIDEO_MIME, extOf(p));
}

function fmtFile(abs) {
  const st = fs.statSync(abs);
  const ext = extOf(abs);
  return {
    name: path.basename(abs),
    path: abs,
    size: st.size,
    mtime: st.mtimeMs,
    ext,
    playable: PLAYABLE.has(ext),
  };
}

function listDirVideos(abs) {
  const entries = fs.readdirSync(abs, { withFileTypes: true });
  const videos = [];
  const dirs = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
    const full = path.join(abs, e.name);
    let isDirEntry = e.isDirectory();
    if (!isDirEntry && e.isSymbolicLink()) {
      try {
        isDirEntry = fs.statSync(full).isDirectory();
      } catch (_) {
        isDirEntry = false;
      }
    }
    if (isDirEntry) {
      dirs.push({ name: e.name, path: full });
      continue;
    }
    if (!isVideo(e.name)) continue;
    try {
      videos.push(fmtFile(full));
    } catch (_) {}
  }
  // 刚录的排前面，找最新录屏最省事
  videos.sort((a, b) => b.mtime - a.mtime);
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  return {
    path: abs,
    parent: path.dirname(abs) === abs ? null : path.dirname(abs),
    videos: videos.slice(0, MAX_LIST),
    dirs: dirs.slice(0, MAX_DIRS),
    truncated: videos.length > MAX_LIST || dirs.length > MAX_DIRS,
  };
}

// 视频同目录的父级，以及盘符清单（Windows 上方便从盘根开始找）
function rootsOf(abs) {
  const root = path.parse(abs).root;
  const drives = [];
  if (process.platform === 'win32' && abs === root) {
    for (let c = 65; c <= 90; c++) {
      const p = String.fromCharCode(c) + ':\\';
      try {
        if (fs.existsSync(p)) drives.push(p);
      } catch (_) {}
    }
  }
  return { root, atRoot: abs === root, drives };
}

function sendJson(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

// 206 分段：Range 头解析错了就回 416，让浏览器自己退回整份读取
function streamFile(req, res, abs) {
  let st = null;
  try {
    st = fs.statSync(abs);
  } catch (_) {
    return sendJson(res, 404, { error: '文件不存在：' + abs });
  }
  if (!st.isFile()) return sendJson(res, 400, { error: '这不是文件：' + abs });

  const size = st.size;
  const head = {
    'Content-Type': VIDEO_MIME[extOf(abs)] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };

  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...head, 'Content-Length': size });
    const s = fs.createReadStream(abs);
    s.on('error', () => res.destroy());
    req.on('close', () => s.destroy());
    return s.pipe(res);
  }

  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
  if (!m) {
    res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }).end();
    return;
  }
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start === null) {
    // bytes=-500 表示最后 500 字节
    const tail = end || 0;
    start = Math.max(0, size - tail);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (start > end || start >= size) {
    res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }).end();
    return;
  }

  res.writeHead(206, {
    ...head,
    'Content-Length': end - start + 1,
    'Content-Range': `bytes ${start}-${end}/${size}`,
  });
  const s = fs.createReadStream(abs, { start, end });
  s.on('error', () => res.destroy());
  req.on('close', () => s.destroy());
  s.pipe(res);
}

function createVideo() {
  /**
   * action:
   *   video-open?path=  路径是目录就列里面的视频，是文件就回文件元信息
   *   video-stream?path= 按 Range 吐视频字节（给 <video src> 用）
   */
  function handle(action, ctx) {
    const req = ctx.req;
    const res = ctx.res;
    const q = ctx.q;

    let target = String(q.get('path') || '').trim();
    if (target.includes('\0')) return sendJson(res, 400, { error: '路径不合法' });
    // Windows 上单写 C: 会被当成「该盘当前目录」，补分隔符才是盘根
    if (/^[a-zA-Z]:$/.test(target)) target += path.sep;

    if (!target) return sendJson(res, 400, { error: '请先填写视频路径或目录' });
    const abs = path.resolve(target);

    if (action === 'video-stream') {
      if (!isVideo(abs)) return sendJson(res, 403, { error: '只允许读取视频文件' });
      return streamFile(req, res, abs);
    }

    if (action === 'video-open') {
      let st = null;
      try {
        st = fs.statSync(abs);
      } catch (_) {
        return sendJson(res, 404, { error: '路径不存在：' + abs });
      }
      if (st.isDirectory()) return sendJson(res, 200, { ...listDirVideos(abs), ...rootsOf(abs) });
      if (!isVideo(abs)) return sendJson(res, 400, { error: '这不是视频文件：' + abs });
      return sendJson(res, 200, { file: { ...fmtFile(abs), dir: path.dirname(abs) } });
    }

    return sendJson(res, 404, { error: '未知接口' });
  }

  return { handle };
}

module.exports = { createVideo };
