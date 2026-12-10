// 发送一条「喊话互动」楼中楼回复
//
// 与 lib/praise-send.mjs 的关系：低层执行器都是 lib/reply-nested.mjs 的 replyToComment，
// 这里只多做两件事 —— ① 记「这条评论已经回应过」（防重复）② 记进 recentReplies（防重样）。
// 不和 praise-send 合并：两者的去重键不同（praisedComments / summonReplied），
// 混在一起会让「夸过」和「回应过」互相误伤。

import { replyToComment } from './reply-nested.mjs';
import { liteHash } from './util.mjs';
import { probeSentCommentId } from './sent-id-probe.mjs';

/**
 * @param {object} o
 * @param {object} o.state       状态库（会被就地更新）
 * @param {string} o.postId
 * @param {string} o.commentId   被回应的那条评论 ID
 * @param {string} o.url         帖子链接
 * @param {string} o.text        单行文案（含表情标记）
 * @param {object} o.runner      opencli runner
 * @param {Function} [o.log]
 * @returns {Promise<{ok:boolean, stage?:string, verified?:boolean, emoji?:string, detail?:any}>}
 */
export async function sendSummonReply({
  state,
  postId,
  commentId,
  url,
  text,
  runner,
  via = 'auto',
  log = () => {},
  /** ★ 2026-11-27：CLI 优先通道的实例（不传就退回 接口 → 浏览器） */
  cli = null,
  /** ★ 2026-12-08（N-1 兜底）：配置 —— 只用来在没拿到新发 id 时回查接口 */
  config = {},
}) {
  const r = await replyToComment({
    runner,
    url,
    commentId: String(commentId),
    text,
    dryRun: false,
    // ★ 2026-11-27：auto = CLI → 接口 → 浏览器（大哥定的通道优先级）
    via,
    log,
    cli,
  });

  if (!r.ok) return { ok: false, stage: r.stage, detail: r.detail };

  const p = state.posts[postId];
  if (p) {
    p.summonReplied = [...new Set([...(p.summonReplied || []), String(commentId)])];
    p.summonAt = new Date().toISOString();
    p.summonPending = false;
  }

  const h = liteHash(text);
  state.recentReplies = state.recentReplies || {};
  state.recentReplies[h] = {
    text,
    at: new Date().toISOString(),
    count: (state.recentReplies[h]?.count || 0) + 1,
    postId,
  };

  log(
    `    [OK] 已回应（表情 ${r.detail?.emoji || '-'}）` +
      (r.detail?.verified ? '（页面已核验到）' : '（浏览器已提交，页面未展开核验到）')
  );

  // ★ S1（2026-12-07 · P0-7）：透传「我们新发的那条 id」（理由见 interact-send.mjs 同处注释）
  let newCommentId = String(r.detail?.newCommentId || '');
  // ★ N-1（2026-12-08 大哥定）：浏览器层拿不到 id → 发完去接口回查一次（查不到留空）
  if (!newCommentId) {
    newCommentId = await probeSentCommentId({ postId, text: r.detail?.body || text, config, log });
  }
  return {
    ok: true,
    verified: r.detail?.verified,
    emoji: r.detail?.emoji,
    newCommentId,
    detail: {
      newCommentId,
      parentCommentId: String(commentId),
      verified: r.detail?.verified,
      emoji: r.detail?.emoji,
    },
  };
}
