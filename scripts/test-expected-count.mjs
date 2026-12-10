#!/usr/bin/env node
// 「解析延拓」回归（2026-12-10 大哥口径）
//
// `probabilityAfterLimit` 的语义 = **期望回复条数**，定义域从 [0,1] 延拓到 [0,∞)：
//   0.5 → 0 条必回 + 第二条 50%   → 期望 0.5 条
//   1.0 → 1 条必回                 → 期望 1.0 条
//   1.6 → 1 条必回 + 第二条 60%   → 期望 1.6 条
//   2.0 → 2 条必回                 → 期望 2.0 条
//
// 实现：count = floor(p) + [rand < frac(p)]，再按 maxCountPerCand 截断（防刷屏）。
// 关键要求：**p ≤ 1 时必须与旧公式 `rng() < p` 完全等价**（零行为漂移）。
//
// 纯离线，不联网、不碰状态库。跑：node scripts/test-expected-count.mjs

import { decideInteraction, playerKey } from './lib/interact.mjs';

let ok = 0;
let fail = 0;
function t(name, cond, extra = '') {
  if (cond) ok++;
  else {
    fail++;
    console.log(`  ✗ ${name}${extra ? `  → ${extra}` : ''}`);
  }
}

const CAND = { commentId: 'C1', authorId: 'u1', author: '玩家A', text: '这个怎么弄呀？', level: 1 };
const KEY = playerKey(CAND);
/** 该玩家已回过 5 次 → 一定进入「降概率 / 延拓」分支 */
const OVER = { [KEY]: { n: 5 } };

const cfg = (p, cap) => ({
  reply: { signature: '「版主助手-小鲸鱼」' },
  interact: {
    samePlayerLimit: 1,
    probabilityAfterLimit: p,
    strongTextLen: 999, // 默认不触发「情绪强烈」例外，专测概率分支
    ...(cap !== undefined ? { maxCountPerCand: cap } : {}),
  },
});
const decide = (p, rngVal, cap) => decideInteraction(CAND, { counts: OVER, config: cfg(p, cap), rng: () => rngVal });

console.log('\n== 1. 确定性用例 ==');
t('p=0.5, rng=0.10 → 1 条', decide(0.5, 0.1).count === 1, String(decide(0.5, 0.1).count));
t(
  'p=0.5, rng=0.90 → 0 条（不回）',
  decide(0.5, 0.9).count === 0 && decide(0.5, 0.9).reply === false,
  JSON.stringify(decide(0.5, 0.9))
);
t('p=1.0, rng=0.99 → 1 条（必回）', decide(1.0, 0.99).count === 1);
t('p=1.6, rng=0.59 → 2 条（第一条必回 + 第二条 60%）', decide(1.6, 0.59).count === 2, String(decide(1.6, 0.59).count));
t('p=1.6, rng=0.61 → 1 条', decide(1.6, 0.61).count === 1, String(decide(1.6, 0.61).count));
t('p=2.0, rng=0.99 → 2 条', decide(2.0, 0.99).count === 2);
t('p=3.0（默认上限 2）→ 截断为 2 条', decide(3.0, 0.99).count === 2);
t('p=3.0, maxCountPerCand=5 → 3 条', decide(3.0, 0.99, 5).count === 3, String(decide(3.0, 0.99, 5).count));
t('p=0 → 0 条', decide(0, 0.5).count === 0);
t('p=NaN → 0 条（不炸）', decide(NaN, 0.5).count === 0);
t('p=-1 → 0 条', decide(-1, 0.5).count === 0);

console.log('\n== 2. 样本均值 ≈ 期望条数 ==');
function avg(p, n = 20000) {
  const cap = Math.max(2, Math.ceil(p)); // 不截断，才能验证真实期望
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  let s = 0;
  for (let i = 0; i < n; i++) s += decideInteraction(CAND, { counts: OVER, config: cfg(p, cap), rng: rand }).count;
  return s / n;
}
for (const p of [0.3, 0.5, 1.0, 1.6, 2.4]) {
  const a = avg(p);
  t(`p=${p} → 实测均值 ${a.toFixed(3)}`, Math.abs(a - p) < 0.05, a.toFixed(4));
}

console.log('\n== 3. p ≤ 1 与旧公式完全等价 ==');
{
  let mismatch = 0;
  let seed = 999;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let i = 0; i < 2000; i++) {
    const r = rand();
    const d = decideInteraction(CAND, { counts: OVER, config: cfg(0.5), rng: () => r });
    if (d.reply !== r < 0.5) mismatch++;
  }
  t('p=0.5 时 reply 恒等于 rng()<p', mismatch === 0, `不一致 ${mismatch} 次`);
}
{
  let bad = 0;
  for (let i = 0; i <= 100; i++) {
    const r = i / 100;
    if (decide(0.7, r).count > 1) bad++; // p≤1 绝不该出现多条
  }
  t('p=0.7 任意 rng 都不会回出多条', bad === 0, `异常 ${bad} 次`);
}

console.log('\n== 4. 例外分支不延拓（恒 1 条）==');
{
  const d = decideInteraction(CAND, { counts: {}, config: cfg(3.0), rng: () => 0.99 });
  t('该玩家首次（n < samePlayerLimit）→ 恒 1 条', d.count === 1 && d.reply === true, JSON.stringify(d));
}
{
  const hot = { ...CAND, text: '在线等！！急死了怎么办啊' };
  const d = decideInteraction(hot, {
    counts: { [KEY]: { n: 5 } },
    config: { interact: { samePlayerLimit: 1, probabilityAfterLimit: 3.0, strongTextLen: 10 } },
    rng: () => 0.99,
  });
  t('情绪强烈例外 → 恒 1 条（不因 p>1 而多条）', d.count === 1, JSON.stringify(d));
}

console.log(`\n结果：${ok} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);