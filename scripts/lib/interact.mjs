// 互动续聊：玩家回应了我们 → 继续互动（用户 2026-11-05）
//
// 原话：
//   「当你夸了玩家，玩家回复你、要求互动，可进行回复」
//   「『玩家回信要求互动』怎么判定？@你、回复你、喊你（大肥鱼等包括别名）」
//   「但只是『哈哈谢谢』，不用回」
//   「超过 3 次降概率：同一帖累计回复数；3 次后 50%；分同一帖内分别累积同一玩家」
//   「情绪强烈必回」：长文本 / 直接 @ / 连续追问 / 情绪激动
//   「继续回复发在哪」：主贴→直接回复；贴内回复→该回复的楼中楼；本身是楼中楼→同层楼中楼并 @对方
//
// 模块边界（低耦合，别混）：
//   · 本模块只做**判定**：谁该回、概率多大、回在哪一层
//   · 文案 → lib/compose-reply.mjs（LLM，kind='interact'）
//   · 发送 → lib/interact-send.mjs（楼中楼执行器 + 记账）
// 三个模块各管一段，谁都不掺和别人的活。

import { commentText, isSummonText, isOurComment, isOurReplyText, teamUserIdsOf } from './signature.mjs';
import { detectCallOut } from './complaint.mjs';

// ---------- 1. 纯客套（「哈哈谢谢」这种不用回） ----------

/** 客套词表：这些词拼起来仍然是客套 */
const THANKS_WORDS = [
  '哈哈', '哈哈哈哈哈', '嘿嘿', '呵呵', '嘻', '嘿',
  '谢谢', '多谢', '感谢', '谢了', '谢', '辛苦', '辛苦啦',
  '牛', '牛逼', '牛批', '牛啊', '厉害', '棒', '强', '强啊', '666', '6',
  '顶', '赞', '支持', '爱了', '学到了', '受教了', '懂了', '明白', '收到',
  '大佬', '兄弟', '老哥', '朋友', '可以', '好的', '好', '嗯', '嗯嗯', '哦', '噢', '嗷',
];

/**
 * 这段话是不是**纯客套**（只是「哈哈谢谢」，不值得回）
 *
 * 规则：剥掉开头的笑声前缀后，剩下的字必须**全部**由客套词拼成。
 * 「谢谢大佬」「哈哈谢谢」「牛」→ 纯客套（不回）
 * 「谢谢大佬，顺便问个 XX 怎么过」→ 不是纯客套（要回）
 */
export function isPureThanks(text) {
  let t = String(text || '').replace(/\s+/g, '').trim();
  // 去掉纯表情标记
  t = t.replace(/\[(?:表情_[^\]]+|TapTap×[^\]]+)\]/g, '');
  if (!t) return true;
  // 剥掉结尾标点
  t = t.replace(/[!！。~～…,.，。、?？]+$/g, '');
  if (!t) return true;
  if (t.length > 16) return false; // 长句不是纯客套
  let rest = t;
  let guard = 0;
  while (rest && guard++ < 24) {
    const w = THANKS_WORDS.find((x) => rest.startsWith(x));
    if (!w) return false;
    rest = rest.slice(w.length);
  }
  return rest === '';
}

// ---------- 2. 情绪强烈 → 必回（不受概率限制） ----------

/** 情绪/紧急信号 */
const STRONG_EMOTION_RE =
  /(急死|着急|在线等|崩溃|难受|气死|疯了|救命|救救|求助|求求|求大神|怎么办|卡死|闪退|报错|错误|失败|投诉|差评|退款|丢号|被封|盗号|没人回|不理我|不理人|急|等不及|好急|怎么办啊|求回复|在线吗)/;

