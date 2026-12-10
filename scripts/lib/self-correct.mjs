// 「我们说错了」核实器（2026-11-27 大哥逐条定论）
//
// ## 四分支矩阵（准绳 §五）
//
// | 情形 | 库内状态 | 玩家主张 | 动作 |
// |------|---------|---------|------|
// | A | 有冲突说法 | — | 回复道歉 |
// | B | 与玩家一致 | 玩家纠正 | 回复道歉 |
// | C | 与玩家冲突 | 玩家纠正 | 降低态度 + 回复讨论 + 补充库内玩家纠正 |
// | D | 无库内数据 | 玩家纠正 | 回复道歉 + 回复讨论 + 补充库内玩家纠正 |
// | E | 其他（过多/啰嗦，不是事实错） | — | 停止继续回复 |
//
// ## 三条执行细则（准绳 §五）
//
// 1. **道歉只认事实错**（A/B/D）；C 案**不道歉**，降调讨论
// 2. **不能盲从玩家**（C 案就是这个意思）→ 两边都摆出来，不选边站
// 3. **玩家单方说 = 置信度 50**（单一来源），**不能因为「是自己纠正的」就抬高**
//
// ## 为什么拆成独立文件
//
// 「漏回」是**时序问题**（谁先说话），「说错」是**事实问题**（谁说的是对的）。
// 两者的核实方法、失败后果、执行通道完全不同：
//   · 漏回判错了 → 多回一句（可容忍）
//   · 说错判错了 → **乱道歉**（比不道歉更糟，会动摇玩家对版主的信任）
// 所以分开，避免改一个时误伤另一个。

/**
 * 玩家纠正的「纠正词」—— **分两档**（★ 2026-11-30 事故驱动）
 *
 * ## 为什么分两档
 *
 * 原来只有一个宽正则，含 `更新了|已经改|改成|新版本|版本更新` 这些**时效词**。
 * 结果：玩家说「应用商店**更新了**最新版才能进」（一条信息补充）被判成「在纠正我们」
 * → 巡检真发了道歉（帖子 874782910052305151，2026-11-30 15:06）。
 *
 * 教训：**「东西变了」≠「我们说错了」**。时效词单独出现时，
 * 玩家只是在陈述事实（可能是分享攻略、可能是回答别人），跟我们的回答无关。
 *
 * ## 两档的区别
 *
 * · **强档**：明确在**否定某个说法**（不对 / 错了 / 你说错了 / 官方改了…）
 *   → 单独出现就是纠正意图，不用再找「指向我们」的证据。
 * · **弱档**：只说明**东西变了**（更新了 / 已经改 / 改成…）
 *   → 必须**另有指向我们的证据**（在回我们的评论 / 明确提到我们）才算纠正。
 *
 * @see extractCorrection
 */

/** 强档：明确否定一个说法 */
const CORRECTION_STRONG_RE =
  /(不对|错了|搞错|记错|不是这样|不是那个|你说错|说错了吧|你错了|官方改了|早就改|早就不是|新版本改|现在变了|早就不行|过时|误导|胡扯)/;

/** 弱档：只说明东西变了 —— 必须搭配「指向我们」才成立 */
const CORRECTION_WEAK_RE = /(更新了|已经改|改成|改为|新版本|版本更新|更新下)/;

/**
 * 从玩家回信里提取「他在纠正我们什么」
 *
 * ⚠️ **这一步只管词法，不管对象**：
 *   判「是不是在纠正**我们**」由 `targetsUs()` 做（对象 + 时序）。
 *   拆两步的原因：词法命中 ≠ 在纠正我们 ——
 *   「更新了」在「应用商店更新了最新版才能进」里只是陈述事实。
 *
 * @param {string} text 玩家原话
 * @returns {{isCorrection:boolean, claim:string, tier?:'strong'|'weak'}}
 */
