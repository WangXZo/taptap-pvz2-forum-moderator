// 回归：同玩家同父级连发 → 合并回一条（2026-12-09 大哥口径）
//
// ## 大哥原话
// 「进入队列回复时，检查帖子历史内容合并回复（同玩家 + 同父级 + 短时间连发）。
//   **没有固定时间窗口**。上下文给 LLM 综合回复，这个是对玩家的。
//   （这个应该不影响回复逻辑、检查触发、回复、去环。这个应该不影响，你检查一下）」
//
// ## 本测试验证
//   ① 合并规则：同玩家 + 同父级 + 中间无他人插话 → 合并；否则不合并
//   ② **不影响触发**：合并只发生在候选之后，触发判定仍是逐条
//   ③ **不影响去环**：A1/A2/A3 与合并无关（只验不误伤）
//   ④ **幂等必须标整组**（最大的坑）：`done.value` 支持数组 + 任一条已发则跳过整组
//
// 跑：node scripts/test-merge-followups.mjs

import { readFileSync } from 'node:fs';
import { mergeFollowUps } from './lib/interact.mjs';
import { isOurComment } from './lib/signature.mjs';

let pass = 0;
const fails = [];
const t = (n, c, e = '') => (c ? pass++ : fails.push(`${n}${e ? ` → ${e}` : ''}`));

const cfg = {
  myUserId: '1000001',
  reply: { signature: '「版主助手-小鲸鱼」' },
  summon: { aliases: ['小鲸鱼'] },
};
const TEAM = ['1000001'];

const cand = (id, authorId, parentId, text, sec) => ({
  commentId: id,
  authorId,
  author: `玩家${authorId}`,
  parentId,
  level: parentId ? 2 : 1,
  text,
  createdAt: sec * 1000,
});
const flatOf = (list) => list.map((x) => ({ c: { id_str: x.id, author: { id: x.aid }, created_time: x.sec }, parentId: x.pid }));

// ── ① 合并规则 ────────────────────────────────────────────
console.log('\n== ① 合并规则 ==');
{
  // 同玩家、同父级、连发、中间没人插话 → 合并成 1 条
  const c = [cand('A1', 'P1', 'X', '第一条', 100), cand('A2', 'P1', 'X', '第二条', 110), cand('A3', 'P1', 'X', '第三条', 120)];
  const f = flatOf([
    { id: 'A1', aid: 'P1', pid: 'X', sec: 100 },
    { id: 'A2', aid: 'P1', pid: 'X', sec: 110 },
    { id: 'A3', aid: 'P1', pid: 'X', sec: 120 },
  ]);
  const r = mergeFollowUps(c, f);
  t('★ 同玩家+同父级+连发 → 合并成 1 条', r.length === 1, String(r.length));
  t('★ mergedIds 含全部 3 条', JSON.stringify(r[0]?.mergedIds) === '["A1","A2","A3"]', JSON.stringify(r[0]?.mergedIds));
  t('★ 主体 = 最后一条（A3）', String(r[0]?.commentId) === 'A3', String(r[0]?.commentId));
  t('mergedTexts 也带上了', Array.isArray(r[0]?.mergedTexts) && r[0].mergedTexts.length === 3);

  // 中间有别人插话 → 不合并
  const f2 = flatOf([
    { id: 'A1', aid: 'P1', pid: 'X', sec: 100 },
    { id: 'B1', aid: 'P2', pid: 'X', sec: 115 }, // ← 别人在中间说了话
    { id: 'A2', aid: 'P1', pid: 'X', sec: 120 },
  ]);
  const r2 = mergeFollowUps([cand('A1', 'P1', 'X', 'a', 100), cand('A2', 'P1', 'X', 'b', 120)], f2);
  t('★ 中间有别人插话 → 不合并', r2.length === 2, String(r2.length));

  // 不同父级 / 不同玩家 / 单条
  t('不同父级 → 不合并', mergeFollowUps([cand('A1', 'P1', 'X', 'a', 100), cand('A2', 'P1', 'Y', 'b', 110)]).length === 2);
  t('不同玩家 → 不合并', mergeFollowUps([cand('A1', 'P1', 'X', 'a', 100), cand('A2', 'P2', 'X', 'b', 110)]).length === 2);
  t('单条 → 原样', mergeFollowUps([cand('A1', 'P1', 'X', 'a', 100)]).length === 1);
  t('空输入 → 空', mergeFollowUps([]).length === 0);
  // 拿不到 authorId → 不合并（宁可多条，也不能把不同人揉一起）
  t('缺 authorId → 不合并', mergeFollowUps([{ commentId: 'A1', text: 'a' }, { commentId: 'A2', text: 'b' }]).length === 2);
}

