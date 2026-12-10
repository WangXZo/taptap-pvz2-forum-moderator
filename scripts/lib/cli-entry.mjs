// 无 shell 定位命令行工具的**入口 js**
//
// ## 要解决的问题
//
// Windows 上 `taptap-cli` / `npm` 这类工具是 `.ps1` / `.cmd` 包装，
// `spawn` 不经过 shell 找不到它们 → 只能开 `shell: true`。
//
// 但 `shell: true` 会触发 Node 24 的 **DEP0190** 弃用警告：
//   「Passing args to a child process with shell option true can lead to
//     security vulnerabilities, as the arguments are not escaped, only concatenated.」
//
// 关键在「**not escaped, only concatenated**」：shell 模式下参数不转义、只拼接，
// 参数里含 `&` `|` `>` `^` 会被 shell 当语法解释 —— 这是**真的注入面**，
// 不是纯洁癖。我们的参数里有 URL、昵称、玩家留言，未必全是安全字符。
//
// ## 解法
//
// 顺着包装脚本找到真正的 entry js，直接用 node 执行：
//   spawn(process.execPath, [entryJs, ...args])
// → 无 shell、参数零转义、不再有 DEP0190。
//
// ## 找不到怎么办
//
// 回退到 `shell: true` —— 宁可留个警告，也不能因为环境差异把整条通道废掉。
// 是否走了回退路径，由调用方决定要不要记日志。

import { existsSync } from 'node:fs';
import { join, dirname, delimiter as pathDelimiter } from 'node:path';

/**
 * 在 PATH 里找到某个命令的包装文件
 *
 * @param {string} cmd 命令名或绝对路径
 * @param {string[]} [pathDirs=process.env.PATH 拆分的目录]
 * @returns {string|null} 包装文件绝对路径
 */
export function findWrapper(cmd, pathDirs) {
  const dirs = pathDirs || (process.env.PATH || '').split(pathDelimiter).filter(Boolean);
  const candidates = [];
  if (/[\\/]/.test(cmd)) {
    candidates.push(cmd);
  } else {
    for (const d of dirs) candidates.push(join(d, cmd));
  }
  // Windows 上包装可能是无扩展名 / .cmd / .ps1 / .exe / .bat
  const EXTS = ['', '.cmd', '.ps1', '.exe', '.bat'];
  for (const c of candidates) {
    for (const e of EXTS) {
      const p = c + e;
      try {
        if (existsSync(p)) return p;
      } catch {
        /* 忽略 */
      }
    }
  }
  return null;
}

/**
 * 找某个命令的 entry js
 *
 * @param {object} o
 * @param {string} o.cmd          命令名
 * @param {string[][]} o.subpaths  相对包装文件目录的候选路径（每个是路径段数组）
 *   例：`[['node_modules','@taptap','cli','scripts','run.js']]`
 * @param {string} [o.envKey]     环境变量覆盖（调试用）
 * @param {string[]} [o.pathDirs]
 * @returns {string|null} entry js 绝对路径；找不到返回 null
 */
export function resolveEntryJs({ cmd, subpaths, envKey, pathDirs }) {
  if (envKey && process.env[envKey]) return process.env[envKey];

  const wrapper = findWrapper(cmd, pathDirs);
  if (!wrapper) return null;
  const dir = dirname(wrapper);

  // 候选：① 包装同级的 node_modules ② 上一级（npm 全局装的 bin 在 prefix，lib 在 prefix/node_modules）
  const bases = [dir, join(dir, '..')];
  for (const base of bases) {
    for (const seg of subpaths) {
      const p = join(base, ...seg);
      try {
        if (existsSync(p)) return p;
      } catch {
        /* 忽略 */
      }
    }
  }
  return null;
}

/** 常见工具的 entry 路径表 */
export const ENTRY_SUBPATHS = {
  'taptap-cli': [['node_modules', '@taptap', 'cli', 'scripts', 'run.js']],
  npm: [['node_modules', 'npm', 'bin', 'npm-cli.js']],
};
