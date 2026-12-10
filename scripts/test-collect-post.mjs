// 回归：征集帖判定 + 帖子上下文 + 父链（2026-12-09 大哥三条口径）
//
// ## 大哥原话（三条）
//
// ① 「机器判断时，帖子上下文，需要按照帖子层级。补充父内容作为上下文（这个在答疑有类似的，可以参考。）」
// ② 「为什么给我的评论是截断的」
// ③ 「官方活动帖，不是一律不需回。主要看官方这个是不是允许讨论、是否只是让发码的。
//     这个判断，只用看对应『帖子内容』里有没有，要求回复内容、或回复格式。
//     如果有就不需要回，如果没有，就可以回。辅助参考是玩家回复是不是内容相似、或格式化明显。」
//
// 本测试锁住：
//   · ③ 征集帖三档（yes 硬闸 / maybe 仅提示 / no 可回）
//   · ① inspectPost 真的能收到 post 并传给 findMissedReplies
//   · ② 样本原文不再截断
//
// 跑：node scripts/test-collect-post.mjs

import { readFileSync } from 'node:fs';
import { judgeCollectPost, commentSimilarity } from './lib/collect-post.mjs';
import { findMissedReplies } from './lib/self-heal.mjs';
import { openDb } from './lib/db.mjs';
import { upsertDelta } from './lib/post-delta.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const cfg = {
  myUserId: 'ME',
  reply: { signature: '「版主助手-小鲸鱼」' },
  summon: { aliases: ['小鲸鱼'] },
  post: { collect: { thinBodyLen: 8 } },
};

// ── 1. ③ 征集帖：有显式要求 → yes（不需回）──────────────
console.log('\n== 1. 有「要求回复内容/格式」→ yes ==');
{
  const cases = [
    ['官方活动帖', '【有奖活动】分享你的十二周年祝福', '大家可以在评论区中留下你对植物大战僵尸2的12周年祝福，随机抽取20位小僵僵发放200钻石'],
    ['要求格式', '填表抽奖', '回复格式：区服+ID+想说的话即可参与抽奖'],
    ['请按格式', 'bug汇总', '请按以下格式回复：机型 / 版本 / 问题描述'],
    ['参与方式', '签到活动', '【参与方式】在下方留言你的游戏ID'],
  ];
  for (const [label, title, body] of cases) {
    const r = judgeCollectPost({ post: { title, text: body } }, cfg);
    t(`★ ${label} → yes`, r.collect === 'yes', `${r.collect} / ${r.why}`);
  }
}

// ── 2. ③ 反例：没写要求 → no（可以回）───────────────────
console.log('\n== 2. 没写要求 → no（可回）==');
{
  const cases = [
    ['报 bug 帖', '双人对决一直打不了是怎么回事？', '双人对决一直打不了是怎么回事？'],
    ['更新说明', '版本更新说明', '本次更新修了若干问题，有问题可在本帖反馈'],
    ['玩家分享', '淘宝花20买的账号，一眼抓包', '开局0关卡，新手教程都没过'],
    ['玩家分析', '？', '理论上抽出四个不同的平均值为6.4，五个全抽出来的平均值为11.4，这显然有些问题'],
  ];
  for (const [label, title, body] of cases) {
    const r = judgeCollectPost({ post: { title, text: body } }, cfg);
    t(`★ ${label} → no`, r.collect === 'no', `${r.collect} / ${r.why}`);
  }
  // 「有问题可在本帖反馈」不能因为含"本帖"就误判成征集
  const r = judgeCollectPost({ post: { title: '更新说明', text: '有问题可在本帖反馈' } }, cfg);
  t('★「有问题可在本帖反馈」不算征集要求', r.collect === 'no', r.why);
}

