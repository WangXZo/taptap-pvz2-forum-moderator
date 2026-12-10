// 签名识别：**谁回过这帖** / **谁在喊我们**
//
// 为什么需要单独一个模块（用户 2026-10-29 明确要求）：
//   答疑组是多人协作，同一个签名「版主助手-小鲸鱼」会出现在好几个账号的回复里。
//   → 「这帖回过没有」不能只靠 myUserId 判断，要**按签名识别**，
//     否则两个人各回一遍同一个问题（以前的 `othersReplied` 只看 author.id，识别不出队友）。
//
//   反过来，玩家也会拿签名来喊我们（「小鲸鱼在吗」「@版主助手-小鲸鱼 求助」）——
//   那**不是**我们回过帖。若按「正文含签名 = 已回复」粗判，就会把真求助跳过。
//   用户原话（2026-10-29）：「注意匹配括号，防止玩家喊你也被忽略」。
//
//   ★★ 2026-12-08 大哥**改口径**：**包含「带「」「」的」签名 → 识别为自己**。
//      正文里任何位置出现 `「版主助手-小鲸鱼」`（**带引号**，含队友签名 `「戴夫的大肥鱼」`）
//      就算我们方发的。理由：签名后面跟着表情，**结尾是表情包**，
//      老的「签名必须在结尾」判据会漏认。
//      🔴 **「带「」」是必须的**：玩家 @ 我们写的是 `@版主助手-小鲸鱼 求助`（**不带「」**），
//         若连不带「」的也算我们发的 → 那条被判成「我们自己发的」→ 不当候选
//         → **玩家喊我们没人应**（2026-10-29 大哥原话「注意匹配括号，防止玩家喊你也被忽略」）。
//         脚本追加的签名**永远带「」**，所以「带「」」才是可靠的第一标识。
//      ⚠️ 剩余副作用（大哥同日明确「允许一定程度错误」，去环优先）：
//         玩家自己手写带「」的签名（「谢谢「版主助手-小鲸鱼」」）会被认成我们方。
//
// 所以判定分成两类：
//   1. isOurReplyText  → 正文包含**带「」的**签名（严格集合：我们 + 队友） = 我们自己/队友发的
//   2. isSummonText    → 命中称呼/别名/泛称+呼叫语气                    = 玩家在喊我们
//
// 归一化（用户要求「带不带「」都能认、带不带 @ 都能认」）：
//   「版主助手-小鲸鱼」 == 版主助手-小鲸鱼 == 【版主助手 小鲸鱼】 == @版主助手-小鲸鱼
//   做法：去掉括号 / @ / 空白 / 各种连字符，只留实字符再比。

import { flattenContents } from './http.mjs';

/** 兜底关键词：签名将来改了，也还能认出自己的东西（这两个词已经在公开仓库里，不涉密） */
export const FALLBACK_TAGS = ['版主助手', '小鲸鱼'];

/** 各种括号 / 引号：一律当作装饰去掉 */
const BRACKET_RE = /[「」『』【】〔〕\[\]<>《》〈〉()（）"'“”‘’]/g;

/** 同上但**非 global**（`.test()` 用 —— /g 的 test 会推进 lastIndex，导致同一正则时真时假） */
const BRACKET_TEST_RE = /[「」『』【】〔〕\[\]<>《》〈〉()（）"'“”‘’]/;

/** 空白与连字符：一律当作分隔去掉（版主助手-小鲸鱼 == 版主助手 小鲸鱼） */
const SEP_RE = /[\s\-–—_·•~～|/\\]/g;

/** 结尾的表情标记（`[表情_点赞]` / `[TapTap×xxx_yyy]`） */
const TAIL_EMOJI_RE = /(?:\s*\[(?:表情_[^\]]+|TapTap×[^\]_]+_[^\]]+)\])+\s*$/;

/** 结尾标点 */
const TAIL_PUNCT_RE = /[。，、！？!?,.;；:：~～…]+$/;

