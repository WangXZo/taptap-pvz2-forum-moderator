// 回归：「新的」判定（v8 K3 / V8-3，2026-12-08 大哥定）
//
// ## 锁住的口径
//
//   1. 「新的」= 收到**通知** **或** 收到**呼喊**（OR，任一命中即新）
//   2. 时间边界 = **我们在这帖最后一次发言**（没发过言则**第一次看到它**）
//   3. 🔴 **两个入口都必须先过「识别自己」**（避免自刷）
//   4. **不再整帖批量标记** —— handled 要**逐条**按事实判
//   5. 两个集合绝不混用：识别自己=严格集合 · 识别呼喊=宽松集合
//
// ## 为什么这套测试必须存在
//
// 旧写法 `baselineAll = baselineOnly || isStockPost` → 把**整整一帖**的评论一次标 handled=1：
//   · 那批评论从此永远失去「新的」资格（判据是**帖级开关**，不是**评论级事实**）
//   · 判错一次就再也补不回来
// 这里每一条都对着「以前会一把标掉」的具体情形。
//
// 跑：node scripts/test-is-new.mjs

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { judgeNewComments, handledIdsFromVerdict, isCallingUs } from './lib/is-new.mjs';
import { openDb } from './lib/db.mjs';
import { markDoneEvent, ourLastSpokeAt, ourSentCommentIds } from './lib/post-records.mjs';
import { upsertDelta, pendingComments } from './lib/post-delta.mjs';

const config = {
  myUserId: 'ME0001',
  teamUserIds: ['TM0002'],
  reply: { signature: '「版主助手-小鲸鱼」', teamSignatures: ['「戴夫的大肥鱼」'] },
  summon: { aliases: ['大肥鱼', '肥鱼', '吃白米饭的'], matchRoles: true },
};
const teamIds = [config.myUserId, ...config.teamUserIds];
const PLAYER = 'P00001';

const mk = (id, authorId, text, sec) => ({
  id_str: String(id),
  author: { id: String(authorId), name: String(authorId) },
  contents: { json: [{ children: [{ text }] }] },
  created_time: sec,
});

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const dir = await mkdtemp(join(tmpdir(), 'isnew-'));

// ── 1. 通知 或 呼喊（OR）───────────────────────────────────
console.log('\n== 1. 通知 ∪ 呼喊（OR）==');
{
  const flat = [
    { c: mk('C1', PLAYER, '这关怎么过', 1000), parentId: null }, // 有通知
    { c: mk('C2', PLAYER, '小鲸鱼救命', 1001), parentId: null }, // 有呼喊
    { c: mk('C3', PLAYER, '小鲸鱼在吗，两个条件都占', 1002), parentId: null }, // 通知+呼喊
    { c: mk('C4', PLAYER, '普通闲聊一句', 1003), parentId: null }, // 都没有 → 不是新的
  ];
  const v = judgeNewComments({
    comments: flat,
    config,
    teamIds,
    notifiedCommentIds: ['C1', 'C3'],
    ourLastSpokeAt: 500,
    now: 999999,
  });
  const byId = new Map(v.isNew.map((x) => [x.commentId, x.why]));
  t('★ 只有通知也算新的', byId.get('C1') === 'notify', JSON.stringify(byId.get('C1')));
  t('★ 只有呼喊也算新的', byId.get('C2') === 'summon', JSON.stringify(byId.get('C2')));
  t('★ 通知+呼喊 → 标 notify+summon', byId.get('C3') === 'notify+summon', JSON.stringify(byId.get('C3')));
  t('两者都没有 → 不是新的', !byId.has('C4'), JSON.stringify([...byId.keys()]));
  t('不是新的原因写明', v.notNew.find((x) => x.commentId === 'C4')?.why === 'no_notify_no_summon');
}

