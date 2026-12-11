// 评价守值的「时间窗口」与「重复内容」判据（纯函数，零 IO，便于测试）
//
// ## 为什么要改（2026-12-11，大哥口径）
//
// 原来的采集靠 `from` 偏移游标一路往历史深处翻：
//   · 每轮推进 1 页 → 一圈 990 页 × 2 分钟 ≈ 33 小时；
//   · 接口 `from` 上限实测 9900（9910 起 400），**更老的评价永远扫不到**；
//   · 深翻历史对「账号丢失/存档丢失」专项值守几乎没有价值 —— 那类评价只出现在近期。
//
// 大哥的定法（原文）：
//   「处理设置时间窗口，只处理 10 分钟~7 天。（10 分钟内、超过 7 天不处理。这个放配置可能会改）
//     不重复处理、即回复发送中包含相似相同内容（与我们的内容）不再重复处理。」
//
// 于是：
//   ① **时间窗口**：`minAgeMinutes`（默认 10，太新不动）~ `maxAgeDays`（默认 7，太旧不追）；
//      两个值都进配置（`review.accountLost.window`），随时可改。
//   ② **按时间停翻**：因为列表是 `sort=new`（时间递减），一旦某页最新一条都早于下限，
//      后面的页只会更早 → 直接停，不再靠 from 上限去撞 400。
//   ③ **重复内容**：该评价下已有我们的回复（内容相同/高度相似）→ 不再处理。

/** 默认窗口：10 分钟 ~ 7 天 */
export const DEFAULT_WINDOW = { minAgeMinutes: 10, maxAgeDays: 7 };

/**
 * publish_time 兼容秒/毫秒（不同接口给的单位不一致）
 * @returns {number} 秒；0 表示未知
 */
export function toSec(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

/**
 * 这条评价落在窗口的哪一边
 *
 * @param {number} publishTime 发布时间（秒或毫秒）
 * @param {number} nowMs       当前时间（毫秒）
 * @param {object} [win]       {minAgeMinutes, maxAgeDays}
 * @returns {'ok'|'too_new'|'too_old'|'unknown'}
 *   unknown = 拿不到发布时间（**不当成 ok**，由调用方决定是否跳过，不猜）
 */
export function windowState(publishTime, nowMs = Date.now(), win = DEFAULT_WINDOW) {
  const pt = toSec(publishTime);
  if (!pt) return 'unknown';
  const nowSec = Math.floor(Number(nowMs) / 1000);
  const minAgeSec = Math.max(0, Number(win?.minAgeMinutes ?? DEFAULT_WINDOW.minAgeMinutes)) * 60;
  const maxAgeSec = Math.max(0, Number(win?.maxAgeDays ?? DEFAULT_WINDOW.maxAgeDays)) * 86400;
  const age = nowSec - pt;
  if (age < minAgeSec) return 'too_new';
  if (maxAgeSec > 0 && age > maxAgeSec) return 'too_old';
  return 'ok';
}

/** 归一化：去掉所有空白 + 常见标点，便于比对「是不是同一段话」 */
export function normForCompare(s) {
  return String(s || '')
    .replace(/\[\s*表情_[^\]]*\]/g, '') // 表情标记
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。、！？；：“”‘’（）()【】「」…—\-~·,.!?;:"'`]/g, '')
    .toLowerCase();
}

/** 字符 bigram 集合 */
function bigrams(s) {
  const out = new Set();
  const t = String(s || '');
  if (t.length < 2) {
    if (t) out.add(t);
    return out;
  }
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

/** bigram Dice 相似度（0~1） */
export function similarity(a, b) {
  const A = bigrams(normForCompare(a));
  const B = bigrams(normForCompare(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return (2 * inter) / (A.size + B.size);
}

/**
 * 这条评价下**是不是已经有我们发的回复**（相同或高度相似）
 *
 * 两道判据（任一命中就算「已回过」）：
 *   ① 包含：已有回复里包含我们正文的前 `probe` 个非空字符（沿用项目里 pickReviewComment 的口径）
 *   ② 相似：bigram Dice ≥ threshold（默认 0.8）—— 挡住「改了标点/少一个字」的重发
 *
 * @param {object} o
 * @param {Array}  o.comments  该评价下的回复列表（by-review 或 preview 都行）
 * @param {string} o.ourText   我们准备发/已发的正文（**不含签名**，签名另行判断）
 * @param {string} [o.signature=''] 我们的签名（带签名的一律算我们发的）
 * @param {number} [o.probe=12]
 * @param {number} [o.threshold=0.8]
 * @returns {{duplicated:boolean, why:string, hitId?:any, sim?:number}}
 */
export function findDuplicateReply({ comments = [], ourText = '', signature = '', probe = 12, threshold = 0.8 } = {}) {
  const list = Array.isArray(comments) ? comments : [];
  if (!list.length) return { duplicated: false, why: 'no_comments' };

  const ourNorm = normForCompare(ourText);
  const needle = ourNorm.slice(0, Math.max(1, Number(probe) || 12));
  const sigNorm = normForCompare(signature);

  for (const c of list) {
    // 评论正文：兼容几种形状（纯文本 / contents.text / contents.json 富文本）
    const body = String(
      c?.text ??
        c?.contents?.text ??
        (Array.isArray(c?.contents?.json) ? c.contents.json.map((x) => x?.text || '').join('') : '') ??
        c?.content ??
        ''
    );
    const nb = normForCompare(body);
    if (!nb) continue;
    const id = c?.id ?? c?.id_str;

    if (sigNorm && nb.includes(sigNorm)) return { duplicated: true, why: 'our_signature', hitId: id };
    if (needle && nb.includes(needle)) return { duplicated: true, why: 'contains_head', hitId: id };

    const sim = similarity(ourNorm, nb);
    if (sim >= threshold) return { duplicated: true, why: 'similar', hitId: id, sim: Number(sim.toFixed(3)) };
  }
  return { duplicated: false, why: 'no_match' };
}