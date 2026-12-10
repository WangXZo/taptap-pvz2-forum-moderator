// 库内核实：「说错」四分支判定的库内事实来源
//
// ## 为什么要有这个
//
// 准绳 §五 要求「说错」必须走四分支（A/B/C/D/E）判定，而四分支需要**库内事实**：
//   · 库里有没有相关资料（libHasData）
//   · 库里的说法与玩家一致吗（libAgreesWithPlayer）
//   · 库里的说法与玩家冲突吗（libHasConflict）
//
// 之前 self-heal.mjs 只做「提取纠正」，四分支判定从来没被调用过 ——
// 「说错」闭环其实是空的，D2 验收标准里的「说错误判 ≤ 10%」根本没东西可测。
//
// ## 判定策略（★ 故意保守）
//
// 宁可落到 **C（不道歉 + 降调讨论）**，也不要误判成 **B（道歉 + 补库）**：
//   · 判成 B 而其实没错 → **乱道歉**，玩家体验最差（比漏回严重得多）
//   · 判成 C 而其实一致 → 只是不认错，代价小
// 所以「一致」的判定只用**字面包含**这种硬证据；只要拿不准就判成冲突（→C）。
//
// ## 置信度
//
// 玩家单方说 = 单一来源 = 50（准绳 §五 细则 3）。
// 本模块**不**抬高置信度，它只回答「库内有没有、冲不冲突」。

/** 停用词：这些词做匹配没有区分度 */
const STOP = new Set(
  ('的了是我你他她它吗呢吧啊呀哦在有和就都也不没很还这那什么怎么为什么如何哪个可以能不能' +
    '请问一下帮帮忙这个那个不是没有就是而且但是所以因为如果然后已经还是一下知道大家' +
    '游戏植物僵尸关卡大佬新人小白谢谢问题回复应该实际真的好像感觉出现就是时候')
    .split('')
);

/**
 * 从一段话里抽出用于检索的关键词
 *
 * 中文没有空格分词，这里用「2~3 字滑窗」抽候选，再用停用词过滤。
 * 宁多勿少 —— 命中数是后面打分的基础。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function lookupTokens(text) {
  const s = String(text || '').replace(/[，。！？、：；""''（）()【】\[\]\s,.!?;:]+/g, ' ');
  const out = new Set();
  for (const seg of s.split(' ')) {
    if (seg.length < 2) continue;
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= seg.length; i++) {
        const w = seg.slice(i, i + n);
        if (STOP.has(w)) continue;
        out.add(w);
      }
    }
  }
  return [...out];
}

/**
 * 做库内核实
 *
 * @param {Array} qa 答疑库条目（{question, answer, ...}）
 * @param {object} [o]
 * @param {Array} [o.facts] 资料库条目（可选，同形状）
 * @returns {(claim:string) => {libHasData:boolean, libAgreesWithPlayer:boolean, libHasConflict:boolean, entry?:object}}
 */
export function makeLibLookup(qa = [], o = {}) {
  const facts = Array.isArray(o.facts) ? o.facts : [];
  const pool = [...(qa || []), ...facts];

  return function lookupLib(claim) {
    const c = String(claim || '').trim();
    const empty = { libHasData: false, libAgreesWithPlayer: false, libHasConflict: false, entry: null };
    if (!c || !pool.length) return empty;

    const toks = lookupTokens(c);
    if (!toks.length) return empty;

    // 找最相关的一条：命中关键词越多越相关
    let best = null;
    let bestHits = 0;
    for (const e of pool) {
      const q = String(e?.question || '');
      const a = String(e?.answer || '');
      const hay = `${q}\n${a}`;
      let hits = 0;
      for (const t of toks) if (hay.includes(t)) hits++;
      if (hits > bestHits) {
        bestHits = hits;
        best = { q, a, id: e?.id || null };
      }
    }

    // 命中门槛：至少 2 个关键词，且覆盖率 ≥ 30% —— 低于这个就是「碰巧撞上一个词」
    const need = Math.max(2, Math.ceil(toks.length * 0.3));
    if (!best || bestHits < need) return empty;

    // ★ 一致判定只用硬证据：库里的 answer **字面包含**玩家说的核心断言
    const core = c.length > 12 ? c.slice(0, 12) : c;
    const libAgreesWithPlayer = Boolean(best.a && best.a.includes(core));

    return {
      libHasData: true,
      libAgreesWithPlayer,
      // 拿不准 → 当作冲突 → 落 C 分支（不道歉），而不是乱道歉
      libHasConflict: !libAgreesWithPlayer,
      entry: { id: best.id, question: best.q, hits: bestHits },
    };
  };
}
