/**
 * prize add by yanliang 20261109-start
 * 「实时日志」页的录屏：adb screenrecord 在设备端录，停止后把 mp4 拉回本机。
 *
 * 结束方式殊途同归：
 *   1. 网页点「停止录屏」→ 杀掉本机 adb 进程 → 设备端 screenrecord 察觉断开自动收尾；
 *   2. 设备端录满 time-limit（180s）自己退出 → 本机进程 exit → 自动转存；
 *   3. 服务重启：本机进程没了，设备端最多再录到 180s 自停，文件留在 /sdcard 不再跟进。
 * 转存完顺手删掉设备上的临时文件。结果记在 done 里，网页轮询 rec-status 时取走播报。
 * prize add by yanliang 20261109-end
 */
'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const TIME_LIMIT = 180; // 设备端单段最长秒数（screenrecord 到点自停）
const BIT_RATE = 8000000; // 8Mbps：界面演示够清晰，文件也不至于巨大
const PULL_TIMEOUT = 300000; // 大文件拉回本机给足 5 分钟

function createRecord(deps) {
  const isLoopback = (deps && deps.isLoopback) || (() => true);
  const ensureAdb = (deps && deps.ensureAdb) || (() => Promise.reject(new Error('adb 不可用')));
  const outDir = (deps && deps.outDir) || path.join(process.cwd(), 'outputs', 'rec');

  const recs = new Map(); // serial -> { proc, deviceFile, startedAt, pulling, finished }
  const done = new Map(); // serial -> { ok, file?, size?, error?, at } 最近一次转存结果

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function adb(args, timeout) {
    return ensureAdb().then(
      (bin) =>
        new Promise((resolve, reject) => {
          execFile(
            bin,
            args,
            { windowsHide: true, timeout: timeout || 15000, maxBuffer: 1024 * 1024 },
            (err, stdout, stderr) => {
              if (err) reject(new Error(String(stderr || err.message).trim() || 'adb 执行失败'));
              else resolve(String(stdout || ''));
            }
          );
        })
    );
  }

  // 录像从设备拉回本机并清理设备端临时文件；结果写进 done 供前端轮询取走
  function pullBack(serial, rec) {
    if (rec.pulling || rec.finished) return;
    rec.pulling = true;
    fs.mkdirSync(outDir, { recursive: true });
    const local = path.join(outDir, path.basename(rec.deviceFile));
    adb(['-s', serial, 'pull', rec.deviceFile, local], PULL_TIMEOUT)
      .then(() => adb(['-s', serial, 'shell', 'rm', '-f', rec.deviceFile]).catch(() => {}))
      .then(() => {
        let size = 0;
        try {
          size = fs.statSync(local).size;
        } catch (_) {}
        done.set(serial, { ok: true, file: local, size, at: Date.now() });
      })
      .catch((err) => {
        done.set(serial, { ok: false, error: err.message, at: Date.now() });
      })
      .finally(() => {
        rec.pulling = false;
        rec.finished = true;
        recs.delete(serial);
      });
  }

  function start(serial) {
    if (!serial) throw new Error('没有选中的设备');
    const cur = recs.get(serial);
    if (cur && !cur.finished) {
      return { ok: true, already: true, startedAt: cur.startedAt, deviceFile: cur.deviceFile };
    }

    const deviceFile = `/sdcard/gitshow_rec_${stamp()}.mp4`;

    // 先确认 adb 可用再真正拉起录制进程
    return ensureAdb().then((bin) => {
      const child = spawn(
        bin,
        ['-s', serial, 'shell', 'screenrecord', '--bit-rate', String(BIT_RATE), '--time-limit', String(TIME_LIMIT), deviceFile],
        { windowsHide: true, stdio: 'ignore' }
      );
      const rec = { proc: child, deviceFile, startedAt: Date.now(), pulling: false, finished: false };
      recs.set(serial, rec);
      // 设备端到点自停（或 adb 异常退出）时自动转存
      child.on('exit', () => pullBack(serial, rec));
      child.on('error', () => pullBack(serial, rec));
      return { ok: true, startedAt: rec.startedAt, deviceFile, timeLimit: TIME_LIMIT };
    });
  }

  function killTree(pid) {
    if (!pid) return;
    if (!IS_WIN) {
      try {
        process.kill(pid, 'SIGINT');
      } catch (_) {}
      return;
    }
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref();
    } catch (_) {}
  }

  function stop(serial) {
    const rec = recs.get(serial);
    if (!rec || rec.finished) return { ok: true, stopped: false };
    killTree(rec.proc.pid);
    // 设备端要等察觉连接断开才收尾文件，稍等一下再转存
    setTimeout(() => pullBack(serial, rec), 1200);
    return { ok: true, stopped: true, deviceFile: rec.deviceFile };
  }

  async function status() {
    // 进程早退但还没触发 pull 的兜底（正常由 exit 事件处理）
    for (const [serial, rec] of [...recs.entries()]) {
      if (rec.finished && !rec.pulling) recs.delete(serial);
    }
    const ours = [];
    for (const [serial, rec] of recs.entries()) {
      ours.push({
        serial,
        startedAt: rec.startedAt,
        pulling: !!rec.pulling,
        deviceFile: rec.deviceFile,
        live: rec.proc.exitCode === null,
      });
    }
    return {
      ok: true,
      exists: true,
      outDir,
      timeLimit: TIME_LIMIT,
      ours,
      results: Object.fromEntries(done.entries()),
    };
  }

  function reveal(file) {
    const abs = path.resolve(String(file || ''));
    if (!fs.existsSync(abs)) throw new Error('文件不存在：' + abs);
    if (path.dirname(abs) !== path.resolve(outDir)) throw new Error('只允许打开录屏目录里的文件');
    return new Promise((resolve, reject) => {
      const cmd = IS_WIN ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const args = IS_WIN
        ? [`/select,${abs}`]
        : process.platform === 'darwin'
          ? ['-R', abs]
          : [path.dirname(abs)];
      execFile(cmd, args, (err) => {
        if (err && err.code === 'ENOENT') return reject(new Error('系统里没有可用的文件管理器：' + cmd));
        resolve({ ok: true, file: abs });
      });
    });
  }

  async function handle(action, ctx) {
    if (!isLoopback(ctx.req)) throw new Error('录屏只能在本机上操作');
    const body = ctx.body || {};
    const serial = String(body.serial || ctx.q.get('serial') || '').trim();
    switch (action) {
      case 'rec-status':
        return status();
      case 'rec-start':
        return start(serial);
      case 'rec-stop':
        return stop(serial);
      case 'rec-reveal':
        return reveal(body.file);
      default:
        throw new Error('未知接口');
    }
  }

  return { handle };
}

module.exports = { createRecord };
// prize add by yanliang 20261109-end
