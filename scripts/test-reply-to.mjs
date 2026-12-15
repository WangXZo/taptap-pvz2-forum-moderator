// 2026-12-15：@ 互动对象改走平台原生 `reply_to`
//
// ## 为什么要这套测试
//
// 大哥报「回复时脚本不会 @ 对应互动回复的人」。
// 根因不是文案，是**接口字段**：平台把「在回谁」记在 `reply_to_id`
// （CLI 叫 `reply_to_reply_id`）里，我们一直传空串。
//
// 现场证据（帖 881881558045165473 的子回复列表）：
//   408324045 夏日梦汽 → reply_to = 枫之谷_XZo   ← 玩家点的「回复」，有归属
//   408323848 枫之谷_XZo → reply_to = null       ← 我们发的，没有归属
//
// 另一条已死的旧路：mention 节点。提示词禁止正文写 `@`、正文又过
// `stripLeadingMention`，而 buildContentsWithMentions* 只在正文里**找到
// `@名字`**时才生成节点 ⇒ 永远 0 个节点。那套传参已从互动链路移除。

import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replyTargetFor } from './lib/interact.mjs';
import { createTapCli } from './lib/taptap-cli.mjs';
import { replyToComment } from './lib/reply-nested.mjs';
import { createSendLayer } from './lib/send-layer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const src = (rel) => readFileSync(join(HERE, rel), 'utf8');