// ── 3. ③ 辅助信号：没写要求但回复高度相似 → maybe（不硬拦）──
console.log('\n== 3. 辅助信号 → maybe（只提示，不拦）==');
{
  const same = [
    '不知不觉植物大战僵尸2已经陪我们走过十二年了',
    '不知不觉植物大战僵尸2已经陪我们走过十二年了真快',
    '不知不觉植物大战僵尸2已经陪我们走过十二年了感动',
    '不知不觉植物大战僵尸2已经陪我们走过十二年了我回来了',
  ].map((x) => ({ __text: x }));
  const r = judgeCollectPost({ post: { title: '十二周年', text: '今天是个特别的日子' }, comments: same }, cfg);
  t('★ 高度相似 → maybe', r.collect === 'maybe', `${r.collect} / ${r.why}`);
  t('maybe 不硬拦（≠yes）', r.collect !== 'yes');
  t('信号里带相似率', typeof r.signals.similarRatio === 'number' && r.signals.similarRatio > 0.4, String(r.signals.similarRatio));

  // ⚠️ 关键反例：「同一个 bug 大家排队复述」也会高相似，但**该回**
  //   这里三条是**各自表述**（前 20 字都不同）→ 相似率 0 → 判 no，正是想要的结果
  const bugQue = [
    '我的双人对决也打不了怎么办',
    '我的双人对决也打不了怎么办啊急',
    '我的双人对决也打不了怎么办求解决',
  ].map((x) => ({ __text: x }));
  const r2 = judgeCollectPost({ post: { title: '双人对决打不了', text: '双人对决一直打不了' }, comments: bugQue }, cfg);
  t('★ 各自表述的 bug 队列 → 不是 yes（不该被当征集帖）', r2.collect !== 'yes', r2.collect);
}

// ── 4. commentSimilarity 本身 ────────────────────────────
console.log('\n== 4. 相似度计算 ==');
{
  const a = commentSimilarity([{ __text: '完全不同的甲' }, { __text: '毫不相干的乙' }, { __text: '另外一种丙' }]);
  t('三条各异 → 相似率 0', a.similarRatio === 0, String(a.similarRatio));
  const b = commentSimilarity([{ __text: '#植物大战僵尸2 祝福' }, { __text: '#植物大战僵尸2 快乐' }, { __text: '#植物大战僵尸2 加油' }]);
  t('带话题标签 → taggedRatio 高', b.taggedRatio === 1, String(b.taggedRatio));
  t('不足 3 条不算相似率', commentSimilarity([{ __text: '一' }]).similarRatio === 0);
}

// ── 5. ① 帖子上下文真的进了 findMissedReplies ─────────────
console.log('\n== 5. 帖子上下文接线 ==');
{
  const dir = await mkdtemp(join(tmpdir(), 'cpost-'));
  const db = openDb(join(dir, 'd.sqlite'));
  const mk = (id, text, sec, author = 'P1') => ({
    id_str: id,
    author: { id: author, name: '玩家', },
    __text: text,
    created_time: sec,
  });

  const comments = [mk('C1', '8年后我又回来玩了', 100)];
  upsertDelta(db, 'P1', [{ id: 'C1', authorId: 'p1', createdAt: 100 }], {});

  // 征集帖（有明确要求）→ 不该判成漏回
  const r1 = findMissedReplies({
    db,
    postId: 'P1',
    comments,
    config: cfg,
    teamIds: ['ME'],
    post: { title: '【有奖活动】分享祝福', text: '大家可以在评论区中留下你对植物大战僵尸2的12周年祝福，随机抽取20位发放200钻石' },
  });
  t('★ 征集帖留言 → 不算漏回', r1.length === 0, JSON.stringify(r1.map((x) => x.commentId)));

  // 普通帖（没有要求）—— 这里的误判**已经修掉了**（2026-12-09 detectCallOut 重写）：
  //   原来 `detectCallOut('8年后我又回来玩了')` 返回 `playful`（「来玩」子串误匹配）
  //   → 被判成「喊我们」→ 进漏回候选。
  //   重写后 detectCallOut 不再判「喊我们」（交给 isSummonText），所以这条现在是干净的空。
  const r2 = findMissedReplies({
    db,
    postId: 'P1',
    comments,
    config: cfg,
    teamIds: ['ME'],
    post: { title: '双人对决打不了', text: '双人对决一直打不了是怎么回事？' },
  });
  t(
    '✅ 普通帖里「8年后我又回来玩了」**不再**被判「喊我们」（detectCallOut 已重写）',
    r2.length === 0,
    JSON.stringify(r2.map((x) => ({ id: x.commentId, reason: x.reason })))
  );

  // ★ 关键：征集帖里**明确喊我们**的，仍要接（大哥：不是一律不需回）
  const comments2 = [mk('C2', '小鲸鱼在吗，这个活动奖励什么时候发', 200)];
  upsertDelta(db, 'P1', [{ id: 'C2', authorId: 'p1', createdAt: 200 }], {});
  const r3 = findMissedReplies({
    db,
    postId: 'P1',
    comments: comments2,
    config: cfg,
    teamIds: ['ME'],
    post: { title: '【有奖活动】分享祝福', text: '大家可以在评论区中留下你的祝福，随机抽取20位' },
  });
  t('★★ 征集帖里喊我们 → **仍算漏回**（不是一律不回）', r3.some((x) => x.commentId === 'C2'), JSON.stringify(r3.map((x) => x.commentId)));

  db.close();
  await rm(dir, { recursive: true, force: true });
}

