// 「后补答案」补沉淀通道（2026-12-10，大哥口径：「Skill 流程里处理不了吗？」）
//
// ## 它要修的是一条**断链**，不是一个 bug 单点
//
// `collect.mjs` 的 2c 段本来就有「他人已回复 → 自动总结并沉淀」，但那**只在处理这一帖的
// 那一瞬间**生效。实测断链（帖 880067978626862669 · 童话的无尽僵王）：
//
//   12:36:18 首处理 → `[讨论] 官方 CLI：0 条一级 / 0 条子回复` → 评论是空的
//            → 判定 `no_need`（无需回复）→ 写进 post_record.qa_status
//   12:56 / 14:28 两条答案才陆续出现 → `stat.comments` 0 → 8
//   但：`watch.mjs` 入队判据里**没有「评论数变了」**（2026-12-06 为堵自我循环砍掉的，
//        曾有一条分享帖 10 小时被我们回了 29 次），而 `no_need` 又被 `post-records.mjs`
//        当终态（`QA_TERMINAL`）→ **永不重新入队**
//   ⇒ 2c 那段沉淀代码对这类帖**永远执行不到**，玩家的答案永远进不了答疑库。
//     于是每一条都得人工发现、人工补 —— 这就是「每次都要大哥提醒」的根因。
//
// ## 为什么这条通道不会再造成自我循环
//
// 当年事故的因果是：**我们自己发回复 → 评论数 +1、commented_time 刷新 → 重新入队 → 再回一条**。
// 本模块**压根不发评论**（不 import replier、不碰发送链路）→ 评论数只会因为**玩家**说话而变，
// 我们不发，就不会自己喂自己。这条边界是硬约束，改代码时别越过。
//
// ## 幂等怎么做
//
// 用 `post_comment_count`（就是 collect 里 setCommentCount 写的那张表）：
//   · 候选 = 记录里的评论数 c0 < 当前评论数 c1（真有人后补说话）
//   · 处理完（无论有没有沉淀出条目）都把 c1 写回去 → 下次只有**又有人说话**才会再触发
//   · 沉淀成功再额外落一条 `post_event(kind='digest')` 事件，防止同一帖重复入库
//
// ## 边界
//
//   · 只做 `no_need` / `manual` 两类（`replied` 的帖我们已经发过言，不该走补沉淀）
//   · 只写答疑库，**不改帖子状态、不发评论、不夸奖**
//   · 生成仍走 `buildQaEntry()`（同一个「有效回答」闸 + 排除自己评论），不另开一套判据

import { getMomentDetail } from './http.mjs';
import { createThreadSource } from './thread-source.mjs';
import { buildQaEntry, appendQaEntry } from './summarize.mjs';
import { refineConfidence } from './cross-check.mjs';
import { getCommentCount, setCommentCount } from './post-records.mjs';
import { logEvent, hasEvent } from './db.mjs';
import { statOf, saveUsage, entryKeyOf } from './usage.mjs';

/** 沉淀成功时落的事件名（幂等门之一） */
export const DIGEST_EVENT = 'digest';

/**
 * 该不该跑这一轮复查（按分钟节流）
 *
 * 为什么不用「每天整理一次」那套：这个缺口是「评论晚到」，等一天太迟；
 * 但每轮都跑又会白打接口（每帖 1 次读 + 可能 1 次拉评论）。
 * 折中：按 `catchup.everyMinutes`（默认 60）节流，状态记在 `usage.lastCatchupAt`。
 */
export function shouldCatchup(usage, { everyMinutes = 60, now = new Date() } = {}) {
  const every = Math.max(1, Number(everyMinutes) || 60) * 60000;
  const last = usage?.lastCatchupAt ? Date.parse(usage.lastCatchupAt) : 0;
  if (!last) return true;
  return now.getTime() - last >= every;
}

/** 本通道会看的终态 —— 我们**没发过言**的那些 */
export const CATCHUP_STATUSES = ['no_need', 'manual'];

