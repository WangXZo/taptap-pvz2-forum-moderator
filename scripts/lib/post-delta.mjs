// 增量判定：每个帖「见过哪些玩家评论」的账本（2026-11-27）
//
// ## 为什么要有
//
// 现状：每次处理一个帖，都把**全量评论**拉回来，再靠幂等门（post_event 的 done 事件）
// 筛出「还没处理过的」。三个问题：
//
//   ① **慢** —— 一帖 33 条楼中楼 = 3 次 CLI 调用，全拉回来再筛
//   ② **读不全就漏** —— 旧接口 `child_posts` 只给 2 条，用它做增量判定会永远认为
//      「没新增」→ 玩家回话永远接不到（比自增殖更隐蔽的漏接）
//   ③ **判定太晚** —— 拉全量 → 建树 → 组答，才发现「其实没新东西」
//
// ## 增量表是什么
//
// 一张 `post_delta(post_id, comment_id, author_id, created_at, seen_at, handled)`：
// 记录「这个帖见过哪些评论，其中哪些还没处理」。
//
// | handled | 含义 |
// |---------|------|
// | 0 | 见过但还没处理 → **漏接候选** |
// | 1 | 已回过 / 已判不需要 / 纯客套 → 不再考虑 |
//
// ## 首日基线（★ 不做会直接再出事）
//
// 第一次运行时，历史评论会**全部**被当成「新增」→ 一次性回一堆 —— 正是 874370548564495081
// 事故的形态。所以 `baselineOnly` 模式：拉到的评论**一律写 handled=1**，只建基线不回。
//
// ## 数据完整性守卫（★ 比自增殖更隐蔽的漏接）
//
// 旧接口只给 2 条楼中楼 → 增量表只记「看到的 2 条」→ 其余评论永远不在表里
// → 增量永远认为「没新增」→ **永远漏接**。
// 所以调用方必须传「本次评论数据是否完整」，不完整就**切全量模式**。

