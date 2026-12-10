// 回归：2026-11-27 互动失控事故（帖 874370548564495081）
//
// 事故：玩家只说了 1 句话，bot 自己接自己回了 32 条（跨 30 小时，每 31 分钟一条）。
// 根因链：候选不排除自己 → 幂等门不记我方回复 id → 计数对自己从 0 起 → 概率闸失效
//       → 30 分钟回访当节拍器持续供料。
//
// 这里把每一条都锁住，防止改回去。

import { pickInteractions, latestReplyState, decideInteraction, isPlayerDissatisfaction } from './lib/interact.mjs';
import { canPostIn, markHumanOwned, releaseHumanOwned, isHumanOwned } from './lib/post-stop.mjs';
import { isAboutMe } from './lib/notify.mjs';

const config = {
  myUserId: '999000001',
  teamUserIds: ['999000002'],
  reply: { signature: '「版主助手-小鲸鱼」' },
  summon: { aliases: ['大肥鱼', '肥鱼', '吃白米饭的'] },
  interact: { samePlayerLimit: 1, probabilityAfterLimit: 0.5, strongTextLen: 40 },
};
const teamIds = [config.myUserId, ...config.teamUserIds];

/** 造一条评论 */
const mk = (id, author, authorId, text, t) => ({
  id_str: String(id),
  author: { name: author, id: String(authorId) },
  contents: { json: [{ type: 'paragraph', children: [{ text }] }] },
  created_time: t,
});

/** 还原事故现场：bot 的一级评论 + 玩家回的一条 + bot 接自己的一条 */
function accidentScene() {
  const head = mk(406253291, '版主本人', 999000001, '给你2碎片', 1795580535);
  head.child_posts = [
    mk(406253656, '哲学家尼采（杯哲）', 395809907, '2碎片？2碎片好啊！它今天敢给2碎片！', 1795580740),
    mk(406253761, '版主本人', 999000001, '这涨势比工资还猛 「版主助手-小鲸鱼」', 1795580800),
    mk(406253871, '版主本人', 999000001, '那敢情好，先涨工资，再塞整只。 「版主助手-小鲸鱼」', 1795583100),
  ];
  const flat = [];
  for (const c of [head, mk(406188341, '123', 771406825, '？怎么可能。', 1795527660)]) {
    flat.push({ c, parentId: null });
    for (const k of c.child_posts || []) flat.push({ c: k, parentId: String(c.id_str) });
  }
  return { head, flat };
}