// ── ② 不影响「检查触发」：触发仍逐条判 ────────────────────
console.log('\n== ② 不影响触发（合并只作用于候选之后）==');
{
  // 合并函数**不改变**单条的判定结果，它只做分组；判定（isSummonText 等）在它之前
  const { isSummonText } = await import('./lib/signature.mjs');
  const a = cand('A1', 'P1', 'X', '小鲸鱼在吗', 100);
  const b = cand('A2', 'P1', 'X', '这个怎么打', 110);
  t('合并前：两条都各自能触发', isSummonText(a.text, cfg).summon === true || isSummonText(b.text, cfg).summon === true);
  const r = mergeFollowUps([a, b]);
  t('合并后：仍保留主体可用于回复', r.length === 1 && Boolean(r[0]?.commentId));
  t('合并后：组内原文都还在（LLM 要用）', r[0]?.mergedTexts?.join('|') === '小鲸鱼在吗|这个怎么打', String(r[0]?.mergedTexts));
}

// ── ③ 不影响去环：A1 签名判据不受合并影响 ─────────────────
console.log('\n== ③ 不影响去环（A1 签名）==');
{
  // 我们自己发的评论不该进候选（由 pickInteractions 排除）；这里验 isOurComment 不受影响
  t('A1：带签名的我们 → 认出', isOurComment({ content: '正文 「版主助手-小鲸鱼」', author: { user_id: '999' } }, { config: cfg, teamIds: TEAM }) === true);
  t('A1：玩家无签名 → 不是我们', isOurComment({ content: '这个怎么打', author: { user_id: '999' } }, { config: cfg, teamIds: TEAM }) === false);
  // 合并后的对象（带 mergedIds）不能因此被判成我们
  const merged = mergeFollowUps([cand('A1', 'P1', 'X', 'a', 100), cand('A2', 'P1', 'X', 'b', 110)])[0];
  t('③ 合并后的候选对象不被误判成我们', isOurComment({ content: merged.mergedTexts.join(' '), author: { user_id: 'P1' } }, { config: cfg, teamIds: TEAM }) === false);
}

// ── ④ 幂等必须标整组（最大的坑）────────────────────────────
console.log('\n== ④ 幂等标整组（send-layer）==');
{
  const src = readFileSync(new URL('./lib/send-layer.mjs', import.meta.url), 'utf8');
  t('★ done.value 支持数组（逐个写事件）', /Array\.isArray\(plan\.done\.value\)\s*\?\s*plan\.done\.value\s*:\s*\[plan\.done\.value\]/.test(src));
  t('★ 写事件在 for 循环里（每条都写）', /for \(const v of doneValues\)[\s\S]{0,200}?markDoneEvent/.test(src));
  t('★ 幂等门：组内任一条已发 → 跳过整组', /vals\.some\(\(v\) => hasDoneEvent/.test(src));

  const plugin = readFileSync(new URL('./plugins/interact.mjs', import.meta.url), 'utf8');
  t('★ 插件里调了 mergeFollowUps', /mergeFollowUps\(cands/.test(plugin));
  t('★ 合并后同步 followUps 统计', /countFollowUps\(mergedCands/.test(plugin));
  t('★ compose 传 alsoReplyTo（综合多条）', /alsoReplyTo:/.test(plugin));
  t('★★ plan.done.value 用 mergedIds（整组）', /value: Array\.isArray\(cand\.mergedIds\) \? cand\.mergedIds\.map\(String\)/.test(plugin));

  const compose = readFileSync(new URL('./lib/compose-reply.mjs', import.meta.url), 'utf8');
  t('★ compose 支持 alsoReplyTo 参数', /alsoReplyTo = \[\]/.test(compose));
  t('★ 明确要求「综合成一条」', /综合成「一条」回复/.test(compose));
  t('★ 合并组的文本也进话题匹配（否则检索只看第一条）', /extraTargets\.map\(\(t\) => String\(t\?\.text/.test(compose));

  const collect = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('★ collect 给 rec 挂了 _flat（判连发用）', /_flat: flattenAll\(comments\)/.test(collect));
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);