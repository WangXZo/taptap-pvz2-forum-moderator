// 准绳 §十四 指标 3 的端到端自动验收（2026-11-27，确定性版）
//
// 指标 3：**玩家无新发言时，bot 新回复数 = 0**
//
// 这是 874370548564495081 事故的守门指标：玩家只说了 1 句话，
// bot 自己接自己回了 32 条（跨 30 小时，每 31 分钟一条）。
//
// 「端到端」体现在这里 —— 走的是**真实链路**，不是直接调判定函数：
//   ① 真实插件 scripts/plugins/interact.mjs 出计划（plans 长度 = 这一轮要发的新回复数）
//   ② 真实幂等门 lib/post-records.mjs 的 done 事件 + sentCommentId
//   ③ 真实候选层 lib/interact.mjs（pickInteractions + 帖级门控 latestReplyState）
//   ④ 发送后把我们那条回复**放回评论列表**（= 线上真实形态）
//
// ── 确定性约定（★ 本文件不许依赖 Math.random）─────────────────────
// 概率闸 `decideInteraction` 在「同帖同玩家已回过 N 次且不是强信号」时会掷随机数
// （`rng()`，默认 Math.random）。测试如果让它默认，断言就会随机红绿。
// 所以这里**全程注入 `rng`**（插件 ctx.rng → decideInteraction.rng），并且：
//   · 主链路（应当 0 条回复的每一轮）额外断言 **rng 调用次数 = 0**
//     → 证明「玩家没说话 → 不回」这条路**根本不经过概率分支**，与运气无关
//   · 概率分支本身用**固定序列**单独验（场景 E：0.00 必回 / 0.99 必不回）
// 跑：node scripts/test-no-spontaneous-reply.mjs

import { mkdtempSync, rmSync } from 'node:fs';
import { closeAllDbs } from './lib/db.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, markDoneEvent, hasDoneEvent } from './lib/post-records.mjs';
import interactPlugin from './plugins/interact.mjs';

const config = {
  myUserId: '999000001',
  teamUserIds: ['999000002'],
  reply: { signature: '「版主助手-小鲸鱼」' },
  summon: { aliases: ['大肥鱼'] },
  interact: { samePlayerLimit: 1, probabilityAfterLimit: 0.5, strongTextLen: 40, maxPerPost: 1, enabled: true },
};

const SIG = config.reply.signature;

let passed = 0;
let failed = 0;
function t(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${extra ? `  ${extra}` : ''}`);
  }
}

/**
 * 确定性随机源：按固定序列取值 + 记录被调用次数
 * @param {number[]} values 依次返回的值（用尽后重复最后一个）
 */
function makeRng(values = [0.5]) {
  let i = 0;
  const fn = () => {
    fn.calls++;
    const v = values[Math.min(i, values.length - 1)];
    i++;
    return v;
  };
  fn.calls = 0;
  return fn;
}

/** 造一条评论（created_time 是数字；`opts.child_posts` 挂子回复） */
const mk = (id, author, authorId, text, time, opts = {}) => ({
  id_str: String(id),
  author: { name: author, id: String(authorId) },
  contents: { json: [{ type: 'paragraph', children: [{ text }] }] },
  created_time: time,
  __text: text,
  ...opts,
});

const dir = mkdtempSync(join(tmpdir(), 'metric3-'));

/**
 * 跑一轮「守护处理这个帖」，返回要发的新回复计划
 * @returns {Promise<{plans:Array, rng:Function}>}
 */
async function runRound(db, postId, comments, { prev = {}, rng = makeRng([0.5]) } = {}) {
  const r = {
    id: postId,
    title: '测试帖',
    url: `https://www.taptap.cn/moment/${postId}`,
    _comments: comments,
    _prev: prev,
  };
  const plans = await interactPlugin.planBatch([r], {
    config,
    log: () => {},
    db,
    state: { posts: {} },
    hasDoneEvent: (id, kind, match) => hasDoneEvent(db, id, kind, match),
    compose: async () => ({ ok: true, text: '试试冰车加机枪' }),
    rng,
  });
  return { plans: plans || [], rng };
}

