// 玩家纠正 → 更新**答疑库**与**置信度**（2026-12-08 大哥定）
//
// ## 口径（大哥原话，逐条落实现）
//
//   1. 「玩家纠正，如果涉及问题回答，也需要更新答疑库，与更新置信度」
//   2. 「匹配不到 → **新建一条待核条目**，并标记（方便事后治理）」
//   3. 「按四分支区分，还有置信的更新、**答疑要点拆分合并，需要使用 skill 现有逻辑**」
//   4. 「**不取代**；需要**拆分要点**；**冲突要点需要降低置信度 30**」
//
// ## 一个机制都不新造 —— 全部复用现成轮子
//
//   · 拆分要点   → `lib/qa-split.mjs` 的 `splitClaims`（**不让模型给置信度**）
//   · 初判置信度 → `lib/qa-split.mjs` 的 `seedClaimConfidence`（按来源性质：单方来源 50）
//   · 合并要点   → `lib/qa-merge.mjs` 的 `mergeClaims`（异义**新增不覆盖**、同义并来源并重算）
//   · 冲突降级   → `lib/qa-entry.mjs` 的 `aggregateClaimConfidence`：
//                  `negative > 0` → `CONF.PENDING = 30`（这就是大哥记的「冲突降 30」）
//   · 条目读写   → `lib/qa-entry.mjs` 的 `readAllEntries` / `writeEntryFile` / `renderEntryFile`
//   · 待核标记   → 条目 frontmatter `pending: true`（本轮新增字段，向后兼容）
//
// ## 为什么「不取代」
//
//   大哥明确不取代。旧说法**永远留着**（不标 `superseded`），只把**置信度降到 30**。
//   这样：答题时 `verify.tierOf` 把 <50 判为「低 → 弃答」，错的旧说法自然不被拿去答；
//   但它还在库里，人能看见「原来我们这么说过、后来被玩家纠正了」。
//
// ## 四分支怎么区分
//
//   · A / B —— 库内能判我们错（或有更高置信的说法）→ 旧要点降 30（标记冲突）
//   · D     —— 库里没数据、玩家是唯一来源 → **没有可降的旧要点**，新增玩家说法（50）
//   · C     —— 库内与玩家冲突，两边都摆 → 旧要点降 30（不选边，都降）
//   · E     —— 不是事实错 → **完全不碰答疑库**
//
// 置信度铁律：玩家单方来源 → **天花板 50**，任何分支都不许抬高。

import {
  readAllEntries,
  writeEntryFile,
  aggregateClaimConfidence,
  validClaimsOf,
  slugId,
  CONF,
} from './qa-entry.mjs';
import { claimSimilarity, claimCandidates, normQuestion, dice } from './qa-merge.mjs';
import { splitClaims, seedClaimConfidence } from './qa-split.mjs';

/** 玩家纠正涉及的分支里，哪些要动答疑库（E 不动） */
const QA_BRANCHES = new Set(['A', 'B', 'C', 'D']);

/** 找条目时的字面相似度门槛（与 mergeClaims 同口径） */
const ENTRY_THRESHOLD = 0.45;

/**
 * 在答疑库里找「这条纠正针对的是哪一条问答」
 *
 * 两条线索，取最高分：
 *   ① `question` 直接给（玩家纠正时往往能带出原问法）→ 与 entry.question 比
 *   ② 用纠正内容去比每个 entry 的问法**和它的要点正文**（玩家常常是顺着答案说的）
 *
 * @returns {{entry:object, sim:number, how:string}|null}
 */
export function findEntryForClaim(entries, { claim = '', question = '' } = {}) {
  const text = String(claim || '').trim();
  const q = String(question || '').trim();
  if (!entries?.length) return null;

  let best = null;
  for (const e of entries) {
    // ① 问法线索
    if (q) {
      const sim = Math.max(dice(normQuestion(q), normQuestion(e.question)), claimSimilarity(q, e.question || ''));
      if (sim >= ENTRY_THRESHOLD && (!best || sim > best.sim)) best = { entry: e, sim, how: 'question' };
    }
    // ② 内容线索：比问法 + 比要点
    if (text) {
      const simQ = claimSimilarity(text, e.question || '');
      if (simQ >= ENTRY_THRESHOLD && (!best || simQ > best.sim)) best = { entry: e, sim: simQ, how: 'question' };
      const cands = claimCandidates(text, validClaimsOf(e.claims || []), { threshold: ENTRY_THRESHOLD, limit: 1 });
      if (cands.length && (!best || cands[0].sim > best.sim)) {
        best = { entry: e, sim: cands[0].sim, how: 'claim' };
      }
    }
  }
  return best;
}

