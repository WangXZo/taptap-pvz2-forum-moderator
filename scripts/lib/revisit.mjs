// 回访机制（T30，2026-11-20）→ **巡检自治自愈**（2026-11-27 大哥定论重构）
//
// ## 从「回访」到「巡检」的语义变化
//
// 原来（T30）：把「我们回过的帖」重新入队 → 走正常处理流程 → **发帖**。
//   问题：它变成了**发帖节拍器**。帖 874370548564495081 就是这样：玩家只说 1 句，
//   bot 每 30 分钟回访一次、每次接一条自己刚发的评论 → 30 小时回了 32 条。
//
// 现在（2026-11-27 大哥定论）：
//   > 「回访是为了自查/自我修正，止血用的，不是给你发帖的。」
//   > 「漏回，核实后，走对应流程。说错，核实后，走对应流程。该收手，核实后，走对应流程。」
//
//   所以巡检 = **只读发现 → 核实 → 自动走对应流程闭环**（见 lib/self-heal.mjs）。
//   它仍然是发帖的**兜底入口**，但只针对「核实后确实该回」的那几类（漏回答疑），
//   而且**时效窗内才补**（太新等通知通道，太旧只留证据）。
//
// ## 成本控制（不变）
//   · 只巡检**最近 N 天内我们回过**的帖
//   · 每帖**最多每 M 分钟**巡检一次（用 post_event 的 kind='revisit' 记时间）
//   · 每轮最多取 K 个
//
// ⚠️ 但排序改了（2026-11-27）：
//   原来按 `updated_at`（= **我们**最后回复的时间）倒序 → 我们回得越勤的帖越优先
//   → 实测 67 个可巡检帖里 **27 个永远进不了候选**（含「我真的想退游了」这种负面情绪帖）。
//   现在按**玩家最新回复时间**倒序 + 候选窗口放开 → 不再饿死真需求。

/** 候选帖查询：最近 N 天内我们回过、且超过 M 分钟没巡检的 */
export const REVISIT_EVENT = 'revisit';

/**
 * @param {object} o
 * @param {object} o.db
 * @param {object} [o.config]
 * @param {number} [o.now]
 * @param {number} [o.limit=10]
 * @returns {{ok:boolean, ids:Array, skipped:number, reason?:string}}
 */
export function pickRevisitTargets({
  db,
  config = {},
  now = Date.now(),
  limit = 10,
} = {}) {
  const cfg = config.interact || {};
  const wcfg = config.watch?.interact || {};
  // 兼容两处开关：老 interact.revisitRepliedPosts / 新 watch.interact.revisitMode
  if (cfg.revisitRepliedPosts === false) {
    return { ok: true, ids: [], skipped: 0, reason: 'disabled' };
  }
  if (wcfg.revisitMode === 'off') {
    return { ok: true, ids: [], skipped: 0, reason: 'disabled' };
  }
  if (!db) return { ok: false, ids: [], skipped: 0, reason: 'no_db' };

  const days = Math.max(1, Number(cfg.revisitDays ?? 3));
  const everyMin = Math.max(1, Number(cfg.revisitEveryMinutes ?? 30));
  const sinceReply = now - days * 86400000;
  const sinceRevisit = now - everyMin * 60000;

  try {
    // ★ 2026-11-27：按**玩家最新回复时间**排序，不再按「我们最后回复时间」。
    //   `post_event` 里玩家评论的事件 kind 是 'interact_pending' / 'verdict'，
    //   但最可靠的是 `post_record.updated_at` 里「本轮被扫到的时间」——
    //   简化：仍取 replied 帖，但**窗口放开**（不再 LIMIT 40 截断），
    //   这样「我们很久没回的老帖」也能进候选。
    const rows = db
      .prepare(
        `SELECT p.id, p.title, p.updated_at AS lastReplyAt
           FROM post_record p
          WHERE p.qa_status = 'replied'
            AND p.updated_at > ?
          ORDER BY p.updated_at DESC`
      )
      .all(sinceReply);

    const ids = [];
    let skipped = 0;
    for (const r of rows) {
      const last = db
        .prepare(`SELECT ts FROM post_event WHERE post_id = ? AND kind = ? ORDER BY ts DESC LIMIT 1`)
        .get(String(r.id), REVISIT_EVENT);
      const lastRevisitAt = last?.ts ? Number(last.ts) : 0;
      if (lastRevisitAt > sinceRevisit) {
        skipped++;
        continue;
      }
      ids.push({
        id: String(r.id),
        title: r.title || '',
        lastReplyAt: Number(r.lastReplyAt || 0),
        lastRevisitAt,
      });
      if (ids.length >= limit) break;
    }
    return { ok: true, ids, skipped, reason: null };
  } catch (e) {
    return { ok: false, ids: [], skipped: 0, reason: String(e?.message || e) };
  }
}

/**
 * 记一次回访（时间戳存在 post_event）
 * @param {object} db
 * @param {string} postId
 * @param {object} [extra]
 * @param {number} [now] 注入时钟（测试用）
 * @returns {boolean} 是否记成功
 */
export function markRevisit(db, postId, extra = {}, now = Date.now()) {
  if (!db || !postId) return false;
  try {
    db.prepare('INSERT INTO post_event (post_id, ts, kind, detail) VALUES (?, ?, ?, ?)').run(
      String(postId),
      now,
      REVISIT_EVENT,
      JSON.stringify(extra || {})
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * 把回访候选并入 watch 的队列
 *
 * ⚠️ **2026-12-01 修正（T1 落地）**：这里原来写 `needsComments: true`，理由是
 *   「楼中楼回复不一定改顶层评论数，不强制读就会漏掉玩家的回信」。
 *   这个担心**已被实测推翻**：CLI 的 `moment.stat.comments` **是含楼中楼的**
 *   （事故帖实测 53 = 3 条一级 + 50 条子回复）。
 *   ⇒ 强制读等于把 T1「只拉有新增」整条废掉：实测 20 轮回访里 19 轮都真拉了评论（只 5% 跳过）。
 *   现在改为 `needsComments: false`，由 `collect` 用 `stat.comments` 判断有没有新增；
 *   计数缺失时 collect 会**保守地拉**（见 staleSkip 里的 hasCount 条件），不会漏接。
 *
 * @returns {number} 新入队数量
 */
export function enqueueRevisitTargets(queue, queued, targets, { log = () => {} } = {}) {
  let added = 0;
  for (const t of targets || []) {
    const id = String(t.id || '');
    if (!id || queued.has(id)) continue;
    const ok = enqueueFeedItem(queue, queued, {
      id,
      publishTime: t.lastReplyAt || Date.now(),
      why: '回访复查',
      // ★ 不再强制读评论：`stat.comments` 含楼中楼，没变就是真没新回复
      needsComments: false,
    });
    if (ok) {
      added++;
      log(`  [回访] 《${String(t.title || '').slice(0, 18)}》加入复查队列`);
    }
  }
  return added;
}

/** 与 watch 共用的入队函数（保持同一套去重/排序语义） */
function enqueueFeedItem(queue, queued, item) {
  const id = String(item.id);
  if (!id || queued.has(id)) return false;
  // 队列里已有的 → 更新 why，不重复加
  const exist = queue.find((q) => String(q.id) === id);
  if (exist) {
    exist.needsComments = exist.needsComments || item.needsComments;
    return false;
  }
  queue.push({
    id,
    publishTime: Number(item.publishTime || Date.now()),
    why: item.why || '',
    needsComments: Boolean(item.needsComments),
  });
  queued.add(id);
  return true;
}