/** 「又被永久拒绝一次」的计数事件（不收敛，只留痕） */
export const BLOCKED_EVENT = 'digest_blocked';

/**
 * 永久错误记满几次才收敛
 *
 * ★ 2026-12-11（大哥）：「记 2 次就收敛」
 *   一次「你无权执行此操作」可能是误判/权限抖动，给第二次机会；
 *   连续 2 次仍被拒 → 认定永久，落 digest 事件后彻底不再碰。
 */
export const PERMANENT_THRESHOLD = 2;

/** 这帖被永久拒绝过几次（读 post_event 计数） */
function blockedCount(db, postId) {
  try {
    const r = db
      .prepare("SELECT COUNT(*) AS c FROM post_event WHERE post_id = ? AND kind = ?")
      .get(String(postId), BLOCKED_EVENT);
    return Number(r?.c || 0);
  } catch {
    return 0;
  }
}

/**
 * 是不是**永久性**错误（这帖已删/无权访问）→ 重试没有意义
 *
 * ★ 2026-12-11：实测有一帖（《【跟着戴夫学画画】…第一百六》）接口永久返回
 *   `你无权执行此操作`，原来被当成临时失败 → **每 60 分钟白打一次 + 6s 退避重试**，
 *   21 小时里重试了 21 次，永远不会收敛。
 *   所以：永久错误 → 记一次 digest 事件（= 已处理）后彻底不再碰。
 */
export function isPermanentError(msg) {
  const s = String(msg || '');
  return /无权|无权限|不存在|已删除|已下线|审核不通过|does not exist|not[\s_-]?found|forbidden|\b403\b|\b404\b|\b410\b/i.test(
    s
  );
}