// ── 6. ① inspectPost 接受并传递 post ────────────────────
console.log('\n== 6. inspectPost 签名 ==');
{
  const src = readFileSync(new URL('./lib/self-heal.mjs', import.meta.url), 'utf8');
  t('★ inspectPost 有 post 参数', /export function inspectPost\(\{[\s\S]{0,800}?post = null/.test(src));
  t('★ findMissedReplies 有 post 参数', /export function findMissedReplies\(\{[\s\S]{0,1600}?post = null/.test(src));
  t('★ 传给了 judgeCollectPost', /judgeCollectPost\(\{ post, comments \}/.test(src));
  t('★ 征集帖时跳过（带原因）', /collect_post:/.test(src));
  t('父链 contextOf 参数存在', /contextOf = null/.test(src));
}

// ── 7. ② 样本原文不截断 + 带帖子上下文 ────────────────────
console.log('\n== 7. 样本不截断（②）==');
{
  const src = readFileSync(new URL('./lib/inspect-samples.mjs', import.meta.url), 'utf8');
  t('★ text 不再 slice 截断', !/text: String\([^)]*\)\.slice\(/.test(src), '还有 text 截断');
  t('★ 没有 MAX_SAMPLE_TEXT 常量了', !/MAX_SAMPLE_TEXT/.test(src));
  t('★ 样本带 postTitle（全文）', /postTitle: String\(post\.title \|\| ''\)/.test(src));
  t('★ 样本带 postText（全文）', /postText: String\(post\.text \|\| ''\)/.test(src));
  t('★ post.title 不再 slice(0,40)', !/title: String\(post\.title \|\| ''\)\.slice/.test(src));
}

// ── 8. 取全文走降级链（CLI → 页面 → 匿名）────────────────
console.log('\n== 8. 全文走降级链 ==');
{
  const http = readFileSync(new URL('./lib/http.mjs', import.meta.url), 'utf8');
  const i = http.indexOf('export async function getMomentDetail');
  const body = http.slice(i, i + 2000);
  t('★ 详情先试 CLI', /getTapCli\(\)/.test(body));
  t('★ CLI 成功标 fullText: true', /fullText: true/.test(body));
  t('★ 失败降级页面（浏览器）', /tryPage\(/.test(body));
  t('★ 再降级匿名接口', /ttGet\(/.test(body));
  const collect = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('★ 巡检前用 getMomentDetail 补全文', /巡检前\*\*按降级链补帖子全文\*\*/.test(collect) || /getMomentDetail\(id, \{ config \}\)/.test(collect));
  t('★ 补不全时日志明说「仍可能被截断」', /仍可能被截断/.test(collect));
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);