export function extractCorrection(text) {
  const t = String(text || '');
  if (!t) return { isCorrection: false, claim: '' };

  if (CORRECTION_STRONG_RE.test(t)) {
    return { isCorrection: true, claim: t.slice(0, 200), tier: 'strong' };
  }
  if (CORRECTION_WEAK_RE.test(t)) {
    return { isCorrection: true, claim: t.slice(0, 200), tier: 'weak' };
  }
  return { isCorrection: false, claim: '' };
}

/**
 * 「说错」四分支判定
 *
 * @param {object} o
 * @param {boolean} o.playerCorrected     玩家在纠正我们
 * @param {boolean} o.libHasConflict      库里有一条与我们**矛盾**的说法（且置信度更高）
 * @param {boolean} o.libAgreesWithPlayer 库里的说法与**玩家**一致（= 玩家把我们拉回正轨）
 * @param {boolean} o.libHasData          库里有没有相关资料
 * @param {boolean} [o.isFactError=true]  是不是事实错（false = 行为问题：啰嗦/回太多）
 * @returns {{branch:'A'|'B'|'C'|'D'|'E'|'none', action:object, why:string}}
 */
export function classifyWrong({
  playerCorrected = false,
  libHasConflict = false,
  libAgreesWithPlayer = false,
  libHasData = false,
  isFactError = true,
} = {}) {
  // E：不是事实错（说太多/太啰嗦）→ 停止回复，不道歉
  if (!isFactError) {
    return {
      branch: 'E',
      action: { apologize: false, discuss: false, soften: false, stopReplying: true, correctLibrary: false },
      why: '行为问题（说太多/啰嗦），不是事实错 → 停止回复，不道歉',
    };
  }

  // A：库里有冲突说法（不需要玩家纠正也成立）→ 我们错
  if (libHasConflict && !playerCorrected) {
    return {
      branch: 'A',
      action: { apologize: true, discuss: false, soften: false, stopReplying: false, correctLibrary: true },
      why: '库里有更高置信的矛盾说法 → 我们错，道歉 + 补库',
    };
  }

  if (!playerCorrected) {
    return {
      branch: 'none',
      action: { apologize: false, discuss: false, soften: false, stopReplying: false, correctLibrary: false },
      why: '没有纠正、库里也没冲突 → 不动',
    };
  }

  // B：库内与玩家一致 → 玩家把我们拉回正轨 → 道歉
  if (libAgreesWithPlayer) {
    return {
      branch: 'B',
      action: { apologize: true, discuss: false, soften: false, stopReplying: false, correctLibrary: true },
      why: '库内与玩家一致 → 我们错，道歉 + 补库',
    };
  }

  // C：库内与玩家冲突 → 各执一词，无法判定 → **不道歉**，降调讨论 + 补库
  if (libHasConflict) {
    return {
      branch: 'C',
      action: { apologize: false, discuss: true, soften: true, stopReplying: false, correctLibrary: true },
      why: '库内与玩家冲突 → 不选边站，降调讨论 + 把玩家说法补进库',
    };
  }

  // D：无库内数据 → 玩家是唯一来源 → 道歉（安全）+ 讨论 + 补库
  return {
    branch: 'D',
    action: { apologize: true, discuss: true, soften: false, stopReplying: false, correctLibrary: true },
    why: '无库内数据 → 先认错（安全）+ 讨论 + 补库',
  };
}

/**
 * 「补充库内玩家纠正」该写成什么（置信度必须 50）
 *
 * 准绳 §五 细则 3：「玩家单方说 = 置信度 50（单一来源），
 * **不能因为「是自己纠正的」就抬高**」。
 *
 * 为什么这么严：如果因为「是我们自己纠正过的」就给 70/80，
 * 等于玩家说什么就是什么 —— 下一个人再来纠正，又抬一次，事实层就崩了。
 *
 * @param {object} o
 * @param {string} o.claim    玩家给的说法
 * @param {string} o.postUrl  原帖链接（可追溯）
 * @param {string} o.authorId 玩家 user id
 * @returns {{text:string, confidence:number, sources:string[], provenance:string}}
 */
