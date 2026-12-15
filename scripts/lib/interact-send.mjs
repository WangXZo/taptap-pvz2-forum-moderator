// 发送「互动续聊」回复（用户 2026-11-05）
//
// 与 lib/summon-send.mjs 的关系：底层执行器都是 lib/reply-nested.mjs 的 replyToComment，
// 但**记账键不同**，所以不合并：
//   · summon-send  → summonReplied（喊话通道）
//   · interact-send → interactReplied + interactCounts（互动续聊通道）
// 混在一起会让「喊过」和「续聊过」互相误伤（大哥要求：功能独立、降低耦合）。
//
// 回在哪一层由 lib/interact.mjs 的 replyTargetFor() 决定，这里只负责发 + 记账。

import { replyToComment } from './reply-nested.mjs';
import { liteHash } from './util.mjs';
import { bumpCount } from './interact.mjs';
import { probeSentCommentId } from './sent-id-probe.mjs';

/**
 * @param {object} o
 * @param {object} o.state      状态库（就地更新）
 * @param {string} o.postId
 * @param {string} o.commentId  触发互动的那条评论 ID（记账用）
 * @param {string} o.parentId   楼中楼挂在哪条评论下（replyTargetFor 给的）
 * @param {string} o.text       单行文案（含表情标记）
 * @param {string} o.url        帖子链接
 * @param {string} o.playerKey  计数键（作者 id / 昵称）
 * @param {object} o.runner     opencli runner
 * @param {string} [o.via]      'auto'（CLI→接口→浏览器，默认）| 'api' | 'ui'
 * @param {Function} [o.log]
 * @param {object} [o.cli]      TapTap CLI 实例（2026-11-27：CLI 优先通道）
 */
export async function sendInteractReply({
  state,
  postId,
  commentId,
  parentId,
  text,
  url,
  playerKey = '',
  runner,
  via = 'auto',
  log = () => {},
  /** T29：[{id,name}] —— 官方 mention 节点（真 @，会触发对方通知） */
  mentions = [],
  /**
   * ★ 2026-12-15：被回复的那条评论 ID（"回复 @某人"靠它表达）。
   *   同层楼中楼必传 —— 不传时平台 `reply_to` 为 null，对方收不到通知。
   */
  replyToId = '',
  /**
   * ★★ 2026-12-09：本次回复**覆盖了几条评论**（合并组大小，默认 1）。
   *   用于 `interactCounts` 累加 —— 合并组要按 N 计，不能只 +1。
   */
  countAs = 1,
  /** ★ 2026-11-27：CLI 优先通道的实例（不传就退回 接口 → 浏览器） */
  cli = null,
  /** ★ 2026-12-08（N-1 兜底）：配置 —— 只用来在没拿到新发 id 时回查接口 */
  config = {},
}) {
  if (!parentId) return { ok: false, stage: 'no_parent_id' };

  const r = await replyToComment({
    runner,
    url,
    commentId: String(parentId),
    text,
    dryRun: false,
    via,
    log,
    mentions,
    replyToId,
    cli,
  });

  if (!r.ok) return { ok: false, stage: r.stage, detail: r.detail };

  const p = state.posts[postId];
  if (p) {
    // 这条评论已经回应过 → 不再重复
    p.interactReplied = [...new Set([...(p.interactReplied || []), String(commentId)])];
    p.interactAt = new Date().toISOString();
    // 同帖 × 同玩家累计次数（用来降概率）
    // ★ 2026-12-09：`countAs` = 本次回复覆盖了几条评论（合并组大小）——
    //   玩家连发 3 条我们回 1 条，也该算「跟他说了 3 次」，否则连发能绕过降概率闸。
    if (playerKey) p.interactCounts = bumpCount(p.interactCounts || {}, playerKey, undefined, countAs);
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
    `    [OK] 已接话（表情 ${r.detail?.emoji || '-'}）` +
      (r.detail?.verified ? '（页面已核验到）' : '（浏览器已提交，页面未展开核验到）')
  );

  // ★ S1（2026-12-07 · P0-7）：**把「我们新发的那条评论 id」透传出去**。
  //   原来这里只回 `{ok, verified, emoji}` → send-layer 的 bookkeep 取
  //   `result?.detail?.commentId` 永远是 undefined → `post_event.detail.sentCommentId`
  //   从没被写过 → `ourSentCommentIds()` 恒空 → **A2 第二道去环完全空转**。
  //   ⚠️ 只认 `newCommentId`（我们发的那条），**不能**用 `parentCommentId`（玩家那条）。
  let newCommentId = String(r.detail?.newCommentId || '');
  // ★ N-1（2026-12-08 大哥定）：浏览器层拿不到 id → **发完去接口回查一次**。
  //   只在没拿到时查；查不到留空，绝不当失败、绝不重发（见 lib/sent-id-probe.mjs）。
  if (!newCommentId) {
    newCommentId = await probeSentCommentId({ postId, text: r.detail?.body || text, config, log });
  }
  return {
    ok: true,
    verified: r.detail?.verified,
    emoji: r.detail?.emoji,
    newCommentId,
    // detail 也要带：线程池模式下 worker 把 `send()` 的 detail 回传父进程统一记账
    detail: {
      newCommentId,
      parentCommentId: String(parentId),
      verified: r.detail?.verified,
      emoji: r.detail?.emoji,
    },
  };
}
