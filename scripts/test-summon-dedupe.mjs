#!/usr/bin/env node
// 喊话通道去重：统一三道判据（或关系）回归测试 —— 2026-12-18
//
// 事故：帖 <帖子id>，某玩家的一条评论喊了「大肥鱼」。
//   我们手动回了「带签名 「版主助手-小鲸鱼」+ 写入 interact_reply.sentCommentId」，
//   但喊话通道的去重只看 `summon_reply` 事件 → 没认出已经回过 → 又回了一条。
//
// 统一口径（同 isOurComment / 互动通道）：
//   ① 签名（含队友签名 reply.teamSignatures）
//   ② 作者 id（myUserId + teamUserIds）
//   ③ 数据库记录（sentCommentId）
//   任一命中 → 该评论下已经有我们这边的回复 → 不该再回。
//
// 全部使用虚构 id / 昵称（发布产物会检查"不能含本机真实 id"）。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { hasOurReplyUnder } from './lib/interact.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0;
const fails = [];
function t(name, cond, extra = '') {
  if (cond) pass++;
  else fails.push(`${name}${extra ? '  → ' + extra : ''}`);
}

const SIG = '「版主助手-小鲸鱼」';
const TEAM_SIG = '「版主助手-阿鲸」';
const MY_ID = '10001';
const TEAM_ID = '20002';
const CONFIG = {
  myUserId: MY_ID,
  teamUserIds: [TEAM_ID],
  reply: { signature: SIG, teamSignatures: [TEAM_SIG] },
  summon: { aliases: ['大肥鱼'] },
};

/** 造一条评论（内部结构：{ id_str, author:{id,name}, contents:{json:[...]} }） */
function cm(id, name, uid, text) {
  return {
    id_str: String(id),
    author: { id: String(uid), name },
    created_time: 1700000000,
    contents: { json: [{ text }] },
  };
}

const ASK_ID = 'C-ASK';
const ASK = { c: cm(ASK_ID, '玩家甲', '90001', '大肥鱼是怎么做到自动接管的呢'), parentId: null };
const withReply = (reply) => [ASK, { c: reply, parentId: ASK_ID }];

console.log('\n== ① 签名判据 ==');
t('我方带「」签名 → 已回过', hasOurReplyUnder(withReply(cm('R1', '版主号', '90002', '不是接管啦 ' + SIG)), ASK_ID, { config: CONFIG }));
t('签名在句中（不带结尾）也认', hasOurReplyUnder(withReply(cm('R1b', 'Anonymous', '88888', '说明 ' + SIG + ' 后面还有字')), ASK_ID, { config: CONFIG }));
t('签名后跟表情 → 仍认', hasOurReplyUnder(withReply(cm('R1c', 'Anonymous', '88888', '回你一句 ' + SIG + '[表情_微笑]')), ASK_ID, { config: CONFIG }));

console.log('\n== ② 队友签名判据 ==');
t('队友签名 → 已回过', hasOurReplyUnder(withReply(cm('R2', '队友号', TEAM_ID, '队友来一句 ' + TEAM_SIG)), ASK_ID, { config: CONFIG }));

console.log('\n== ③ 作者 id 判据（我 / 队友） ==');
t('myUserId 发的（无签名）→ 已回过', hasOurReplyUnder(withReply(cm('R3', '版主号', MY_ID, '一句没有签名的话')), ASK_ID, { config: CONFIG }));
t('teamUserIds 队友发的（无签名）→ 已回过', hasOurReplyUnder(withReply(cm('R4', '队友甲', TEAM_ID, '队友没带签名')), ASK_ID, { config: CONFIG }));
t('额外传入的 teamIds 也认', hasOurReplyUnder(withReply(cm('R4b', '外援', '30003', '也没签名')), ASK_ID, { config: { reply: CONFIG.reply }, teamIds: ['30003'] }));

console.log('\n== ④ 数据库记录判据（sentCommentId） ==');
{
  const flat = withReply(cm('R5', '谁都不是', '99999', '这条既没签名也不在名单里'));
  t('无签名/名单外：正常情况下不认', hasOurReplyUnder(flat, ASK_ID, { config: CONFIG }) === false);
  t('ourCommentIds(Set) 命中 → 认（第三判据）', hasOurReplyUnder(flat, ASK_ID, { config: CONFIG, ourCommentIds: new Set(['R5']) }) === true);
  t('ourCommentIds(数组) 命中 → 也认', hasOurReplyUnder(flat, ASK_ID, { config: CONFIG, ourCommentIds: ['R5'] }) === true);
  t('ourCommentIds 里没有 → 不认', hasOurReplyUnder(flat, ASK_ID, { config: CONFIG, ourCommentIds: new Set(['OTHER']) }) === false);
}