/** publish_time 兼容秒/毫秒两种单位 */
function toSec(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

/** 从 detail / feed 结构里抠出评论数（含楼中楼）—— 各处字段名不统一，统一在这里兜 */
export function extractCommentCount(det) {
  const m = det?.moment || det?.raw?.moment || det?.data?.moment || det;
  if (!m || typeof m !== 'object') return NaN;
  const candidates = [m.stat?.comments, m.comments_count, m.comment_count, det?.stat?.comments];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
}

/**
 * 列出「该补沉淀」的候选帖（纯读库，不联网）
 *
 * @param {object} o
 * @param {object} o.db
 * @param {number} [o.maxAgeDays=7] 只看最近几天的帖（0 = 不限）
 * @param {number} [o.limit=10]
 * @param {string} [o.onlyPost] 只查这一条（人工指定 id 时用）
 * @returns {Array<{id,title,qaStatus,publishTime,prevCount}>}
 */
export function listCatchupCandidates({ db, maxAgeDays = 7, limit = 10, onlyPost = null } = {}) {
  if (!db) return [];
  let rows = [];
  try {
    if (onlyPost) {
      rows = db
        .prepare('SELECT id,title,qa_status,publish_time FROM post_record WHERE id = ?')
        .all(String(onlyPost));
    } else {
      rows = db
        .prepare(
          `SELECT id,title,qa_status,publish_time FROM post_record
             WHERE qa_status IN (${CATCHUP_STATUSES.map(() => '?').join(',')})
             ORDER BY updated_at DESC LIMIT 500`
        )
        .all(...CATCHUP_STATUSES);
    }
  } catch {
    return [];
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const out = [];
  for (const r of rows) {
    const pt = toSec(r.publish_time);
    if (!onlyPost && maxAgeDays > 0 && pt && nowSec - pt > maxAgeDays * 86400) continue;
    // 已经沉淀过 → 不再碰（幂等门之一；另一个门是评论数）
    if (hasEvent(db, r.id, DIGEST_EVENT)) continue;
    out.push({
      id: String(r.id),
      title: r.title || '',
      qaStatus: String(r.qa_status || ''),
      publishTime: pt,
      prevCount: getCommentCount(db, r.id),
    });
  }
  return out.slice(0, Math.max(1, Number(limit) || 10));
}

/**
 * 跑一轮补沉淀
 *
 * @param {object} o
 * @param {object} o.config
 * @param {object} o.db
 * @param {object} [o.state]  用于写 learnedQa（与 collect 的判据保持一致）
 * @param {Array}  [o.qa]     现有答疑库（传给 buildQaEntry / refineConfidence 做去重与交叉校验）
 * @param {object} [o.usage]
 * @param {Function} [o.log]
 * @param {boolean} [o.dryRun] true = 只预演，不写库、不改记录
 * @param {number} [o.limit]
 * @param {string} [o.onlyPost]
 * @param {Function} [o.threadSourceFactory] 测试注入（默认 createThreadSource）
 * @param {Function} [o.detailFn]            测试注入（默认 getMomentDetail）
 * @returns {Promise<{candidates:number,checked:number,grew:number,added:number,skipped:number,items:Array}>}
 */
export async function runDigestCatchup({
  config = {},
  db = null,
  state = null,
  qa = [],
  usage = null,
  log = () => {},
  dryRun = false,
  limit = 10,
  onlyPost = null,
  threadSourceFactory = null,
  detailFn = null,
  appendFn = null, // 测试注入：默认 appendQaEntry（避免测试触发 LLM 拆要点）
} = {}) {
  const st = { candidates: 0, checked: 0, grew: 0, added: 0, skipped: 0, permanent: 0, items: [] };
  const cands = listCatchupCandidates({
    db,
    maxAgeDays: Number(config?.catchup?.maxAgeDays ?? 7),
    limit,
    onlyPost,
  });
  st.candidates = cands.length;
  if (!cands.length) return st;

  const detail = detailFn || ((id) => getMomentDetail(id, { config }));
  const makeSource = threadSourceFactory || ((o) => createThreadSource(o));

  for (const c of cands) {
    st.checked++;
    const label = `《${String(c.title || c.id).slice(0, 20)}》`;

    // ① 当前评论数（1 次读接口；判「玩家是不是后来又说话了」）
    let cur = NaN;
    try {
      const det = await detail(c.id);
      cur = extractCommentCount(det);
    } catch (e) {
      const msg = e?.message || String(e);
      if (isPermanentError(msg)) {
        // 永久不可访问：先记一次「被拒」，记满 PERMANENT_THRESHOLD 次才收敛（大哥 2026-12-11）
        try {
          logEvent(db, c.id, BLOCKED_EVENT, { stage: 'detail', error: msg });
        } catch {
          /* 留痕失败不影响判断 */
        }
        const hits = blockedCount(db, c.id);
        if (hits >= PERMANENT_THRESHOLD) {
          try {
            logEvent(db, c.id, DIGEST_EVENT, { skipped: 'permanent', error: msg, attempts: hits });
          } catch {
            /* 忽略 */
          }
          log(`  [补沉淀] ${label} 永久不可访问（第 ${hits} 次：${msg}）→ 收敛，不再重试`);
          st.permanent = (st.permanent || 0) + 1;
        } else {
          log(`  [补沉淀] ${label} 永久不可访问（第 ${hits}/${PERMANENT_THRESHOLD} 次：${msg}）→ 再给一次机会`);
        }
        st.skipped++;
        continue;
      }
      log(`  [补沉淀] ${label} 取评论数失败（${msg}）→ 跳过（下轮再试）`);
      st.skipped++;
      continue;
    }
    if (!Number.isFinite(cur)) {
      log(`  [补沉淀] ${label} 评论数字段缺失 → 跳过（不猜）`);
      st.skipped++;
      continue;
    }
    if (c.prevCount != null && cur <= c.prevCount) {
      st.skipped++; // 没人再说话，静默跳过（不刷日志）
      continue;
    }
    st.grew++;

    // ② 拉评论（CLI 优先、失败回退旧接口）
    const src = makeSource({ cli: null, config, log: () => {} });
    let comments = [];
    try {
      const loaded = await src.load({ momentId: c.id, limit: 30 });
      comments = loaded?.comments || [];
    } catch (e) {
      const msg = e?.message || String(e);
      if (isPermanentError(msg)) {
        // 永久不可访问：先记一次「被拒」，记满 PERMANENT_THRESHOLD 次才收敛（大哥 2026-12-11）
        try {
          logEvent(db, c.id, BLOCKED_EVENT, { stage: 'comments', error: msg });
        } catch {
          /* 留痕失败不影响判断 */
        }
        const hits = blockedCount(db, c.id);
        if (hits >= PERMANENT_THRESHOLD) {
          try {
            logEvent(db, c.id, DIGEST_EVENT, { skipped: 'permanent', error: msg, attempts: hits });
          } catch {
            /* 忽略 */
          }
          log(`  [补沉淀] ${label} 永久不可访问（第 ${hits} 次：${msg}）→ 收敛，不再重试`);
          st.permanent = (st.permanent || 0) + 1;
        } else {
          log(`  [补沉淀] ${label} 永久不可访问（第 ${hits}/${PERMANENT_THRESHOLD} 次：${msg}）→ 再给一次机会`);
        }
        st.skipped++;
        continue;
      }
      log(`  [补沉淀] ${label} 拉评论失败（${msg}）→ 跳过（下轮再试）`);
      st.skipped++;
      continue;
    }
    if (!comments.length) {
      st.skipped++;
      if (!dryRun) setCommentCount(db, c.id, cur);
      continue;
    }

    // ③ 生成条目（同一个「有效回答」闸，并且排除我们自己的评论）
    const post = {
      id: c.id,
      title: c.title,
      text: c.title,
      url: `https://www.taptap.cn/moment/${c.id}`,
      publishTime: c.publishTime,
    };
    const entry = buildQaEntry({
      post,
      comments,
      myUserId: config?.myUserId || '',
      signature: config?.reply?.signature || '',
      known: qa,
    });
    if (!entry) {
      st.skipped++;
      log(`  [补沉淀] ${label} 评论里没有可用答案 → 跳过`);
      if (!dryRun) setCommentCount(db, c.id, cur);
      continue;
    }

    // ④ 语义交叉校验（官方/已有条目一致 → 复用它更高的可信度）；失败不影响入库
    try {
      const cc = await refineConfidence({ config, entry, known: qa, log: () => {} });
      if (cc && cc.confidence != null) entry.confidence = cc.confidence;
      if (cc?.note) entry.crossNote = cc.note;
    } catch {
      /* 用初判 */
    }

    if (dryRun) {
      st.items.push({ id: c.id, question: entry.question, confidence: entry.confidence, dry: true });
      log(`  [补沉淀·预演] ${label} → 《${entry.question}》 ${entry.confidence}%`);
      continue;
    }

    // ⑤ 只写答疑库 —— 不发评论、不改帖子状态
    try {
      const append = appendFn || appendQaEntry;
      const r = await append(config.paths.qaFile, entry);
      if (r.added) {
        st.added++;
        const us = statOf(usage, entryKeyOf(entry.question), { source: entry.source });
        us.createdAt = new Date().toISOString();
        await saveUsage(config.paths.usageFile, usage);
        if (state?.posts?.[c.id]) state.posts[c.id].learnedQa = true;
        try {
          logEvent(db, c.id, DIGEST_EVENT, { question: entry.question });
        } catch {
          /* 事件失败不影响入库 */
        }
        log(`  [补沉淀] 《${entry.question}》 ← 摘自 ${entry.fromAuthor}`);
        st.items.push({ id: c.id, question: entry.question, added: true });
      } else {
        st.skipped++;
        st.items.push({ id: c.id, question: entry.question, added: false });
      }
    } catch (e) {
      st.skipped++;
      log(`  [补沉淀] ${label} 写入失败（${e?.message || e}）`);
    }

    // 无论成败都把「这次看到的评论数」写回 → 下次只有新发言才会再触发
    setCommentCount(db, c.id, cur);
  }

  return st;
}