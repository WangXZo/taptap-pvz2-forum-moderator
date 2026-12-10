// 日志落盘（2026-12-08 · 修 P1-13）
//
// ## 问题（实测）
//
// live `logs/` 里：
//   · `watch.log` ——— **399 KB，正常**（走 `run-watch.cmd` 的 cmd `>>` 重定向）
//   · `review-watch.log` / `mod-watch.log` / `ocr.log` / `rerank.log` ——— **全 0 字节**
//     （mtime 停在创建时刻；而进程确实在跑：游标在动、今日处理 1850 条）
//
// 也就是说：**stdout 重定向没把内容写进文件**，而这些程序自己从不写盘。
// 3 天零日志 → 违反 **D9「出错必须留诊断」**：`manual` 那 3 条无从追溯。
//
// ## 修法：程序自己写（不依赖启动器）
//
// 启动器的 `Start-Process -RedirectStandardOutput` 是**外部**约定，坏在哪一方都难查；
// 程序自己 `appendFileSync` 就不会有这种「文件建了但没内容」的悬案。
//
// 用法（进程入口处调一次）：
//   import { installLogSink, heartbeat } from './lib/log-sink.mjs';
//   installLogSink({ dir: '<skill>/logs', name: 'review-watch' });
//   …每轮开头 heartbeat('review-watch');
//
// ## 三条纪律
//
//   1. 🔴 **日志写失败绝不能拖垮主链路**：第一次失败就自动禁用，不再重试、不再抛。
//   2. 🔴 **不要和 stdout 重定向同时用**（会一行写两遍）。用本模块就把启动器里的
//      `-RedirectStandardOutput` 去掉 —— 见 `docs/ops` 与部署说明。
//   3. **同步写**（appendFileSync）：异步写在小缓冲下会丢尾部，正是「日志看着有、最后几行没有」的来源。

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB（与 run-watch.cmd 一致）

/** 已安装的 sink（进程内单例） */
let state = null;

/**
 * 安装日志落盘：劫持 console 的 5 个方法 → 同时写 stdout 与文件
 *
 * @param {object} o
 * @param {string} o.dir        日志目录（不存在会自动建）
 * @param {string} o.name       文件名前缀（如 'review-watch' → logs/review-watch.log）
 * @param {number} [o.maxBytes] 轮转阈值，超过则把当前文件改名为 `.1`（只留 1 份历史）
 * @param {boolean} [o.stdout]  是否同时输出到控制台（默认 true）
 * @param {boolean} [o.enabled] false = 完全不装（配置可关）
 * @returns {{installed:boolean, file:string|null, reason?:string}}
 */
export function installLogSink({ dir, name, maxBytes = DEFAULT_MAX_BYTES, stdout = true, enabled = true } = {}) {
  if (!enabled) return { installed: false, file: null, reason: 'disabled' };
  if (state) return { installed: true, file: state.file, reason: 'already' };
  if (!dir || !name) return { installed: false, file: null, reason: 'no_dir_or_name' };

  const file = join(dir, `${name}.log`);
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  } catch (e) {
    return { installed: false, file: null, reason: `mkdir_failed:${e?.message || e}` };
  }

  const orig = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  };

  const rot = () => {
    try {
      if (existsSync(file) && statSync(file).size > maxBytes) {
        const bak = `${file}.1`;
        try {
          if (existsSync(bak)) renameSync(bak, `${bak}.old`);
        } catch {
          /* 旧备份转不动就算了 */
        }
        renameSync(file, bak);
      }
    } catch {
      /* 轮转失败不该影响写日志 */
    }
  };

  const write = (line) => {
    if (!state || state.dead) return;
    try {
      rot();
      appendFileSync(file, line + '\n', 'utf8');
    } catch {
      // ★ 纪律 1：写失败一次就永久禁用，绝不反复抛错拖垮主链路
      state.dead = true;
    }
  };

  const wrap = (fn, stream) =>
    function (...a) {
      const line = a
        .map((x) => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })()))
        .join(' ');
      if (stdout) fn(...a);
      else if (stream) stream.write(line + '\n');
      write(line);
    };

  console.log = wrap(orig.log, process.stdout);
  console.info = wrap(orig.info, process.stdout);
  console.debug = wrap(orig.debug, process.stdout);
  console.warn = wrap(orig.warn, process.stderr);
  console.error = wrap(orig.error, process.stderr);

  state = { file, dead: false, orig, maxBytes };

  // 装完立刻写一行 —— 证明「文件能写」，否则 0 字节会再次无声发生
  console.log(`[日志] 落盘已启用 → ${file}`);

  return { installed: true, file };
}

/**
 * 每轮心跳（P1-13 要求「每轮至少一行」）
 *
 * 为什么需要：业务日志是**条件触发**的 —— 某一轮如果什么都没做（没新评论、无异常），
 * 一行都不会打 → 从外面看就是「进程死了」。心跳给一个「活着」的确定信号。
 *
 * @param {string} [tag] 标识（一般就是程序名）
 * @param {object} [info] 附带信息（会 JSON 化）
 */
export function heartbeat(tag = 'bot', info = null) {
  const extra = info && Object.keys(info).length ? ` ${(() => { try { return JSON.stringify(info); } catch { return ''; } })()}` : '';
  console.log(`[心跳] ${tag}${extra}`);
}

/** 卸载（测试用）：恢复原始 console */
export function uninstallLogSink() {
  if (!state) return;
  const { orig } = state;
  console.log = orig.log;
  console.info = orig.info;
  console.warn = orig.warn;
  console.error = orig.error;
  console.debug = orig.debug;
  state = null;
}

/** 查询当前文件（测试/诊断用） */
export function logSinkFile() {
  return state?.file || null;
}