/**
 * 「对我们不满」的信号（2026-11-27 大哥定论：该收手 = 回超 N 条 + 玩家明确不满）
 *
 * ⚠️ 为什么必须和 `STRONG_EMOTION_RE` 分开：
 *   那张表把「退游/崩溃/气死/难受」当成**必回**信号 —— 方向没错（该回），
 *   但它**不区分玩家在骂谁**：
 *     · 「别刷了」「这大肥鱼疯了」 → 骂**我们** → 该收手 + 认错
 *     · 「退游」「不玩了」「垃圾游戏」 → 骂**游戏** → **不该收手**，反而该安抚
 *   混在一起就会把「玩家对游戏不满」误判成「玩家嫌我们烦」。
 *
 * 判据：**抱怨对象是「我们/版主/这个助手/你」**，而不是游戏本身。
 *
 * 复用 `detectCallOut`（已有完整词表：魔了/疯了/抽风/刷屏/别刷/别再回/收手…），
 * 不自己维护第二份 —— 两份词表漂移就会漏判。
 */
const DISSATISFIED_WITH_US_RE =
  /(怎么又回|又是你|老是回|一直回|复读|机器|机器人|没人味|太机械|闭眼答|胡答|乱答|答非所问)/;

/**
 * 玩家是不是**对我们**不满（→ 触发「该收手」判定）
 *
 * @param {string} text 玩家原话
 * @param {object} [o]
 * @param {object} [o.calledOut] detectCallOut 的结果（传入可省一次重复判定）
 * @param {object} [o.config] ★ 2026-12-09：detectCallOut 去环要用（判断是不是我们自己发的）
 * @returns {{yes:boolean, why:string}}
 */
export function isPlayerDissatisfaction(text, { calledOut = null, config = {} } = {}) {
  const t = String(text || '');
  const co = calledOut || detectCallOut(t, config);
  if (co?.mode === 'callout') {
    return { yes: true, why: co.why || '玩家在指出我们刷屏' };
  }
  const m = t.match(DISSATISFIED_WITH_US_RE);
  if (m) return { yes: true, why: `玩家在抱怨我们：「${m[0]}」` };
  return { yes: false, why: '' };
}

/**
 * 这条要不要**必回**（即使概率判定说不回）
 *
 * 四种例外（用户列的）：
 *   ① 直接 @我们
 *   ② 长文本（说得多 = 有事要说）
 *   ③ 连续追问（同一个人连着问 ≥2 次）
 *   ④ 情绪激动
 *
 * ⚠️ 2026-11-27：情绪激动要**分方向** —— 玩家骂**游戏**（「退游」「不玩了」）
 *   该回（安抚）；玩家骂**我们**（「别刷了」）→ 那是「该收手」信号，
 *   由 `isPlayerDissatisfaction` 单独判，不在这里当「必回」。
 */
export function isStrongSignal(text, { atUs = false, followUps = 0, longThreshold = 40 } = {}) {
  const t = String(text || '');
  if (atUs) return true;
  if (t.replace(/\s+/g, '').length >= longThreshold) return true;
  if (Number(followUps || 0) >= 2) return true;
  if (STRONG_EMOTION_RE.test(t)) return true;
  return false;
}

// ---------- 3. 挑候选：谁在跟我们互动 ----------

/**
 * 挑出「该跟进的互动」候选
 *
 * 命中条件（用户口径：**@你、回复你、喊你**）：
 *   ① 回复了你 —— 这条楼中楼的父评论是我们发的
 *   ② @你 / 喊你 —— isSummonText 命中（签名、别名「大肥鱼/吃白米饭的」、泛称+呼叫语气）
 *
 * 排除：
 *   · **我们自己发的**（★ 2026-11-27 补上：文档早就承诺了，代码一直没写 → 自反馈闭环的根源）
 *   · 已经回过的那条评论
 *   · 已经走「喊话」通道回过的那条（不重复处理）
 *   · **纯客套**（「哈哈谢谢」这种不用回）
 *
 * ⚠️ 2026-11-27 事故复盘（帖 874370548564495081）：
 *   bot 在这个帖自己接自己 32 次（玩家只说了 1 句话）。
 *   根因就是这条排除**没有实现**：
 *     · bot 自己的楼中楼回复 → 父评论也是 bot 的 → `repliesUs` 命中「回复了你」
 *     · 幂等门只记「回过哪些**玩家**评论」，bot 自己的回复 id 从没被记过
 *     → 每轮多出一个新候选 → 每 30 分钟自增殖一条
 *   现在这里排除自己，后面的幂等门与计数闸才有意义。
 *
 * @param {Array}  flat          [{ c, parentId }]（collect.mjs 的 flattenAll）
 * @param {object} o
 * @param {Set}    o.ourCommentIds 我们发过的评论 id 集合
 * @param {object} o.prev         state.posts[id]（已回过的评论、计数）
 */
