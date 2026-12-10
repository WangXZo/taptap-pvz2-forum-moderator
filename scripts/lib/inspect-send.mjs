// 巡检的**触发**出口（2026-12-08 · v8 K1 / V8-1 重写）
//
// ## 职责变更（K1）
//
// 巡检只做三件事：
//   ① **判定**（漏回 / 说错 / 该收手，含意图与结论）
//   ② **触发 / 抑制**（产出 trigger 交给渠道；该收手就抑制）
//   ③ **库侧写入**（玩家纠正进 facts）
// **不自己对外发言** —— 发送一律交渠道（`plugins/inspect.mjs` → 统一发送层）。
//
// 为什么改：
//   原来这里 `dispatchMissed` / `dispatchWrong` 自己 `composeLlmReply` + `replyToComment`，
//   等于在巡检里**又造了一条发帖路径**（与各渠道并列的第二条），
//   后果：① 措辞用固定模板 `WRONG_TEXTS`（大哥 2026-12-07 B-5 已判死）；
//        ② 巡检与渠道各发各的 → 去环判据要维护两套；
//        ③ 巡检里带发送，就没法在 D1/D2 观察期「只判定不执行」地跑。
//
// ## 两条安全阀的去留（V8-2）
//
//   · **计数上限取消**（`inspectMaxPerRound` / `inspectMaxWrongPerRound` 不再生效）——
//     大哥 2026-12-07 B-2：安全靠**源头判据**（去环 A1/A2/A3 + 幂等去重 + 该收手），
//     不靠「每轮只做 2 条」这种数量闸（数量闸只会让该收的收不完，且掩盖判据本身坏了）。
//   · **发送前二次去重保留** —— 但它现在归渠道做（`plugins/inspect.mjs` 里查
//     `hasDoneEvent('inspect_reply')`），不再由巡检自己发完再记。
//
// 2026-11-30 原文保留在 git 历史；本文件是 v8 §一 V8-1 的实现。

import { initFacts, addFact, addSource } from './facts.mjs';

/**
 * 说错分支 → **意图**（K11：意图由巡检判定，措辞由渠道 LLM 生成）
 *
 * ★ 2026-12-07 大哥 B-5：`WRONG_TEXTS` 固定模板**作废** ——
 *   「道歉不能由模型自由发挥」的老理由不成立：巡检给**意图**，渠道结合上下文用 LLM 生成措辞，
 *   渠道**不得自行改意图**（判 A 就是道歉，判 C 就是降调讨论，判 E 就是停止回复）。
 *
 *   分支 → 意图：
 *     · A / B —— 库内能判我们错（或有更高置信的说法）→ `apologize`（道歉）
 *     · C     —— 库内与玩家冲突，两边都摆 → `discuss`（**不道歉**，降调讨论）
 *     · D     —— 库里没数据，玩家是唯一来源 → `apologize`（先认错 + 请补充细节）
 *     · E     —— 不是事实错（说太多/太啰嗦）→ `stop`（**不回复**，交给收手）
 */
export const INTENT_BY_BRANCH = {
  A: 'apologize',
  B: 'apologize',
  C: 'discuss',
  D: 'apologize',
  E: 'stop',
};

/**
 * 给渠道的**意图提示**（渠道生成措辞时必须遵守，不许改意图）
 * @param {string} intent  apologize | discuss | stop
 * @param {string} branch  A/B/C/D/E
 * @returns {string}
 */
export function intentHint(intent, branch = '') {
  const b = branch ? `（分支 ${branch}）` : '';
  if (intent === 'apologize') {
    return (
      `★ 意图：**道歉**${b} —— 承认上面那条答错了，说清哪点不对，谢谢对方纠正。\n` +
      `   · 不要甩锅给版本/官方/客服，不要承诺处理结果；\n` +
      `   · 认完就收，不要顺势再补一段长篇解释。`
    );
  }
  if (intent === 'discuss') {
    return (
      `★ 意图：**降调讨论，不道歉**${b} —— 我们记的和对方说的不一致，两边都摆出来。\n` +
      `   · **不许**认错（这条不是事实错，认错等于把对的说成错的）；\n` +
      `   · **不许**站队下结论；说明可能是版本/渠道差异，会再核。`
    );
  }
  return `★ 意图：**不回复** —— 这条只要收手，不要输出任何正文。`;
}

/**
 * 把玩家纠正写进库（准绳 §四「库侧自愈」/ §五 C·D「补充库内玩家纠正」）
 *
 * ★ 置信度**固定 50**（准绳 §五 细则 3）：
 *   玩家单方说 = 单一来源。不能因为「是我们自己纠正过的」就抬到 70/80 ——
 *   那样下一个人再来纠正又能抬一次，事实层就崩了。
 * ★ status='unverified'：玩家说法不等于事实，要等治理/合并流程核实。
 *
 * @returns {{ok:boolean, id?:string, reason?:string}}
 */