// ─────────────────────────────────────────────────────────────
console.log('\n== 场景 A：玩家说一句 → 回 1 条；之后无新发言 → 必须 0 条 ==');
{
  const db = openDb(join(dir, 'a.sqlite'));
  const player = mk('C1', '玩家甲', '10001', '@版主助手-小鲸鱼 这个关怎么过', 1000);
  const head = mk('H1', '楼主', '20002', '标题', 900, { child_posts: [player] });
  const comments = [head];

  // 第 1 轮：玩家 @ 我们 → 应该回 1 条
  const r1 = await runRound(db, 'P1', comments);
  t('第 1 轮：玩家 @我们 → 计划 1 条', r1.plans.length === 1, `实际 ${r1.plans.length}`);
  t('第 1 轮：回复目标就是那条玩家评论', r1.plans[0]?.commentId === 'C1', `实际 ${r1.plans[0]?.commentId}`);
  t('第 1 轮：走的是互动通道（kind=interact）', r1.plans[0]?.kind === 'interact', `实际 ${r1.plans[0]?.kind}`);
  t('第 1 轮：没掷随机数（强信号/首次 → 不经过概率闸）', r1.rng.calls === 0, `rng 调用 ${r1.rng.calls} 次`);

  // 模拟发送成功：落幂等门（commentId = 被回复的那条 + sentCommentId = 我们自己那条）
  const ourId = 'OUR1';
  markDoneEvent(db, 'P1', 'interact_reply', { commentId: 'C1', sentCommentId: ourId, text: '试试冰车加机枪' });

  // 我们那条回复回到评论列表（线上真实形态）
  player.child_posts = [mk(ourId, '版主助手', config.myUserId, `试试冰车加机枪 ${SIG}`, 1100)];

  // 第 2 轮：玩家**没有新发言** → 必须 0 条
  const r2 = await runRound(db, 'P1', comments);
  t('第 2 轮：玩家无新发言 → 计划 0 条', r2.plans.length === 0, `实际 ${r2.plans.length}`);
  t('第 2 轮：0 条不是概率闸掷出来的（rng 未被调用）', r2.rng.calls === 0, `rng 调用 ${r2.rng.calls} 次`);

  // 第 3 轮：还是没有新发言 → 仍必须 0 条
  const r3 = await runRound(db, 'P1', comments);
  t('第 3 轮：玩家仍无新发言 → 计划 0 条', r3.plans.length === 0, `实际 ${r3.plans.length}`);
  t('第 3 轮：仍未经随机分支', r3.rng.calls === 0, `rng 调用 ${r3.rng.calls} 次`);
}

// ─────────────────────────────────────────────────────────────
console.log('\n== 场景 B：我们那条回复「认不出来」（无签名、作者 id 不认识）→ 仍必须 0 条 ==');
{
  // 事故形态：bot 的回复是**自己上一条回复的子回复**（父评论是我们的）
  //   → 父评论在我们名单里 → 「回复了你」命中 → 候选成立
  //   → 只有 A2（数据库 sentCommentId）能挡住
  const db = openDb(join(dir, 'b.sqlite'));
  const ourParent = mk('OUR10', '某人', '999999', '之前的回复', 1000);
  const ourChild = mk('OUR11', '某人', '999999', '接着说', 1100);
  ourParent.child_posts = [ourChild];
  const head = mk('H2', '楼主', '20002', '标题2', 900, { child_posts: [ourParent] });

  // 数据库里记着「我们发过 OUR10 / OUR11」
  markDoneEvent(db, 'P2', 'interact_reply', { commentId: 'C9', sentCommentId: 'OUR10', text: 'x' });
  markDoneEvent(db, 'P2', 'interact_reply', { commentId: 'C8', sentCommentId: 'OUR11', text: 'y' });

  const { plans, rng } = await runRound(db, 'P2', [head]);
  t('认不出作者/签名时，我们的回复也不进候选（0 条新回复）', plans.length === 0, `实际 ${plans.length}`);
  t('这条路径同样不经随机分支', rng.calls === 0, `rng 调用 ${rng.calls} 次`);
}