export function pickInteractions(flat, { config = {}, ourCommentIds = new Set(), prev = {}, teamIds = [] } = {}) {
  const done = new Set((prev?.interactReplied || []).map(String));
  const summoned = new Set((prev?.summonReplied || []).map(String));
  const out = [];

  for (const { c, parentId } of flat || []) {
    const cid = String(c?.id_str || '');
    if (!cid) continue;
    if (done.has(cid)) continue; // 这条已经回过
    if (summoned.has(cid)) continue; // 喊话那条走喊话通道
    // ★ 我们自己发的**永远不是候选**（2026-11-27 事故修复，见上方注释）
    //   「回复了你」只看父评论是不是我们的 —— 但 bot 自己的回复的父评论也是我们的，
    //   所以不排除自己就会把「自己接自己」当成「玩家回我了」。
    //   ★ 2026-12-08 大哥定：**三道判据「或」**（任一命中即排除）：
    //     ① **签名**（第一标识）：`isOurComment` 里的严格签名集合（含队友签名）
    //     ② **作者 id**（第二标识，可有）：我们/队友名单
    //     ③ **数据库记录**（第三标识，可有）：`ourCommentIds` = `sentCommentId`，
    //        覆盖「签名没带、作者 id 又识别不出」的情况
    if (ourCommentIds.has(cid)) continue;
    if (isOurComment(c, { config, teamIds })) continue;
    const text = commentText(c);
    if (!text) continue;

    const isNested = Boolean(parentId);
    // ① 回复了你：楼中楼的父评论是我们发的
    const repliesUs = isNested && ourCommentIds.has(String(parentId));
    // ② @你 / 喊你
    const hit = isSummonText(text, config);
    if (!repliesUs && !hit.summon) continue;
    // ③ 纯客套不用回
    if (isPureThanks(text)) continue;

    out.push({
      commentId: cid,
      parentId: isNested ? String(parentId) : null,
      level: isNested ? 2 : 1,
      author: c.author?.name || '',
      authorId: String(c.author?.id || ''),
      text,
      // 为什么不回（写进日志，排查用）
      why: repliesUs ? '回复了你' : hit.why === 'role' ? '喊了你' : '点名喊你',
      atUs: hit.summon && hit.why === 'signature',
      time: Number(c.created_time || 0),
    });
  }

  out.sort((a, b) => b.time - a.time);
  return out;
}

// ---------- 3.5 帖级门控：最新回复是不是我们自己人 ----------

/**
 * 帖子的**最新一条回复**是不是我们/队友发的（2026-11-26 大哥规则）
 *
 * 原话：
 *   「当回复过的内容，有自己与队友（识别签名），不继续回复。即有其他人有新回复时
 *    （即，帖子的最新回复非自己与队友。），才可继续回复（累计历史数，计算回复概率）。
 *     当没有其他人有新回复时（即，帖子的最新回复是自己与队友。），不继续回复。」
 *
 * 为什么要在逐条判定**之前**加这一层：
 *   现有 pickInteractions 是逐条看「这条评论是不是在回我们」——
 *   玩家 A 回了我们、我们回了 A，最新回复就变成我们了。
 *   这时逐条判定仍可能挑出「更早那条 A 的回复」去接话 → 变成自说自话。
 *   帖级门控先看一眼「最后说话的是谁」，是我们就不开口，等别人接上再说。
 *
 * @param {Array<{c:object,parentId:string|null}>} flat 摊平后的评论（含子回复）
 * @param {object} o
 * @param {object} o.config
 * @param {Array}  [o.teamIds] 团队 user id
 * @param {Function} [o.isOurs] 自定义判定（默认用 isOurComment：id + 签名）
 * @returns {{ours:boolean, author:string, text:string, time:number, why:string}}
 */