export function buildCorrectionClaim({ claim, postUrl = '', authorId = '' }) {
  return {
    text: String(claim || '').slice(0, 200),
    confidence: 50, // ★ 单一来源，固定 50，不许抬
    sources: postUrl ? [postUrl] : [],
    provenance: authorId ? `玩家纠正（${authorId}）` : '玩家纠正',
  };
}

// ─────────────────────────────────────────────────────────────
// ★ 2026-11-30 事故修复：「说错」的对象与时序
// ─────────────────────────────────────────────────────────────
//
// 事故帖 874782910052305151《你们都更新了吗，为什么我还没有双人对决》：
// 玩家发的是**信息补充**（「应用商店更新了最新版才能进」），巡检判成「玩家纠正我们」，
// 15:06 真发了道歉，还把玩家的话复述成「我说错了」。
//
// 真相对照（live 库倒推）：
//   11-26 02:15  玩家 423728594 发顶层评论 406330806「应用商店更新了最新版才能进」
//   11-26 09:13  **我们**回了一条 praise_reply「对，应用商店更新到最新版才进，这个提醒太顶了」
//   11-30 15:06  巡检把玩家那条判成「玩家纠正我们」→ 发了道歉
//
// 也就是说：**玩家在我们开口之前就说了**，我们不但没说过错话、还夸了他。
//
// ## 所以「说错」必须有两个前提，缺一不可
//
// 1. **对象**：玩家这条是**冲着我们来的**
//    - 强证据：它是**回我们某条评论**的（父评论 id ∈ 我们发过的 id）
//    - 次证据：正文**明确提到我们**（「你说」「你们答」「上面那条」…）
//    没有对象 → 「不对」可能是在纠正**别的玩家** → 不是我们说错
//
// 2. **时序**：玩家这条**晚于**我们在这帖的发言
//    早于我们开口的话，不可能是纠正我们（这正是事故的形态）
//
// 这两条一上，事故帖立刻出局：
//   玩家那条是**顶层评论**（父评论=null，不是回我们）→ 无对象 → 判不出「说错」。

/** 玩家正文里**明确提到我们**的措辞（次级证据） */
export const MENTIONS_US_RE =
  /(你说|你们说|你答|你们答|你回答|你们回答|你的答案|你们的答案|上面那条|你上面|你说的|你们说的|小鲸鱼说|版主说|你那条)/;

/**
 * 判断一条玩家评论是不是「在纠正我们」
 *
 * @param {string} text 玩家正文
 * @param {object} o
 * @param {boolean} o.replyingToUs 这条是不是**回我们某条评论**的（强证据）
 * @param {boolean} o.afterOurReply 这条是不是**晚于**我们在这帖的发言（时序前提）
 * @param {boolean} o.mentionsUs 正文里有没有明确提到我们
 * @param {'strong'|'weak'} o.tier 纠正词档位（见 extractCorrection）
 * @returns {{isCorrection:boolean, why:string}}
 */
export function targetsUs({ text, replyingToUs, afterOurReply, mentionsUs, tier }) {
  if (replyingToUs) {
    // 回我们的评论 —— 强证据，时序天然成立（父评论在我们之前）
    return { isCorrection: true, why: '回我们的评论 → 对象明确' };
  }
  if (mentionsUs && afterOurReply) {
    // 没回我们但明确提到我们 → 必须**晚于**我们发言，否则是我们还没开口
    return { isCorrection: true, why: '明确提到我们 + 晚于我们的发言 → 对象明确' };
  }
  if (mentionsUs && !afterOurReply) {
    return { isCorrection: false, why: '提到我们但**早于**我们的发言 → 不可能是纠正我们' };
  }
  if (tier === 'weak') {
    return { isCorrection: false, why: '时效词 + 不是回我们的 → 只是陈述事实' };
  }
  return { isCorrection: false, why: '没回我们、也没提到我们 → 可能在纠正别的玩家' };
}