/**
 * 把玩家纠正落进答疑库（更新要点 + 更新置信度）
 *
 * @param {object} o
 * @param {string} o.entriesDir   答疑库条目目录（`collab.entriesDir` / `qaEntriesDirOf()`）
 * @param {string} o.claim        玩家的说法（原文）
 * @param {string} [o.question]   对应问法（有就用它定位条目，更准）
 * @param {string} [o.postUrl]    来源链接（进要点 sources + 条目 source）
 * @param {string} [o.commentId]  评论 id（新建条目时编 id 用）
 * @param {string} [o.branch]     四分支 A/B/C/D/E
 * @param {object} [o.config]
 * @param {Function} [o.log]
 * @param {Function} [o.splitClaimsImpl] 注入拆分实现（测试用）
 * @param {boolean} [o.apply]     false = 只算不写（dry-run / 测试）
 * @returns {Promise<{ok:boolean, reason?:string, entryId?:string, created?:boolean,
 *                    how?:string, sim?:number, claimsAdded?:number, lowered?:string[],
 *                    split?:boolean, confidence?:number}>}
 */
export async function applyCorrectionToQa({
  entriesDir = '',
  claim = '',
  question = '',
  postUrl = '',
  commentId = '',
  branch = '',
  config = {},
  log = () => {},
  splitClaimsImpl = null,
  apply = true,
  now = new Date(),
} = {}) {
  const text = String(claim || '').trim();
  if (!text) return { ok: false, reason: 'no_claim' };
  if (!entriesDir) return { ok: false, reason: 'no_entries_dir' };
  // E 分支：不是事实错 → 不碰答疑库
  if (!QA_BRANCHES.has(String(branch || ''))) {
    return { ok: false, reason: `branch_skip:${branch || '?'}` };
  }

  // ── ① 拆要点（用现有逻辑；拆不出来整段当一条，如实标 split:false）──
  const splitter = splitClaimsImpl || splitClaims;
  let claims = [{ text, confidence: 50, sources: postUrl ? [postUrl] : [] }];
  let split = false;
  try {
    const r = await splitter({
      answer: text,
      question: question || '',
      config: config?.llm || {},
      log,
    });
    const list = (r?.claims || [])
      .map((c) => ({ text: String(c.text || '').trim(), sources: postUrl ? [postUrl] : [] }))
      .filter((c) => c.text);
    if (list.length > 1) {
      claims = list;
      split = true;
    }
  } catch (e) {
    log(`  [纠正·答疑库] 拆要点失败（${e?.message || e}）→ 整段入库（split:false）`);
  }
  // 初判置信度：按来源性质（单方来源 → 50），**不给模型定**
  claims = seedClaimConfidence(claims, { source: postUrl || null, manual: false });
  // 铁律：玩家单方来源天花板 50
  claims = claims.map((c) => ({ ...c, confidence: Math.min(50, Number(c.confidence ?? 50) || 50) }));

  // ── ② 定位条目 ──
  let entries = [];
  try {
    entries = await readAllEntries(entriesDir);
  } catch (e) {
    return { ok: false, reason: `read_failed:${e?.message || e}` };
  }
  const hit = findEntryForClaim(entries, { claim: text, question });

  // ── ③-A 匹配不到 → **新建待核条目**（带 pending 标记，方便事后治理）──
  if (!hit) {
    const p = (n) => String(n).padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
    const q = String(question || text).slice(0, 60);
    const newEntry = {
      // id 用 slugId(问法)；撞车时由 writeEntryFile 的 overwrite:false 暴露出来
      id: slugId(q),
      question: q,
      keywords: [],
      version: '通用',
      confidence: null,
      updated: dateStr,
      source: postUrl || '',
      author: 'player_correction',
      split,
      // ★ 待核标记：机器新建 + 玩家单方来源，必须人/治理流程核实后才算正式条目
      pending: true,
      claims,
    };
    if (apply) {
      try {
        await writeEntryFile(entriesDir, newEntry, { overwrite: false });
      } catch (e) {
        return { ok: false, reason: `write_failed:${e?.message || e}` };
      }
    }
    log(
      `  [纠正·答疑库] 匹配不到对应问答 → 新建**待核条目** ${newEntry.id}` +
        `（${claims.length} 条要点·置信 50·pending）`
    );
    return {
      ok: true,
      entryId: newEntry.id,
      created: true,
      how: 'new',
      claimsAdded: claims.length,
      lowered: [],
      split,
      confidence: 50,
    };
  }

  // ── ③-B 命中 → 合并要点（现有逻辑）+ 冲突降 30（现有逻辑）──
  const entry = { ...hit.entry, claims: (hit.entry.claims || []).map((c) => ({ ...c, sources: [...(c.sources || [])] })) };
  const beforeTexts = new Set(validClaimsOf(entry.claims).map((c) => c.text));
  const lowered = [];

  // 找「这次纠正针对的旧要点」：按内容相似度最高那条
  const target = (claimCandidates(text, validClaimsOf(entry.claims), { threshold: ENTRY_THRESHOLD, limit: 1 }) || [])[0];

  // 新增/合并（异义新增不覆盖、同义并来源并重算）
  const { mergeClaims } = await import('./qa-merge.mjs');
  const merged = await mergeClaims(entry.claims, claims, {
    threshold: ENTRY_THRESHOLD,
    // ★ 大哥定「不取代」→ 传 false，旧说法不标 superseded
    supersededEntries: false,
  });
  entry.claims = merged.claims;

  // ★ 冲突要点**降低置信度 30**（用现有 `negative` → aggregateClaimConfidence 返回 CONF.PENDING）
  //   谁算「冲突要点」：
  //     · A/B/C → 这次纠正指向的那条旧要点（内容最像的那条）标冲突
  //     · D     → 库里没数据，没有可降的旧要点
  if (String(branch) !== 'D') {
    const targetText = target?.claim?.text;
    for (const c of entry.claims) {
      const isTarget = targetText ? c.text === targetText : false;
      // 只降「旧要点」——本次新加进来的（不在 beforeTexts 里）不降
      if (!isTarget || !beforeTexts.has(c.text)) continue;
      c.negative = Number(c.negative || 0) + 1;
      c.confidence = aggregateClaimConfidence(c, { official: false }); // negative>0 → 30
      if (c.confidence !== CONF.PENDING) c.confidence = CONF.PENDING; // 兜底：确保是 30
      lowered.push(c.text.slice(0, 24));
    }
  }

  // 其余要点：**只重算被这次合并碰过的**（`merged.hits`），不要全表重算 ——
//   全表重算会把「原本 80（>3 渠道且 ≥3 确认）」按当前 sources 数算回 70，
//   等于偷偷改了别人的置信度（实测踩到过）。
  const touched = new Set((merged.hits || []).map((c) => c));
  for (const c of entry.claims) {
    if (!touched.has(c)) continue;
    if (lowered.some((l) => c.text.startsWith(l))) continue;
    c.confidence = aggregateClaimConfidence(c, { official: false });
  }

  // 条目级：有来源 → 记为自动沉淀；更新日期
  const p = (n) => String(n).padStart(2, '0');
  entry.updated = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  if (!entry.source && postUrl) entry.source = postUrl;
  entry.split = entry.split === true || split;

  if (apply) {
    try {
      await writeEntryFile(entriesDir, entry, { overwrite: true });
    } catch (e) {
      return { ok: false, reason: `write_failed:${e?.message || e}` };
    }
  }

  const added = entry.claims.filter((c) => !beforeTexts.has(c.text)).length;
  log(
    `  [纠正·答疑库] ${entry.id}（按${hit.how}匹配 ${hit.sim?.toFixed(2)}）` +
      `→ 要点 +${added}${lowered.length ? ` · 冲突降 30 的旧要点 ${lowered.length} 条` : ''}` +
      `${split ? ' · 已拆要点' : ''}`
  );
  return {
    ok: true,
    entryId: entry.id,
    created: false,
    how: hit.how,
    sim: hit.sim,
    claimsAdded: added,
    lowered,
    split,
    confidence: 50,
  };
}