/** 建表（幂等） */
export function ensureDeltaTable(db) {
  if (!db) return false;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS post_delta (
        post_id    TEXT NOT NULL,
        comment_id TEXT NOT NULL,
        author_id  TEXT,
        created_at INTEGER,
        seen_at    INTEGER,
        handled    INTEGER DEFAULT 0,
        PRIMARY KEY (post_id, comment_id)
      );
      CREATE INDEX IF NOT EXISTS idx_delta_post ON post_delta(post_id);
      CREATE INDEX IF NOT EXISTS idx_delta_handled ON post_delta(post_id, handled);
    `);
    return true;
  } catch {
    return false;
  }
}

/**
 * 这个帖是不是「第一次进增量表」
 *
 * ★ 2026-11-30 **语义修正**：本函数**只**回答「增量表里有没有这个帖」，
 *   不要再在这里掺 `hasAnyEvent`。
 *   为什么：早先的版本内部带 `hasAnyEvent` 判断，返回 true 意为「bot 从没处理过的新帖」，
 *   而调用方又写了 `isStockPost = isFirstSight(...) && hasAnyEvent(...)` ——
 *   **两个分支恒为 false** → 「首见即基线」从未生效 → 存量帖的历史评论全部 pending
 *   （实测 live：787 行里 783 行 handled=0）。
 *   ★ 幸好当时停在 D2（只记录不补发）；若直接切 D3，这 783 条会被当成漏接一次性补发。
 *
 * 正确用法（调用方自己拼装两个条件）：
 * ```js
 * const firstSight = isFirstSight(db, postId);            // 表里没有 = 第一次进来
 * const isStockPost = firstSight && hasAnyEvent(db, postId); // 且 bot 之前处理过 → 存量
 * ```
 *
 * @param {object} db
 * @param {string} postId
 * @returns {boolean} true = 增量表里还没这个帖（第一次进来）
 */
export function isFirstSight(db, postId) {
  if (!db || !postId) return false;
  if (!ensureDeltaTable(db)) return false;
  try {
    const r = db.prepare('SELECT COUNT(*) c FROM post_delta WHERE post_id = ?').get(String(postId));
    return Number(r?.c || 0) === 0;
  } catch {
    return false;
  }
}

/**
 * 把一批评论写进增量表
 *
 * @param {object} db
 * @param {string} postId
 * @param {Array<{id:string, authorId?:string, createdAt?:number}>} comments
 * @param {object} [o]
 * @param {boolean} [o.handled=false] 写进去时是否整体标记为「已处理」
 * @param {Set<string>|Array<string>} [o.handledIds] 这些 id 单独标 handled=1（其余按 handled 参数）
 * @param {number} [o.nowMs]
 * @returns {{written:number}}
 */
export function upsertDelta(db, postId, comments, { handled = false, handledIds = null, nowMs = Date.now() } = {}) {
  if (!db || !postId || !comments?.length) return { written: 0 };
  if (!ensureDeltaTable(db)) return { written: 0 };
  const forced = handledIds instanceof Set ? handledIds : handledIds ? new Set(handledIds.map(String)) : null;
  let written = 0;
  try {
    const stmt = db.prepare(
      `INSERT INTO post_delta (post_id, comment_id, author_id, created_at, seen_at, handled)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(post_id, comment_id) DO UPDATE SET
         seen_at = excluded.seen_at`
    );
    for (const c of comments) {
      const cid = String(c?.id || '');
      if (!cid) continue;
      const h = forced?.has(cid) ? 1 : handled ? 1 : 0;
      stmt.run(
        String(postId),
        cid,
        String(c?.authorId || ''),
        Number(c?.createdAt || 0),
        nowMs,
        h
      );
      written++;
    }
  } catch {
    /* 库坏了不该影响主链路 */
  }
  return { written };
}

/**
 * 找出这个帖里「还没处理过」的评论
 *
 * @param {object} db
 * @param {string} postId
 * @param {Array<{id:string}>} comments 本轮看到的评论
 * @param {object} [o]
 * @param {boolean} [o.onlyUnseen=false] 只返回「表里根本没有」的（严格增量）
 * @returns {Array<{id:string, authorId?:string, createdAt?:number}>}
 */
export function newPlayerComments(db, postId, comments, { onlyUnseen = false } = {}) {
  if (!db || !postId || !comments?.length) return [];
  if (!ensureDeltaTable(db)) return [];
  try {
    const ids = comments.map((c) => String(c?.id || '')).filter(Boolean);
    if (!ids.length) return [];
    const rows = db
      .prepare(
        `SELECT comment_id, handled FROM post_delta
          WHERE post_id = ? AND comment_id IN (${ids.map(() => '?').join(',')})`
      )
      .all(String(postId), ...ids);
    const seen = new Map(rows.map((r) => [String(r.comment_id), Number(r.handled)]));
    const out = [];
    for (const c of comments) {
      const cid = String(c?.id || '');
      if (!cid) continue;
      const h = seen.get(cid);
      if (h === undefined) {
        if (onlyUnseen) out.push(c);
        continue;
      }
      if (h === 0) out.push(c);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 标记这些评论已处理（回过了 / 判不需要了 / 纯客套）
 * @returns {number} 标记条数
 */
export function markHandled(db, postId, commentIds) {
  if (!db || !postId || !commentIds?.length) return 0;
  if (!ensureDeltaTable(db)) return 0;
  try {
    const stmt = db.prepare(
      `UPDATE post_delta SET handled = 1
        WHERE post_id = ? AND comment_id = ?`
    );
    let n = 0;
    for (const cid of commentIds) {
      const id = String(cid || '');
      if (!id) continue;
      stmt.run(String(postId), id);
      n++;
    }
    return n;
  } catch {
    return 0;
  }
}

/**
 * 「这轮要不要拉评论」的判定（T1：评论只拉有新增）
 *
 * ★ 2026-12-04 抽成纯函数 —— 原来这段逻辑**内联在 collect.mjs** 里，
 *   没法单测 → T1 一直是「只有注释断言」：
 *   「`stat.comments` 含楼中楼」这句话写在注释里（collect.mjs / revisit.mjs），
 *   **没有任何测试守着**。哪天有人把判定改严了（少一个放行条件），
 *   玩家回话接不到，**没有一个测试会红**。
 *
 * ## 关键事实（实测 CLI 确认）
 *   `moment.stat.comments` **含楼中楼**（事故帖 53 = 3 条一级 + 50 条子回复），
 *   而且它和 `commented_time` **都在 feed 列表里就有** → 判「有没有新增」零额外调用。
 *
 * ## 放行三类（缺一不可）
 *   ① `forceComments`    通知驱动（有人回复/@我们，必须看）
 *   ② `interactPending`  有互动待处理（有玩家回信等着接）
 *   ③ 计数变了 / 首次见
 *
 * ## 保守方向
 *   `stat.comments` 缺失时 commentCount = 0 → **不许跳过**。
 *   宁可多拉一次，也不能漏接玩家。
 *
 * @param {object} o
 * @param {number} o.commentCount 本轮拿到的评论计数（含楼中楼）
 * @param {number|null} [o.prevCount] 上次的计数（null/undefined = 从没扫过）
 * @param {boolean} [o.forceComments]
 * @param {boolean} [o.interactPending]
 * @param {boolean} [o.onlyFetchOnChange=true]
 * @returns {{staleSkip:boolean, commentGrew:boolean, neverScanned:boolean, hasCount:boolean, reason:string}}
 */
export function shouldSkipCommentFetch({
  commentCount = 0,
  prevCount = null,
  forceComments = false,
  interactPending = false,
  onlyFetchOnChange = true,
} = {}) {
  const count = Number(commentCount || 0);
  const hasCount = count > 0;
  const neverScanned = prevCount === null || prevCount === undefined;
  const commentGrew = neverScanned || Number(prevCount) !== count;
  const staleSkip =
    onlyFetchOnChange && hasCount && !commentGrew && !forceComments && !interactPending;
  const reason = !onlyFetchOnChange
    ? 'onlyFetchOnChange=false'
    : !hasCount
      ? '计数缺失（保守拉取）'
      : commentGrew
        ? neverScanned
          ? '首次扫描'
          : '计数变了'
        : forceComments
          ? '通知驱动强拉'
          : interactPending
            ? '有互动待处理'
            : '零变化';
  return { staleSkip, commentGrew, neverScanned, hasCount, reason };
}

/**
 * 增量表统计（doctor / 巡检报告用）
 */
export function deltaStats(db) {
  if (!db) return { posts: 0, comments: 0, pending: 0 };
  if (!ensureDeltaTable(db)) return { posts: 0, comments: 0, pending: 0 };
  try {
    const r = db
      .prepare(
        `SELECT COUNT(DISTINCT post_id) posts,
                COUNT(*) comments,
                SUM(CASE WHEN handled = 0 THEN 1 ELSE 0 END) pending
           FROM post_delta`
      )
      .get();
    return {
      posts: Number(r?.posts || 0),
      comments: Number(r?.comments || 0),
      pending: Number(r?.pending || 0),
    };
  } catch {
    return { posts: 0, comments: 0, pending: 0 };
  }
}

/**
 * 某个帖的「待处理评论」清单（巡检用：漏接候选）
 * @returns {Array<{comment_id:string, author_id:string, created_at:number}>}
 */
export function pendingComments(db, postId, { limit = 50 } = {}) {
  if (!db || !postId) return [];
  if (!ensureDeltaTable(db)) return [];
  try {
    return db
      .prepare(
        `SELECT comment_id, author_id, created_at FROM post_delta
          WHERE post_id = ? AND handled = 0
          ORDER BY created_at ASC LIMIT ?`
      )
      .all(String(postId), Number(limit || 50));
  } catch {
    return [];
  }
}
