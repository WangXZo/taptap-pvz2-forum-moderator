// 巡检判定样本（2026-12-01 新增）—— D2 观察期的**可核对留痕**
//
// ## 为什么要有这个文件
//
// 准绳 §十三 给 D2 档定了两个通过标准：
//   · **漏接判定 ≥ 90%**
//   · **「说错」误判 ≤ 10%**
//
// 这两个数**必须有一个「真值」才能算**。但系统的真值只有一个人有：
// **人看一眼那条玩家评论，到底是不是在纠正我们。**
//
// 在有样本之前，这两个指标只能靠 `audit-real.mjs` 验「接线与否」——
// 而 2026-11-30 就发生过「接线全绿、实跑误道歉」的事故。
// 所以：**判定本身必须落成可核对的样本**，攒够一批才能算准确率。
//
// ## 落什么
//
// 每条判定一行 JSONL，含：
//   · **判定结论**（missed / wrong / wrongIgnored）与**理由**
//   · **原始文本**（玩家说了什么）—— 人核对时唯一需要的东西
//   · **上下文线索**（是不是回我们的、晚不晚于我们的发言、库内有没有数据）
//   · **该由人回答的问题**（这条到底算不算纠正？）
//
// ## 怎么用
//
// 1. D2 每 24h 攒一批（这个文件就是批）
// 2. 人（或大哥）逐条看，在 `verdict` 上标 `ok` / `false_positive` / `false_negative`
//    —— 三个字段留空表示「还没核对」
// 3. 跑 `node scripts/inspect-accuracy.mjs` 算准确率
//
// ## 隐私
//
// 只落**玩家评论正文**（截断 200 字）+ 作者名，不落作者 id、不落帖主信息。
// 这跟 `eval-candidates.jsonl` 的口径一致。

import { appendFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';

// ★ 2026-12-09（大哥）：样本里的原文**一律不截断**。
//   taptap CLI 的 getMoment/评论接口给的就是全文（旧接口 summary 才只给 200 字），
//   我们手上已有全文，却在这里切掉 = 标注人永远看不到关键那句，判不准。
import { resolve } from 'node:path';
import { SKILL_ROOT } from './paths.mjs';

export function sampleFile(config, d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const dir = config?.paths?.reportsDir
    ? String(config.paths.reportsDir).replace(/\{\{SKILL\}\}/g, SKILL_ROOT)
    : resolve(SKILL_ROOT, 'reports');
  return resolve(dir, `巡检判定样本-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`);
}

/**
 * 记一批巡检判定样本
 *
 * @param {object} o
 * @param {object} o.config
 * @param {object} o.post     {id, title, url}
 * @param {object} o.insp     inspectPost 的结果
 * @param {Date}   [o.date]
 * @returns {{file:string|null, count:number}}
 */
export function recordInspectSamples({ config, post = {}, insp = {}, date = new Date() }) {
  const rows = [];

  // ① 漏回判定
  for (const m of insp?.missed || []) {
    rows.push({
      ts: new Date().toISOString(),
      kind: 'missed',
      postId: String(post.id || ''),
      title: String(post.title || ''),
      // ★★ 2026-12-09（大哥）：**帖子上下文必须进样本** ——
      //   判「这条评论该不该回」离不开「帖子在说什么」（官方征集帖 vs 普通求助帖完全不同）。
      //   原来只存了截断 40 字的标题，标注人根本判不准。
      postTitle: String(post.title || ''),
      postText: String(post.text || ''),
      postImageText: String(post.imageText || ''),
      commentId: String(m.commentId || ''),
      author: String(m.author || ''),
      text: String(m.text || ''),
      // ★ 2026-12-09（大哥口径 A）：**父链上下文进样本** ——
      //   判「这条该不该回」时，父评论是谁说的（我们/别的玩家）是关键依据。
      parentId: m.parentId || null,
      parentText: String(m.parentText || ''),
      parentAuthor: String(m.parentAuthor || ''),
      parentIsOurs: Boolean(m.parentIsOurs),
      verdict: String(m.verdict || ''),
      source: String(m.source || ''),
      notify: m.notify?.verdict || '',
      replyKind: String(m.kind || ''),
      note: String(m.note || ''),
      // ★ 人要回答的问题
      review: '',
      humanLabel: '',
    });
  }

  // ② 说错判定（真判出来的 + 判出来「不成立」的，两边都要留）
  //    —— 误判可能出在任一侧：把补充判成纠正（假阳），或把纠正漏掉（假阴）
  for (const w of insp?.wrong || []) {
    rows.push({
      ts: new Date().toISOString(),
      kind: 'wrong',
      postId: String(post.id || ''),
      title: String(post.title || ''),
      // ★★ 2026-12-09（大哥）：**帖子上下文必须进样本** ——
      //   判「这条评论该不该回」离不开「帖子在说什么」（官方征集帖 vs 普通求助帖完全不同）。
      //   原来只存了截断 40 字的标题，标注人根本判不准。
      postTitle: String(post.title || ''),
      postText: String(post.text || ''),
      postImageText: String(post.imageText || ''),
      commentId: String(w.commentId || ''),
      author: String(w.author || ''),
      text: String(w.claim || ''),
      // ★ 2026-12-09（B）：**我们被纠正的那句**（LLM 组答/人工标注都要看）
      ourText: String(w.ourText || ''),
      parentId: w.parentId || null,
      verdict: String(w.branch || ''),
      branch: String(w.branch || ''),
      action: w.action?.apologize ? 'apologize' : w.action?.discuss ? 'discuss' : '',
      libHasData: Boolean(w.lib?.hasData),
      libAgrees: Boolean(w.lib?.agreesWithPlayer),
      note: String(w.why || ''),
      review: '',
      humanLabel: '',
    });
  }
  for (const w of insp?.wrongIgnored || []) {
    rows.push({
      ts: new Date().toISOString(),
      kind: 'wrong_ignored',
      postId: String(post.id || ''),
      title: String(post.title || ''),
      // ★★ 2026-12-09（大哥）：**帖子上下文必须进样本** ——
      //   判「这条评论该不该回」离不开「帖子在说什么」（官方征集帖 vs 普通求助帖完全不同）。
      //   原来只存了截断 40 字的标题，标注人根本判不准。
      postTitle: String(post.title || ''),
      postText: String(post.text || ''),
      postImageText: String(post.imageText || ''),
      commentId: String(w.commentId || ''),
      author: '',
      text: String(w.claim || ''),
      // ★ 2026-12-09（B）：**我们被纠正的那句**（LLM 组答/人工标注都要看）
      ourText: String(w.ourText || ''),
      parentId: w.parentId || null,
      verdict: 'ignored',
      tier: String(w.tier || ''),
      note: String(w.why || ''),
      review: '',
      humanLabel: '',
    });
  }

  // ③ 假阴候选：**玩家明明在跟我们说话，却被某个闸拦掉了**
  //
  //   ★ 2026-12-01 新增。为什么必须有这一档：
  //     前面 ①② 只记「机器判出来的」→ 算出来的是**精确率**（判出来的里对了多少）。
  //     但准绳 §十四 指标 8 是「**漏接判定 ≥ 90%**」，本质是**召回**（该判的里判出了多少）。
  //     只记判出来的，**判不出来的那些永远看不见** → 召回永远算不出来，D2 标准也就验不了。
  //
  //   限流：老帖的历史评论会大量命中 `not_pending`，每帖每轮最多记 `maxCandidates` 条，
  //   否则样本文件一天就爆掉。
  const maxCandidates = Number(insp?.maxCandidates ?? 10);
  for (const s of (insp?.candidates || []).slice(0, maxCandidates)) {
    rows.push({
      ts: new Date().toISOString(),
      kind: 'missed_skipped',
      postId: String(post.id || ''),
      title: String(post.title || ''),
      // ★★ 2026-12-09（大哥）：**帖子上下文必须进样本** ——
      //   判「这条评论该不该回」离不开「帖子在说什么」（官方征集帖 vs 普通求助帖完全不同）。
      //   原来只存了截断 40 字的标题，标注人根本判不准。
      postTitle: String(post.title || ''),
      postText: String(post.text || ''),
      postImageText: String(post.imageText || ''),
      commentId: String(s.commentId || ''),
      author: '',
      text: String(s.text || ''),
      // ★ 2026-12-09（A）：父链上下文
      parentId: s.parentId || null,
      parentText: String(s.parentText || ''),
      parentAuthor: String(s.parentAuthor || ''),
      parentIsOurs: Boolean(s.parentIsOurs),
      verdict: 'skipped',
      skipWhy: String(s.why || ''),
      note: s.why === 'already_replied' ? '机器认为我们已回过' : s.why === 'not_pending' ? '机器认为不是待处理' : String(s.why || ''),
      review: '',
      humanLabel: '',
    });
  }

  if (!rows.length) return { file: null, count: 0 };

  try {
    const f = sampleFile(config, date);
    mkdirSync(resolve(f, '..'), { recursive: true });
    // 同一条别重复写（巡检每轮都会看到同一条评论）
    const seen = new Set();
    if (existsSync(f)) {
      for (const line of readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
        try {
          const o = JSON.parse(line);
          seen.add(`${o.kind}|${o.postId}|${o.commentId}`);
        } catch {}
      }
    }
    let n = 0;
    for (const r of rows) {
      const k = `${r.kind}|${r.postId}|${r.commentId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      appendFileSync(f, JSON.stringify(r) + '\n');
      n++;
    }
    return { file: f, count: n };
  } catch (e) {
    // ★ 2026-12-01：**失败要带出来**，不能静默吞。
    //   原来这里 `catch { return {file:null,count:0} }` → 调用方看到 count=0
    //   就以为「这轮没有判定」→ **采样根本没落盘也没人知道**。
    //   静默失败比报错更坏：指标 8/9 会一直显示「没样本」，看不出是没人核对
    //   还是压根没写进去。
    return { file: null, count: 0, error: String(e?.message || e) };
  }
}
