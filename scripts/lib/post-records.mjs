// 帖子处理记录 → SQLite（逐行写，不互相覆盖，可裁剪可归档）
//
// 为什么要有这层：
//   1) state.json 是「整份重写」—— 记了几百条帖子后每次改一条都要重写几百 KB，
//      而且两个进程各写各的内存副本时，后写的会把先写的冲掉（踩过：丢过 172 条移除记录）。
//   2) SQLite 是**逐行 upsert**，多进程各写各的行，互不干扰；还能按时间裁剪、按状态统计。
//   3) 老记录可以从 state.json **搬到** SQLite（搬，不是丢）：state.json 只留近期热数据，
//      体积回落到几十 KB；历史在库里查得到、删得掉。
//
// 三张表（见 lib/db.mjs）：post_record（当前状态）/ post_event（事件流水）/ qa_vec（答疑向量）

import { openDb, upsertPost, updatePost, logEvent, getPost, isPostDone, listPosts, listEvents, stats, prunePosts, hasEvent } from './db.mjs';
import { STATUS } from './state.mjs';

/** 打开帖子记录库（没有配置就用 data/post-records.sqlite） */
export function openPostDb(config) {
  const file = config?.paths?.postDbFile || `${config?.paths?.dataDir || 'data'}/post-records.sqlite`;
  return openDb(file);
}

/** 记一次「看到了这个帖子」（答疑守护用：判定结果写 qa_status，不和管理任务抢 status 列） */
export function recordScanned(db, post, extra = {}) {
  if (!db || !post?.id) return;
  upsertPost(db, {
    id: String(post.id),
    url: post.url,
    title: post.title,
    author: post.author,
    authorId: post.authorId,
    board: extra.board || post.board || null,
    publishTime: post.publishTime,
    status: extra.status ?? null,
    qaStatus: extra.qaStatus ?? null,
    keyword: extra.keyword || null,
    inviteCode: extra.inviteCode || null,
    stage: extra.stage || null,
    detail: extra.detail ? { ...extra.detail, normKey: post.normKey || null } : null,
  });
}

/** 管理任务的终态（一旦到达就不要再被后续扫描覆盖） */
const MOD_TERMINAL = new Set(['replied', 'removed', 'manual_remove', 'failed', 'replied_only']);

/**
 * 管理任务记一次「扫到了这个帖子」
 *
 * ⚠️ 关键：**终态不能被覆盖**。
 *    一条已经「removed」的帖子如果被再次扫到，状态不能被改回 'scanned' ——
 *    否则下一轮它会重新被判定成「未处理」，于是**重复回复 + 重复移除**。
 */
export function recordModScanned(db, post, extra = {}) {
  if (!db || !post?.id) return;
  const cur = getPost(db, post.id);
  const curStatus = String(cur?.status || '');
  const next = MOD_TERMINAL.has(curStatus) ? curStatus : extra.status || null;
  upsertPost(db, {
    id: String(post.id),
    url: post.url,
    title: post.title,
    author: post.author,
    authorId: post.authorId,
    board: extra.board || post.board || null,
    publishTime: post.publishTime,
    status: next,
    keyword: extra.keyword || null,
    inviteCode: extra.inviteCode || null,
    stage: extra.stage || cur?.stage || null,
    detail: extra.detail ? { ...extra.detail, normKey: post.normKey || null } : null,
  });
}

/** 记一次状态变化 + 一条事件流水 */
export function recordStatus(db, id, status, { stage = null, keyword = null, detail = null, kind = null } = {}) {
  if (!db || !id) return;
  updatePost(db, id, { status, stage, keyword });
  logEvent(db, id, kind || status, detail ? { ...detail, stage } : { stage });
}

/**
 * 这个帖子是否已经处理过（库里有终态记录，或 state.json 里有）
 *
 * ⚠️ 2026-11-10 补 `qa_status`：只看 `status`（管理任务那一列）会漏掉答疑侧的终态 ——
 *    分享帖/无需回复的帖子 `status` 是 `scanned`、`qa_status` 是 `no_need`，
 *    记录一被搬进 SQLite，`state.posts[id]` 就没了 → 判据判定「没处理过」→ **当新帖反复入队**。
 */
export function isHandled(db, state, id) {
  if (db) {
    if (isPostDone(db, id)) return true;
    const r = getPost(db, id);
    // qa 侧终态：已回复 / 无需回复 / 需人工（需人工不自动重判，避免每轮白烧接口）
    if (r && QA_TERMINAL.has(String(r.qa_status || ''))) return true;
  }
  const p = state?.posts?.[String(id)];
  if (!p) return false;
  if (p.modTask?.removedAt || p.modTask?.manualOnly || p.modTask?.replyOnlyAt) return true;
  return p.status === STATUS.REPLIED || p.status === STATUS.PENDING;
}