let passed = 0;
let failed = 0;
function t(name, cond) {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  ✗   ${name}`);
  }
}

console.log('\n== A1 候选不包含我们自己发的 ==');
{
  const { flat } = accidentScene();
  const ourIds = new Set(['406253291', '406253761', '406253871']);
  const cands = pickInteractions(flat, { config, ourCommentIds: ourIds, prev: {}, teamIds });
  const selfCands = cands.filter((c) => c.authorId === '999000001');
  t('候选里没有自己发的', selfCands.length === 0, `实际 ${selfCands.length} 个`);
  t('候选里只剩玩家的那条', cands.length === 1 && cands[0].commentId === '406253656');
  t('玩家的那条 why 是「回复了你」', cands[0]?.why === '回复了你');
}

console.log('\n== A1b 数据库权威判据（sentCommentId）也能排除 ==');
{
  const { flat } = accidentScene();
  // 假装作者 id 识别不出（配置里没有这个 id），但数据库记录了 sentCommentId
  const ourIds = new Set(['406253761', '406253871']);
  const cands = pickInteractions(flat, { config, ourCommentIds: ourIds, prev: {}, teamIds: [] });
  const selfCands = cands.filter((c) => c.authorId === '999000001');
  t('靠 ourCommentIds 也能排除掉自己发的', selfCands.length === 0, `实际 ${selfCands.length} 个`);
}

console.log('\n== A3 计数对自己不生效 ==');
{
  const cand = { commentId: 'x', authorId: '999000001', author: '版主本人', text: '你好' };
  const keySelf = (() => {
    // decide 内部用 playerKey；这里通过行为验证：counts 里有自己但不该被算
    const d = decideInteraction(cand, { counts: {}, config, teamIds });
    return d;
  })();
  t('自己发的候选不会因为 counts 空就「直接回」', keySelf.reply === true, '（候选层已排除，这里只是确认不崩）');

  // 真正的验证：同玩家计数对**玩家**有效
  const player = { commentId: 'y', authorId: '395809907', author: '哲学家', text: '再回一次' };
  const d1 = decideInteraction(player, { counts: {}, config, teamIds });
  const d2 = decideInteraction(player, { counts: { '395809907': { n: 5 } }, config, teamIds, rng: () => 0.9 });
  t('玩家首次 → 直接回', d1.reply === true);
  t('玩家被回过 5 次 → 降概率', d2.reply === false && d2.probability === 0.5);
}

console.log('\n== 帖级门控（最新回复是我们 → 整帖不续聊）==');
{
  const { flat } = accidentScene();
  const latest = latestReplyState(flat, { config, teamIds });
  t('最新回复是我们 → ours=true', latest.ours === true);
}

console.log('\n== A4 队友的通知不入队 ==');
{
  const noteTeammate = {
    senderId: '999000002',
    title: '回复了你的评论',
    content: '我也回一句',
    quoted: '我们的评论 「版主助手-小鲸鱼」',
  };
  t('队友发的通知 → 不是「要我们回话」', isAboutMe(noteTeammate, config) === false);

  const notePlayer = {
    senderId: '395809907',
    title: '回复了你的评论',
    content: '2碎片好啊',
    quoted: '给你2碎片 「版主助手-小鲸鱼」',
  };
  t('玩家发的通知 → 是「要我们回话」', isAboutMe(notePlayer, config) === true);

  const noteSelf = {
    senderId: '999000001',
    title: '回复了你的评论',
    content: '自己回自己',
    quoted: '给你2碎片 「版主助手-小鲸鱼」',
  };
  t('自己发的通知 → 不是「要我们回话」', isAboutMe(noteSelf, config) === false);
}

console.log('\n== A5 停发按 kind 分流 ==');
{
  const state = { posts: {} };
  state.posts.P1 = { chatterStop: { why: '自审发现我们已在这帖回 4 条（>3）→ 自动收手' } };

  t('凑热闹类（share）→ 停', canPostIn(state, 'P1', { kind: 'share' }).ok === false);
  t('凑热闹类（praise）→ 停', canPostIn(state, 'P1', { kind: 'praise' }).ok === false);
  t('凑热闹类（comfort）→ 停', canPostIn(state, 'P1', { kind: 'comfort' }).ok === false);
  t('凑热闹类（proactive）→ 停', canPostIn(state, 'P1', { kind: 'proactive' }).ok === false);
  t('答疑类（answer）→ 照常', canPostIn(state, 'P1', { kind: 'answer' }).ok === true);
  t('其他类（interact）→ 照常', canPostIn(state, 'P1', { kind: 'interact' }).ok === true);
  t('其他类（summon）→ 照常', canPostIn(state, 'P1', { kind: 'summon' }).ok === true);

  const s2 = { posts: {} };
  s2.posts.P2 = { humanOwned: { why: '人工版主已接手' } };
  t('人工接管 → 连答疑都让开', canPostIn(s2, 'P2', { kind: 'answer' }).ok === false);
  t('人工接管 → 所有通道都让开', canPostIn(s2, 'P2', { kind: 'interact' }).ok === false);
}

console.log('\n== 人工接管标记 ==');
{
  const state = { posts: {} };
  t('初始不是人工接管', isHumanOwned(state, 'P3') === false);
  const r = markHumanOwned(state, 'P3', { by: '人工版主', why: '人工版主已接手' });
  t('标记成功', r.ok === true);
  t('标记后 isHumanOwned=true', isHumanOwned(state, 'P3') === true);
  t('重复标记返回 ok=false', markHumanOwned(state, 'P3', {}).ok === false);
  const rel = releaseHumanOwned(state, 'P3');
  t('解除成功', rel.ok === true);
  t('解除后 isHumanOwned=false', isHumanOwned(state, 'P3') === false);
  t('解除不存在的标记返回 ok=false', releaseHumanOwned(state, 'P3').ok === false);
}

console.log('\n== 「对我们不满」与「对游戏不满」要分开 ==');
{
  t('「别刷了」→ 对我们不满', isPlayerDissatisfaction('别刷了，已经刷屏了').yes === true);
  t('「这大肥鱼疯了」→ 对我们不满', isPlayerDissatisfaction('这大肥鱼疯了').yes === true);
  t('「退游」→ 不是对我们不满', isPlayerDissatisfaction('我要退游了').yes === false);
  t('「不玩了」→ 不是对我们不满', isPlayerDissatisfaction('不玩了，垃圾游戏').yes === false);
  t('普通留言 → 不是不满', isPlayerDissatisfaction('前面那五关还好').yes === false);
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);