// 该帖能不能发 —— 统一停发判定（2026-11-27 大哥定的分流语义）
//
// ## 为什么单独一个模块
//
// 以前的「刹车」只有 `canChatter()`，而且**只有 share / comfort 两个通道查**。
// 于是：
//   ① 11-25 14:10 记了「自动收手」，14:10:15 照样发出去（互动通道不查闸）
//   ② 「收手」的语义没有边界 —— 到底停什么？
//
// ## v6 定论（大哥 2026-11-27）
//
// > 「凑热闹停，答疑照常」
// > 「标记该帖，对应流程不再回复」
//
// 所以停发是**按 kind 分流**的，不是整帖一刀切：
//
// | 类型    | kind                                        | 停发后 |
// |---------|---------------------------------------------|--------|
// | 凑热闹类 | proactive / praise / comfort / share / chat | ⛔ 停  |
// | 答疑类  | answer                                      | ✅ 照常 |
// | 其他    | interact / summon / refuse                  | ✅ 照常（这正是要修的那类）|
//
// ## 两种「停」
//
//   · chatterStop —— **bot 自己**判定该收手（回超 3 条 + 玩家明确不满）
//   · humanOwned  —— **人工版主明确接手**（大哥亲口说的那个帖）→ bot 完全让开
//
// 两者对 bot 的效果不同：humanOwned 连答疑都不发（人接手了，bot 别插手）；
// chatterStop 只停凑热闹（玩家求助还得有人答）。

import { globalQuietUntil } from './complaint.mjs';
// humanOwned 已拆到 lib/human-owned.mjs（「人做的决定」和「bot 自己判定」要分开）。
// 这里 re-export，老调用方不用改。
import { isHumanOwned, markHumanOwned, releaseHumanOwned, humanOwnedOf, shouldSkipByHuman } from './human-owned.mjs';
export { isHumanOwned, markHumanOwned, releaseHumanOwned, humanOwnedOf, shouldSkipByHuman };

/** 凑热闹类 kind（这些会被「该收手」停掉） */
export const CHATTER_KINDS = new Set(['proactive', 'praise', 'comfort', 'share', 'chat']);

/** 答疑类 kind（这些永远照常，玩家求助不能没人理） */
export const ANSWER_KINDS = new Set(['answer']);

/** 其他类 kind（语义内容型：接话 / 认错 / 婉拒）—— 也不停 */
export const OTHER_KINDS = new Set(['interact', 'summon', 'refuse']);

/**
 * ★★ 2026-12-08（v8 K10 / V8-6）：**kind 全表**（三处一致：v6 §六 / v7 §六 / 本文件）
 *
 * 为什么要有这张表：`canPostIn` 的「该收手」是**按 kind 分流**的。
 * 新增一个通道却忘了登记 → 它会静默落进「其他类」→ **永远停不下来**（刷屏风险），
 * 而且没有任何报错。这张表 + `test-kind-table.mjs` 就是防这件事的：
 * 新增 kind 必须在这里给归属，否则回归会红。
 *
 * ⚠️ 历史漏项（本轮补齐）：设计稿-终版-v6 的 kind 表只有 4 条，
 *    少了 `chat` / `refuse` / `proactive` —— 那张表**不是**权威，以本文件为准。
 */
export const KIND_SCOPE = {
  // 凑热闹类 → 该收手时停
  proactive: 'chatter',
  praise: 'chatter',
  comfort: 'chatter',
  share: 'chatter',
  chat: 'chatter',
  // 答疑类 → 永远照常
  answer: 'answer',
  // 其他类 → 照常
  interact: 'other',
  summon: 'other',
  refuse: 'other',
};

/**
 * 某个 kind 的归属：`chatter`（会停）/ `answer`（不停）/ `other`（不停）
 *
 * ⚠️ 未登记的 kind 一律按 `other` 处理（= 不停）。
 *   方向选「不停」而不是「停」：停错 = 漏接（玩家求助没人理），
 *   宁可多回一句也别让求助沉掉；真正的刷屏由源头判据（去环三道 + 该收手标记）挡。
 *   但**新增 kind 必须登记**，回归会盯着。
 */
export function kindScopeOf(kind) {
  const k = String(kind || '');
  if (KIND_SCOPE[k]) return KIND_SCOPE[k];
  if (CHATTER_KINDS.has(k)) return 'chatter';
  if (ANSWER_KINDS.has(k)) return 'answer';
  return 'other';
}

/** 是否会因为「该收手」被停 */
export function isChatterKind(kind) {
  return kindScopeOf(kind) === 'chatter';
}

/**
 * 读 state 里这一帖的停发标记
 * @param {object} state
 * @param {string} postId
 * @returns {{humanOwned:object|null, chatterStop:object|null}}
 */
export function stopMarksOf(state, postId) {
  const p = state?.posts?.[String(postId)] || {};
  return {
    humanOwned: p.humanOwned || null,
    chatterStop: p.chatterStop || null,
  };
}

/**
 * 这一帖这个 kind 能不能发
 *
 * @param {object} state
 * @param {string} postId
 * @param {object} [o]
 * @param {string} [o.kind='interact'] 通道 kind
 * @param {number} [o.nowMs]
 * @returns {{ok:boolean, reason:string, scope:string}}
 *   scope: '' = 不受限；'human' = 人工接手；'chatter' = 该收手；'global' = 全局冷静期
 */
export function canPostIn(state, postId, { kind = 'interact', nowMs = Date.now() } = {}) {
  const { humanOwned, chatterStop } = stopMarksOf(state, postId);

  // ① 人工版主接手 → bot 完全让开（连答疑都不发）
  if (humanOwned) {
    return {
      ok: false,
      scope: 'human',
      reason: `人工版主已接手该帖（${humanOwned.why || humanOwned.by || '已标记'}）→ bot 让开`,
    };
  }

  // ② 全局冷静期（玩家抱怨「到处刷」）→ 只停凑热闹
  const until = globalQuietUntil(state);
  if (until && nowMs < until && CHATTER_KINDS.has(kind)) {
    return {
      ok: false,
      scope: 'global',
      reason: `全局冷静期（到 ${new Date(until).toLocaleString('zh-CN')}）`,
    };
  }

  // ③ 该帖「该收手」→ 只停凑热闹类，答疑照常
  if (chatterStop && CHATTER_KINDS.has(kind)) {
    return {
      ok: false,
      scope: 'chatter',
      reason: `该帖凑热闹已停（${chatterStop.why}）`,
    };
  }

  // ④ 答疑类 & 其他类：不停
  return { ok: true, scope: '', reason: '' };
}

// humanOwned 的读写已搬到 lib/human-owned.mjs（本文件顶部 re-export）。
// 为什么拆：「人做的决定」与「bot 自己判定」混在一起容易被用错语义 ——
//   人接手 → bot 完全让开（连答疑都不发）；bot 收手 → 只停凑热闹。
