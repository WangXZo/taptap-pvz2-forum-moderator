// 去环三道 + 写键回归（S1~S5，2026-12-07 · v8 草案 §一-2 类）
//
// ## 为什么单独一套
//
// K2（取消巡检补发数量上限）之后，安全**全靠源头判据**。而 12-04/12-07 实测有三处判据是坏的：
//   · **S1** A2 写键断点（P0-7）：三个 send（praise / summon / interact）成功时**不返回 detail**
//     → send-layer 的 bookkeep 取不到 → `post_event.detail.sentCommentId` 从没写过
//     （live 实测 9,837 行 = **0 行**）→ `ourSentCommentIds()` **恒空** → A2 第二道排除空转。
//   · **S2** A3 写键分叉（P1-10）：`plugins/interact.mjs` 算 `plan.playerKey` 时**没传 teamIds**，
//     而 `decideInteraction` 内部传了 → 判定用 `__self__`、落库用真实 authorId。
//   · **S3** A3 哨兵生产不可达（P1-12）：候选层已用 `isOurComment`（id ∪ 签名）排除自己，
//     所以**能进候选的 authorId 必然 ∉ teamIds** → 只认 id 的哨兵在生产上永不触发（死代码）。
//
// ## 本文件锁住什么
//
//   ① 三道去环各有**真构造**回归 —— 不是恒真断言（`test-interact-loop.mjs:87` 那条
//      「自己发的候选不会因为 counts 空就直接回」对玩家/自己结果一样，等于没测）。
//   ② **变异测试**：把判据拿掉（不传 teamIds / 换掉签名 / 不给 newCommentId / 不传 ourCommentIds），
//      对应断言**必须翻面**。翻不了 = 这条断言没在测东西。
//   ③ 🔴 **浏览器层的 `parentCommentId`（玩家那条）绝不能落成 `sentCommentId`** ——
//      认错人会把玩家的回信当成「我们自己发的」直接丢掉。
//
// 跑：node scripts/test-decycle-s1-s5.mjs

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSendLayer } from './lib/send-layer.mjs';
import { openDb, ourSentCommentIds } from './lib/post-records.mjs';
import { pickInteractions, playerKey, decideInteraction, latestReplyState } from './lib/interact.mjs';
import { isOurComment, teamUserIdsOf } from './lib/signature.mjs';
import { probeSentCommentId } from './lib/sent-id-probe.mjs';

const config = {
  myUserId: '999000001',
  teamUserIds: ['999000002'],
  reply: { signature: '「版主助手-小鲸鱼」', teamSignatures: ['「版主助手-队友」'] },
  summon: { aliases: ['大肥鱼', '肥鱼', '吃白米饭的'] },
  interact: { samePlayerLimit: 1, probabilityAfterLimit: 0.5, strongTextLen: 40 },
};
const teamIds = [config.myUserId, ...config.teamUserIds];
const ME = config.myUserId;
const TM = config.teamUserIds[0];
const PLAYER = '395809907';

/** 造一条评论（与 test-interact-loop.mjs 同形状） */
const mk = (id, author, authorId, text, t) => ({
  id_str: String(id),
  author: { name: author, id: String(authorId) },
  contents: { json: [{ type: 'paragraph', children: [{ text }] }] },
  created_time: t,
});

/** 摊平（一级 + 子回复），与 collect.mjs 的 flattenAll 同语义 */
function flatten(heads) {
  const flat = [];
  for (const c of heads) {
    flat.push({ c, parentId: null });
    for (const k of c.child_posts || []) flat.push({ c: k, parentId: String(c.id_str) });
  }
  return flat;
}

let passed = 0;
let failed = 0;
function t(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  ✗   ${name}${extra ? `  ← ${extra}` : ''}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'decycle-'));
const db = openDb(join(dir, 'rec.sqlite'));