/** 「谢谢小鲸鱼」这种：前面只有客套词，说明是玩家在喊，不是我们发的签名 */
const PURE_THANKS_RE =
  /^(谢谢|感谢|多谢|谢了|谢|辛苦了|辛苦|支持|爱了|牛逼|牛|棒|顶|赞|靠|找|问|等|求|拜托|麻烦|呼叫|艾特|at|嘿|喂|哈|在吗|在不在|来了|好的|好)$/;

/** 去掉括号/空白/连字符，用于宽松比对 */
export function squash(s) {
  return String(s || '')
    .replace(BRACKET_RE, '')
    .replace(SEP_RE, '')
    .toLowerCase();
}

/**
 * 从 config 推出「所有可能代表我们」的原始标签（**不做归一化**，供展示/答疑库体检用）
 *
 * 顺序：完整签名 → 去括号内文 → 兜底关键词 → config.summon.aliases（自己的其它马甲）
 * 例：['「版主助手-小鲸鱼」','版主助手-小鲸鱼','版主助手','小鲸鱼','大*鱼']
 */
/**
 * **严格集合 = 我们方发出去的全部签名**（判断「这条是不是我们自己/队友发的」）
 *
 * ★ 2026-12-01 大哥定口径（原话）：
 *   「签名识别必须识别，配置中，脚本添加的签名（如：「版主助手-小鲸鱼」）。
 *     其他的均视为玩家。若有队友，我会在配置中添加队友的脚本队友的配置。
 *     bot 的回复必须过加签名的脚本，若有已知队友使用了不同（其他签名），
 *     我会告诉你，并让加到"队友列表"。这个不能写死。」
 *
 * 所以：
 *   · 只认 **`reply.signature`（我们自己） + `reply.teamSignatures[]`（队友，可多个）**
 *   · **不再掺 `FALLBACK_TAGS`**、不掺 `summon.aliases` —— 那些是「玩家怎么喊我们」，
 *     掺进来就会把玩家说的「好活跃的小鲸鱼」判成我们自己发的 → 那条玩家永远接不到回复
 *   · **没配签名就返回空** → 认不出 → 按大哥口径「其他均视为玩家」处理
 *     （此时靠 `isOurComment` 的作者 id 名单兜底，不会自反馈）
 *
 * @param {object} config
 * @returns {string[]} 原始签名列表（含去括号形态）
 */
export function signatureTagsFromConfig(config) {
  const own = String(config?.reply?.signature || '').trim();
  const team = (config?.reply?.teamSignatures || []).map((x) => String(x || '').trim()).filter(Boolean);
  const declared = [own, ...team].filter(Boolean);
  if (!declared.length) return [];

  const out = [];
  for (const s of declared) {
    out.push(s);
    const inner = s.replace(BRACKET_RE, '').replace(/\s+/g, ' ').trim();
    if (inner && inner !== s) out.push(inner);
  }
  return [...new Set(out)];
}

export function tagsFromConfig(config) {
  // ★ 宽松集合 = **玩家可能怎么喊我们**（不是「我们发出去的签名」）
  //
  //   大哥 2026-12-01 定：宽松集合里**不含完整签名**（`「版主助手-小鲸鱼」` /
  //   去括号的 `版主助手-小鲸鱼`）—— 理由是：
  //     · 完整签名是「我们发出去时加的标记」，**玩家不会用完整签名来喊我们**
  //     · 掺进来反而有害：我们自己发的回复会因为"文本里含签名"被当成"玩家在喊我们"
  //       （虽然会被 isOurReplyText 拦一道，但那是靠另一条判据在兜，逻辑已经绕了）
  //   ⇒ 宽松只留：**称呼兜底**（版主助手/小鲸鱼）+ **玩家喊我们的别名**（大肥鱼/肥鱼/吃白米饭的）
  const aliases = (config?.summon?.aliases || []).map((x) => String(x || '').trim());
  return [...new Set([...FALLBACK_TAGS, ...aliases].filter((x) => x && String(x).trim()))];
}

