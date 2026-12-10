// 发送后回查「我们新发的那条评论 id」（2026-12-08 · N-1 兜底）
//
// ## 为什么需要
//
// A2 去环判据靠 `post_event.detail.sentCommentId`（**我们新发的那条** id）。
// 三条发送通道里：
//   ① CLI   → 从响应里直接拿到
//   ② 接口  → 从响应里直接拿到
//   ③ 浏览器 → 点完按钮后**拿不到**（页面上不去取）
// 拿不到 → 那条不落 `sentCommentId` → 以后回看这帖可能认不出是自己发的
// → 极端情况下会把自己发的话当玩家的话去接（2026-11-27 一帖 32 条的根子）。
//
// ## 做法
//
// 发完去接口查一次「**我们自己发的**、且正文前缀对得上」的评论，取**最新**那条的 id。
// 2026-12-08 大哥定：**互动续聊 / 喊话回应 也要补**（夸奖通道早就在做）。
//
// ## 三条硬规矩
//
//   1. **只在没拿到 id 时才查**（由调用方保证）—— 拿到就不多花一次接口。
//   2. **查不到就留空** —— 不重发、不当失败、不阻塞主流程。
//   3. ★ **判「是不是我们发的」用 签名 ∪ 作者 id（OR，与 K4 口径一致）**。
//      2026-12-08 大哥定：**允许一定程度错误** —— 目标是**去环**，
//      玩家发「xxxx「版主助手-小鲸鱼」」（**带「」**）也认成我们发的就行
//      （宁可错认成自己人，也不要自己接自己）。
//      所以不再要求 `author.id === myUserId` 必须成立，`myUserId` 没配 / 是脱敏占位时
//      **照样查**，靠**带「」的签名**兜。
//      ⚠️ 不带「」的 `@版主助手-小鲸鱼`（玩家 @ 我们的写法）**不算**我们发的 ——
//         否则玩家喊我们会被当成自己人，详见 lib/signature.mjs 文件头。
//
// ## 已知局限
//
//   · 接口的 `child_posts` **不返回被折叠的楼中楼回复** → 折叠的那条查不到
//     （**查不到 ≠ 没发出去**，所以查不到绝不当失败）。
//   · 文本前缀匹配理论上可能命中我们**更早**发的同文案评论 —— 所以取 `created_time` 最大的那条；
//     且即便拿到的是旧的，那也**确实是我们自己发的 id**（或被认成我们发的），
//     只会让「玩家在回我们」判得更准，不会让自反馈发生。
//   · 签名判据同样可能把**玩家伪造签名**的评论认成我们的 —— **大哥 2026-12-08 明确允许**
//     （「允许一定程度错误」），因为这条链路的目的是**去环**，不是精确归属。

import { listComments, flattenContents } from './http.mjs';
import { isOurComment } from './signature.mjs';

/** 剥掉表情标记 + 空白，只留实字符（与接口返回的纯文本对齐） */
function squashForProbe(text) {
  return String(text || '')
    .replace(/\[(?:表情_[^\]]+|TapTap×[^\]]+)\]/g, '')
    .replace(/\s+/g, '');
}

/**
 * @param {object} o
 * @param {string} o.postId           帖子 id
 * @param {string} o.text             实际发出去的文案（带表情标记也行，内部会剥）
 * @param {object} [o.config]         用 `config.myUserId` 认「我们发的」
 * @param {Function} [o.log]
 * @param {number} [o.limit]          查多少条一级评论（默认 30）
 * @param {Function} [o.listCommentsImpl] 注入（单测用）；默认走真实接口
 * @returns {Promise<string>} 查到的 id；查不到 / 不该查 → 空串
 */
export async function probeSentCommentId({
  postId,
  text,
  config = {},
  log = () => {},
  limit = 30,
  listCommentsImpl = null,
}) {
  const probe = squashForProbe(text).slice(0, 6);
  if (!probe || !postId) return '';

  const list = listCommentsImpl || listComments;
  try {
    const cs = await list({ momentId: String(postId), from: 0, limit });
    const all = [];
    for (const c of cs?.list || []) {
      all.push(c);
      for (const ch of c.child_posts || []) all.push(ch);
    }
    const hits = all.filter(
      (c) =>
        // ★ 规矩 3：**id ∪ 严格签名**（`isOurComment` 与 K4 口径一致）——
        //   不再要求 author.id 必须匹配；没配 myUserId 时靠签名兜。
        //   （允许把玩家伪造签名的认成我们的 —— 大哥 2026-12-08 定：允许一定程度错误）
        isOurComment(c, { config }) &&
        squashForProbe(flattenContents(c?.contents)).includes(probe)
    );
    if (!hits.length) {
      log('    [补号] 接口可见范围内没查到（折叠的楼中楼接口不返回，不作判据）');
      return '';
    }
    // 取最新那条（尽量贴近「刚发的那条」）
    hits.sort((a, b) => Number(b?.created_time || 0) - Number(a?.created_time || 0));
    const id = String(hits[0]?.id_str || hits[0]?.id || '');
    log(`    [补号] 接口查到我们新发的那条：id=${id || '(响应里没有 id 字段)'}`);
    return id;
  } catch (e) {
    // 规矩 2：查失败不阻塞发送，也不当失败
    log(`    [补号] 接口回查失败（不阻塞发送）：${e?.message || e}`);
    return '';
  }
}
