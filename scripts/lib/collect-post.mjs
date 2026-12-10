// 征集/活动帖判定 —— 「官方活动帖」到底该不该回（2026-12-09 大哥口径）
//
// ## 大哥原话
//
// > 「官方活动帖，不是一律不需回。主要看官方这个是不是允许讨论、是否只是让发码的。
// >   这个判断，只用看对应『帖子内容』里有没有，**要求回复内容、或回复格式**。
// >   **如果有就不需要回，如果没有，就可以回**。
// >   辅助参考是玩家回复是不是**内容相似、或格式化明显**。」
//
// ## 所以这不是「活动帖一律不回」
//
// 反例（**可以回**）：
//   · 官方发个公告说「版本更新了，有问题在这反馈」→ 没有要求格式 → 玩家问「我的号丢了怎么办」→ **该回**
//   · 活动帖里玩家追问「这个奖励什么时候发」→ 没有要求格式 → **该回**
//
// 正例（**不需要回**）：
//   · 「在本帖下方留下你的12周年祝福，即可参与」→ 有明确要求 → 玩家留言是**参赛**，不是提问
//   · 「回复格式：区服+ID+想说的话」→ 有格式要求 → 玩家在**填表**
//
// ## 三档结论
//
//   · `yes`   —— 帖子里有**显式的回复要求/格式** → 该帖评论**不需要回**（硬闸）
//   · `maybe` —— 没有显式要求，但**玩家回复高度相似/格式化明显** → **不硬拦**，只作为提示
//                （大哥说「辅助参考」—— 辅助就是辅助，不能拿它一刀切掉整帖）
//   · `no`    —— 既没要求、回复也各异 → **可以回**
//
// ⚠️ 为什么 `maybe` 不能升级成硬闸：PVZ2 论坛经常出现「同一个 bug 大家排队复述」，
//   那也会导致回复高度相似，但**恰恰是该回**的（同一问题堆积说明没人管）。

/** 显式要求玩家「按某种内容/格式回复」的信号 */
const EXPLICIT_REQ = [
  { re: /回复格式|回复的格式|回帖格式/, why: '写明「回复格式」' },
  { re: /(按|照)(以下|如下|此)格式|格式\s*[:：]/, why: '要求按格式填写' },
  // 「请按以下格式回复」/「请按格式留言」—— 词序和上一条相反，得单独认
  { re: /请(按|依|按照).{0,10}(格式|以下|如下)/, why: '要求按格式填写' },
  { re: /(在)?(本)?(帖|帖子|评论区|评论中|评论区中|下方)(里|中|下方|下面)?留下/, why: '要求在本帖下方留言' },
  { re: /(留下|分享|写下|说出)(你|您)的/, why: '要求留下你的内容' },
  { re: /回复内容|留言内容|参与方式|参与格式|参与要求/, why: '写明参与方式/回复内容' },
  { re: /(请|需要)(在)?(评论|回复|留言)/, why: '明确要求回复' },
  { re: /复制.{0,8}(模板|格式)|跟帖|接龙/, why: '要求复制模板/跟帖' },
  { re: /即可视为(参与|参加)成功|视为参与成功/, why: '写明「回复即参与」' },
  { re: /(抽取|随机抽|抽)\s*\d+\s*位/, why: '抽奖规则（通常伴随参赛留言）' },
];

/** 话题标签 / 固定前缀这类「格式化」特征
 *  ⚠️ TapTap 的话题标签是**单个 `#` 开头、没有闭合的**（实测正文尾部：「#植物大战僵尸2 #植物大战僵尸 #游戏福利」）
 *  所以不能要求成对 `#…#`，否则一个都认不出来。
 */
const TOPIC_TAG_RE = /#[^\s#]{2,20}/;

/** 把评论文本规整成可比较的形态 */
function norm(text) {
  return String(text || '')
    .replace(/\[(?:表情_[^\]]+|tapemoji=\d+[^\]]*|TapTap×[^\]_]+_[^\]]+|\/tapemoji)\]/g, '')
    .replace(/\[b\]|\[\/b\]|\[i\]|\[\/i\]|\s+/g, ' ')
    .trim();
}

/**
 * 玩家回复的相似度 / 格式化程度（辅助参考）
 *
 * @returns {{similarRatio:number, taggedRatio:number, n:number, sample:string}}
 *   similarRatio = 前 20 字重复的比例（1 - 不同前缀数 / 总数）
 */
export function commentSimilarity(comments = []) {
  const texts = comments
    .map((c) => norm(c?.__text || c?.text || ''))
    .filter((t) => t.length >= 4);
  if (!texts.length) return { similarRatio: 0, taggedRatio: 0, n: 0, sample: '' };
  const heads = texts.map((t) => t.slice(0, 20));
  const uniq = new Set(heads);
  const tagged = texts.filter((t) => TOPIC_TAG_RE.test(t)).length;
  return {
    similarRatio: texts.length >= 3 ? 1 - uniq.size / texts.length : 0,
    taggedRatio: tagged / texts.length,
    n: texts.length,
    sample: heads[0] || '',
  };
}

/**
 * 判这一帖是不是「征集类」（玩家留言 = 参赛/填表，不是提问）
 *
 * @param {{post?:object, comments?:Array}} o
 *   post 需要 `title` / `text`（正文原文）；`imageText` 有也算进去
 * @param {object} [config]
 * @returns {{collect:'yes'|'maybe'|'no', why:string, signals:object}}
 */
export function judgeCollectPost({ post = {}, comments = [] } = {}, config = {}) {
  // ★ 只看帖子**自己的文字**（标题 + 正文 + 图里文字）—— 大哥原话「只用看对应帖子内容里有没有」
  const body = [post.title, post.text, post.imageText].filter(Boolean).join('\n');
  const cfg = config?.post?.collect || {};
  // ⚠️ 门槛只用来挡「空帖/纯标点」这类不可能含要求的帖子。
  //   原来设 30 字 —— 结果「回复格式：区服+ID+想说的话」这种**又短又明确**的要求被跳过了。
  //   显式要求本身就是强信号，不该因为正文短就放弃检查。
  const thin = Number(cfg.thinBodyLen ?? 8);

  const hits = [];
  if (body.length >= thin) {
    for (const { re, why } of EXPLICIT_REQ) if (re.test(body)) hits.push(why);
  }

  const sim = commentSimilarity(comments);
  const signals = { bodyLen: body.length, explicit: hits, ...sim };

  if (hits.length) {
    return {
      collect: 'yes',
      why: `帖子里有明确的回复要求（${hits.slice(0, 2).join(' / ')}）→ 玩家留言属参赛/填表，不需回`,
      signals,
    };
  }

  // 辅助：回复高度相似 / 大量带话题标签 → 只是提示，**不硬拦**
  const strongSimilar = sim.n >= 3 && (sim.similarRatio >= 0.5 || sim.taggedRatio >= 0.6);
  if (strongSimilar) {
    return {
      collect: 'maybe',
      why:
        `帖子没写回复要求，但玩家回复高度相似（前20字重复率 ${(sim.similarRatio * 100).toFixed(0)}%` +
        `${sim.taggedRatio >= 0.6 ? ` / 话题标签 ${(sim.taggedRatio * 100).toFixed(0)}%` : ''}）→ 疑似跟风留言，**仅供参考，不拦**`,
      signals,
    };
  }

  return { collect: 'no', why: '帖子没写回复要求，玩家回复也各异 → 当普通帖，可回', signals };
}