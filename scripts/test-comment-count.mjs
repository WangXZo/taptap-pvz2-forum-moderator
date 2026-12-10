// 回归：「零变化就跳过拉评论」判据（T1 / P1-8，2026-12-08）
//
// ## 背景
//
// T1 是性能优化：玩家没再说话时，不要每轮重拉全量评论（1 + N 次 CLI 调用）。
// 判据：`stat.comments` 没变 + 没有强拉理由 → 跳过。
//
// ## 为什么单独一套回归
//
// 这个判据**错了就漏接玩家**（比多拉几次严重得多），而它以前有两份实现：
//   · `lib/post-delta.mjs` 的 `shouldSkipCommentFetch()` —— **定义了从没被调用**
//   · `collect.mjs` 里内联一份 —— 真正在跑的是这份
// 两份会漂移。现在统一到函数，本测试既锁**行为**，也锁**只有一份实现**。
//
// ## 🔴 「stat.comments 含不含楼中楼」
//
// 这是 T1 的前提假设，之前**零回归**。如果它**不含**楼中楼：
//   玩家在我们回复下追加一句 → 计数不变 → 跳过 → **漏接**（而且通知漏报时更是必漏）。
// 所以判据必须带**三道保守阀**，任何一道命中就不许跳过：
//   ① `forceComments`（通知驱动）② `interactPending`（有回信等着接）③ 计数缺失
// 本测试逐条锁住这三道阀。
//
// 跑：node scripts/test-comment-count.mjs

import { readFileSync } from 'node:fs';
import { shouldSkipCommentFetch } from './lib/post-delta.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

// ── 1. 该跳过的（唯一的可跳场景）────────────────────────────
console.log('\n== 1. 零变化 → 跳过 ==');
{
  const r = shouldSkipCommentFetch({ commentCount: 12, prevCount: 12 });
  t('★ 计数没变 + 无强拉 → 跳过', r.staleSkip === true, JSON.stringify(r));
  t('理由写明「零变化」', r.reason === '零变化', r.reason);
  t('commentGrew=false', r.commentGrew === false);
}

// ── 2. 三道保守阀，任一命中都不许跳 ────────────────────────
console.log('\n== 2. 保守阀（✓=不跳过）==');
{
  const a = shouldSkipCommentFetch({ commentCount: 12, prevCount: 12, forceComments: true });
  t('★ ① 通知驱动 forceComments → 不跳过', a.staleSkip === false, JSON.stringify(a));
  t('理由写明「通知驱动强拉」', a.reason === '通知驱动强拉', a.reason);

  const b = shouldSkipCommentFetch({ commentCount: 12, prevCount: 12, interactPending: true });
  t('★ ② 有互动待处理 interactPending → 不跳过', b.staleSkip === false, JSON.stringify(b));
  t('理由写明「有互动待处理」', b.reason === '有互动待处理', b.reason);

  const c = shouldSkipCommentFetch({ commentCount: 0, prevCount: 0 });
  t('★ ③ 计数缺失(0) → 不跳过（保守）', c.staleSkip === false, JSON.stringify(c));
  t('理由写明「计数缺失」', /计数缺失/.test(c.reason), c.reason);

  const d = shouldSkipCommentFetch({ commentCount: 0, prevCount: 5 });
  t('★★ 计数掉到 0（拿不到数据）→ 也不跳过', d.staleSkip === false, JSON.stringify(d));
}

// ── 3. 计数变了 / 首次扫描 ─────────────────────────────────
console.log('\n== 3. 有变化 → 不跳过 ==');
{
  const a = shouldSkipCommentFetch({ commentCount: 13, prevCount: 12 });
  t('计数涨了 → 不跳过', a.staleSkip === false && a.commentGrew === true, JSON.stringify(a));
  t('理由「计数变了」', a.reason === '计数变了', a.reason);

  const b = shouldSkipCommentFetch({ commentCount: 13, prevCount: 12 - 1 });
  t('计数跌了 → 也当变化（帖子评论被删也算）', b.commentGrew === true, JSON.stringify(b));

  const c = shouldSkipCommentFetch({ commentCount: 8, prevCount: null });
  t('★ 首次扫描（prev=null）→ 不跳过', c.staleSkip === false, JSON.stringify(c));
  t('neverScanned=true / 理由「首次扫描」', c.neverScanned === true && c.reason === '首次扫描', c.reason);

  const d = shouldSkipCommentFetch({ commentCount: 8, prevCount: undefined });
  t('prev=undefined 同样按首次扫描', d.neverScanned === true, JSON.stringify(d));
}

// ── 4. 开关：onlyFetchOnChange=false 一律拉 ────────────────
console.log('\n== 4. 开关 ==');
{
  const r = shouldSkipCommentFetch({ commentCount: 12, prevCount: 12, onlyFetchOnChange: false });
  t('★ onlyFetchOnChange=false → 永不跳过', r.staleSkip === false, JSON.stringify(r));
  t('理由写明开关', r.reason === 'onlyFetchOnChange=false', r.reason);
}

// ── 5. 楼中楼风险：明确的「不敢跳」清单 ────────────────────
console.log('\n== 5. 楼中楼风险（stat.comments 可能不含楼中楼）==');
{
  // 这三种情形**都是「玩家可能在回我们、但一级计数没变」**：
  // 只要任一成立就绝不能只凭计数跳过。用「拿不到计数 / 有强拉理由」兜住。
  t('拿不到计数 → 必拉（兜住"楼中楼不计入"的未知）',
    shouldSkipCommentFetch({ commentCount: 0, prevCount: 12 }).staleSkip === false);
  t('通知驱动 → 必拉（楼中楼回复通常有通知）',
    shouldSkipCommentFetch({ commentCount: 12, prevCount: 12, forceComments: true }).staleSkip === false);
  t('有互动待处理 → 必拉（回访队列会置这个）',
    shouldSkipCommentFetch({ commentCount: 12, prevCount: 12, interactPending: true }).staleSkip === false);
}

// ── 6. 🔴 只有一份实现（消除半成品漂移）────────────────────
console.log('\n== 6. 单一实现（P1-8 核心）==');
{
  const collectSrc = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('★ collect.mjs 真的调用了 shouldSkipCommentFetch()', /shouldSkipCommentFetch\(\{/.test(collectSrc));
  t('★ collect.mjs 不再内联算 staleSkip', !/const staleSkip\s*=\s*onlyFetchOnChange/.test(collectSrc));
  t('collect.mjs 从 post-delta 导入该函数',
    /import \{[^}]*shouldSkipCommentFetch[^}]*\} from '\.\/lib\/post-delta\.mjs'/.test(collectSrc));

  const deltaSrc = readFileSync(new URL('./lib/post-delta.mjs', import.meta.url), 'utf8');
  t('post-delta.mjs 是唯一定义处', (deltaSrc.match(/export function shouldSkipCommentFetch/g) || []).length === 1);
  // 全项目不许有第二份
  const files = ['collect.mjs', 'watch.mjs', 'mod-watch.mjs', 'review-watch.mjs', 'lib/post-delta.mjs'];
  let defs = 0;
  for (const f of files) {
    const s = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    defs += (s.match(/function shouldSkipCommentFetch/g) || []).length;
  }
  t('全项目只有 1 处定义', defs === 1, String(defs));
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);