export function latestReplyState(flat, { config = {}, teamIds = [], isOurs = null, ourCommentIds = null } = {}) {
  const rows = (flat || []).map((x) => ({ c: x?.c, t: Number(x?.c?.created_time || 0) })).filter((r) => r.c);
  if (!rows.length) return { ours: false, author: '', text: '', time: 0, why: 'no-comments' };

  // ★ 2026-11-27（指标 3 确定性修复）：**并列时间戳时以「我们」为准**
  //
  //   原来只看 `t > latest.t` —— 时间戳并列时**先遍历到的赢**，
  //   而遍历顺序 = 接口返回的子回复顺序（线上会变）。
  //   于是同一份数据换个返回顺序，就会在「最新回复是我们」和「最新回复是玩家」之间跳：
  //     · 判成「玩家刚说话」→ 放行一条回复（玩家其实没说话）
  //     · 判成「我们在最后」→ 沉默
  //   这就是 test-no-spontaneous-reply 场景 C 偶发红的机器层原因之一（数据构造里
  //   新回复与我们那条的时间戳容易撞成同一个值）。
  //
  //   现在的规则与顺序无关：**并列里只要有一条是我们的，就按「我们」算**。
  //   方向选保守一侧（不说话）—— 指标 3 要求「玩家无新发言时 bot 新回复数 = 0」，
  //   宁可少说一句，也不能多说。玩家的真新发言时间戳必然更大 → 不受影响。
  let maxT = -Infinity;
  for (const r of rows) if (r.t > maxT) maxT = r.t;
  const top = rows.filter((r) => r.t === maxT);
  const judge = (c) => {
    // ★ 2026-12-08 大哥定：三道判据是「或」—— ①签名（第一）②作者 id（第二，可有）
    //   ③**数据库记录**（第三，可有；只认我们自己发过的 id）。
    //   第三道接在这里：最新回复其实是我们发的、只是签名与 id 都认不出时，
    //   仍按「我们」算 → 整帖不续聊。**去环是硬要求，宁可少说一句，也不能自己接自己。**
    if (isOurs) return isOurs(c);
    if (ourCommentIds && ourCommentIds.has(String(c?.id_str || ''))) return true;
    return isOurComment(c, { config, teamIds });
  };
  const picked = top.find((r) => judge(r.c)) || top[0];

  const c = picked.c;
  const text = commentText(c);
  const ours = top.some((r) => judge(r.c));
  return {
    ours: Boolean(ours),
    author: c?.author?.name || '',
    text,
    time: picked.t,
    tie: top.length > 1,
    why: ours ? '最新回复是我们/队友' : '最新回复是其他人',
  };
}

/**
 * 某条评论下面，是否已经有「我们这边」的回复了（统一三道判据 · 或关系）
 *
 * ★ 2026-12-18 大哥定：喊话通道的去重不能只看 `summon_reply` 事件 ——
 *   要用跟 `isOurComment` / 互动通道同一套「三道判据」：
 *     ① 签名（含队友签名）      ← isOurComment → isOurReplyText
 *     ② 作者 user_id 在名单里   ← isOurComment → teamUserIdsOf(config)（myUserId + teamUserIds）
 *     ③ 数据库记录 sentCommentId ← 调用方传进来的 ourCommentIds
 *   任一命中 → 这条评论已经有人回过了 → 喊话通道不该再回。
 *
 * 实例：帖 882704424747666107，某玩家 408580161 喊了「大肥鱼」；
 *   手动回复 408616022 带签名（+ 入库 interact_reply.sentCommentId），
 *   但喊话通道当时只查 `summon_reply` 事件 → 漏判 → 10:45 又回了一条。
 *
 * @param {Array<{c:object,parentId:string|null}>} flat 摊平的评论（一级 + 子回复）
 * @param {string} parentCommentId 被喊的那条评论 id
 * @param {{config?:object, teamIds?:string[], ourCommentIds?:Set<string>|string[]|null}} [o]
 * @returns {boolean}
 */