// ─────────────────────────────────────────────────────────────
// §1 A1 候选层：id ∪ 严格签名（真构造）
// ─────────────────────────────────────────────────────────────
console.log('\n== §1 A1 候选层排除自己（作者 id ∪ 严格签名）==');
{
  const head = mk('H1', '版主本人', ME, '给你2碎片', 100);
  head.child_posts = [
    mk('C_PLAYER', '玩家', PLAYER, '2碎片？2碎片好啊！', 110), // 玩家回我们
    mk('C_SELF', '版主本人', ME, '这涨势比工资还猛 「版主助手-小鲸鱼」', 120), // 我们接自己（id 命中）
    mk('C_TEAM', '队友', TM, '我也说一句 「版主助手-队友」', 130), // 队友（id 命中）
    mk('C_SIG', '陌生账号', '888888888', '我帮答一句 「版主助手-队友」', 140), // id 不在名单、**只有签名**
  ];
  const flat = flatten([head]);
  // head（H1）是我们发的 → 传进 ourCommentIds，「回复了你」这条判据才成立
  const cands = pickInteractions(flat, { config, ourCommentIds: new Set(['H1']), prev: {}, teamIds });
  const ids = cands.map((c) => c.commentId);
  t('候选里没有我们自己的（id 命中）', !ids.includes('C_SELF'), ids.join(','));
  t('候选里没有队友的（id 命中）', !ids.includes('C_TEAM'), ids.join(','));
  t('候选里没有「id 不在名单但带严格签名」的', !ids.includes('C_SIG'), ids.join(','));
  t('候选里只剩玩家那条', ids.length === 1 && ids[0] === 'C_PLAYER', ids.join(','));

  // 变异：把签名从配置里拿掉 → C_SIG 这条判据必须翻面（否则上面那条是恒真的）
  const cfgNoSig = { ...config, reply: { signature: '', teamSignatures: [] } };
  const cands2 = pickInteractions(flat, { config: cfgNoSig, ourCommentIds: new Set(['H1']), prev: {}, teamIds: [] });
  t('变异·拿掉签名与 id 名单 → C_SIG 会漏进候选（证明签名判据真在起作用）', cands2.map((c) => c.commentId).includes('C_SIG'), cands2.map((c) => c.commentId).join(','));
}

// ─────────────────────────────────────────────────────────────
// §2 A2 写键：send-layer → 落库 → ourSentCommentIds（端到端真构造）
// ─────────────────────────────────────────────────────────────
console.log('\n== §2 A2 写键（sentCommentId 真落库）==');
{
  const layer = createSendLayer({
    sendInteractReply: async () => ({
      ok: true,
      verified: true,
      emoji: '点赞',
      newCommentId: 'OUR1',
      detail: { newCommentId: 'OUR1', parentCommentId: 'C_PLAYER', verified: true, emoji: '点赞' },
    }),
  });
  const state = { posts: {}, recentReplies: {} };
  const r = await layer.send(
    {
      kind: 'interact',
      postId: 'P1',
      url: 'https://www.taptap.cn/moment/P1',
      text: '那敢情好',
      commentId: 'C_PLAYER',
      parentId: 'C_PLAYER',
      playerKey: PLAYER,
      done: { kind: 'interact_reply', key: 'commentId', value: 'C_PLAYER' },
      meta: {},
    },
    { config, state, db, usage: null, runner: null, log: () => {} }
  );
  t('发送成功', r.ok === true, JSON.stringify(r));
  const ids = ourSentCommentIds(db, 'P1');
  t('我们新发的那条 id 已落库（A2 不再空转）', ids.has('OUR1'), [...ids].join(','));
  t('🔴 玩家那条绝不能被记成我们发的', !ids.has('C_PLAYER'), [...ids].join(','));
}
{
  // 变异①：模拟**浏览器层**（拿不到新发 id，只有入参 parentCommentId）
  const layer = createSendLayer({
    sendInteractReply: async () => ({
      ok: true,
      detail: { parentCommentId: 'C_PLAYER2', newCommentId: '', verified: false, closed: true },
    }),
  });
  const state = { posts: {}, recentReplies: {} };
  await layer.send(
    {
      kind: 'interact',
      postId: 'P2',
      url: 'u',
      text: '接一句',
      commentId: 'C_PLAYER2',
      parentId: 'C_PLAYER2',
      playerKey: PLAYER,
      done: { kind: 'interact_reply', key: 'commentId', value: 'C_PLAYER2' },
      meta: {},
    },
    { config, state, db, usage: null, runner: null, log: () => {} }
  );
  const ids = ourSentCommentIds(db, 'P2');
  t('变异·浏览器层拿不到新发 id → 不落 sentCommentId', ids.size === 0, [...ids].join(','));
  t('🔴 浏览器层的入参（玩家那条）不会被当成我们发的', !ids.has('C_PLAYER2'), [...ids].join(','));
}
{
  // 变异②：模拟**修复前**的三个 send（成功时只回 {ok, verified, emoji}）
  const layer = createSendLayer({
    sendPraise: async () => ({ ok: true, verified: true, emoji: '点赞' }),
    sendSummonReply: async () => ({ ok: true, verified: true, emoji: '点赞' }),
    sendInteractReply: async () => ({ ok: true, verified: true, emoji: '点赞' }),
  });
  const state = { posts: {}, recentReplies: {} };
  for (const [kind, evKind] of [['praise', 'praise_reply'], ['summon', 'summon_reply'], ['interact', 'interact_reply']]) {
    await layer.send(
      { kind, postId: 'P3', url: 'u', text: '文案', commentId: 'C_X', parentId: 'C_X', playerKey: PLAYER, done: { kind: evKind, key: 'commentId', value: 'C_X' }, meta: {} },
      { config, state, db, usage: null, runner: null, log: () => {} }
    );
  }
  const ids = ourSentCommentIds(db, 'P3');
  t('变异·修复前的 send（不返回 id）→ A2 恒空（证明 §2 上面那条真在测写键）', ids.size === 0, [...ids].join(','));
}