// ── 2. 🔴 先过「识别自己」（自刷第一道闸）───────────────────
console.log('\n== 2. 先识别自己（避免自刷）==');
{
  const flat = [
    { c: mk('S1', 'ME0001', '随便说一句', 2000), parentId: null }, // 作者 id = 我
    { c: mk('S2', 'TM0002', '队友说一句', 2001), parentId: null }, // 队友 id
    { c: mk('S3', 'STRANGER', '答案正文 「版主助手-小鲸鱼」', 2002), parentId: null }, // 带「」签名
    { c: mk('S4', 'STRANGER2', '这波打得漂亮 「戴夫的大肥鱼」', 2003), parentId: null }, // 队友签名
    { c: mk('S5', PLAYER, '小鲸鱼在吗', 2004), parentId: null }, // 玩家喊我们 → 新的
  ];
  const v = judgeNewComments({
    comments: flat,
    config,
    teamIds,
    notifiedCommentIds: ['S1', 'S2', 'S3', 'S4', 'S5'], // 🔴 全部都有通知，最能暴露自刷
    ourLastSpokeAt: 1000,
    now: 999999,
  });
  const newIds = v.isNew.map((x) => x.commentId);
  t('🔴 自己发的（作者 id）即使有通知也不算新的', !newIds.includes('S1'), JSON.stringify(newIds));
  t('🔴 队友发的（作者 id）也不算新的', !newIds.includes('S2'), JSON.stringify(newIds));
  t('🔴 带「」签名的也不算（严格集合）', !newIds.includes('S3'), JSON.stringify(newIds));
  t('🔴 队友签名同样算自己', !newIds.includes('S4'), JSON.stringify(newIds));
  t('★ 玩家喊我们 → 是新的', newIds.includes('S5'), JSON.stringify(newIds));
  t('自己发的被单独归到 ours', ['S1', 'S2', 'S3', 'S4'].every((x) => v.ours.includes(x)), JSON.stringify(v.ours));

  // 数据库记录（第三道）也能认出自己
  const v2 = judgeNewComments({
    comments: [{ c: mk('S6', 'UNKNOWN', '一句话', 2100), parentId: null }],
    config,
    teamIds,
    notifiedCommentIds: ['S6'],
    ourSentCommentIds: new Set(['S6']),
    ourLastSpokeAt: 2000,
    now: 999999,
  });
  t('🔴 数据库记录认出的自己也不算新的', v2.isNew.length === 0, JSON.stringify(v2.isNew));
}

// ── 3. 时间边界：我们最后发言 / 没发过言则首见 ─────────────
console.log('\n== 3. 时间边界 ==');
{
  const flat = [
    { c: mk('T1', PLAYER, '小鲸鱼在吗', 1000), parentId: null }, // 早于我们发言（1000s < 2000s）
    { c: mk('T2', PLAYER, '小鲸鱼在吗', 3000), parentId: null }, // 晚于我们发言
  ];
  const v = judgeNewComments({
    comments: flat,
    config,
    teamIds,
    notifiedCommentIds: ['T1', 'T2'],
    ourLastSpokeAt: 2000 * 1000, // 毫秒
    now: 999999999,
  });
  t('★ 边界来源 = 我们最后发言', v.boundaryFrom === 'our_last_spoke', v.boundaryFrom);
  t('★ 早于我们发言的 → 不是新的', !v.isNew.some((x) => x.commentId === 'T1'), JSON.stringify(v.isNew.map((x) => x.commentId)));
  t('★ 晚于我们发言的 → 是新的', v.isNew.some((x) => x.commentId === 'T2'));
  t('早于边界的原因写明', v.notNew.find((x) => x.commentId === 'T1')?.why === 'before_boundary');

  // 没发过言 → 用「第一次看到它」
  const v2 = judgeNewComments({
    comments: [{ c: mk('T3', PLAYER, '小鲸鱼在吗', 5000), parentId: null }],
    config,
    teamIds,
    notifiedCommentIds: ['T3'],
    ourLastSpokeAt: 0,
    firstSeenAt: 6000 * 1000,
    now: 999999999,
  });
  t('★ 没发过言 → 边界来源 = 首次见到', v2.boundaryFrom === 'first_seen', v2.boundaryFrom);
  t('★ 早于首次见到的 → 不是新的', v2.isNew.length === 0, JSON.stringify(v2.isNew));
}

// ── 4. 🔴 不再整帖批量标记：逐条判 handled ─────────────────
console.log('\n== 4. 逐条判 handled（不再整帖一刀切）==');
{
  const flat = [
    { c: mk('H1', PLAYER, '很早的历史评论', 1000), parentId: null },
    { c: mk('H2', 'ME0001', '我们自己说过的', 1500), parentId: null },
    { c: mk('H3', PLAYER, '小鲸鱼在吗', 3000), parentId: null }, // 真·新的
  ];
  const v = judgeNewComments({
    comments: flat,
    config,
    teamIds,
    notifiedCommentIds: ['H1', 'H2', 'H3'],
    ourLastSpokeAt: 2000 * 1000,
    now: 999999999,
  });
  const handled = handledIdsFromVerdict(v, flat);
  t('★ 历史评论被标 handled', handled.has('H1'), JSON.stringify([...handled]));
  t('★ 自己发过的被标 handled', handled.has('H2'), JSON.stringify([...handled]));
  t('🔴 真·新的**不**被标 handled（关键：不能整帖刷）', !handled.has('H3'), JSON.stringify([...handled]));
  t('handled 只含已出现过的评论', [...handled].every((x) => ['H1', 'H2'].includes(x)), JSON.stringify([...handled]));
}