console.log('\n== ⑤ 或关系：任一命中即算 ==');
t('签名命中 + 其余不命中 → true', hasOurReplyUnder(withReply(cm('R6', 'X', '99999', '文字 ' + SIG)), ASK_ID, { config: CONFIG }) === true);
t('只有作者 id 命中 → true', hasOurReplyUnder(withReply(cm('R7', 'X', TEAM_ID, '无签名')), ASK_ID, { config: CONFIG }) === true);
t('只有数据库记录命中 → true', hasOurReplyUnder(withReply(cm('R8', 'X', '99999', '无签名')), ASK_ID, { config: CONFIG, ourCommentIds: new Set(['R8']) }) === true);

console.log('\n== ⑥ 不该误判的情形 ==');
{
  const playerReply = withReply(cm('R9', '路人', '99999', '谢谢大肥鱼解答'));
  t('普通玩家回复（无签名、名单外、无记录）→ false', hasOurReplyUnder(playerReply, ASK_ID, { config: CONFIG }) === false);
  t('该评论没有任何子回复 → false', hasOurReplyUnder([ASK], ASK_ID, { config: CONFIG }) === false);
  t('我方回复在别的评论下，不算这条的 → false', hasOurReplyUnder([ASK, { c: cm('R10', '版主号', MY_ID, '回别的楼 ' + SIG), parentId: 'other-parent' }], ASK_ID, { config: CONFIG }) === false);
  t('空 flat → false', hasOurReplyUnder([], ASK_ID, { config: CONFIG }) === false);
  t('空评论 id → false', hasOurReplyUnder(playerReply, '', { config: CONFIG }) === false);
  t('玩家自己复述签名但没带「」→ 不算（@我们的写法）', hasOurReplyUnder(withReply(cm('R11', '路人', '99999', '@版主助手-小鲸鱼 求助')), ASK_ID, { config: CONFIG }) === false);
}

console.log('\n== ⑦ 现场复现（类型化：手动回复带签名） ==');
{
  // 10:16 手动回复带签名 → 之后的喊话候选应当被拦下
  const manual = cm('R-MANUAL', '版主号', MY_ID, '不是「接管」啦～账号一直是大哥的，我只是借他的版主号跑的一个开源小助手😳 ' + SIG);
  const flat = [
    ASK,
    { c: manual, parentId: ASK_ID },
  ];
  t('现场：手动回复（签名 + sentCommentId）→ 已回过', hasOurReplyUnder(flat, ASK_ID, { config: { ...CONFIG, myUserId: '' }, ourCommentIds: new Set(['R-MANUAL']) }) === true);
  t('现场：只靠签名（myUserId 已清空、也无 db 记录）仍认得出', hasOurReplyUnder(flat, ASK_ID, { config: { ...CONFIG, myUserId: '' } }) === true);
}

console.log('\n== ⑧ 接线静态锁（collect.mjs） ==');
{
  const collectSrc = readFileSync(join(HERE, 'collect.mjs'), 'utf8');
  t('collect 引入 hasOurReplyUnder', /import\s*\{[^}]*hasOurReplyUnder[^}]*\}\s*from\s*'\.\/lib\/interact\.mjs'/.test(collectSrc));
  t('summon 候选过滤调用了 hasOurReplyUnder', /!hasOurReplyUnder\(flat,\s*x\.commentId/.test(collectSrc));
  t('仍保留 summon_reply 事件判据', /repliedByEvent\('summon_reply',\s*x\.commentId\)/.test(collectSrc));
  t('交互 interact_reply 事件也算回过', /repliedByEvent\('interact_reply',\s*x\.commentId\)/.test(collectSrc));
  t('ourSideReplyIds 含数据库 sentCommentIds', /ourSentCommentIds\(postDb,\s*id\)/.test(collectSrc) && /const ourSideReplyIds = new Set\(\[/.test(collectSrc));
  t('ourSideReplyIds 也收进 isOurComment（签名/作者 id）', /isOurComment\(x\.c,\s*\{\s*config,\s*teamIds:\s*TEAM_IDS\s*\}\)/.test(collectSrc));
}

console.log(`\n${fails.length ? '✗ ' + fails.length + ' 项失败' : '全部通过'}`);
for (const f of fails) console.log('  ✗ ' + f);
console.log(`共 ${pass} 项通过`);
process.exit(fails.length ? 1 : 0);