export function hasOurReplyUnder(flat, parentCommentId, { config = {}, teamIds = [], ourCommentIds = null } = {}) {
  const pid = String(parentCommentId || '');
  if (!pid) return false;
  const ids = ourCommentIds instanceof Set ? ourCommentIds : new Set([...(ourCommentIds || [])].map(String));
  for (const x of flat || []) {
    const c = x?.c;
    if (!c) continue;
    if (String(x?.parentId || '') !== pid) continue;
    const cid = String(c.id_str || c.comment_id || '');
    if (cid && ids.has(cid)) return true; // ③ 数据库记录（sentCommentId）
    if (isOurComment(c, { config, teamIds })) return true; // ① 签名(含队友签名) ② 作者 id
  }
  return false;
}

// ---------- 4. 降概率（同帖 × 同玩家分别累计） ----------

/**
 * 计数键：优先 user id，没有就用昵称
 *
 * ★ 2026-11-27：自己/队友发的评论**不参与同玩家计数**（哨兵 `__self__`）。
 *   为什么：以前候选里混着我们自己的回复 → key = 自己的 id → `counts[key].n`
 *   从没被加过 → 永远「才回过 0 次」→ `samePlayerLimit` + 50% 概率那道闸
 *   **完全失效**（实测 `reply=true (该玩家在这帖才回过 0 次)`）。
 *   候选层（pickInteractions）已排除自己，这里是第二道保险。
 *
 * ★ S3（2026-12-07 · P1-12）：哨兵判据从「只认 teamIds」扩成 **OR**（与 K4 口径一致）：
 *     ① 作者 id ∈ 我们/队友名单
 *     ② **或** 正文命中**严格签名集合**（`isOurReplyText`）
 *   为什么必须补 ②：候选层已经用 `isOurComment`（id ∪ 签名）排除了自己，
 *   所以**能进候选的 authorId 必然 ∉ teamIds** → 只认 id 的哨兵在生产上**永不触发**（死代码）。
 *   补上签名判据后，哨兵才**真正独立于候选层**：即使候选层被绕过
 *   （teamIds 被 mask 成空 / `ourSentCommentIds` 库空 / 签名与 id 都没配齐），
 *   只要正文带我们的签名，哨兵照样接住。
 *   ⚠️ 必须用**严格集合**（`reply.signature` + `reply.teamSignatures[]`），
 *      **不能**用宽松集合（`summon.aliases`）—— 否则玩家说「好活跃的大肥鱼」
 *      会被当成我们自己发的（v7 §三之二：两套集合绝不混用）。
 *
 * ★ S2（2026-12-07 · P1-10）：**读键与写键必须同源**。
 *   原来调用方（`plugins/interact.mjs` / `collect.mjs`）算 plan.playerKey 时**没传 teamIds**，
 *   而 `decideInteraction` 内部传了 → 判定用 `__self__`、落库用真实 authorId，
 *   读写键分叉 → 哨兵即使触发也白触发。
 *   现在：没显式传 `teamIds` 就自动用 `teamUserIdsOf(config)`（与 `isOurComment` 同源）。
 *
 * @param {object} cand
 * @param {object} [o]
 * @param {Array<string>} [o.teamIds] 我们/队友的 user id（不传则从 config 自动取）
 * @param {object} [o.config]    配置（签名判据 + teamIds 兜底都靠它）
 */
export function playerKey(cand, { teamIds = null, config = null } = {}) {
  const id = String(cand?.authorId || '');
  // 没显式传就按配置取（与 isOurComment 同源，避免调用方漏传导致判据退化）
  const ids = (teamIds || (config ? teamUserIdsOf(config) : [])).map((x) => String(x || '').trim()).filter(Boolean);
  if (id && ids.includes(id)) return '__self__';
  // ★ S3：签名判据（严格集合）。cand.text 是 pickInteractions 摊平后的正文。
  if (config && isOurReplyText(String(cand?.text || ''), config)) return '__self__';
  return id || String(cand?.author || 'unknown');
}