/** 签名标签的归一化集合（判断「是不是我们发的」用这个） */
export function squashedSignatureTags(config) {
  const out = [...new Set(signatureTagsFromConfig(config).map(squash).filter((x) => x.length >= 2))];
  return out.sort((a, b) => b.length - a.length);
}

/** 归一化后的标签集合（去重、去空、按长度降序 —— 长标签优先匹配，避免「版主助手」抢了「版主助手-小鲸鱼」） */
export function squashedTags(config) {
  const out = [...new Set(tagsFromConfig(config).map(squash).filter((x) => x.length >= 2))];
  return out.sort((a, b) => b.length - a.length);
}

/** 只去空白、**保留括号**（用于「带「」的签名」精确匹配） */
export function normKeepBrackets(s) {
  return String(s || '').replace(/\s+/g, '').toLowerCase();
}

/**
 * ★ **带括号的签名标签**（2026-12-08 大哥口径：识别自己看「**包含带「」「」的**签名」）
 *
 * 与 `squashedSignatureTags` 的区别：这里**不剥括号**。
 *   · 「版主助手-小鲸鱼」  ← 脚本统一追加的形态，**带「」** → 算「我们发的」
 *   · 版主助手-小鲸鱼      ← 玩家 @ 时写的是这个（**不带「」**）→ **不算**我们发的
 *
 * 为什么必须分开（否则「玩家 @ 我们」全被吃掉）：
 *   玩家喊我们的真实写法是 `@版主助手-小鲸鱼 求助`（TapTap @ 用的是账号名，没有「」）。
 *   若连不带「」的也算我们发的 → 那条被判为「我们自己发的」→ 不当候选 → **玩家喊我们没人应**。
 *   （2026-10-29 大哥原话：「注意匹配括号，防止玩家喊你也被忽略」）
 *
 * 队友签名同理：`reply.teamSignatures[]` 里带「」的形态也一并进这个集合。
 */