let fail = 0;
const t = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`);
  else {
    fail++;
    console.log(`  FAIL ${name}${extra ? `  ${extra}` : ''}`);
  }
};

console.log('\n== replyTargetFor：谁需要被 @ ==');
{
  const l1 = replyTargetFor({ level: 1, commentId: 'c9', author: 'A', authorId: '111' });
  t('一级回复的楼中楼：不指人（挂在对方那条下，天然有通知）', l1.replyToId === '');
  t('一级回复：mention 也空', l1.mention === '' && l1.mentionId === '');

  const l2 = replyTargetFor({ level: 2, commentId: 'c1-1', parentId: 'c1', author: '夏日梦汽', authorId: '21885856' });
  t('★ 同层楼中楼：replyToId = 被回的那条评论 id', l2.replyToId === 'c1-1', JSON.stringify(l2));
  t('★ 同层楼中楼：挂载点仍是父级一级回复', l2.parentId === 'c1');
  t('同层楼中楼：mention 名字照旧保留', l2.mention === '夏日梦汽' && l2.mentionId === '21885856');
}

console.log('\n== CLI：payload 里带 reply_to_reply_id ==');
let tmpRoot = '';
{
  tmpRoot = mkdtempSync(join(tmpdir(), 'replyto-'));
  const captured = [];
  // 注入 spawnSync：不真调 CLI，只把写进 --data 的 JSON 截下来
  const spawn = (file, args) => {
    const i = args.indexOf('--data');
    const rel = String(args[i + 1] || '').replace(/^@/, '');
    captured.push(JSON.parse(readFileSync(join(tmpRoot, rel), 'utf8')));
    return { status: 0, stdout: JSON.stringify({ ok: true, data: { result: { comment_id: 'NEW1' } } }), stderr: '' };
  };
  const cli = createTapCli({ binary: 'taptap-cli', root: tmpRoot, spawn, resolveEntry: () => null });

  cli.createChildReply({
    appId: '54031',
    momentId: 'M1',
    parentReplyId: 'C1',
    contents: '[]',
    replyToReplyId: 'C1-1',
  });
  const p = captured.at(-1) || {};
  t('★ reply_to_reply_id 出现在 --data 里', p.reply_to_reply_id === 'C1-1', JSON.stringify(p));
  t('parent_reply_id 仍是一级回复', p.parent_reply_id === 'C1');
  t('moment_id 正常', p.moment_id === 'M1');

  cli.createChildReply({ appId: '54031', momentId: 'M1', parentReplyId: 'C1', contents: '[]' });
  const q = captured.at(-1) || {};
  t('★ 不传就不带该键（CLI：不传=不指定）', !('reply_to_reply_id' in q), JSON.stringify(q));
}

console.log('\n== replyToComment：CLI 档把 id 透传下去 ==');
{
  const seen = [];
  const cli = {
    createChildReply: (o) => {
      seen.push(o);
      return { ok: true, result: { comment_id: 'NEW9' } };
    },
  };
  const cfg = { appId: '54031', reply: { signature: '「版主助手-小鲸鱼」' } };
  const url = 'https://www.taptap.cn/moment/881881558045165473';

  const r1 = await replyToComment({
    runner: null,
    url,
    commentId: 'C1',
    text: '好看是真的好看',
    via: 'cli',
    config: cfg,
    cli,
    replyToId: 'C1-1',
  });
  t('发送成功', r1.ok === true, JSON.stringify(r1.stage));
  t('★ CLI 收到 replyToReplyId', seen.at(-1)?.replyToReplyId === 'C1-1', JSON.stringify(seen.at(-1)));
  t('★ 返回 detail 也带 replyToId（便于记账/排查）', r1.detail?.replyToId === 'C1-1');
  t('新发 id 与被回复 id 仍分键', r1.detail?.newCommentId === 'NEW9' && r1.detail?.parentCommentId === 'C1');

  const r2 = await replyToComment({
    runner: null,
    url,
    commentId: 'C1',
    text: '好看是真的好看',
    via: 'cli',
    config: cfg,
    cli,
  });
  t('不传 replyToId 时 CLI 收到空串', seen.at(-1)?.replyToReplyId === '' && r2.ok === true);
}

console.log('\n== 接口档：reply_to_id 不再恒空 ==');
{
  const api = src('lib/taptap-api.mjs');
  t('★ childComment 接收 replyToId', /childComment\(\{[^}]*replyToId/.test(api));
  t('★ 请求体里 reply_to_id 用 replyTo 变量', /reply_to_id:\s*replyTo\b/.test(api));
  t('★ 被拒时退回「不指定人」再发（不至于发不出去）', /replyToDropped/.test(api));
  t('纯文本兜底那次也带 reply_to_id', /reply_to_id:\s*replyTo,[\s\S]{0,120}buildContents\(stripEmojiMarks/.test(api));

  const nested = src('lib/reply-nested.mjs');
  t('replyToComment 有 replyToId 参数', /replyToId = ''/.test(nested));
  t('CLI 档调用 createChildReply 时带 replyToReplyId', /replyToReplyId:\s*replyToId/.test(nested));
  t('接口档调用 childComment 时带 replyToId', /replyToId,\s*\n\s*\}\);/.test(nested));
  t('dry-run 也回传 replyToId（便于单测）', /stage:\s*'dry_run'[\s\S]{0,200}replyToId/.test(nested));
}

console.log('\n== 发送层：plan.replyToId 一路传到执行器 ==');
{
  const seen = [];
  const layer = createSendLayer({
    sendInteractReply: (o) => {
      seen.push(o);
      return { ok: true, stage: 'stub', detail: { newCommentId: 'NEW' } };
    },
  });
  await layer.send(
    {
      kind: 'interact',
      postId: 'P1',
      url: 'https://www.taptap.cn/moment/1',
      text: '接一句',
      commentId: 'C1-1',
      parentId: 'C1',
      replyToId: 'C1-1',
    },
    { config: {}, state: { posts: {} }, log: () => {}, persist: false, runner: null },
  );
  t('★ send-layer 把 plan.replyToId 传进 sendInteractReply', seen.at(-1)?.replyToId === 'C1-1', JSON.stringify(seen.at(-1)));

  const sl = src('lib/send-layer.mjs');
  t('send-layer 源码有透传', /replyToId:\s*plan\.replyToId/.test(sl));
  const is = src('lib/interact-send.mjs');
  t('interact-send 透传给 replyToComment', /replyToId,\s*\n\s*cli,/.test(is));

  const plug = src('plugins/interact.mjs');
  t('★ 插件 plan 里带 replyToId', /replyToId,/.test(plug));
  t('★ 插件不再传死参数 mentions', !/^\s+mentions,$/m.test(plug));
  const core = src('collect.mjs');
  t('★ 内核旧块也改成 replyToId', /replyToId:\s*String\(c\.target\?\.replyToId \|\| ''\)/.test(core));
}

if (tmpRoot) {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 临时目录清不掉无所谓 */
  }
}

console.log(fail ? `\n✗ ${fail} 项失败` : '\n全部通过');
process.exit(fail ? 1 : 0);