/**
 * 决定这一条要不要回
 *
 * 计数单元 = **同一帖 × 同一玩家**（用户口径「分同一帖内分别累积同一玩家」）：
 *   · 该玩家在这帖被回过 < N 次 → 直接回
 *   · ≥ N 次 → 只有 **50%** 概率回（避免跟同一个人无限聊下去）
 *   · 但「情绪强烈」→ 必回（例外优先于概率）
 *
 * ⚠️ N 由 `config.interact.samePlayerLimit` 决定：
 *    2026-11-05 是 3；**2026-11-06 用户改为 1**（原话「超过 1 次降概率：1 次后 50%」）——
 *    也就是：同一帖同一个玩家，第一次可自由接话，**第二次起就一半概率**。
 *
 * @param {object} cand      候选
 * @param {object} o
 * @param {object} o.counts  state.posts[id].interactCounts
 * @param {object} o.config
 * @param {Array<string>} [o.teamIds] 我们/队友的 user id（自己的候选不参与同玩家计数）
 * @param {Function} [o.rng]  随机源（测试可注入）
 */
export function decideInteraction(cand, { counts = {}, config = {}, teamIds = [], rng = Math.random, followUps = 0 } = {}) {
  const ic = config?.interact || {};
  const limit = Number(ic.samePlayerLimit ?? 1);
  // ★★ 2026-12-10（大哥「解析延拓」）：`probabilityAfterLimit` 的语义升级为
  //   **期望回复条数**（定义域从 [0,1] 延拓到 [0,∞)，且在 [0,1] 上与旧行为**完全相同**）：
  //     0.5 → 0 条必回 + 第二条 50%      → 期望 0.5 条
  //     1.0 → 1 条必回                    → 期望 1.0 条
  //     1.6 → 1 条必回 + 第二条 60%      → 期望 1.6 条
  //     2.0 → 2 条必回                    → 期望 2.0 条
  //   实现：整数部分 = 必定回复条数；小数部分 = 再下一条的回复概率。
  //   `maxCountPerCand`（默认 2）是防刷屏硬上限 —— 调到 5 也不会真连发 5 条。
  const probRaw = Number(ic.probabilityAfterLimit ?? 0.5);
  const prob = Number.isFinite(probRaw) && probRaw > 0 ? probRaw : 0;
  const cap = Math.max(1, Number(ic.maxCountPerCand ?? 2));
  const key = playerKey(cand, { teamIds, config });
  const n = Number(counts?.[key]?.n || 0);
  const strong = isStrongSignal(cand?.text || '', {
    atUs: Boolean(cand?.atUs),
    followUps,
    longThreshold: Number(ic.strongTextLen ?? 40),
  });

  if (n < limit) {
    return {
      reply: true,
      count: 1,
      expected: 1,
      reason: `该玩家在这帖才回过 ${n} 次（< ${limit}）→ 直接回`,
      probability: 1,
      strong,
      key,
      n,
    };
  }
  if (strong) {
    return {
      reply: true,
      count: 1,
      expected: 1,
      reason: `该玩家在这帖已回 ${n} 次，但情绪强烈/明确点名 → 例外必回`,
      probability: 1,
      strong,
      key,
      n,
    };
  }

  const whole = Math.floor(prob); // 必定回复的条数
  const frac = prob - whole; // 再下一条的概率
  const extra = frac > 0 && rng() < frac ? 1 : 0;
  const count = Math.min(whole + extra, cap);
  return {
    reply: count > 0,
    count,
    expected: prob,
    reason:
      `该玩家在这帖已回 ${n} 次 → 期望 ${prob.toFixed(2)} 条，本次 ${count} 条` +
      (whole + extra > cap ? `（已按上限 ${cap} 条截断）` : ''),
    probability: prob,
    strong,
    key,
    n,
  };
}

