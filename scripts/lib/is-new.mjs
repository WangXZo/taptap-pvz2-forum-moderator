// 「新的」怎么判（v8 K3 / V8-3，2026-12-08）
//
// ## 大哥口径（逐条落实现）
//
//   「『新的』= 收到通知 **或** 收到呼喊/呼喊（**OR**，任一命中即『新的』）；
//     时间边界 = 我们在这帖**最后一次发言**（没发过言则**第一次看到它**）；
//     **不再整帖批量标记**；
//     🔴 **两个入口都必须先过『识别自己』，避免自刷**。」
//
// ## 为什么要有这个模块
//
// 原来「新的」只有一个判据：`post_delta.handled = 0`（见过但没处理）。
// 而 `handled` 的写入是**整帖批量**的（`{handled: baselineAll}`）——
// 「首日基线」和「存量帖」都靠把**整整一帖**的评论一次标成 handled=1 来挡，
// 于是：① 那批评论永远失去「新的」资格；② 判据是**帖级开关**，不是**评论级事实**。
//
// 现在改成**逐条按事实判**：
//   ① 🔴 先过「识别自己」—— 我们自己/队友发的，一律不是「新的」（自刷第一道闸）
//   ② 时间边界 —— 早于「我们最后一次发言」（没发过言则早于「第一次看到这帖」）的是历史，不是新的
//   ③ 边界之内，**通知 或 呼喊** 任一命中 → 是「新的」
//
// ## 两个集合绝不混用（v7 §三之二）
//
//   · 「识别自己」用**严格集合**（`isOurComment`：带「」的签名 ∪ 作者 id）
//   · 「识别呼喊」用**宽松集合**（`isSummonText`：称呼兜底 + 别名 + 泛称+呼叫语气）
//   混用会把「玩家在喊我们」判成「我们自己发的」，或反过来。

import { isOurComment, isSummonText, commentText } from './signature.mjs';

/**
 * 判一条评论是不是「回我们」的呼喊（宽松集合）
 * @returns {{summon:boolean, why:string}}
 */
export function isCallingUs(comment, config) {
  const text = commentText(comment);
  if (!text) return { summon: false, why: 'no_text' };
  const hit = isSummonText(text, config);
  return { summon: Boolean(hit.summon), why: hit.why || (hit.summon ? 'summon' : 'not_summon') };
}

/**
 * 判「哪些评论是新的」
 *
 * @param {object} o
 * @param {Array}  o.comments      摊平后的评论 [{c, parentId}]（collect 的 flat）
 * @param {object} o.config
 * @param {Array}  [o.teamIds]     我们/队友的 user id
 * @param {Set|Array} [o.notifiedCommentIds] 本轮通知里出现过的 commentId
 * @param {Set|Array} [o.ourSentCommentIds]  我们自己发过的 commentId（数据库记录，第三道判据）
 * @param {number} [o.ourLastSpokeAt] 我们在这帖最后一次发言时间（毫秒）；0 = 没发过言
 * @param {number} [o.firstSeenAt]    第一次看到这帖的时间（毫秒）
 * @param {number} [o.now]
 * @returns {{
 *   boundaryAt: number, boundaryFrom: 'our_last_spoke'|'first_seen',
 *   isNew: Array<{commentId, why:'notify'|'summon'|'notify+summon', text, author, at}>,
 *   notNew: Array<{commentId, why:string}>,
 *   ours: string[],
 * }}
 */
export function judgeNewComments({
  comments = [],
  config = {},
  teamIds = [],
  notifiedCommentIds = [],
  ourSentCommentIds = [],
  ourLastSpokeAt = 0,
  firstSeenAt = 0,
  now = Date.now(),
} = {}) {
  const notified = notifiedCommentIds instanceof Set ? notifiedCommentIds : new Set((notifiedCommentIds || []).map(String));
  const ourIds = ourSentCommentIds instanceof Set ? ourSentCommentIds : new Set((ourSentCommentIds || []).map(String));

  // ② 时间边界：我们最后发言 → 没发过言则第一次看到它 → 再没有就 now
  const spoke = Number(ourLastSpokeAt || 0);
  const boundaryAt = spoke > 0 ? spoke : Number(firstSeenAt || 0) || now;
  const boundaryFrom = spoke > 0 ? 'our_last_spoke' : 'first_seen';

  const isNew = [];
  const notNew = [];
  const ours = [];

  for (const { c } of comments || []) {
    const commentId = String(c?.id_str || c?.id || '');
    if (!commentId) continue;

    // ① 🔴 识别自己（严格集合 + 数据库记录）—— 自刷第一道闸
    if (ourIds.has(commentId) || isOurComment(c, { config, teamIds })) {
      ours.push(commentId);
      notNew.push({ commentId, why: 'ours' });
      continue;
    }

    // 时间边界：早于/等于边界的是历史
    const at = Number(c?.created_time || 0) * (String(c?.created_time || '').length > 10 ? 1 : 1000);
    const atMs = at > 0 ? at : 0;
    if (atMs && atMs <= boundaryAt) {
      notNew.push({ commentId, why: 'before_boundary' });
      continue;
    }

    // ③ 通知 或 呼喊（OR）
    const byNotify = notified.has(commentId);
    const call = isCallingUs(c, config);
    if (byNotify || call.summon) {
      isNew.push({
        commentId,
        why: byNotify && call.summon ? 'notify+summon' : byNotify ? 'notify' : 'summon',
        text: String(commentText(c) || '').slice(0, 60),
        author: String(c?.author?.name || ''),
        at: atMs,
      });
    } else {
      notNew.push({ commentId, why: 'no_notify_no_summon' });
    }
  }

  return { boundaryAt, boundaryFrom, isNew, notNew, ours };
}

/**
 * 按「新的」判定结果算出**该标 handled=1 的评论 id**
 *
 * 这就是「不再整帖批量标记」的落地：
 *   · 以前：`baselineOnly` / `isStockPost` → **整帖** handled=1
 *   · 现在：**逐条**按事实判 —— 只有「不是新的」（自己发的 / 早于边界 / 既没通知也没呼喊）
 *           才标 handled=1；是新的就保持 0，等正常流程或巡检去处理。
 *
 * @param {object} verdict judgeNewComments 的返回
 * @param {Array}  comments 摊平后的评论
 * @returns {Set<string>}
 */
export function handledIdsFromVerdict(verdict, comments = []) {
  const out = new Set();
  const all = new Set((comments || []).map((x) => String(x?.c?.id_str || x?.c?.id || '')).filter(Boolean));
  for (const x of verdict?.notNew || []) if (all.has(x.commentId)) out.add(x.commentId);
  return out;
}