// ─────────────────────────────────────────────────────────────
console.log('\n== 场景 C：玩家**又**说话了 → 这时才允许再回 1 条（闸不是「永久闭嘴」）==');
{
  const db = openDb(join(dir, 'c.sqlite'));
  const player = mk('D1', '玩家乙', '10002', '@版主助手-小鲸鱼 在吗', 1000);
  const head = mk('H3', '楼主', '20002', '标题3', 900, { child_posts: [player] });
  const comments = [head];

  const r1 = await runRound(db, 'P3', comments);
  t('第 1 轮：玩家 @我们 → 1 条', r1.plans.length === 1, `实际 ${r1.plans.length}`);

  markDoneEvent(db, 'P3', 'interact_reply', { commentId: 'D1', sentCommentId: 'OUR20', text: '在的' });
  player.child_posts = [mk('OUR20', '版主助手', config.myUserId, `在的 ${SIG}`, 1100)];

  const r2 = await runRound(db, 'P3', comments);
  t('第 2 轮：无新发言 → 0 条', r2.plans.length === 0, `实际 ${r2.plans.length}`);

  // 玩家又说话了 → 最新回复变成别人 → 这轮才允许回
  // ⚠️ 必须挂在**一级**下面（插件只摊平两层：一级 + 其子回复）——
  //    挂在 D1 下面就成了第三层，插件根本看不到它
  head.child_posts.push(mk('D2', '玩家乙', '10002', '@版主助手-小鲸鱼 那个关卡怎么打', 1200));
  const r3 = await runRound(db, 'P3', comments);
  t('第 3 轮：玩家新发言 → 允许回 1 条', r3.plans.length === 1, `实际 ${r3.plans.length}`);
  // ★ 这条断言是本场景过去偶发红的地方：失败时必须能一眼看出卡在哪一层
  t('第 3 轮：回的是**新**那一条（D2），不是已回过的 D1', r3.plans[0]?.commentId === 'D2', `实际 ${r3.plans[0]?.commentId}`);
  t('第 3 轮：仍不经随机分支', r3.rng.calls === 0, `rng 调用 ${r3.rng.calls} 次`);
}

// ─────────────────────────────────────────────────────────────
console.log('\n== 场景 D：幂等门与计数在**跨轮次**时也成立 ==');
{
  const db = openDb(join(dir, 'd.sqlite'));
  const player = mk('E1', '玩家丙', '10003', '@版主助手-小鲸鱼 求助', 1000);
  const head = mk('H4', '楼主', '20002', '标题4', 900, { child_posts: [player] });
  const comments = [head];

  const a = (await runRound(db, 'P4', comments)).plans;
  t('第 1 轮 → 1 条', a.length === 1, `实际 ${a.length}`);
  markDoneEvent(db, 'P4', 'interact_reply', { commentId: 'E1', sentCommentId: 'OUR30', text: '这样打' });
  // 这次**不放** our comment 回列表（模拟列表里读不到我们的子回复：旧接口只给 2 条）
  const b = (await runRound(db, 'P4', comments)).plans;
  t('第 2 轮（列表里没有我们的回复）→ 仍 0 条（靠幂等门）', b.length === 0, `实际 ${b.length}`);
  const c = (await runRound(db, 'P4', comments)).plans;
  t('第 3 轮 → 仍 0 条', c.length === 0, `实际 ${c.length}`);
}

// ─────────────────────────────────────────────────────────────
console.log('\n== 场景 E：概率闸本身是**确定的**（同帖同玩家已回过 1 次，非强信号）==');
{
  // 这一支是唯一会掷随机数的地方：n >= samePlayerLimit 且不构成强信号。
  // 这里把 rng 钉死，验证两个方向都能复现 —— 说明「偶发红」不是概率闸的锅，
  // 而是过去它有默认 Math.random（测试没注入）。
  const mkCase = (id) => {
    const db = openDb(join(dir, `e-${id}.sqlite`));
    // ⚠️ 这里要用**泛称**（版主 + 呼叫语气 请问）触发的喊话：
    //    why='role' → atUs=false；文本短、无情绪词 → isStrongSignal=false
    //    → 才会真正走到概率闸。
    //    不能用「大肥鱼 / 小鲸鱼」这类标签：isSummonText 会给 why='signature'，
    //    而 atUs=true 是「必回」例外，直接把概率闸短路掉（那样测不到概率分支）。
    const player = mk('F1', '玩家丁', '10004', '请问版主这个活动几号结束', 1000);
    const head = mk('H5', '楼主', '20002', '标题5', 900, { child_posts: [player] });
    return { db, postId: `P5${id}`, comments: [head] };
  };
  const prev = { interactCounts: { '10004': { n: 1 } } };

  const c1 = mkCase('lo');
  const low = await runRound(c1.db, c1.postId, c1.comments, { prev, rng: makeRng([0.0]) });
  t('rng 掷 0.00 → 概率 50% 命中，回 1 条', low.plans.length === 1, `实际 ${low.plans.length}`);
  t('rng 确实被调用了 1 次（说明走的正是概率分支）', low.rng.calls === 1, `实际 ${low.rng.calls}`);

  const c2 = mkCase('hi');
  const high = await runRound(c2.db, c2.postId, c2.comments, { prev, rng: makeRng([0.99]) });
  t('rng 掷 0.99 → 未命中，回 0 条（同一个输入，结果只由 rng 决定）', high.plans.length === 0, `实际 ${high.plans.length}`);
  t('rng 同样被调用 1 次', high.rng.calls === 1, `实际 ${high.rng.calls}`);
}