// ---------- 5. 回在哪一层 ----------

/**
 * 回复位置（用户 2026-11-05 原话）：
 *   「如果在主贴上问，直接回复。
 *     如果贴内回复，在此回复的楼中楼下面（同一棵子树）；
 *     如果本身就是楼中楼，同层楼中楼，@目标玩家回复内容。」
 *
 * ⚠️ `mentionId` 是 T29（2026-11-20）加的：
 *   官方 @ 节点要 `info:{id, name}`，id 就是对方的 user_id。
 *   只给名字的话只能拼纯文本 `@名字` —— **不触发对方通知**、不可点击。
 *
 * ⚠️ `replyToId` 是 2026-12-15 加的（大哥报「脚本不会 @ 互动的人」）：
 *   平台表达「回复 @某人」靠的是接口字段 `reply_to_id`（CLI: `reply_to_reply_id`），
 *   **不是**正文里写 `@名字`。实测帖 881881558045165473：玩家自己的回复都带
 *   `reply_to`，我们的回复全是 `null` —— 因为发送层一直把这个字段传成空串。
 *   ⇒ 同层楼中楼必须把「被回的那条子回复 id」带下去。
 *
 * @returns {{mode:'post'|'nested', parentId:string, mention:string, mentionId:string, replyToId:string, label:string}}
 */
export function replyTargetFor(cand) {
  const level = Number(cand?.level || 1);
  if (level <= 1) {
    // 贴内回复 → 在**这条回复**下面发楼中楼（同一棵子树）
    return {
      mode: 'nested',
      parentId: String(cand.commentId || ''),
      mention: '',
      mentionId: '',
      // 挂载点就是对方那条，平台天然能看出层级 → 不需要再指 reply_to
      replyToId: '',
      label: '该回复的楼中楼',
    };
  }
  // 本身就是楼中楼 → 在**同层**发楼中楼（父级那条一级回复下），并 @ 对方
  return {
    mode: 'nested',
    parentId: String(cand.parentId || ''),
    mention: String(cand.author || ''),
    mentionId: String(cand.authorId || ''),
    // ★ 同层并排 → 只能靠 reply_to 说明「在回哪一条」，否则对方收不到通知
    replyToId: String(cand.commentId || ''),
    label: '同层楼中楼（@对方）',
  };
}

/**
 * 合并「同玩家 + 同父级 + 连发」的多条 → **回一条**（2026-12-09 大哥口径）
 *
 * ## 大哥原话
 *
 * > 「进入队列回复时，检查帖子历史内容合并回复（同玩家 + 同父级 + 短时间连发）。
 * >   **没有固定时间窗口**。上下文给 LLM 综合回复，这个是对玩家的。」
 *
 * ## 「没有固定时间窗口」怎么判连发
 *
 * 不用「5 分钟内」这种硬阈值，用**时序连续性**：
 *   同一玩家的同一父级下，几条评论**之间没有其他人插话** → 视为连发（一个上下文）。
 *   中间只要有别人说过话，就不是连发（那几条各自有各自的语境）。
 *
 * ## 回哪条 / 怎么挂
 *
 * 合并后以**最后一条**为主体（`commentId` = 最新那条）：
 *   · 挂载位置仍由 `replyTargetFor(cand)` 按 `parentId`/`level` 算（不受合并影响）
 *   · `mergedIds` 记**整组所有 commentId** —— 发送后必须**逐个标记**，
 *     否则没标的那几条下轮又会进候选 → 重复回复（这是本改动最大的坑）
 *
 * @param {Array} candidates pickInteractions 的产物（`{commentId, authorId, parentId, level, text, createdAt}`）
 * @param {Array} [flat] 当轮**全量**评论（`[{c, parentId}]`）—— 用来判「中间有没有别人插话」。
 *                      不给就只按「同玩家同父级」合并（不判连续性）。
 * @returns {Array} 合并后的候选：每组一条（单条组原样返回）
 */