/** 答疑守护的四类终态（落到 post_record.qa_status） */
const QA_TERMINAL = new Set(['replied', 'no_need', 'manual']);

/**
 * 幂等门：这条帖子**已经做过**某类动作了吗？
 *
 * 先查 state（快、热数据），再查 `post_event`（持久，记录搬库后仍然查得到）。
 * 所有「一帖只做一次」的动作（分享互动 / 夸发码 / 夸奖 / 互动续聊 / 喊话）都必须过这里，
 * 不能只信 `state.posts[id].xxx` —— 那份记录会被搬走（2026-11-10 的一条帖因此被回了 29 次）。
 *
 * @param kind 事件名，如 'share_reply' / 'code_praise' / 'praise_reply' / 'interact_reply' / 'summon_reply'
 * @param match 可选 `{key, value}`：detail 里精确比一个字段（如 commentId）
 */
export function hasDoneEvent(db, id, kind, match = null) {
  return hasEvent(db, String(id), kind, match);
}

/** 记一条「做过」事件（幂等门的数据来源） */
export function markDoneEvent(db, id, kind, detail = null) {
  if (!db || !id) return;
  logEvent(db, id, kind, detail);
}

/**
 * 数「某帖某类事件」做了几次（**跨轮持久**）
 *
 * ★ 2026-12-01（大哥要求「每个帖子的撮合发言最多 2 条」）：
 *   撮合的 `maxSharesPerAsker` 原来只在**单轮内**计数（`pickCodeMatches` 里的 Map），
 *   跨轮就归零 → 同一个求码帖每轮都能再收一条。
 *   实测帖 `876841389034311545` 收了 **4 条**撮合发言（来自 4 个不同发码帖，
 *   每对都是新对，`isDone` 拦不住）。所以必须按事件流水持久化计数。
 *
 * @param {object} db
 * @param {string} id   帖子 id
 * @param {string} kind 事件类型（如 'code_match'）
 * @returns {number}
 */
export function countDoneEvents(db, id, kind) {
  if (!db || !id || !kind) return 0;
  try {
    const r = db
      .prepare('SELECT COUNT(*) c FROM post_event WHERE post_id = ? AND kind = ?')
      .get(String(id), String(kind));
    return Number(r?.c || 0);
  } catch {
    return 0;
  }
}

/**
 * 帖级「上次看到的评论数」—— **独立于 state 裁剪的小表**
 *
 * ★ 2026-12-01（T1 真正生效的前提）：
 *   `collect` 判断「这帖有没有新评论」靠 `stat.comments` 与上次记录比。
 *   原来这个记录存在 `state.posts[id].scannedComments`，而 `pruneStatePosts`
 *   **只保留 500 条**（`archive.keepStatePosts`）—— 回访主力恰恰是被裁掉的老帖。
 *   于是 `prev` 永远 undefined → 每轮都判定「有变化」→ **每次都拉评论**。
 *   实测：连续 5 轮判据日志全是 `∅ → N`，跳过率 0%（T1 完全没生效）。
 *
 *   所以把这个整数单独放 SQLite：一行几十字节、不参与裁剪、查询不依赖 state。
 */