// ─────────────────────────────────────────────────────────────
console.log('\n== 场景 F：时间戳并列（我们 vs 玩家）→ 结果与评论顺序无关，且一律不说话 ==');
{
  // 过去的偶发根因之一：latestReplyState 只看 `t > latest.t`，
  // 并列时「先遍历到的赢」→ 取决于接口返回顺序 → 同一份数据时松时紧。
  // 现在：并列里只要有一条是我们的 → 按「我们」算（保守，不说话）。
  const build = (order) => {
    const ours = mk('G-OUR', '版主助手', config.myUserId, `这样打 ${SIG}`, 1000);
    const player = mk('G-P', '玩家戊', '10005', '@版主助手-小鲸鱼 还是不行', 1000);
    const kids = order === 'ours-first' ? [ours, player] : [player, ours];
    return [mk('H6', '楼主', '20002', '标题6', 900, { child_posts: kids })];
  };

  for (const order of ['ours-first', 'player-first']) {
    const db = openDb(join(dir, `f-${order}.sqlite`));
    const { plans } = await runRound(db, `P6${order}`, build(order));
    t(`并列时间戳（${order}）→ 0 条（并列按我们算，不看顺序）`, plans.length === 0, `实际 ${plans.length}`);
  }
}

// ─────────────────────────────────────────────────────────────
console.log('\n== 场景 G：事故形态复现 —— bot 连续自我接续 5 轮，每轮都必须 0 条 ==');
{
  const db = openDb(join(dir, 'g.sqlite'));
  const postId = 'P7';
  const player = mk('H1C', '玩家己', '10006', '@版主助手-小鲸鱼 那个活动几号结束', 1000);
  const head = mk('H7', '楼主', '20002', '标题7', 900, { child_posts: [player] });
  const comments = [head];

  const first = await runRound(db, postId, comments);
  t('第 1 轮（玩家真提问）→ 1 条', first.plans.length === 1, `实际 ${first.plans.length}`);

  // 之后每一轮：我们发一条、落库、进列表 —— 玩家再没说话
  let ourSeq = 0;
  let spontaneous = 0;
  for (let round = 2; round <= 6; round++) {
    const ourId = `OURG${ourSeq++}`;
    markDoneEvent(db, postId, 'interact_reply', { commentId: `C-${round}`, sentCommentId: ourId, text: '再说一句' });
    head.child_posts.push(mk(ourId, '版主助手', config.myUserId, `再说一句 ${SIG}`, 1000 + round * 100));
    const { plans, rng } = await runRound(db, postId, comments);
    spontaneous += plans.length;
    t(`第 ${round} 轮（玩家无新发言）→ 0 条`, plans.length === 0, `实际 ${plans.length}`);
    t(`第 ${round} 轮：不经随机分支`, rng.calls === 0, `rng 调用 ${rng.calls} 次`);
  }
  t('★ 指标 3：连续 5 轮自增殖计数 = 0', spontaneous === 0, `实际累计 ${spontaneous} 条`);
}

try {
  closeAllDbs();
  rmSync(dir, { recursive: true, force: true });
} catch {
  /* 清理失败无所谓 */
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed) process.exitCode = 1;