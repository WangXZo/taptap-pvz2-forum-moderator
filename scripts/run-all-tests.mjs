#!/usr/bin/env node
// 跑 scripts/ 下**全部** test-*.mjs（★ 2026-11-30 独立质检新增）
//
// ## 为什么不用 package.json 里手写的 `node a && node b && ...`
//
// 那个清单是手写的 —— **新增测试文件忘了加进去，CI 就不会跑它**，
// 于是「准绳 §十四 指标 16：新增回归用例全绿」在 CI 上**没有约束力**：
// 谁把新用例改坏了，CI 照样绿灯。
//
// 实测踩到过：磁盘上有 93 套测试，npm test 只列了 86 套，5 套新用例（含指标 3 的
// 端到端用例、通道优先级用例）**根本没进 CI**。
//
// 这个 runner 直接扫目录 → 加测试文件即自动进 CI，不用改任何清单。
//
// ## 行为
//   · 顺序执行（与原来的 `&&` 串联同序，避免测试之间抢同一个 state 文件）
//   · 子进程用 stdio:'inherit'（输出直接进终端；DSH 沙盒里捕获 stdio 会 EPERM）
//   · **跑完所有**再汇总（原来 `&&` 是遇到第一个失败就停，看不全）
//   · 任一失败 → 退出码 1
//
// 跑：node scripts/run-all-tests.mjs
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = join(fileURLToPath(new URL('.', import.meta.url)));
const TESTS_DIR = join(HERE, 'tests');
/**
 * 磁盘上的全部测试文件（导出给回归用例自证：加测试文件即自动进 CI）
 *
 * ★ 2026-12-09（大哥：「有好些测试脚本好多非 skill 内容」）：测试统一挪到
 *   `scripts/tests/`，`scripts/` 顶层只留生产与运维脚本。
 *   这里**两个位置都扫**（`scripts/` 顶层 + `scripts/tests/`），
 *   这样挪动过程中/有人临时放顶层测试都还能跑到，不会静默漏测。
 */
export function listTestFiles() {
  const top = readdirSync(HERE).filter((f) => /^test-.*\.mjs$/.test(f));
  let sub = [];
  try {
    sub = readdirSync(TESTS_DIR)
      .filter((f) => /^test-.*\.mjs$/.test(f))
      .map((f) => `tests/${f}`);
  } catch {
    /* tests/ 还没建，正常 */
  }
  return [...top, ...sub].sort();
}
const files = listTestFiles();

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));

/** 是否「直接运行」（被 import 时只提供 listTestFiles，不触发跑测试） */
const IS_MAIN = Boolean(process.argv[1] && /run-all-tests\.mjs$/.test(process.argv[1]));

async function main() {
  const targets = only.length ? files.filter((f) => only.some((o) => f.includes(o))) : files;

  console.log(`▶ 跑 ${targets.length} 套测试（scripts/test-*.mjs）\n`);

  const failed = [];
  const started = Date.now();
  for (const f of targets) {
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [join(HERE, f)], { stdio: 'inherit', cwd: join(HERE, '..') });
    const ok = r.status === 0;
    if (!ok) failed.push(f);
    console.log(`${ok ? '✅' : '❌'} ${f}  (${((Date.now() - t0) / 1000).toFixed(1)}s)\n`);
  }

  const sec = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n=== 汇总：${targets.length - failed.length} 通过 / ${failed.length} 失败  (${sec}s) ===`);
  if (failed.length) {
    console.log('失败：');
    for (const f of failed) console.log(`  ❌ ${f}`);
    process.exitCode = 1;
  }
}

// 只在**直接运行**时执行（被 import 时不跑测试，避免递归）
if (IS_MAIN) main();