export function mergeFollowUps(candidates = [], flat = null) {
  if (!Array.isArray(candidates) || candidates.length < 2) return candidates || [];

  // ① 按 (作者, 父级) 分组
  const groups = new Map();
  for (const c of candidates) {
    const authorKey = String(c?.authorId || c?.author || '');
    const parentKey = String(c?.parentId || '');
    if (!authorKey) {
      // 拿不到作者 → 不合并（宁可多条，也不能把不同人揉一起）
      continue;
    }
    const k = `${authorKey}|${parentKey}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }

  // ② 单条组直接放行；多条组判连续性
  const merged = new Map(); // commentId → 合并后的候选
  const touched = new Set();
  for (const list of groups.values()) {
    if (list.length === 1) continue;
    const sorted = [...list].sort((a, b) => Number(a?.createdAt || 0) - Number(b?.createdAt || 0));

    // 连续性：组内相邻两条之间，同一父级下有没有**别人**说过话
    let contiguous = true;
    if (Array.isArray(flat) && flat.length) {
      const parentKey = String(sorted[0]?.parentId || '');
      const authorKey = String(sorted[0]?.authorId || sorted[0]?.author || '');
      // 该父级下、别人的发言时间
      const othersTimes = flat
        .filter((x) => {
          const c = x?.c;
          const cid = String(c?.id_str || '');
          if (list.some((m) => String(m.commentId) === cid)) return false; // 自己组内的不算
          const p = String(x?.parentId || '');
          if (p !== parentKey) return false;
          const a = String(c?.author?.id || '');
          return a !== authorKey;
        })
        .map((x) => Number(x?.c?.created_time || 0) * 1000) // created_time 是秒
        .filter((t) => t > 0);
      for (let i = 1; i < sorted.length; i++) {
        const between = othersTimes.some((t) => t > Number(sorted[i - 1].createdAt || 0) && t < Number(sorted[i].createdAt || 0));
        if (between) {
          contiguous = false;
          break;
        }
      }
    }

    if (!contiguous) continue; // 中间有人插话 → 不合并，各自成条

    const last = sorted[sorted.length - 1];
    const one = {
      ...last,
      mergedIds: sorted.map((x) => String(x.commentId)),
      mergedTexts: sorted.map((x) => String(x.text || '')),
      mergedAt: sorted.map((x) => Number(x.createdAt || 0)),
    };
    merged.set(String(last.commentId), one);
    for (const x of sorted) touched.add(String(x.commentId));
  }

  if (!merged.size) return candidates;

  // ③ 输出：被合并的组只留「最后一条」那个，其余丢掉
  const out = [];
  for (const c of candidates) {
    const cid = String(c?.commentId || '');
    if (merged.has(cid)) out.push(merged.get(cid));
    else if (touched.has(cid)) continue; // 组内非最后一条 → 丢掉（已在 mergedIds 里）
    else out.push(c);
  }
  return out;
}

/**
 * 计数累加（发送成功后调用）
 *
 * ★★ 2026-12-09（大哥：「合并后一组只回 1 次 → interactCounts 只加 1 而不是 N，
 *   这个降概率的语义变了 —— 可以，改一下」）：
 *   `n` = 这次回复**覆盖了几条**玩家评论（合并组的大小）。
 *   语义：`samePlayerLimit` 是「同帖同玩家回过几次」——
 *     玩家连发 3 条我们回 1 条，那也是「跟他说了 3 次」，计数应 +3 而不是 +1。
 *     否则连发会**绕过**降概率闸（说得越多越该降，结果反而永远算 1 次）。
 *
 * @param {object} counts state.posts[id].interactCounts
 * @param {string} key playerKey
 * @param {string} [at]
 * @param {number} [n=1] 本次覆盖几条评论（合并组大小）
 */
export function bumpCount(counts, key, at = new Date().toISOString(), n = 1) {
  const c = counts && typeof counts === 'object' ? counts : {};
  const step = Math.max(1, Number(n) || 1);
  c[key] = { n: Number(c[key]?.n || 0) + step, lastAt: at };
  return c;
}