export function bracketedSignatureTags(config) {
  const out = signatureTagsFromConfig(config)
    .filter((t) => BRACKET_TEST_RE.test(t))
    .map(normKeepBrackets)
    .filter((x) => x.length >= 4);
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

/**
 * 宽松变体（用户 2026-11-10：「论坛有可能出现其他昵称，可以自行熟悉判断」）
 *
 * 玩家不一定照着我们的全名喊：`鲸鱼`、`肥鱼大大`、`小鲸鱼助手`、`版主助手你出来`……
 * 精确标签匹配认不出这些 → 再加一层模糊匹配（只认「我们名字的骨架」，不认泛称）。
 */
const FUZZY_TAG_RE = /(大?肥鱼|小?鲸鱼|鲸鱼|版主助手|白米饭)/;

/**
 * 在文本里找我们自己的标签
 * @returns {{tag:string, index:number, fuzzy?:boolean}|null}
 */
export function findTag(text, config) {
  const s = squash(text);
  if (!s) return null;
  for (const tag of squashedTags(config)) {
    const i = s.indexOf(tag);
    if (i >= 0) return { tag, index: i };
  }
  // 兜底：模糊变体（鲸鱼 / 肥鱼大大 / 白米饭…）
  const m = s.match(FUZZY_TAG_RE);
  if (m) return { tag: m[0], index: m.index || 0, fuzzy: true };
  return null;
}

/**
 * 在文本里找**队友**的标签（2026-12-09 大哥口径）
 *
 * 「喊我们」必须**明确指向我们**；指向队友的要**清晰识别成「喊队友」**，
 * 不能混在一起 —— 混在一起的后果是：喊队友的话被判成「喊我们」（我们乱接），
 * 或者只当成「没喊我们」（队友那边没人接）。两种都错。
 *
 * ★ 用**既有配置**，不新增字段（大哥 2026-12-09 指出我多造了 `summon.teammates`）：
 *   · 我们自己怎么被喊 → `summon.aliases`（宽松）
 *   · 队友签名       → `reply.teamSignatures`
 *   · 自己的严格签名 → `reply.signature`
 *   · 人工配的 id    → `teamUserIds`
 *
 * 匹配方式与 `findTag` 一致：**squash 后包含即认**
 *   （`「队友-小海豚」` squash 成 `队友小海豚`，玩家只喊「小海豚」也算）。
 *
 * @returns {{tag:string, teammate:string}|null}
 */
export function findTeammateTag(text, config) {
  const team = (config?.reply?.teamSignatures || []).map((x) => String(x || '').trim()).filter(Boolean);
  if (!team.length) return null;
  const s = squash(text);
  if (!s) return null;
  for (const raw of team) {
    // ① 完整签名
    const full = squash(raw);
    if (full && s.includes(full)) return { tag: raw, teammate: raw };
    // ② 去括号内文（「队友-小海豚」→「队友小海豚」「小海豚」都试）
    const inner = squash(String(raw).replace(/^[「『【\[(<《"'']+|[」』】\])>》"'']+$/g, ''));
    const parts = [inner, ...String(raw).split(/[-–—_·•~\s／/]+/)]
      .map((x) => squash(x))
      .filter((x) => x && x.length >= 2);
    for (const p of parts) if (s.includes(p)) return { tag: p, teammate: inner || raw };
  }
  return null;
}

/**
 * 这段文字**是不是我们（或队友）发出的回复**
 *
 * ★ 2026-12-08 大哥口径：**包含带「」「」的签名 → 就识别为自己**。
 *   ① **带「」的签名出现在正文任何位置** → 是我们方（第一判据）
 *      `reply.signature` + `reply.teamSignatures[]`，**队友同理**
 *      形态全都算：
 *      · `答案正文\n\n「版主助手-小鲸鱼」`（签名独占一行）
 *      · `大佬牛逼 「版主助手-小鲸鱼」[表情_点赞]`（签名后跟表情 —— **结尾是表情包**）
 *      · `接一句 「版主助手-小鲸鱼」`（正文极短也算）
 *   ② 兼容老形态（没带「」但签名在结尾、前面有实质内容、且不是纯客套）
 *
 * 🔴 为什么必须区分「带不带「」」（2026-10-29 大哥原话「注意匹配括号，防止玩家喊你也被忽略」）：
 *   玩家 @ 我们写的是 `@版主助手-小鲸鱼 求助` —— **不带「」**。
 *   若连不带「」的也算我们发的 → 那条被判成「我们自己发的」→ 不当候选
 *    → **玩家喊我们没人应**（实测会让 test-interact / test-no-spontaneous-reply 大面积红）。
 *   脚本追加的签名**永远带「」**，所以「带「」」才是可靠的第一标识。
 */
export function isOurReplyText(text, config) {
  const raw = String(text || '');
  // ★ N14：判断「是不是我们发的」只能用**签名标签**，不能用 summon.aliases
  //   （否则玩家说「好活跃的大肥鱼」会被判成我们自己发的 → 永不回复）
  const tags = squashedSignatureTags(config);
  if (!tags.length) return false;

  // ① **带「」的签名，包含即认**（第一判据）
  const kept = normKeepBrackets(raw);
  const bracketed = bracketedSignatureTags(config);
  if (bracketed.length && bracketed.some((t) => kept.includes(t))) return true;

  // ② 兼容老形态：签名在结尾（不带「」的老数据 / 签名没配括号的配置）
  const noEmoji = raw.replace(TAIL_EMOJI_RE, '');
  const lines = noEmoji
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  // ②-a 签名**独占一行**
  if (lines.length >= 2) {
    const last = squash(lines[lines.length - 1]);
    if (tags.includes(last)) {
      const rest = squash(lines.slice(0, -1).join(' '));
      if (rest && !PURE_THANKS_RE.test(rest)) return true;
    }
  }

  // ②-b 单行且以签名结尾（前面还有 ≥4 个实字符、且不是纯客套）
  const core = squash(noEmoji).replace(TAIL_PUNCT_RE, '');
  const tag = tags.find((t) => core.endsWith(t));
  if (!tag) return false;
  const rest = core.slice(0, core.length - tag.length);
  if (rest.length < 4) return false;
  if (PURE_THANKS_RE.test(rest)) return false;
  return true;
}

/** 泛称（玩家不一定记得签名，也会直接喊「版主」） */
const ROLE_RE = /(版主|吧主|管理员|管理组|答疑组|答疑员)/;

/** 呼叫语气（泛称必须配上这些才算喊我们，否则只是提到「版主」二字） */
const VOCATIVE_RE =
  /(在吗|在不在|你好|您好|麻烦|请问|问下|问一下|能不能|可以帮|帮忙|帮看|看一下|看下|反馈|呼叫|回复我|理我|留言|求个|求问|求助|大佬|有人吗)/;

/**
 * 这条评论**是不是玩家在喊我们**
 *
 * ★ 2026-12-04（大哥定口径）：喊我们还要**分两档** ——
 *   · `sure`   = 确定在喊我们（「小鲸鱼在吗」「小鲸鱼，戴夫杯怎么玩」）
 *   · `unsure` = 不太确定（「小鲸鱼是谁」「有人叫小鲸鱼吗」这种问别人/只是提及）
 *   两档**都要回**；差别只在**语气** —— unsure 档语气要带「试探 + 确认是不是在喊我们」。
 *
 * @param {string} text
 * @param {object} config
 * @param {{allowRoles?:boolean}} [opt] allowRoles=泛称+呼叫语气也算（默认看 config.summon.matchRoles）
 * @returns {{summon:boolean, confidence?:'sure'|'unsure', why?:string, alias?:string, note?:string}}
 */
export function isSummonText(text, config, opt = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { summon: false, target: null };

  // ★★ 2026-12-09（大哥口径）：**先排除「喊队友」**
  //   「这里是论坛，不是聊天。需要明确指向我们才是『喊我』，
  //     补充需要排除对队友『喊队友』，需要清晰识别。」
  //   ⇒ 指向队友 → 不是喊我（但**明确标出 target**，让上层能分流给队友/记账）。
  //   ⚠️ 先判队友再判自己：万一两边别名有重叠，宁可判成队友（不乱接）。
  const mate = findTeammateTag(raw, config);
  const mine = findTag(raw, config);
  if (mate && !mine) {
    // 去环：如果整条是我们/队友发的正式回复 → 不算呼唤
    if (isOurReplyText(raw, config)) return { summon: false, target: null };
    return {
      summon: false,
      target: 'teammate',
      teammate: mate.teammate,
      alias: mate.tag,
      why: 'teammate_mention',
      note: `在喊队友「${mate.teammate}」，不是喊我们`,
    };
  }

  const hit = mine;
  if (hit) {
    // 结尾带签名 = 我们自己发的，不是喊话
    if (isOurReplyText(raw, config)) return { summon: false, target: null };
    // ★ 分档：先看「不确定」特征，再要求「呼唤语气」
    const conf = SURE_VOCATIVE_RE.test(raw) && !UNSURE_SUMMON_RE.test(raw) ? 'sure' : 'unsure';
    return {
      summon: true,
      target: 'me',
      confidence: conf,
      why: conf === 'sure' ? 'signature' : 'signature_unsure',
      alias: hit.tag,
      note:
        conf === 'sure'
          ? `直接喊「${hit.tag}」`
          : `提到「${hit.tag}」但不确定是不是在喊我们（${UNSURE_SUMMON_RE.test(raw) ? '像在问别人/只是提及' : '没有呼唤语气'}）`,
    };
  }

  const allowRoles = opt.allowRoles ?? config?.summon?.matchRoles !== false;
  if (allowRoles) {
    const s = squash(raw);
    if (ROLE_RE.test(s) && (VOCATIVE_RE.test(s) || /[?？]/.test(raw))) {
      // 泛称（版主/吧主）+ 呼唤语气 → 算喊我们（这个论坛的版主就是我们）
      return { summon: true, target: 'me', confidence: 'sure', why: 'role', alias: '泛称' };
    }
  }
  // 谁都没指（纯玩闹「出来玩呀」/ 闲聊）→ **不是喊我们**
  return { summon: false, target: null };
}

/**
 * 确定的呼唤语气（用于 sure/unsure 分档）
 *
 * ⚠️ 「谁」这类**疑问代词不能算呼唤语气** —— 否则「小鲸鱼是谁」会被当成确定在喊我们。
 *    所以这里用具体动作词（在哪/出来/救命/怎么…）而不是泛问。
 */
const SURE_VOCATIVE_RE =
  /(在吗|在不在|在么|出来|出来玩|出来聊|来一下|快来|救命|帮帮|帮个忙|求助|请问|问下|问一下|问一下|知道|告诉我|怎么|如何|怎么办|求教|help|求助|\?|？)/i;

/**
 * 「不太确定是不是在喊我们」的特征 —— 命中则降档到 unsure
 *
 * ① 转述：玩家在**说别人**喊我们（「有人叫小鲸鱼吗」）
 * ② 问身份/质疑存在（「小鲸鱼是谁」「有小鲸鱼这个角色吗」）
 */
const UNSURE_SUMMON_RE =
  /(有人|谁|谁在|好像|听说|据说|不是|不认识|没见过|叫什么|是谁|哪位|哪位啊|什么意思|是什么东西|是谁啊|有这个人|有这个|叫小鲸鱼)/;

/**
 * 给回复用的**语气提示**（sure / unsure 两档）
 *
 * @param {{summon?:boolean, confidence?:'sure'|'unsure', alias?:string, note?:string}} d isSummonText 的结果
 * @returns {string} 追加到 hint 里的说明；非喊话返回空串
 */
export function summonToneHint(d) {
  if (!d || !d.summon) return '';
  if (d.confidence === 'sure') {
    return `对方**直接喊你**（${d.note || d.alias || '点了你的名'}）—— 正常接话，别装没看见，也别问「你是在叫我吗」。`;
  }
  // unsure：置信度不够 → 语气里带「尝试 + 确认」
  return (
    `对方提到了「${d.alias || '你的称呼'}」，但**不确定是不是在喊你**（${d.note || '语气不明确'}）。\n` +
    `★ 语气要求：**带一点试探**，并顺带确认一下是不是在喊你 —— 例如「在的，是在叫我吗？」这种口吻。\n` +
    `   · 不要装作百分百确定对方在叫你（会显得自作多情）；\n` +
    `   · 也不要只回一句干巴巴的「在」；\n` +
    `   · 先确认，再正常回答；如果是问别人，就自然地说明。`
  );
}

/**
 * 评论正文（富文本摊平）
 *
 * ★★ 2026-12-09 加固（大哥追问「自我识别是不是没改」时实测发现）：
 *   原来只读 `comment.contents`（旧接口 / `adaptCliReply` 适配后的形态）。
 *   而**官方 CLI 的原始评论对象没有 `contents`**，只有 `content`（BBCode 字符串）+
 *   `contents_json`。任何绕过 `adaptCliReply` 的调用点 → 这里返回空串 →
 *   `isOurComment` 的**签名判据静默失效** → 我们自己的回复被判成玩家（自问自答风险）。
 *
 *   现在两级兜底：结构化 contents → `content` 字符串 → `content_raw`。
 *   （不是要求调用方都别用适配层，而是让「忘了适配」不至于变成**静默错判**。）
 */
export function commentText(comment) {
  const structured = flattenContents(comment?.contents);
  if (structured) return structured;
  // CLI 原始对象：`content` 是 BBCode 投影（`[tapemoji=75][/tapemoji]` 这类）
  return String(comment?.content || comment?.content_raw || '');
}

/** 团队成员 user_id 集合（我的 + config.teamUserIds 里列的其他成员） */
export function teamUserIdsOf(config) {
  const ids = [config?.myUserId, ...(config?.teamUserIds || [])]
    .map((x) => String(x || '').trim())
    .filter((x) => x && !x.includes('*')); // 脱敏占位不参与匹配
  return [...new Set(ids)];
}

/**
 * 这条评论是不是「我们这边」发的
 *
 * ★ 2026-12-08 大哥定：**三道判据是「或」的关系，任一命中即算我们方**，
 *   优先级：**签名第一 → 作者 id 第二（可有）→ 数据库记录第三（可有，只认自己发的）**。
 *   （第三道在调用方：候选层 `ourCommentIds` / 帖级门控 / 探针，见 lib/interact.mjs）
 *
 *   ① **签名（第一标识）**：正文**包含**我们的签名（`isOurReplyText`，严格集合含队友签名）。
 *      严格集合 = `reply.signature`（我们） + `reply.teamSignatures[]`（**队友签名**）。
 *      ★ 签名是第一标识 —— 队友的 id 我们不一定配得齐，签名一定认得出。
 *   ② **作者 id（第二标识，可有）**：`myUserId` + `teamUserIds`（**队友 id**）。
 *      不填也能跑（此时只剩签名判据）；填了更稳。
 *
 * @param {object} comment
 * @param {{config?:object, teamIds?:string[]}} [o]
 *        `teamIds` 显式传入优先；没传就自动用配置里的 `myUserId + teamUserIds`
 */
/** 只警告一次（避免每帖刷屏） */
let _warnedNoConfig = false;

export function isOurComment(comment, { config, teamIds = [] } = {}) {
  // ★★ 2026-12-09 加固：作者 id 也要兼容 CLI 原始对象
  //   旧接口 / adaptCliReply 给的是 `author.id`；**CLI 原始对象给的是 `author.user_id`**
  //   → 只读 `id` 时 uid 恒空 → 第二道判据（作者 id）静默失效。
  const uid = String(comment?.author?.id ?? comment?.author?.user_id ?? comment?.author?.userId ?? '');
  const text = commentText(comment);

  // ① 签名（第一标识，**严格集合**）
  // ★★ 2026-12-09（大哥再次明确口径）：
  //   「配置中「版主助手-小鲸鱼」等相关脚本签名是**第一识别判据**（或关系），
  //     当无法识别进行**二道判据**（或关系），仍然无法用**第三判据**。
  //     **这个只有命中任一严格判据（或关系），识别自己**」
  //
  //   ⇒ 删掉原来的 `FALLBACK_TAGS` 宽松兜底（没 config 时用「版主助手/小鲸鱼/大肥鱼」猜）。
  //     那违反「只用严格判据」：`summon.aliases` 是**玩家怎么喊我们**，
  //     拿它认自己 → 玩家说「大肥鱼出来玩呀」会被判成我们发的 → **永不回复**（N14 教训）。
  //
  //   ⇒ 没传 config 是**编程错误**，但不能静默：打一次警告 + 按「无法判定」跳过这一道，
  //     后面还有第二道（作者 id）可用。宁可漏认，也不要误认玩家。
  if (config) {
    if (isOurReplyText(text, config)) return true;
  } else if (!_warnedNoConfig) {
    _warnedNoConfig = true;
    console.warn(
      '[isOurComment] 调用方没传 config → 无法用**严格签名**判定是不是我们自己（按「不是我们」处理）。' +
        '这是编程错误，请修调用点。'
    );
  }

  // ② 作者 id（第二标识，可有）：显式名单 ∪ 配置名单
  const ids = new Set([...teamIds, ...teamUserIdsOf(config)].map((x) => String(x || '').trim()).filter(Boolean));
  if (uid && ids.has(uid)) return true;

  return false;
}
