// 通知落库：「通知到过哪些玩家评论」的**持久凭据**
//
// ★ 为什么必须有这个表（2026-12-04 修「通知通道 100% 漏报」）
//
// ## 现象
//   live 实测：`reports/巡检-通知健康-2026-12.md` 五次记录全是 **missed/checked = 100%**。
//   看起来像「通知接口完全收不到东西」。
//
// ## 但接口是活的
//   live `logs/watch.log` 每轮都有：
//     [通知] 2 条是已入队过的同一条回复 → 不再重复入队
//     [通知] 6 条已处理过 → 跳过（不进队列）
//   ⇒ 通知接口**每 20 秒正常返回 8 条**，一条不少。是「记不住」，不是「收不到」。
//
// ## 真根因：通知的 commentId 从来没被**持久**记下来
//   `lib/watch-queue.mjs` 的 `enqueueNotifyFromNotes()` 里，玩家新回复的 id
//   （`n.commentId`，实测确认就是 `post_delta.comment_id` 那一套 id）只挂在
//   **队列项的 `notifyCommentIds` 字段**上（:193）。这个字段：
//     ① 只在**真的入队成功**时才写（:196 `seen[fp] = ...` 在 push 之后）
//     ② 「已处理过」的通知被 `shouldSkip` 挡掉（:179-182）→ **commentId 永久丢失**
//     ③ 「已在队列里」的直接 `continue`（:171）→ commentId 也丢
//     ④ 队列项被消费后即出队（`watch.mjs:748`）→ 元数据随之消失
//   而巡检（回访路径）的队列项是 `lib/revisit.mjs:142` → `enqueueFeedItem()` 造的，
//   **从来就不带** `notifyCommentIds`。
//
//   ⇒ 巡检拿到的 `notifiedCommentIds` **永远是空数组**
//   ⇒ `lib/self-heal.mjs:366` `verifyByNotify(m.commentId, [])` **必然**返回 `notify_missed`
//   ⇒ **100% 漏报**。
//
// ## 为什么这个指标本来就不该是 100%
//   巡检发现的「漏回」，定义上就是**玩家回了我们、我们没接**
//   （`lib/self-heal.mjs:164` `repliesUs` / `:173` `summon`）。
//   玩家回复我们 → TapTap **必然**产生一条 type=7 通知 → 通知通道按定义**不该漏**。
//   所以「100% 漏报」测的根本不是通知通道，是**搬运管道**。
//
// ## 这张表干什么
//   把「这轮通知里出现过、且是关于我们回复的 commentId」**每轮都落库**，
//   不管它有没有入队、有没有被 skip。巡检查这张表 → 指标才诚实：
//     · 查得到 → verdict 'stuck'（通知到了但没处理完 → 重新走正常流程）
//     · 查不到 → verdict 'notify_missed'（真漏报 → 巡检兜底）
//
// ## 窗口
//   保留 7 天。巡检时效窗默认 2 小时、通知接口本身只返回最近一页（约 3 天），
//   7 天足够覆盖「接口还在列表里」的全时段。
//   ⚠️ **不追补窗口外的**：老到通知接口都翻不出来的评论，不去反推它「到没到过」。

/** 建表（幂等） */
export function ensureNotifyTable(db) {
  if (!db) return false;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS post_notify (
        comment_id TEXT PRIMARY KEY,
        post_id    TEXT,
        seen_at    INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_notify_post ON post_notify(post_id);
      CREATE INDEX IF NOT EXISTS idx_notify_seen ON post_notify(seen_at);
    `);
    return true;
  } catch {
    return false;
  }
}

/**
 * 记下「这些玩家评论 id 在通知里出现过」
 *
 * ⚠️ 幂等语义：同一条通知每 20 秒会被拉到一次 → 同一个 id 会反复写。
 *   但 **seen_at 要刷新**（否则 7 天裁剪会把「接口还在列表里」的记录裁掉）。
 *   所以：写入用 upsert（刷新时间戳），**返回值只数「首次出现的 id」** ——
 *   这样调用方打日志时说的是「新增了几条已知记录」，不会被重复刷屏。
 *
 * @param {object} db
 * @param {Array<{commentId:string, postId?:string}>} rows
 * @param {number} [nowMs]
 * @returns {number} 首次出现的 id 条数
 */
export function recordNotifySeen(db, rows, nowMs = Date.now()) {
  if (!db || !rows?.length) return 0;
  if (!ensureNotifyTable(db)) return 0;
  try {
    const ids = [];
    for (const r of rows) {
      const cid = String(r?.commentId || '').trim();
      if (cid && !ids.includes(cid)) ids.push(cid);
    }
    if (!ids.length) return 0;

    // 先查哪些是**首次出现**（只为返回值；写入本身用 upsert 刷新时间戳）
    const known = new Set();
    const q = db.prepare(`SELECT comment_id FROM post_notify WHERE comment_id = ?`);
    for (const cid of ids) {
      if (q.get(cid)) known.add(cid);
    }

    const stmt = db.prepare(
      `INSERT INTO post_notify (comment_id, post_id, seen_at)
       VALUES (?, ?, ?)
       ON CONFLICT(comment_id) DO UPDATE SET seen_at = excluded.seen_at`
    );
    for (const r of rows) {
      const cid = String(r?.commentId || '').trim();
      if (!cid) continue;
      stmt.run(cid, String(r?.postId || ''), Number(nowMs));
    }
    return ids.length - known.size;
  } catch {
    return 0;
  }
}

/**
 * 某个帖的「通知里出现过」的玩家评论 id 集合
 * @returns {Set<string>}
 */
export function notifiedCommentIdsOf(db, postId) {
  const out = new Set();
  if (!db || !postId) return out;
  if (!ensureNotifyTable(db)) return out;
  try {
    const rows = db
      .prepare(`SELECT comment_id FROM post_notify WHERE post_id = ?`)
      .all(String(postId));
    for (const r of rows) {
      const cid = String(r?.comment_id || '');
      if (cid) out.add(cid);
    }
  } catch {
    /* 表还没建 / 库坏了 → 当作没记录，不让它炸主链路 */
  }
  return out;
}

/**
 * 裁剪：只保留最近 keepMs 毫秒内的记录
 * @returns {number} 删掉条数
 */
export function pruneNotifySeen(db, keepMs = 7 * 24 * 3600 * 1000, nowMs = Date.now()) {
  if (!db) return 0;
  if (!ensureNotifyTable(db)) return 0;
  try {
    const r = db
      .prepare(`DELETE FROM post_notify WHERE seen_at < ?`)
      .run(Number(nowMs) - Number(keepMs));
    return Number(r?.changes || 0);
  } catch {
    return 0;
  }
}

/**
 * 通知健康度统计（doctor / 巡检报告用）
 * @returns {{posts:number, comments:number}}
 */
export function notifyStats(db) {
  if (!db) return { posts: 0, comments: 0 };
  if (!ensureNotifyTable(db)) return { posts: 0, comments: 0 };
  try {
    const r = db
      .prepare(
        `SELECT COUNT(DISTINCT post_id) posts, COUNT(*) comments FROM post_notify`
      )
      .get();
    return { posts: Number(r?.posts || 0), comments: Number(r?.comments || 0) };
  } catch {
    return { posts: 0, comments: 0 };
  }
}