// ─────────────────────────────────────────────────────────────
// §3 三个 send 源码必须透传 newCommentId（静态锁）
// ─────────────────────────────────────────────────────────────
console.log('\n== §3 三个 send 源码必须透传 newCommentId ==');
{
  for (const f of ['interact-send.mjs', 'praise-send.mjs', 'summon-send.mjs']) {
    const src = readFileSync(new URL(`./lib/${f}`, import.meta.url), 'utf8');
    t(`${f} 返回值带 newCommentId`, /newCommentId/.test(src));
    t(`${f} 返回值带 detail（线程池回传父进程记账用）`, /detail:\s*\{[\s\S]*newCommentId/.test(src));
  }
  const layer = readFileSync(new URL('./lib/send-layer.mjs', import.meta.url), 'utf8');
  t('send-layer 只认 newCommentId（不再兜底 detail.commentId）', /detail\?\.newCommentId/.test(layer) && !/detail\?\.commentId/.test(layer));
  const nested = readFileSync(new URL('./lib/reply-nested.mjs', import.meta.url), 'utf8');
  t('reply-nested 浏览器层不再把入参当 commentId 返回', /parentCommentId: String\(commentId\), newCommentId: ''/.test(nested));
}

// ─────────────────────────────────────────────────────────────
// §4 A3 哨兵 __self__（真构造 + 变异）
// ─────────────────────────────────────────────────────────────
console.log('\n== §4 A3 哨兵 __self__（独立于候选层）==');
{
  const selfById = { commentId: 'x', authorId: ME, author: '版主本人', text: '接一句' };
  t('作者 id 在名单 → __self__（显式传 teamIds）', playerKey(selfById, { teamIds }) === '__self__');
  t('作者 id 在名单 → __self__（只传 config，自动取名单）', playerKey(selfById, { config }) === '__self__');
  t('队友 id → __self__', playerKey({ authorId: TM, text: 'x' }, { config }) === '__self__');

  // ★ S3 新增能力：id 认不出时，**严格签名**也能触发哨兵（这才是独立于候选层的第二道）
  t('id 不在名单 + 带我们的签名 → __self__', playerKey({ authorId: '888888888', text: '这涨势比工资还猛 「版主助手-小鲸鱼」' }, { config }) === '__self__');
  t('id 不在名单 + 带队友签名 → __self__', playerKey({ authorId: '888888888', text: '我帮答一句 「版主助手-队友」' }, { config }) === '__self__');

  // ⚠️ 绝不能误伤玩家：宽松集合（summon.aliases / 称呼兜底）不算「我们发的」
  t('玩家喊「小鲸鱼在吗」→ 不算自己', playerKey({ authorId: PLAYER, text: '小鲸鱼在吗' }, { config }) === PLAYER);
  t('玩家说「好活跃的大肥鱼」→ 不算自己（宽松集合不混用）', playerKey({ authorId: PLAYER, text: '好活跃的大肥鱼' }, { config }) === PLAYER);
  t('玩家说「谢谢小鲸鱼」→ 不算自己（纯客套 + 签名不在结尾）', playerKey({ authorId: PLAYER, text: '谢谢小鲸鱼' }, { config }) === PLAYER);
  t('玩家普通发言 → 用 authorId', playerKey({ authorId: PLAYER, text: '这关怎么过' }, { config }) === PLAYER);
  t('没有 authorId → 退回昵称', playerKey({ author: '路人甲', text: 'x' }, { config }) === '路人甲');
}
{
  // 变异①：teamIds 与 config 都不传 → 哨兵必须失效（证明它依赖判据，不是恒真）
  t('变异·不传 teamIds/config → 不再是 __self__', playerKey({ authorId: ME, text: 'x' }) === ME);
  // 变异②：config 里签名被换掉 → 签名判据那条必须翻面
  const cfgOther = { ...config, reply: { signature: '「别的助手-阿猫」', teamSignatures: [] } };
  t('变异·签名换成别人的 → 签名判据不再命中', playerKey({ authorId: '888888888', text: '这涨势比工资还猛 「版主助手-小鲸鱼」' }, { config: cfgOther }) === '888888888');
  // 变异③：teamIds 传空数组（= 产物里 teamUserIds 被清空 / mask）→ id 判据失效，但签名仍兜底
  t('变异·teamIds 空 + 带签名 → 签名仍兜住', playerKey({ authorId: ME, text: '这涨势比工资还猛 「版主助手-小鲸鱼」' }, { teamIds: [], config }) === '__self__');
  // ★ 2026-12-08 大哥口径「**包含带「」的签名 → 识别为自己**」：
  //   带「」的签名出现在任何位置都认（因为签名后面跟着表情、**结尾是表情包**，
  //   老的「签名必须在结尾」判据会漏认）。
  t('超短正文 + 带「」签名 → 认得出', playerKey({ authorId: '777777777', text: '接一句 「版主助手-小鲸鱼」' }, { config }) === '__self__');
  t('带「」签名 + 结尾表情包 → 认得出', playerKey({ authorId: '777777777', text: '好的 「版主助手-小鲸鱼」[表情_点赞]' }, { config }) === '__self__');
  t('🔴 玩家 @（不带「」）→ 不算自己（否则喊我们没人应）', playerKey({ authorId: PLAYER, text: '@版主助手-小鲸鱼 求助' }, { config }) === PLAYER);
  t('只有「小鲸鱼」（不含完整签名）→ 不算自己', playerKey({ authorId: PLAYER, text: '小鲸鱼' }, { config }) === PLAYER);
}

// ─────────────────────────────────────────────────────────────
// §5 A3 哨兵在判定里的实际作用（计数不污染）
// ─────────────────────────────────────────────────────────────
console.log('\n== §5 哨兵在 decideInteraction 里的作用 ==');
{
  const selfCand = { commentId: 'x', authorId: ME, author: '版主本人', text: '接一句' };
  // 自己被"回过 9 次"也不该被降概率 —— 因为 key 是 __self__，读的是 counts['__self__']
  const dSelf = decideInteraction(selfCand, { counts: { [ME]: { n: 9 } }, config, teamIds, rng: () => 0.99 });
  t('自己的候选 → key=__self__', dSelf.key === '__self__', dSelf.key);
  t('自己的历史计数（按真实 id 记的）不会降自己概率', dSelf.reply === true && dSelf.n === 0, JSON.stringify(dSelf));

  const playerCand = { commentId: 'y', authorId: PLAYER, author: '玩家', text: '再问一句' };
  const d1 = decideInteraction(playerCand, { counts: {}, config, teamIds });
  const d2 = decideInteraction(playerCand, { counts: { [PLAYER]: { n: 5 } }, config, teamIds, rng: () => 0.9 });
  t('玩家首次 → 直接回', d1.reply === true && d1.key === PLAYER);
  t('玩家被回过 5 次 → 降概率（证明概率闸对玩家有效）', d2.reply === false && d2.probability === 0.5, JSON.stringify(d2));
}

// ─────────────────────────────────────────────────────────────
// §6 S2 写键 = 读键（读写同源）
// ─────────────────────────────────────────────────────────────
console.log('\n== §6 S2 写键与读键同源 ==');
{
  for (const cand of [
    { commentId: 'a', authorId: ME, author: '版主本人', text: '接一句' },
    { commentId: 'b', authorId: '888888888', author: '陌生', text: '我帮答 「版主助手-队友」' },
    { commentId: 'c', authorId: PLAYER, author: '玩家', text: '这关怎么过' },
  ]) {
    const readKey = decideInteraction(cand, { counts: {}, config, teamIds }).key;
    const writeKey = playerKey(cand, { teamIds, config }); // 模拟 plan.playerKey
    t(`读写键一致（${cand.commentId}）`, readKey === writeKey, `读=${readKey} 写=${writeKey}`);
  }
  const pluginSrc = readFileSync(new URL('./plugins/interact.mjs', import.meta.url), 'utf8');
  t('plugins/interact.mjs 算 plan.playerKey 时传了 teamIds + config', /playerKey\(cand,\s*\{\s*teamIds,\s*config\s*\}\)/.test(pluginSrc));
  const collectSrc = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('collect.mjs 算 playerKey 时传了 config', /playerKey\(c,\s*\{\s*config\s*\}\)/.test(collectSrc));
}

// ─────────────────────────────────────────────────────────────
// §7 A2 端到端：写键 → 库 → 候选排除（证明 A2 真在挡）
// ─────────────────────────────────────────────────────────────
console.log('\n== §7 A2 端到端：库里记的 sentCommentId 真能挡住自己 ==');
{
  // 一条「id 认不出、签名也没带」的我们自己发的回复（只有库里的 sentCommentId 能认）。
  // ⚠️ 它必须**满足候选条件**（否则 A2 挡不挡它都进不了候选，断言就是恒真的）：
  //   这里让它「喊我们」（宽松集合命中）→ A1 认不出（id 不在名单 + 无签名结尾）→ 只有 A2 能挡。
  const head = mk('H2', '玩家', PLAYER, '这关怎么过', 200);
  head.child_posts = [
    mk('OUR_SILENT', '某账号', '777777777', '小鲸鱼在吗？这关我也想问', 210), // 我们发的，但 id/签名都认不出
    mk('C_P2', '玩家', PLAYER, '好的谢谢', 220),
  ];
  const flat = flatten([head]);

  // 库里记了 OUR_SILENT 是我们发的（走 §2 的写键路径落库）
  const layer = createSendLayer({
    sendInteractReply: async () => ({ ok: true, newCommentId: 'OUR_SILENT', detail: { newCommentId: 'OUR_SILENT', parentCommentId: 'H2' } }),
  });
  await layer.send(
    { kind: 'interact', postId: 'P7', url: 'u', text: '先种两排向日葵', commentId: 'H2', parentId: 'H2', playerKey: PLAYER, done: { kind: 'interact_reply', key: 'commentId', value: 'H2' }, meta: {} },
    { config, state: { posts: {}, recentReplies: {} }, db, usage: null, runner: null, log: () => {} }
  );
  const ourIds = ourSentCommentIds(db, 'P7');
  t('库里有我们那条（写键生效）', ourIds.has('OUR_SILENT'), [...ourIds].join(','));

  const cands = pickInteractions(flat, { config, ourCommentIds: ourIds, prev: {}, teamIds: [] });
  t('靠 A2（库）把「id/签名都认不出」的自己排除掉', !cands.map((c) => c.commentId).includes('OUR_SILENT'), cands.map((c) => c.commentId).join(','));

  // 变异：不传 ourCommentIds（= 库空 / A2 空转）→ 自己那条必须漏进候选
  const cands2 = pickInteractions(flat, { config, ourCommentIds: new Set(), prev: {}, teamIds: [] });
  t('变异·A2 空转（库空）→ 自己那条漏进候选（证明 A2 真在挡）', cands2.map((c) => c.commentId).includes('OUR_SILENT'), cands2.map((c) => c.commentId).join(','));
}

// ─────────────────────────────────────────────────────────────
// §8 S4 产物视角：myUserId 被脱敏、teamUserIds 被清空时，识别自己不能失效
// ─────────────────────────────────────────────────────────────
console.log('\n== §8 S4 产物视角（脱敏 config）==');
{
  // 发布产物里的真实形状：myUserId 被脱敏成含 * 的占位、teamUserIds 被清空。
  // ⚠️ 这里**一律用假 id** —— 真实 id 进测试会被 test-publish-refs 拦下（也不该进公开仓库）。
  const prodCfg = {
    ...config,
    myUserId: '10****01',
    teamUserIds: [],
    reply: { signature: '「版主助手-小鲸鱼」', teamSignatures: [] },
  };
  t('脱敏占位（含 *）不参与 id 匹配', teamUserIdsOf(prodCfg).length === 0, JSON.stringify(teamUserIdsOf(prodCfg)));

  const ours = mk('X1', '版主本人', '1000001', '这涨势比工资还猛 「版主助手-小鲸鱼」', 300);
  t('产物视角：靠签名仍认得出自己', isOurComment(ours, { config: prodCfg }) === true);
  const player = mk('X2', '玩家', PLAYER, '小鲸鱼在吗', 310);
  t('产物视角：玩家不会被误认成自己', isOurComment(player, { config: prodCfg }) === false);
  t('产物视角：哨兵仍靠签名兜住', playerKey({ authorId: '1000001', text: '这涨势比工资还猛 「版主助手-小鲸鱼」' }, { config: prodCfg }) === '__self__');
  t('产物视角：没配队友签名 → 队友被当玩家（配置文档已写明）', isOurComment(mk('X3', '队友', '999000002', '我也说一句', 320), { config: prodCfg }) === false);

  // 变异：产物里连签名都没配 → 完全认不出自己 → 必须由配置者填 myUserId（doctor 会拦）
  const prodNoSig = { ...prodCfg, reply: { signature: '', teamSignatures: [] } };
  t('变异·产物里连签名都没配 → 认不出自己（必须由配置者填 myUserId）', isOurComment(ours, { config: prodNoSig }) === false);
}

// ─────────────────────────────────────────────────────────────
// §9 N-1 兜底：发送后回查「我们新发的那条 id」（2026-12-08 大哥定：互动/喊话也要补）
// ─────────────────────────────────────────────────────────────
console.log('\n== §9 N-1 发送后回查新发 id ==');
{
  const cmt = (id, authorId, text, time) => ({
    id_str: id,
    author: { id: authorId, name: authorId },
    contents: { json: [{ children: [{ text }] }] },
    created_time: time,
  });
  const cfg = { myUserId: 'ME' };

  // ① 命中 → 取**最新**那条（不能拿更早的同文案）
  const listHit = async () => ({
    list: [
      {
        ...cmt('OLD', 'ME', '先种两排向日葵 「版主助手-小鲸鱼」', 100),
        child_posts: [
          cmt('NEW', 'ME', '先种两排向日葵 「版主助手-小鲸鱼」', 200),
          cmt('P_SAME', 'PLAYER', '先种两排向日葵', 300), // 玩家同文案（更晚）
        ],
      },
    ],
  });
  const vHit = await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: cfg, listCommentsImpl: listHit });
  t('命中 → 取最新那条我们发的', vHit === 'NEW', `实际 ${vHit}`);
  t('玩家同文案但无签名 → 不会被当成我们的', vHit !== 'P_SAME', `实际 ${vHit}`);

  // ② 只有玩家的 → 查不到，返回空
  const listOnlyPlayer = async () => ({ list: [{ ...cmt('H', 'PLAYER', '这关怎么过', 100), child_posts: [cmt('P2', 'PLAYER', '先种两排向日葵', 200)] }] });
  t('只有玩家的 → 返回空', (await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: cfg, listCommentsImpl: listOnlyPlayer })) === '');

  // ③ 文案对不上 → 空
  const listOther = async () => ({ list: [cmt('X', 'ME', '完全不相干的一句话', 100)] });
  t('文案对不上 → 返回空', (await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: cfg, listCommentsImpl: listOther })) === '');

  // ④ 接口抛错 → 空且**不抛**（不能把发送结果带崩）
  const listBoom = async () => { throw new Error('接口挂了'); };
  let boomOk = true;
  let boomVal = 'x';
  try { boomVal = await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: cfg, listCommentsImpl: listBoom }); } catch { boomOk = false; }
  t('接口抛错 → 不抛、返回空', boomOk && boomVal === '', `ok=${boomOk} val=${boomVal}`);

  // ⑤ 没配 myUserId / 是脱敏占位 → **照样查**，靠签名兜
  //    （2026-12-08 大哥定：判「是不是我们发的」用 id ∪ 签名，**允许一定程度错误**，
  //     目标是去环 —— 宁可错认成自己人，也不要自己接自己）
  {
    let called = 0;
    const spy = async () => { called++; return { list: [cmt('S1', 'SOMEONE', '先种两排向日葵 「版主助手-小鲸鱼」', 100)] }; };
    const sigOnly = { reply: { signature: '「版主助手-小鲸鱼」' } };
    const v1 = await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: sigOnly, listCommentsImpl: spy });
    t('没配 myUserId → 照样查，靠签名认出', v1 === 'S1' && called === 1, `called=${called} v=${v1}`);
    const v2 = await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: { ...sigOnly, myUserId: '10****01' }, listCommentsImpl: spy });
    t('脱敏占位 myUserId → 照样查，靠签名认出', v2 === 'S1', `v=${v2}`);
    const v3 = await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: {}, listCommentsImpl: spy });
    t('id 与签名都没配 → 认不出，返回空', v3 === '', `v=${v3}`);
  }

  // ⑤b 玩家**伪造签名** → 也认成我们的（大哥明确允许：去环优先）
  {
    const listForge = async () => ({ list: [cmt('F1', 'PLAYER', '先种两排向日葵 「版主助手-小鲸鱼」', 100)] });
    const v = await probeSentCommentId({ postId: 'P', text: '先种两排向日葵', config: { myUserId: 'ME', reply: { signature: '「版主助手-小鲸鱼」' } }, listCommentsImpl: listForge });
    t('玩家伪造签名 → 也认成我们的（大哥定：允许，去环优先）', v === 'F1', `v=${v}`);
  }

  // ⑥ 表情标记要剥掉再比（接口返回的是纯文本）
  const listEmoji = async () => ({ list: [cmt('E1', 'ME', '先种两排向日葵', 100)] });
  t('文案带表情标记也能匹配上', (await probeSentCommentId({ postId: 'P', text: '先种两排向日葵 [表情_点赞]', config: cfg, listCommentsImpl: listEmoji })) === 'E1');
}
{
  // 静态锁：三条 send 都接了探针，且**只在没拿到 id 时查**
  for (const f of ['interact-send.mjs', 'praise-send.mjs', 'summon-send.mjs']) {
    const src = readFileSync(new URL(`./lib/${f}`, import.meta.url), 'utf8');
    t(`${f} 接了 probeSentCommentId`, /probeSentCommentId/.test(src));
    t(`${f} 只在没拿到新发 id 时才查`, /if \(!newCommentId\)|if \(!String\(r\.detail\?\.newCommentId \|\| ''\)\)/.test(src));
  }
  const layer = readFileSync(new URL('./lib/send-layer.mjs', import.meta.url), 'utf8');
  t('send-layer 把 config 传给了 summon / interact（回查要用 myUserId）', (layer.match(/config,\n\s*\}\);/g) || []).length >= 2);
}

