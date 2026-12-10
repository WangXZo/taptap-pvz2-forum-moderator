// 发送一条楼中楼夸奖（collect 与 post-admin recheck 共用）
//
// 为什么要抽出来：
//   常规流程在 collect.mjs 的 3b 阶段发；
//   但**旧帖子的错判**（规则改了、帖子已滑出扫描窗口）需要事后单独处理，
//   那条路径在 post-admin.mjs 的 recheck 子命令里 —— 两条路径共用一份实现，避免行为漂移。

import { replyToComment } from './reply-nested.mjs';
import { liteHash } from './util.mjs';
import { savePraise } from './praise-store.mjs';
import { probeSentCommentId } from './sent-id-probe.mjs';

/**
 * @param {object} o
 * @param {object} o.config
 * @param {object} o.state         状态库（会被就地更新）
 * @param {string} o.postId
 * @param {string} o.commentId     被夸的那条评论 ID
 * @param {string} o.url           帖子链接
 * @param {string} o.text          夸奖文案（含表情标记）
 * @param {object} o.runner        opencli runner
 * @param {Function} o.log
 * @returns {Promise<{ok:boolean, stage?:string, emoji?:string, verified?:boolean, detail?:any}>}
 */
export async function sendPraise({
  config,
  state,
  postId,
  commentId,
  url,
  text,
  commentText = '',
  point = '',
  runner,
  praiseDb = null,
  log = () => {},
  /** ★ 2026-11-27：CLI 优先通道的实例（不传就退回 接口 → 浏览器） */
  cli = null,
}) {
  const r = await replyToComment({
    runner,
    url,
    commentId: String(commentId),
    text,
    dryRun: false,
    // ★ 2026-11-27：默认走 auto（CLI → 接口 → 浏览器），不是 'ui'
    via: config?.reply?.nestedVia || 'auto',
    log,
    cli,
  });

  if (!r.ok) {
    return { ok: false, stage: r.stage, detail: r.detail };
  }

  // 记账：这一帖夸过、这一条评论夸过
  if (state.posts[postId]) {
    state.posts[postId].praised = true;
    state.posts[postId].praisedAt = new Date().toISOString();
    state.posts[postId].praisedComments = [
      ...new Set([...(state.posts[postId].praisedComments || []), String(commentId)]),
    ];
  }

  // 记进「已发文本」，避免对不同玩家发一模一样的句子
  const h = liteHash(text);
  state.recentReplies = state.recentReplies || {};
  state.recentReplies[h] = {
    text,
    at: new Date().toISOString(),
    count: (state.recentReplies[h]?.count || 0) + 1,
    postId,
  };

  // 🧠 向量沉淀（用户 2026-11-02）：把「被夸的回答 ↔ 我们夸的话」成对存进库里，
  //    以后夸之前先查历史，避免跨天、跨帖反复用同一句。
  if (praiseDb) {
    try {
      savePraise(praiseDb, {
        postId,
        commentId,
        author: state?.posts?.[postId]?.praisedAuthor || '',
        commentText,
        praiseText: text,
        point,
      });
    } catch (e) {
      log(`    [沉淀] 夸奖记录入库失败：${e.message}`);
    }
  }

  log(
    `    [OK] 已夸奖（表情 ${r.detail?.emoji || '-'}）` +
      (r.detail?.verified ? '（页面已核验到）' : '（浏览器已提交，页面未展开核验到）')
  );

  // ★ N-1（2026-12-08）：接口回查「我们新发的那条 id」—— **只在没拿到 id 时查**。
  //   原来这里是内联实现（`listComments` + 前缀匹配）；现在抽成 `lib/sent-id-probe.mjs`，
  //   三条 send 共用一份，避免三份实现漂移。
  //   ⚠️ 接口的 child_posts **不返回被折叠的楼中楼回复** → 查不到 ≠ 没发出去，绝不当失败。
  let probedId = '';
  if (!String(r.detail?.newCommentId || '')) {
    probedId = await probeSentCommentId({ postId, text: r.detail?.body || text, config, log });
  }

  // ★ S1（2026-12-07 · P0-7）：透传「我们新发的那条 id」（理由见 interact-send.mjs 同处注释）
  const newCommentId = String(r.detail?.newCommentId || probedId || '');
  return {
    ok: true,
    emoji: r.detail?.emoji,
    verified: r.detail?.verified,
    newCommentId,
    detail: {
      newCommentId,
      parentCommentId: String(commentId),
      verified: r.detail?.verified,
      emoji: r.detail?.emoji,
    },
  };
}