export function recordPlayerCorrection(
  db,
  { claim, commentId, postId = '', postUrl = '', authorId = '', confidence = 50 } = {},
  { enabled = true } = {}
) {
  if (!enabled) return { ok: false, reason: 'disabled' };
  const text = String(claim || '').trim();
  if (!db || !text) return { ok: false, reason: 'no_input' };
  if (!commentId) return { ok: false, reason: 'no_comment_id' };
  // ★ 天花板 50：不管调用方传什么，都不许超过「玩家单方来源」的上限
  const conf = Math.min(50, Number(confidence) || 50);
  // ★ 2026-11-30：**同一条评论不重复写库**。
  //   事故帖 874782910052305151 那条纠正在 15:06 / 15:37 / 16:09 被处理三次，
  //   每次都往 facts 写一遍（虽然 id 相同 upsert 覆盖，但 updatedAt 被刷、
  //   库里留下一条**误判**的纠正记录）。已存在就直接跳过。
  const id = `corr_${String(commentId).replace(/[^\w-]/g, '').slice(0, 24)}`;
  try {
    initFacts(db);
    const exists = db.prepare('SELECT id FROM facts WHERE id = ?').get(id);
    if (exists) return { ok: true, id, skipped: true };
    addFact(db, {
      id,
      name: text.slice(0, 40),
      type: 'correction',
      aliases: [],
      attrs: {
        claim: text,
        postId: String(postId || ''),
        commentId: String(commentId),
        authorId: String(authorId || ''),
      },
      provenance: { source: 'player_correction', confidence: conf, verifiedAt: null, corroborations: 0 },
      status: 'unverified',
    });
    addSource(db, id, { source: 'player_correction', url: postUrl || null, confidence: conf });
    return { ok: true, id };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

/**
 * 漏回 → **触发**（K1：巡检只触发，不发言）
 *
 * ★ 2026-12-08（V8-1）：本函数**不再发送**，只产出 trigger，交给渠道
 *   （`plugins/inspect.mjs`）去组答 + 发送。
 *
 * ★ 2026-12-08（V8-2）：**取消每轮数量上限**（原来 `inspectMaxPerRound` 默认 2）。
 *   大哥 B-2：安全靠源头判据（去环三道 + 幂等去重 + 该收手），不靠数量闸 ——
 *   数量闸只会让「该收的收不完」，还会掩盖「判据本身坏了」这个真问题。
 *
 * @param {object} o
 * @param {object} o.post    {id, title, url, text}
 * @param {Array}  o.missed  inspectPost().missed（只取 verdict==='reply'）
 * @returns {{triggers:Array, skipped:Array}}
 *   trigger = {postId, postUrl, commentId, level, parentId, intent:'answer', reason, source}
 */
export function buildMissedTriggers({ post = {}, missed = [], log = () => {} } = {}) {
  const out = { triggers: [], skipped: [] };
  const targets = (missed || []).filter((m) => m && m.verdict === 'reply');
  if (!targets.length) return out;

  for (const m of targets) {
    const commentId = String(m.commentId || '');
    if (!commentId) {
      out.skipped.push({ commentId: '', why: 'no_comment_id' });
      continue;
    }
    // ★ 父评论 id 语义（2026-11-30 修的真 bug，必须保住）：
    //   `replyToComment({commentId})` 的 commentId = 「楼中楼挂在谁下面」（父 id），
    //   **不是**「要回哪条评论」。
    //     · level 1（贴内回复）→ 挂在**那条回复**下面 → parentId = commentId
    //     · level 2（本身是楼中楼）→ 挂**同层** → parentId = m.parentId
    //   原来直接传 m.commentId → level 2 时发到错误位置。
    const level = Number(m.level || 1);
    const parentId = level <= 1 ? commentId : String(m.parentId || '');
    if (!parentId) {
      out.skipped.push({ commentId, why: 'no_parent_id' });
      log(`    [巡检·触发] 算不出挂载位置（level=${level}，无 parentId）→ 跳过 ${commentId}`);
      continue;
    }
    out.triggers.push({
      postId: String(post.id || ''),
      postUrl: String(post.url || ''),
      commentId,
      level,
      parentId,
      intent: 'answer',
      reason: m.reason || '漏回',
      source: m.source === 'stuck' ? 'stuck' : 'notify_missed',
      claim: '',
      branch: '',
    });
  }
  if (out.triggers.length) {
    log(`    [巡检·触发] 漏回 ${out.triggers.length} 条 → 交渠道补答（不设数量上限）`);
  }
  return out;
}

/**
 * **库侧写入**：把玩家纠正记进 facts（K1「巡检职责③」）
 *
 * ★★ 2026-12-08 大哥定：**写库与发不发言是两回事** ——
 *   本函数**不受 `selfHealEnabled` 限制**。D2/D1 观察期照常写。
 *   原来它被套在自愈闸里（和补发/道歉同一个 if），是错的：
 *   闸管的是「要不要对外说话」，不是「要不要留记录」。
 *   D2 不出手，但玩家的纠正不能因此丢掉 —— 丢了以后进 D3 也补不回来。
 *
 * ★ 置信度天花板 50（准绳 §五 细则 3）：玩家单方来源，不能因为「是我们自己纠正过的」抬高。
 *
 * ★★ 2026-12-08 大哥补：**如果涉及问题回答，也要更新答疑库 + 更新置信度**。
 *   这里只做「定位 + 交给 `applyCorrectionToQa`」；真正写答疑库的活全在
 *   `lib/qa-correct.mjs`（复用现有 splitClaims / mergeClaims / aggregateClaimConfidence）。
 *
 * @param {object} o
 * @param {object} [o.qa]  { entriesDir, question, apply } —— 给了才更新答疑库
 * @returns {Promise<{recorded:string[], skipped:Array, qa:Array}>}
 */
export async function recordInspectWrites({ post = {}, wrong = [], db = null, log = () => {}, qa = null } = {}) {
  const out = { recorded: [], skipped: [], qa: [] };
  const list = (wrong || []).filter((w) => w && w.commentId);
  if (!list.length) return out;

  // 答疑库更新器（惰性 import：没配 qa 就完全不加载，不增加启动开销）
  let applyQa = null;
  if (qa?.entriesDir) {
    try {
      const m = await import('./qa-correct.mjs');
      applyQa = m.applyCorrectionToQa;
    } catch (e) {
      log(`  [巡检·写库] 答疑库更新器加载失败（${e?.message || e}）→ 只写 facts`);
    }
  }

  for (const w of list) {
    if (!w || !w.commentId) continue;
    const commentId = String(w.commentId);
    const cc = w.correctedClaim || null;
    const claimText = String(cc?.text || w.claim || '').trim();

    // ① facts（受 correctLibrary 开关控制 —— 那是**写库**的开关，与「要不要发言」无关）
    if (db && w.correctLibrary !== false) {
      const rec = recordPlayerCorrection(
        db,
        {
          claim: claimText,
          commentId,
          postId: post.id,
          postUrl: (cc?.sources || [])[0] || post.url,
          authorId: w.authorId,
          confidence: cc?.confidence ?? 50,
        },
        { enabled: true }
      );
      if (rec.ok) {
        if (rec.skipped) {
          log(`    [巡检·写库] 玩家纠正已在库（${rec.id}）→ 不重复写`);
        } else {
          out.recorded.push(rec.id);
          log(`    [巡检·写库] 玩家纠正已入库（${rec.id}·置信 50）`);
        }
      } else if (rec.reason !== 'disabled') {
        out.skipped.push({ commentId, why: `record:${rec.reason}` });
      }
    } else if (w.correctLibrary === false) {
      out.skipped.push({ commentId, why: 'correct_library_off' });
    }

    // ② 答疑库 + 置信度（大哥 2026-12-08 补；E 分支不碰，由 qa-correct 内部判）
    if (applyQa && claimText) {
      try {
        const r = await applyQa({
          entriesDir: qa.entriesDir,
          claim: claimText,
          question: qa.question || '',
          postUrl: (cc?.sources || [])[0] || post.url,
          commentId,
          branch: w.branch,
          config: qa.config || {},
          log,
          apply: qa.apply !== false,
        });
        out.qa.push({ commentId, ...r });
      } catch (e) {
        log(`    [巡检·写库] 答疑库更新失败（${e?.message || e}）→ facts 已写，不影响`);
        out.qa.push({ commentId, ok: false, reason: `throw:${e?.message || e}` });
      }
    }
  }
  return out;
}

/**
 * 说错 → **触发**（K1：巡检只判定/触发，不发言）
 *
 * ★★ 2026-12-08（V8-1 / 大哥「写库与发言分开」）：
 *   本函数**只产出触发**，**不写库**（写库在 `recordInspectWrites`，不受自愈闸限制）。
 *   它自己**受 `selfHealEnabled` 闸限制**（闸管的是「要不要说」）。
 *
 * ★ 2026-12-07 大哥 B-5：`WRONG_TEXTS` 硬模板**作废**；
 *   意图由巡检判（A/B→道歉 · C→降调讨论 · D→道歉 · E→停止回复），
 *   措辞由渠道用 LLM 结合上下文生成，**渠道不得改意图**。
 * ★ 2026-12-08（V8-2）：**取消每轮数量上限**（原来 `inspectMaxWrongPerRound` 默认 1）。
 *
 * @returns {{triggers:Array, handled:Array, skipped:Array}}
 */
export function buildWrongTriggers({ post = {}, wrong = [], log = () => {} } = {}) {
  const out = { triggers: [], handled: [], skipped: [] };
  const list = (wrong || []).filter((w) => w && w.commentId);
  if (!list.length) return out;

  for (const w of list) {
    const commentId = String(w.commentId);

    // 意图（K11）
    const intent = INTENT_BY_BRANCH[w.branch] || '';
    if (!intent) {
      out.skipped.push({ commentId, why: `branch_none:${w.branch || '?'}` });
      continue;
    }
    // E 分支：不是事实错 → **不回复**，但要标 handled（否则每轮重复发现）
    if (intent === 'stop') {
      out.handled.push(commentId);
      log(`    [巡检·说错] E 分支（不是事实错）→ 不道歉，交收手`);
      continue;
    }

    // ★ 父评论 id 语义（与 buildMissedTriggers 同理，2026-11-30 修的真 bug）
    const level = Number(w.level || 1);
    const parentId = level <= 1 ? commentId : String(w.parentId || '');
    if (!parentId) {
      out.skipped.push({ commentId, why: 'no_parent_id' });
      log(`    [巡检·说错] 算不出挂载位置（level=${level}）→ 跳过 ${commentId}`);
      continue;
    }

    out.triggers.push({
      postId: String(post.id || ''),
      postUrl: String(post.url || ''),
      commentId,
      level,
      parentId,
      intent,
      branch: String(w.branch || ''),
      claim: String(w.claim || '').trim().slice(0, 80),
      reason: `说错·${w.branch || '?'}`,
      source: 'wrong',
    });
  }
  if (out.triggers.length) {
    log(`    [巡检·触发] 说错 ${out.triggers.length} 条 → 交渠道按意图回复（不设数量上限）`);
  }
  return out;
}

/**
 * 巡检**结论**（2026-12-08 大哥定：判定可以是「正常、无需处理」）
 *
 * 为什么要单独一个结论：
 *   原来巡检的输出只有「有发现」的三张清单（missed / wrong / stop），
 *   **「什么都没发现」这件事没有任何表示** —— 于是报告与判定样本都不写，
 *   指标 8/9（漏判率 / 误判率）**只有分子没有分母**，永远算不出来。
 *
 * 结论枚举：
 *   · `skipped`      —— 人工接手 / 主动跳过（不算「正常」，要单独能看见）
 *   · `stop`         —— 该收手（要抑制）
 *   · `needs_answer` —— 有漏回要补（要触发补答）
 *   · `wrong`        —— 有玩家纠正（要触发道歉 / 讨论）
 *   · `mixed`        —— 上面几种同时出现
 *   · **`normal`**   —— 🔴 **巡检无误、无需处理**：不触发、不抑制；**库侧照常留痕**
 *
 * @returns {{conclusion:'normal'|'skipped'|'stop'|'needs_answer'|'wrong'|'mixed', needsAction:boolean, note:string}}
 */
export function concludeInspect({ missed = [], wrong = [], wrongIgnored = [], stop = null, skipped = null } = {}) {
  if (skipped) {
    return { conclusion: 'skipped', needsAction: false, note: String(skipped) };
  }
  const needAnswer = (missed || []).some((m) => m && m.verdict === 'reply');
  const hasWrong = (wrong || []).length > 0;
  const hasStop = Boolean(stop?.shouldStop);
  const hit = [needAnswer, hasWrong, hasStop].filter(Boolean).length;

  if (!hit) {
    // ★ 正常：不触发、不抑制，但**要留痕**（样本/报告照写）
    const extra = (missed || []).length + (wrongIgnored || []).length;
    return {
      conclusion: 'normal',
      needsAction: false,
      note: extra ? `巡检无误（另有 ${extra} 条已按规则放过）` : '巡检无误，无需处理',
    };
  }
  if (hit > 1) return { conclusion: 'mixed', needsAction: true, note: '多种发现并存' };
  if (needAnswer) return { conclusion: 'needs_answer', needsAction: true, note: '有漏回待补' };
  if (hasWrong) return { conclusion: 'wrong', needsAction: true, note: '有玩家纠正待处置' };
  return { conclusion: 'stop', needsAction: true, note: String(stop?.why || '该收手') };
}