// ── 5. 端到端：judge → upsertDelta → pendingComments ────────
console.log('\n== 5. 端到端（落库后 pending 只剩真·新的）==');
{
  const db = openDb(join(dir, 'e2e.sqlite'));
  const flat = [
    { c: mk('E1', PLAYER, '历史评论', 1000), parentId: null },
    { c: mk('E2', 'ME0001', '我们自己的', 1500), parentId: null },
    { c: mk('E3', PLAYER, '小鲸鱼在吗', 3000), parentId: null },
  ];
  const v = judgeNewComments({
    comments: flat,
    config,
    teamIds,
    notifiedCommentIds: ['E1', 'E2', 'E3'],
    ourLastSpokeAt: 2000 * 1000,
    now: 999999999,
  });
  upsertDelta(
    db,
    'POST1',
    flat.map((x) => ({ id: String(x.c.id_str), authorId: String(x.c.author.id), createdAt: Number(x.c.created_time) })),
    { handledIds: handledIdsFromVerdict(v, flat) }
  );
  const pending = (pendingComments(db, 'POST1') || []).map((x) => String(x.id || x.comment_id || x));
  t('★ 待处理里只剩真·新的那一条', pending.length === 1 && pending[0] === 'E3', JSON.stringify(pending));
  db.close();
}

// ── 6. ourLastSpokeAt / ourSentCommentIds 从库里取 ─────────
console.log('\n== 6. 我们最后发言时间（从 post_event 取）==');
{
  const db = openDb(join(dir, 'spoke.sqlite'));
  t('没发过言 → 0', ourLastSpokeAt(db, 'PX') === 0);
  markDoneEvent(db, 'PX', 'interact_reply', { commentId: 'a', sentCommentId: 'OUR1', at: '2026-12-01T00:00:00.000Z' });
  markDoneEvent(db, 'PX', 'praise_reply', { commentId: 'b', sentCommentId: 'OUR2', at: '2026-12-03T00:00:00.000Z' });
  const last = ourLastSpokeAt(db, 'PX');
  t('★ 取到**最后一次**发言时间', last === Date.parse('2026-12-03T00:00:00.000Z'), String(last));
  t('我们发过的评论 id 也取得到（第三道判据）', ourSentCommentIds(db, 'PX').has('OUR2'));
  db.close();
}

// ── 7. 两个集合不混用（宽松集合只用于「喊我们」）───────────
console.log('\n== 7. 严格 / 宽松 不混用 ==');
{
  // ⚠️ 既有口径（2026-12-04 大哥定）：**提到别称就算喊我们**（unsure 档，也要回，只是语气带试探）。
  //   所以「好活跃的大肥鱼」在「喊我们」这一侧 = true；
  //   但在「识别自己」那一侧必须 = false（它不是我们发的）—— 两个集合各管一件事，不混用。
  t('提到别称 → 算喊我们（unsure 档，既有口径）', isCallingUs(mk('K1', PLAYER, '好活跃的大肥鱼', 100), config).summon === true);
  t('★ 同一句在「识别自己」侧必须为 false（严格集合）', (await import('./lib/signature.mjs')).isOurComment(mk('K1', PLAYER, '好活跃的大肥鱼', 100), { config, teamIds }) === false);
  t('玩家说「谢谢小鲸鱼」→ 认得出在喊我们', isCallingUs(mk('K2', PLAYER, '谢谢小鲸鱼', 100), config).summon === true);
  t('玩家说「小鲸鱼在吗」→ 喊我们', isCallingUs(mk('K3', PLAYER, '小鲸鱼在吗', 100), config).summon === true);
  t('玩家普通发言 → 不喊我们', isCallingUs(mk('K4', PLAYER, '这关怎么过', 100), config).summon === false);

  // 没通知 + 没喊 → 不是新的
  const v = judgeNewComments({
    comments: [{ c: mk('K4', PLAYER, '这关怎么过', 5000), parentId: null }],
    config,
    teamIds,
    notifiedCommentIds: [],
    ourLastSpokeAt: 1000,
    now: 999999,
  });
  t('★ 没通知也没喊 → 不算新的', v.isNew.length === 0, JSON.stringify(v.isNew));
}

// ── 8. 静态锁：collect 不再整帖批量标记 ────────────────────
console.log('\n== 8. 静态锁 ==');
{
  const src = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('🔴 不再有 `{ handled: baselineAll }` 整帖刷', !/\{\s*handled:\s*baselineAll\s*\}/.test(src));
  t('★ 改成逐条 handledIds', /handledIds:\s*notNewIds/.test(src));
  t('★ 用了 judgeNewComments', /judgeNewComments\(/.test(src));
  t('★ 用了我们的最后发言时间', /ourLastSpokeAtOf\(/.test(src));
  const mod = readFileSync(new URL('./lib/is-new.mjs', import.meta.url), 'utf8');
  t('识别自己用严格集合（isOurComment）', /isOurComment\(/.test(mod));
  t('识别呼喊用宽松集合（isSummonText）', /isSummonText\(/.test(mod));
}

await rm(dir, { recursive: true, force: true });

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);