export function ensureCommentCountTable(db) {
  if (!db) return false;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS post_comment_count (
        post_id    TEXT PRIMARY KEY,
        comments   INTEGER NOT NULL,
        updated_at INTEGER
      );
    `);
    return true;
  } catch {
    return false;
  }
}

/** 读「上次看到的评论数」；没记录返回 null（调用方据此按"首见"处理） */
export function getCommentCount(db, postId) {
  if (!db || !postId) return null;
  try {
    ensureCommentCountTable(db);
    const r = db.prepare('SELECT comments FROM post_comment_count WHERE post_id = ?').get(String(postId));
    return r ? Number(r.comments) : null;
  } catch {
    return null;
  }
}

/** 记「这次看到的评论数」 */
export function setCommentCount(db, postId, count, now = Date.now()) {
  if (!db || !postId) return false;
  try {
    ensureCommentCountTable(db);
    db.prepare(
      'INSERT INTO post_comment_count (post_id, comments, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(post_id) DO UPDATE SET comments = excluded.comments, updated_at = excluded.updated_at'
    ).run(String(postId), Number(count) || 0, Number(now) || Date.now());
    return true;
  } catch {
    return false;
  }
}

/**
 * 这个帖在 `post_event` 里**有没有任何**事件
 *
 * 用途（2026-11-27 · 切 D2 前置）：「首见即基线」的判据之一。
 *   · 增量表里没这个帖 + post_event 里也没这个帖 → bot 从没处理过 → 这是**新帖**，
 *     它的评论是真·玩家新发言 → 不能建基线（否则永远不接玩家的话）。
 *   · 增量表里没这个帖 + post_event 里**有**这个帖 → bot 之前处理过（存量帖补录），
 *     这次拉到的评论全是**存量** → 建基线（handled=1），不回。
 */
export function hasAnyEvent(db, id) {
  if (!db || !id) return false;
  try {
    const r = db.prepare('SELECT COUNT(*) c FROM post_event WHERE post_id = ?').get(String(id));
    return Number(r?.c || 0) > 0;
  } catch {
    return false;
  }
}

/**
 * 列出「我们自己在这帖发过的评论 id」
 *
 * 为什么需要（2026-11-20 · T15）：
 *   以前判断「这条回复是不是在回我们」靠**在当轮评论列表里按作者 id 反查**，
 *   而列表有两个问题：
 *     ① 我们的子回复常常**不在列表里**（旧接口 child_posts 只返前 2 条）
 *     ② 列表是当轮快照，跨轮就查不到
 *   结果：玩家的回信被误判成「不是回我们」→ 互动续聊不触发（帖 2 就是这样丢的）。
 *
 *   现在发送成功后把**我们自己那条评论的 id** 落进 post_event.detail.sentCommentId，
 *   这里直接查库得到，**不依赖列表**。
 *
 * @returns {Set<string>} 评论 id 集合
 */
export function ourSentCommentIds(db, postId) {
  const out = new Set();
  if (!db || !postId) return out;
  try {
    const rows = db
      .prepare("SELECT detail FROM post_event WHERE post_id = ? AND kind IN ('sent','replied','praise_reply','interact_reply','share_reply','summon_reply','comfort_reply','code_praise')")
      .all(String(postId));
    for (const r of rows) {
      let d = null;
      try { d = JSON.parse(r.detail || '{}'); } catch { continue; }
      // ⚠️ **只认 sentCommentId**：`commentId` 是「我们回复的那条评论」的 id（被回复方），
      //    不是我们自己发的那条。两者混用会把玩家的评论当成我们的 → 误判「玩家在回我们」。
      const id = d?.sentCommentId;
      if (id) out.add(String(id));
    }
  } catch {
    /* 库坏了不该影响主链路 */
  }
  return out;
}

/**
 * 我们在这帖**最后一次发言的时间**（毫秒）
 *
 * ★ 2026-12-08（v8 K3 / V8-3）：「新的」判定的**时间边界**就是它 ——
 *   边界之前的评论都是「我们说话之前就存在」的历史，不算新的。
 *
 * 数据来源：`post_event` 里我们方发出的那几类事件的 `at`（ISO 字符串）。
 * 与 `ourSentCommentIds` 用**同一批 kind**，保证「算发言」的口径一致。
 *
 * @returns {number} 毫秒时间戳；从没发过言 → 0
 */
export function ourLastSpokeAt(db, postId) {
  if (!db || !postId) return 0;
  let max = 0;
  try {
    // ⚠️ 列名是 `ts`（不是 `at`）—— 见 lib/db.mjs 的 post_event 建表。
    //    优先用 detail.at（业务时间，ISO 字符串），没有才退回列的 ts（写库时刻）。
    const rows = db
      .prepare("SELECT detail, ts FROM post_event WHERE post_id = ? AND kind IN ('sent','replied','praise_reply','interact_reply','share_reply','summon_reply','comfort_reply','code_praise')")
      .all(String(postId));
    for (const r of rows) {
      let d = null;
      try { d = JSON.parse(r.detail || '{}'); } catch { /* 坏 JSON 用列上的 ts 兜 */ }
      const parsed = d?.at ? Date.parse(String(d.at)) : NaN;
      const t = Number.isFinite(parsed) ? parsed : Number(r.ts || 0);
      if (Number.isFinite(t) && t > max) max = t;
    }
  } catch {
    /* 库坏了不该影响主链路：返回 0 = 当「没发过言」处理 */
  }
  return max;
}

/**
 * 按 comment id 直查某条评论是否真落库（发送后复核）
 *
 * 比 `hasReplyText`（模糊搜文本）准确得多：
 *   · 不会被同文案的别的回复误判
 *   · 子回复被折叠/截断时也能确认
 *
 * @param {object} o
 * @param {object} o.db
 * @param {string} o.postId
 * @param {string} o.commentId 我们自己发的那条的 id
 * @returns {boolean} 库里有这条 id 就认为落库了
 */
export function sentCommentRecorded(db, postId, commentId) {
  const id = String(commentId || '');
  if (!db || !id) return false;
  try {
    const row = db
      .prepare("SELECT detail FROM post_event WHERE post_id = ? AND detail LIKE ? LIMIT 1")
      .get(String(postId), `%"sentCommentId":"${id}"%`);
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * 把 state.json 里的老记录搬进 SQLite，然后从 state.json 里删掉
 *
 * 搬走的是「按当时判定算完、不再参与判定」的记录（已回复 / 无需回复 / 已移除）。
 * 仍需参与判定的（待回复、需人工）**留在 state.json** —— 判重还要用它们。
 *
 * @returns {{moved:number, kept:number}}
 */
export function archiveOldPosts(state, db, { olderThanDays = 45, now = Date.now() } = {}) {
  if (!db || !state?.posts) return { moved: 0, kept: 0 };
  const cut = now - olderThanDays * 86400000;
  const keepStatuses = new Set([STATUS.PENDING, STATUS.MANUAL]);
  let moved = 0;
  let kept = 0;

  for (const [id, p] of Object.entries(state.posts)) {
    if (!p || typeof p !== 'object') continue;
    if (keepStatuses.has(p.status)) {
      kept++;
      continue;
    }
    // 时间锚点：最后更新时间（没有就用帖子发布时间）
    const anchor = Date.parse(p.updatedAt || p.at || '') || Number(p.publishTime || 0) * 1000;
    if (!anchor || anchor >= cut) {
      kept++;
      continue;
    }
    upsertPost(db, {
      id: String(id),
      url: p.url,
      title: p.title,
      author: p.author,
      publishTime: p.publishTime,
      status: p.status,
      stage: p.modTask?.stage || null,
      keyword: p.modTask?.keyword || null,
      inviteCode: p.modTask?.inviteCode || null,
      // 保留原来的时间戳：不然一律变成「刚更新」，永远裁不掉
      firstSeen: anchor,
      updatedAt: anchor,
      detail: { normKey: p.normKey || null, reason: p.reason || null, archivedFrom: 'state.json' },
    });
    logEvent(db, id, 'archived', { from: 'state.json', status: p.status });
    delete state.posts[id];
    moved++;
  }
  return { moved, kept };
}

/**
 * 按**数量**裁剪 state.json 里的帖子记录（老记录已经在库里了，这里只把 state.json 瘦身）
 *
 * 为什么光靠「按天归档」不够（用户 2026-11-02：「记录太多」）：
 *   一天能刷出几百条加好友帖，45 天就是上万条 → state.json 几百 KB，
 *   每次保存都要整份重写，越滚越慢。
 *
 * 保留规则：
 *   · 最近 keepMax 条（判重要用）
 *   · 全部「待回复 / 需人工」（还没处理完，不能丢）
 *   其余的搬进 SQLite（本来就在库里），然后从 state.json 删掉。
 */
export function pruneStatePosts(state, db, { keepMax = 500 } = {}) {
  if (!state?.posts) return { moved: 0, kept: 0 };
  const entries = Object.entries(state.posts);
  if (entries.length <= keepMax) return { moved: 0, kept: entries.length };

  const keepStatuses = new Set([STATUS.PENDING, STATUS.MANUAL]);
  const byTime = entries
    .map(([id, p]) => [id, p, Date.parse(String(p?.lastSeen || p?.updatedAt || '')) || 0])
    .sort((a, b) => b[2] - a[2]);

  const keep = new Set();
  // ① 未处理完的一律留
  for (const [id, p] of byTime) {
    if (keepStatuses.has(p?.status)) keep.add(id);
    // ①b O9（2026-11-19）：**带待办/幂等凭据的帖也不剪** —— 剪掉会让它在下一轮重新被判「未处理」，
    //     出现重复回复/重复互动（2026-11-10 同类事故：一帖被回 29 次）。凭据帖数量有限，代价可接受。
    else if (p?.summonPending || p?.interactPending || p?.chatterStop) keep.add(id);
  }
  // ② 再按时间留到 keepMax
  for (const [id] of byTime) {
    if (keep.size >= keepMax) break;
    keep.add(id);
  }

  let moved = 0;
  for (const [id, p] of byTime) {
    if (keep.has(id)) continue;
    // 库里没有的补一条（保证搬过去不丢信息）
    if (db && !getPost(db, id)) {
      upsertPost(db, {
        id: String(id),
        url: p?.url,
        title: p?.title,
        author: p?.author,
        publishTime: p?.publishTime,
        status: p?.status,
        stage: p?.modTask?.stage || null,
        keyword: p?.modTask?.keyword || null,
        detail: { normKey: p?.normKey || null, reason: p?.reason || null, archivedFrom: 'state.json(cap)' },
      });
    }
    delete state.posts[id];
    moved++;
  }
  return { moved, kept: keep.size };
}

/** 导出给 CLI/报表用 */
export { openDb, upsertPost, updatePost, logEvent, getPost, listPosts, listEvents, stats, prunePosts };