// ─────────────────────────────────────────────────────────────
// §10 三道判据「或」：签名第一 / 作者 id 第二 / 数据库记录第三（2026-12-08 大哥定）
// ─────────────────────────────────────────────────────────────
console.log('\n== §10 三道判据「或」（签名 → id → 记录）==');
{
  const bySig = mk('A1', '陌生账号', '888888888', '这涨势比工资还猛 「版主助手-小鲸鱼」', 100);
  t('① 签名命中（id 不在名单）→ 是我们方', isOurComment(bySig, { config }) === true);
  const byId = mk('A2', '队友', TM, '我也说一句', 110);
  t('② id 命中（无签名）→ 是我们方', isOurComment(byId, { config }) === true);
  const byDb = mk('A3', '某账号', '777777777', '先种两排向日葵', 120);
  t('③ 签名与 id 都认不出 → 判否（只能靠记录）', isOurComment(byDb, { config }) === false);

  // 帖级门控（最新回复是不是我们）也接了第三道
  const flat = [{ c: mk('H', '玩家', PLAYER, '这关怎么过', 50), parentId: null }, { c: byDb, parentId: null }];
  const withDb = latestReplyState(flat, { config, teamIds, ourCommentIds: new Set(['A3']) });
  t('③ 帖级门控：最新回复靠记录认出是我们 → ours=true（整帖不续聊）', withDb.ours === true, JSON.stringify(withDb));
  const noDb = latestReplyState(flat, { config, teamIds });
  t('变异·不传记录 → 认不出（证明第三道真在挡）', noDb.ours === false, JSON.stringify(noDb));
}

db.close();
try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 锁 */ }
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
