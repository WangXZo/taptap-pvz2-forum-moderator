// 巡检自治自愈（2026-11-27 大哥定论）
//
// ## 核心定位（v6 定论）
//
// > 「回访 = 纯只读巡检 → 发现漏回/说错/该收手 → 写报告，不发帖」—— **这个不对**
// > 「可以写报告，但不是为了写报告，**请自行处理不要给人工。要自治**。」
// > 「漏回，核实后，走对应流程（通知验证、走回复流程）。」
// > 「说错，核实后，走对应流程（道歉、走回复流程）。」
// > 「该收手，核实后，走对应流程（标记该帖，对应流程不再回复）。」
//
// 所以巡检 = **自治自愈机**，不是报告机：
//
//   发现（三类）→ 核实 → 自动走对应流程闭环 → 报告只是**证据留痕**
//
// ## 三条闭环
//
// | 发现 | 核实 | 动作 |
// |------|------|------|
// | 漏回 | **通知验证**（通知收到过吗） | 收到过→处理卡住；没收到→通知漏报→补发 |
// | 说错 | 三源核实（玩家纠正 / 库内冲突 / 官方过期）→ 四分支 | 道歉 / 降调讨论 / 道歉+讨论 / 停止回复 |
// | 该收手 | 回超 N 条 + 玩家明确不满（**对我们**，不是对游戏） | 标记 chatterStop → 全通道按 kind 分流停发 |
//
// ## 为什么不能「只出报告」
//
// 报告甩给人工 = 把自治系统退化成告警器。人工只该管「业务上不能自动表态」的
//（钱/账号/封禁/求码）。这三类都能自动处理，因为判据是确定的。

// ★ 2026-12-08（P2-9）：删掉三个**未使用**的导入（只出现在 import 行，全文件零引用）：
//   `markHandled` / `ensureDeltaTable`（post-delta）、`isHumanOwned`（human-owned，
//   本文件只用 `shouldSkipByHuman` 那个包装）。留着会让读者以为这里有额外副作用。
import { pendingComments } from './post-delta.mjs';
// ★ 2026-12-09（大哥口径）：征集/活动帖判定 —— 判「帖子正文里有没有要求回复内容/格式」
import { judgeCollectPost } from './collect-post.mjs';
import { detectCallOut, auditOurReplies, markChatterStopped } from './complaint.mjs';
// ★ 2026-12-04：「玩家在喊我们」判定（本来就有 isSummonText，这里只是巡检线接上）
import { isSummonText } from './signature.mjs';
import { isOurComment } from './signature.mjs';
import { isPlayerDissatisfaction } from './interact.mjs';
import { canPostIn } from './post-stop.mjs';
import { shouldSkipByHuman } from './human-owned.mjs';
// 「说错」四分支逻辑已拆到 lib/self-correct.mjs（事实问题 vs 时序问题，分开更容易改对）。
// 这里 re-export，老调用方（collect / 测试）不用改。
import { extractCorrection, classifyWrong, buildCorrectionClaim, targetsUs, MENTIONS_US_RE } from './self-correct.mjs';
export { extractCorrection, classifyWrong, buildCorrectionClaim, targetsUs, MENTIONS_US_RE };

/** 巡检结论：本轮发现了什么、做了什么 */
export function emptyReport() {
  return {
    missed: [], // 漏回（已核实）
    wrong: [], // 说错（已核实）
    stopped: [], // 该收手（已标记）
    skipped: [], // 跳过（人工接管 / 已处理 / 不在窗口）
  };
}

// ---------- 漏回 ----------

/**
 * 通知验证（准绳 §四）—— 这是「漏回」分支的**核心核实步骤**
 *
 * > ├ 收到过 → 不是漏接，是**处理卡住** → 重新入队 + 告警
 * > └ 没收到 → **通知漏报** → 按类型决定补不补 → 记一笔漏报 → 累计漏报率
 *
 * ## 为什么必须做这一步
 *
 * 通知通道是**主通道**，巡检是兜底。两者都收到同一件事 → 说明是处理卡住了
 * （通知到了但没被处理完，比如上一轮中途崩了）；
 * 只有巡检收到 → 说明**通知通道漏报了**（纯文本 @ 不触发通知 / 分页漏了 / 接口异常）。
 *
 * 两种情况的处置完全不同：
 *   · 处理卡住 → 重新走正常流程（不该算「巡检补发」，否则统计失真）
 *   · 通知漏报 → 才算巡检兜底成功，要记漏报率（持续 >0 就得查通知接口）
 *
 * ## 怎么判「通知收到过」
 *
 * 通知里带的是 `momentId + commentId`（commentId = **玩家新回复的 id**）。
 * 所以只要某条漏回候选的 commentId 出现在通知记录里 → 通知收到过。
 *
 * @param {string} commentId 漏回候选的评论 id
 * @param {Set<string>|Array<string>} notifiedCommentIds 通知里出现过的 commentId 集合
 * @returns {{notified:boolean, verdict:'stuck'|'notify_missed', why:string}}
 */
export function verifyByNotify(commentId, notifiedCommentIds) {
  const cid = String(commentId || '');
  const set = notifiedCommentIds instanceof Set ? notifiedCommentIds : new Set((notifiedCommentIds || []).map(String));
  if (cid && set.has(cid)) {
    return {
      notified: true,
      verdict: 'stuck',
      why: '通知收到过但没处理完 → 处理卡住，重新走正常流程（不算巡检补发）',
    };
  }
  return {
    notified: false,
    verdict: 'notify_missed',
    why: '通知没收到 → 通知通道漏报，走巡检兜底补发',
  };
}

/**
 * 核实「漏回」：玩家回了我们、我们没接
 *
 * 四个条件同时满足才算漏回：
 *   ① 玩家新评论（在增量表的 pending 里）
 *   ② 这条是**回我们的**（父评论是我们发的）或 **@我们**
 *   ③ **我们没回过**（post_event 无 interact_reply 记录）
 *   ④ 不是队友发的 / 不是纯客套 / 不是求码帖
 *
 * @param {object} o
 * @param {object} o.db post-records 库
 * @param {string} o.postId
 * @param {Array}  o.comments 本轮拉到的评论（一级，含 child_posts）
 * @param {object} o.config
 * @param {Array}  o.teamIds
 * @param {Function} [o.hasDoneEvent]
 * @returns {Array<{commentId, authorId, author, text, parentId, level, reason}>}
 */
export function findMissedReplies({
  db,
  postId,
  comments = [],
  config = {},
  teamIds = [],
  hasDoneEvent = () => false,
  /**
   * ★ 2026-12-01 新增（可选）：**被跳过时的回调**，用来抓「假阴」
   *
   * 为什么需要：这个函数只返回「判出来的漏回」。而准绳 §十四 指标 8 是
   * **「漏接判定 ≥ 90%」** —— 那本质是**召回**（该回的里判出了多少），
   * 只看「判出来的」只能算精确率，**判不出的那些永远看不见**。
   * 所以把「看着像该回、但被某个闸拦掉」的也吐出来，样本才能覆盖假阴。
   *
   * ⚠️ 默认 `null` —— 不传就完全不改行为（老调用方零影响）。
   * @param {{commentId:string, why:string, text:string, parentId:string|null}} info
   */
  onSkip = null,
  /**
   * ★★ 2026-12-09（大哥口径）：**帖子上下文**
   *
   * 大哥原话：「机器判断时，帖子上下文，需要按照帖子层级。补充父内容作为上下文
   *           （这个在答疑有类似的，可以参考。）」
   *
   * 之前这里**完全没有帖子**（只有 postId + comments）→ 判定只能看单条评论文字，
   * 于是「官方活动帖里玩家在留言参赛」和「普通帖里玩家在问问题」机器区分不出来。
   *
   * @type {{title?:string, text?:string, imageText?:string}}
   */
  post = null,
  /**
   * ★★ 2026-12-09：**父链取文本**（按帖子三层结构：帖子 → 一级回复 → 楼中楼）
   *
   * 与答疑侧 `thread-context.mjs:contextForNode` 同一套层级语义，
   * 但这里只取「父链」用于**判断**，不做整棵树展开（判断不需要那么多上下文）。
   *
   * @type {((commentId:string)=>{parentText?:string, parentAuthor?:string, postText?:string, chain?:string[]})|null}
   */
  contextOf = null,
} = {}) {
  if (!postId || !comments.length) return [];
  // ★★ 2026-12-09（大哥口径）：**征集帖判定**
  //   「官方活动帖不是一律不需回。主要看官方这个是不是允许讨论、是否只是让发码的。
  //     这个判断，只用看对应帖子内容里有没有，要求回复内容、或回复格式。
  //     如果有就不需要回，如果没有，就可以回。」
  //   ⇒ 判 `yes` 时，该帖评论**默认不需回**（玩家在参赛/填表）；
  //     但**明确在喊我们**的例外（玩家在活动帖里 @ 我们问问题 → 还是要接）。
  const collectVerdict = post ? judgeCollectPost({ post, comments }, config) : { collect: 'no', why: '' };
  // 摊平 + **父链索引**（2026-12-09 大哥口径：判断时要按帖子层级补充父内容）
  const byId = new Map();
  const flat = [];
  for (const c of comments) {
    byId.set(String(c.id_str || ''), c);
    flat.push({ c, parentId: null });
    for (const k of c.child_posts || []) {
      byId.set(String(k.id_str || ''), k);
      flat.push({ c: k, parentId: String(c.id_str || '') });
    }
  }
  /** 取父评论（一步父链；三层结构最多就到父） */
  const parentOf = (pid) => (pid ? byId.get(String(pid)) || null : null);
  // 我们发过的评论 id
  const ourIds = new Set(
    flat
      .filter((x) => isOurComment(x.c, { config, teamIds }))
      .map((x) => String(x.c?.id_str || ''))
      .filter(Boolean)
  );
  // 增量表里「见过但没处理」的
  const pending = new Set(
    (pendingComments(db, postId, { limit: 200 }) || []).map((r) => String(r.comment_id))
  );

  const out = [];
  for (const { c, parentId } of flat) {
    const cid = String(c?.id_str || '');
    if (!cid) continue;
    // ★ 2026-12-01 调整判定顺序：**先判「是不是冲我们来的」**，再看各闸。
    //   目的：把「玩家明明在跟我们说话、却被某个闸拦掉」的记录下来（onSkip）——
    //   这批就是**假阴候选**，不记就永远算不出召回（准绳指标 8 是召回口径）。
    //   顺序变了但 out 的内容不变（下面各 continue 条件互斥，走哪条都只 continue 一次）。
    if (ourIds.has(cid)) continue; // 我们自己发的，压根不算候选
    if (isOurComment(c, { config, teamIds })) continue; // 同上（兜底：作者 id + 签名）

    const isNested = Boolean(parentId);
    const repliesUs = isNested && ourIds.has(String(parentId));
    const text = String(c?.__text || '');
    // ★★ 2026-12-09（大哥口径 C）：**按帖子层级补父内容**
    //   父评论是谁说的，决定这句话是在「跟我们说」还是「跟别的玩家说」。
    const parentC = parentOf(parentId);
    const parentText = String(parentC?.__text || '');
    const parentAuthor = String(parentC?.author?.name || '');
    const parentIsOurs = Boolean(parentC) && isOurComment(parentC, { config, teamIds });
    // 父评论是**别的玩家** → 这是玩家之间的对话
    const parentIsOtherPlayer = Boolean(parentC) && !parentIsOurs;

    const callout = detectCallOut(text, config);
    // ★ 2026-12-04（大哥定口径）：**「小鲸鱼在吗」这类「直接喊我们」也算「冲我们来」**。
    const summonHit = isSummonText(text, config);
    // ★★ 2026-12-09：**玩家间对话里的投诉词不算「冲我们来」**
    //   例：A 玩家骂 B 玩家「你回的是什么鬼东西」→ 那是他们吵架，不是投诉我们。
    //   判据：父评论存在、且父评论是别人说的 → 投诉词不成立；只有「明确喊我们/回我们」才算。
    const calloutToUs = callout.mode !== 'none' && !parentIsOtherPlayer;
    const summon = calloutToUs || summonHit.summon === true;
    // 跟我们无关的（普通楼中楼闲聊、别人的对话）→ 不记，记了全是噪音
    if (!repliesUs && !summon) continue;

    const skip = (why) => {
      if (onSkip) {
        // ★ 2026-12-09（大哥）：**不再截 200 字**；并且带上**父链上下文**（标注要看）
        onSkip({
          commentId: cid,
          why,
          text: text.slice(0, 50000),
          parentId: isNested ? String(parentId) : null,
          parentText: parentText.slice(0, 50000),
          parentAuthor,
          parentIsOurs,
        });
      }
    };

    // ① 不在增量表 pending 里 —— 可能是老帖的历史评论，也可能**被误标了 handled**
    if (!pending.has(cid)) {
      skip('not_pending');
      continue;
    }
    // ★★ 2026-12-09：征集帖（帖子正文里写了「回复格式/在本帖下方留下…」）→ 不需回
    //   ⚠️ 例外：**明确在喊我们**（`isSummonText` 命中 sure/unsure）→ 仍要接，
    //      因为玩家可能在活动帖里专门问我们一件事（大哥：不是一律不需回）。
    if (collectVerdict.collect === 'yes' && summonHit.summon !== true) {
      skip(`collect_post:${collectVerdict.why.slice(0, 40)}`);
      continue;
    }
    // ③ 我们回过了 —— 若 done 事件记错，这条就是假阴
    if (hasDoneEvent(postId, 'interact_reply', { key: 'commentId', value: cid })) {
      skip('already_replied');
      continue;
    }
    out.push({
      commentId: cid,
      authorId: String(c?.author?.id || ''),
      author: String(c?.author?.name || ''),
      text,
      parentId: isNested ? String(parentId) : null,
      level: isNested ? 2 : 1,
      // ★ 2026-12-09（大哥口径 C）：**父链上下文进结果**（样本记录/判定/标注都要用）
      parentText: parentText.slice(0, 50000),
      parentAuthor,
      parentIsOurs,
      // ⚠️ 2026-11-27：createdAt 必须带出来 —— 巡检靠它判时效窗（太新等通知/太旧只留证据）。
      //   漏了这个字段 → 全部按「刚到」处理 → 永远 too_new，漏回永远补不出去。
      //   单位统一：TapTAP 的 created_time 是**秒**，增量表里可能存毫秒 → 一律转毫秒。
      createdAt: toMs(c?.created_time),
      reason: repliesUs ? '回复了我们' : '喊我们',
    });
  }
  return out;
}

// ---------- 说错（四分支）----------
// 逻辑已拆到 lib/self-correct.mjs（本文件顶部 re-export）。
// 为什么拆：漏回是「时序问题」（谁先说话），说错是「事实问题」（谁说的对）——
//   核实方法、失败后果都不同：漏回判错=多回一句（可容忍）；说错判错=**乱道歉**（更糟）。
//   放一起改，容易改一个误伤另一个。

// ---------- 该收手 ----------

/**
 * 判定「该收手」（大哥定论：回超 N 条 + 玩家明确不满）
 *
 * ⚠️ 方向必须分清：
 *   · 「别刷了」「这大肥鱼疯了」 → 骂**我们** → 收手
 *   · 「退游」「不玩了」        → 骂**游戏** → **不收手**（该安抚）
 *
 * @param {object} o
 * @param {Array} o.comments
 * @param {object} o.config
 * @param {Array} o.teamIds
 * @param {number} [o.maxPerPost] 条数阈值（默认 config.watch.interact.stopMaxPerPost）
 * @returns {{shouldStop:boolean, why:string, ourCount:number, signals:Array}}
 */
export function checkShouldStop({ comments = [], config = {}, teamIds = [], maxPerPost } = {}) {
  const limit = Number(maxPerPost ?? config?.watch?.interact?.stopMaxPerPost ?? config?.spamStop?.proactiveMax ?? 3);
  const flat = [];
  for (const c of comments) {
    flat.push({ c, parentId: null });
    for (const k of c.child_posts || []) flat.push({ c: k, parentId: String(c.id_str || '') });
  }
  const audit = auditOurReplies(flat, {
    config,
    teamIds,
    dupSim: config.spamStop?.dupSim ?? 0.3,
  });
  // 找「对我们不满」的信号（排除「对游戏不满」）
  const signals = [];
  for (const { c } of flat) {
    if (isOurComment(c, { config, teamIds })) continue;
    const text = String(c?.__text || '');
    if (!text) continue;
    const d = isPlayerDissatisfaction(text, { calledOut: detectCallOut(text, config) });
    if (d.yes) signals.push({ commentId: String(c?.id_str || ''), text: text.slice(0, 80), why: d.why });
  }
  if (audit.count > limit && signals.length) {
    return {
      shouldStop: true,
      why: `我们已在这帖回 ${audit.count} 条（>${limit}）+ 玩家明确不满（${signals[0].why}）`,
      ourCount: audit.count,
      signals,
    };
  }
  return { shouldStop: false, why: '', ourCount: audit.count, signals };
}

/**
 * 执行「该收手」：标记 chatterStop
 * @returns {{stopped:boolean, why:string}}
 */
export function applyStop({ state, postId, why, ourCount = 0, signals = [] }) {
  if (!state || !postId) return { stopped: false, why: 'no_state' };
  const r = markChatterStopped(state, postId, {
    why,
    scope: 'inspect',
    ourCount,
    by: signals[0]?.commentId || '',
    text: signals[0]?.text || '',
  });
  return { stopped: Boolean(r?.stopped), why: r?.why || why };
}

// ---------- 巡检主流程 ----------

/**
 * 巡检一个帖：发现三类问题，返回「该做什么」（不直接发帖 —— 由调用方走对应通道）
 *
 * ⚠️ 为什么不在这里直接发：
 *   「发帖」要走各自通道的护栏（kind 校验、泄露自检、幂等门、发送层记账）。
 *   巡检只负责**判定与编排**，执行交给既有通道 —— 这样不新造第二条发帖路径。
 *
 * @param {object} o
 * @param {object} o.db
 * @param {string} o.postId
 * @param {Array}  o.comments 本轮拉到的评论
 * @param {object} o.state
 * @param {object} o.config
 * @param {Array}  o.teamIds
 * @param {Function} [o.hasDoneEvent]
 * @param {number} [o.nowMs]
 * @returns {{missed:Array, wrong:Array, stop:object|null, skipped:string|null}}
 */
export function inspectPost({
  db,
  postId,
  comments = [],
  state = {},
  config = {},
  teamIds = [],
  hasDoneEvent = () => false,
  nowMs = Date.now(),
  /** ★ 2026-11-27：本轮通知里出现过的 commentId（用于「通知验证」） */
  notifiedCommentIds = [],
  /**
   * ★ 2026-11-27：库内核实回调 —— 「说错」四分支判定的库内事实来源。
   * @param {string} claim 玩家的说法
   * @returns {{libHasData?:boolean, libAgreesWithPlayer?:boolean, libHasConflict?:boolean, isFactError?:boolean, entry?:object}}
   */
  lookupLib = null,
  /**
   * ★★ 2026-12-09（大哥口径）：**帖子上下文**（标题/正文/图里文字）
   *
   * 之前 `inspectPost` 拿不到帖子 → 判定只能看单条评论，
   * 「官方征集帖里玩家在留言参赛」和「普通帖里玩家在提问」机器分不出来。
   *
   * @type {{title?:string, text?:string, imageText?:string}|null}
   */
  post = null,
  /** ★★ 2026-12-09：父链取文本（三层结构：帖子 → 一级回复 → 楼中楼） */
  contextOf = null,
} = {}) {
  const out = { missed: [], wrong: [], stop: null, skipped: null, notifyHealth: null, candidates: [] };

  // ① 人工接手的帖 → 完全跳过（不补发、不报告）
  //   ★ 受 config.watch.humanOwnedSkip 控制（准绳 §十一）
  const human = shouldSkipByHuman(state, postId, config);
  if (human.skip) {
    out.skipped = human.why;
    return out;
  }

  // ② 该收手（先判 —— 收了手就不该再补发凑热闹）
  if (config?.watch?.interact?.stopAllChannels !== false) {
    const stopChk = checkShouldStop({ comments, config, teamIds });
    if (stopChk.shouldStop) {
      out.stop = stopChk;
    }
  }

  // ③ 漏回 —— 每条都先过「通知验证」（准绳 §四 核心核实）
  //   ★ onSkip 收集「玩家明明在跟我们说话、却被闸拦掉」的 → 假阴候选（指标 8 要算召回）
  const missed = findMissedReplies({
    db,
    postId,
    comments,
    config,
    teamIds,
    hasDoneEvent,
    // ★ 2026-12-09：帖子上下文（征集帖判定要用）+ 父链取文本
    post,
    contextOf,
    onSkip: (info) => out.candidates.push(info),
  });
  if (missed.length) {
    const delayMin = Number(config?.watch?.interact?.inspectDelayMin ?? 10);
    const maxAgeH = Number(config?.watch?.interact?.inspectMaxAgeHours ?? 2);
    const replyKinds = config?.watch?.interact?.inspectReplyKinds || ['answer'];
    // ★ 补发总开关：D1/D2 档可以只发现不补发
    //
    // ★ 2026-12-04 改（阶段核实抓到）：`!== false` 是 **fail-open** ——
    //   配置里**这个键缺失**时结果是 true（自愈**开**）。
    //   后果：config 丢字段 / 被片段化 / 换了份配置 → D2 悄悄变 D3，
    //   自愈开始补发，而我们以为还在「只巡检」。**这是最危险的失效方向**：
    //   D3 出事就是 874370548564495081 那种「一次性回一堆」。
    //   改成 `=== true`：**默认关**，要开必须显式写 true。
    //
    //   影响：config.json 里 `watch.interact.selfHealEnabled` 显式是 false → 行为不变。
    const autoReplyOn = config?.watch?.interact?.selfHealEnabled === true;
    let notifyMissedCount = 0;

    for (const m of missed) {
      // ⭐ 通知验证（先做 —— 决定这是「处理卡住」还是「通知漏报」）
      const v = verifyByNotify(m.commentId, notifiedCommentIds);
      if (!v.notified) notifyMissedCount++;

      // 增量表里记的 created_at（秒或毫秒都可能，统一成毫秒）
      const createdAtMs = Number(m.createdAt || 0);
      const ageMin = createdAtMs ? (nowMs - createdAtMs) / 60000 : 0;

      // 太新 → 等通知通道；太旧 → 只留证据
      if (ageMin && ageMin < delayMin) {
        out.missed.push({ ...m, verdict: 'too_new', notify: v, note: `才 ${Math.round(ageMin)} 分钟，等通知通道` });
        continue;
      }
      if (ageMin && ageMin > maxAgeH * 60) {
        out.missed.push({ ...m, verdict: 'too_old', notify: v, note: `已 ${Math.round(ageMin / 60)} 小时，只留证据` });
        continue;
      }

      // 收手后：凑热闹类不补，答疑类照补
      // ★ 2026-11-30 修正：`kind` 原来是**硬编码 'interact'** →
      //   准绳 §六 的「答疑类必回 / 凑热闹类可不回」分流形同虚设：
      //   所有补发都按 interact 放行，`inspectReplyKinds:['answer']` 这个配置**从没被读过**。
      //   现在按内容判类型，并且**只补配置里列出的类型**。
      const kind = looksExplicitQuestion(String(m.text || '')) ? 'answer' : 'interact';

      // ── ★ 2026-12-01 修正（N10）：`stuck` 判定必须**先于** kind / gate / observe_only ──
      //  准绳 §四 两条处置**不同**：
      //    「收到过 → 不是漏接，是**处理卡住** → 重新入队+告警」
      //    「没收到 → **通知漏报** → 按类型决定补不补」
      //  ⇒ stuck 的动作是「交回正常通道重新处理」，**既不是补发、也不是自愈动作**，
      //    所以它跟 `inspectReplyKinds`（补发白名单）和 `selfHealEnabled`（自愈总闸）**都无关**。
      //
      //  ★ 原来的位置错在：我把 stuck 判定放在了 kind_skipped / gated / observe_only **之后**。
      //    后果（D2 档下实测必然如此）：
      //      · `selfHealEnabled=false`（D2 档）→ `!autoReplyOn` 先命中 → 一律判 `observe_only`
      //        → **stuck 永远判不出来**，准绳 §四 的「重新入队+告警」形同不存在
      //      · 非答疑类 → `kind_skipped` 先命中 → 同样轮不到 stuck
      //    也就是说：这个分支写完之后**一次都没真正执行过**（当前正好是 D2）。
      //
      //  为什么「不补发」不会漏掉它：stuck 的评论保持 `post_delta.handled=0`（见 collect.mjs
      //  的 settled 名单 —— 只标 too_old / 已纠正），下一轮 `findMissedReplies` 的
      //  `pendingComments()` **仍会把它捞出来** → 这就是「重新入队」；
      //  而正常通道（通知驱动帖 forceComments=true）同一轮也会读评论算候选 → 它会被接话。
      //  巡检在这里**只标记 + 告警，绝不抢答**（否则会用答疑文案顶掉本该是接话的那条）。
      if (v.verdict === 'stuck') {
        out.missed.push({
          ...m,
          verdict: 'stuck',
          notify: v,
          kind,
          note: '通知已到但处理卡住 → 保持 pending 重新入队 + 告警（准绳 §四），巡检不抢答',
          source: 'stuck',
        });
        continue;
      }

      if (!replyKinds.includes(kind)) {
        out.missed.push({
          ...m,
          verdict: 'kind_skipped',
          notify: v,
          kind,
          note: `「${kind}」类不在补发范围（${replyKinds.join('/')}）`,
        });
        continue;
      }
      const gate = canPostIn(state, postId, { kind, nowMs });
      if (!gate.ok) {
        out.missed.push({ ...m, verdict: 'gated', notify: v, note: gate.reason });
        continue;
      }
      // 补发开关关着 → 只报不补（D2 档观察期）
      if (!autoReplyOn) {
        out.missed.push({ ...m, verdict: 'observe_only', notify: v, note: `补发已关闭（selfHealEnabled=false），仅记录` });
        continue;
      }
      // 通知漏报 → 巡检补发（答疑类必回 / 凑热闹类可不回）
      out.missed.push({
        ...m,
        verdict: 'reply',
        notify: v,
        note: `通知漏报 → 巡检补发（${replyKinds.join('/')} 类）`,
        kind,
        source: 'inspect',
      });
    }

    // 通知健康度（给人看主通道有没有洞）
    out.notifyHealth = { checked: missed.length, missed: notifyMissedCount };
  }

  // ④ 说错（玩家纠正）
  //   ★ 受 config.watch.interact.selfHealCorrectKinds 控制：只有列进去的 kind 才做库侧补纠正。
  //     为什么要有这个开关：补库是**写操作**，会改动答疑库/资料库；
  //     观察期（D2）可能只想看「发现了哪些纠正」，不想真写进去。
  const correctKinds = config?.watch?.interact?.selfHealCorrectKinds;
  const correctOn = Array.isArray(correctKinds) ? correctKinds.length > 0 : correctKinds !== false;

  // ── ★ 2026-11-30 事故修复：说错必须有「对象」和「时序」 ──────────────
  //   事故帖 874782910052305151：玩家发的是**信息补充**（「应用商店更新了最新版才能进」），
  //   巡检却判成「玩家纠正我们」→ 发了道歉，还把玩家的话复述成「我说错了」。
  //   根因三件（逐条修）：
  //   ① 纠正词太宽（已在 self-correct.mjs 拆强/弱两档）
  //   ② **丢了 parentId** → 判不出「这条是不是在回我们」
  //   ③ 没有「对象/时序」前提 → 光凭「库内与玩家一致」就道歉
  //
  //   事故的真相（live 库倒推）：
  //     11-26 02:15  玩家发**顶层**评论 406330806（parentId=null）
  //     11-26 09:13  **我们**还夸了他（praise_reply）
  //     11-30 15:06  巡检把玩家那条判成「纠正我们」→ 发了道歉
  //   玩家那条既不是回我们、也早于我们发言 → 双重出局。
  const flatPairs = flattenPairs(comments);
  // ★★ 2026-12-09（大哥口径 B）：**父链索引** —— 判「玩家是不是在纠正我们」必须能看到
  //   「**我们上一句说了什么**」。原来只有 `lookupLib`（库内事实），看不到我们自己的原话，
  //   所以只能靠「库内与玩家一致」间接猜，判不出「我们说的这句 vs 玩家说的那句」到底冲不冲。
  const byId2 = new Map();
  for (const { c } of flatPairs) byId2.set(String(c?.id_str || ''), c);
  // 我们发过的评论 id + 它们的发言时间 + **我们最后一句的原文**
  const ourIds = new Set();
  let ourLastAt = 0;
  let ourLastText = '';
  for (const { c } of flatPairs) {
    if (!isOurComment(c, { config, teamIds })) continue;
    const cid = String(c?.id_str || '');
    if (cid) ourIds.add(cid);
    const at = toMs(c?.created_time);
    if (at > ourLastAt) {
      ourLastAt = at;
      ourLastText = String(c?.__text || '');
    }
  }

  for (const { c, parentId } of flatPairs) {
    if (isOurComment(c, { config, teamIds })) continue;
    const text = String(c?.__text || '');
    const corr = extractCorrection(text);
    if (!corr.isCorrection) continue;
    const cid = String(c?.id_str || '');
    // ★ 2026-11-30 修「重复处理」：同一条纠正每轮都被重新发现 → 每轮都重写库、
    //   每轮都往报告里塞一遍（实测 15:06 / 15:37 / 16:09 各处理一次 corr_406330806）。
    //   幂等门：这条评论我们已经判过「说错」→ 本轮不再重复发现。
    if (cid && hasDoneEvent(postId, 'wrong_reply', { key: 'commentId', value: cid })) {
      continue;
    }
    // ★ 对象 + 时序判定（lib/self-correct.mjs targetsUs）
    //   replyingToUs —— 父评论是我们的（强证据）
    //   afterOurReply —— 这条晚于我们在这帖的最后一次发言（时序前提）
    const replyingToUs = Boolean(parentId) && ourIds.has(String(parentId));
    // ★★ 2026-12-09（B）：**我们被纠正的那句话**
    //   优先取父评论（他直接回我们的那条）；拿不到就取我们在这帖的最后一次发言。
    //   有了它，LLM 组答时才知道「我们到底说了什么」→ 道歉不会道错、讨论不会跑偏。
    const ourText = replyingToUs
      ? String(byId2.get(String(parentId))?.__text || '') || ourLastText
      : ourLastText;
    const at = toMs(c?.created_time);
    const afterOurReply = Boolean(ourLastAt && at && at > ourLastAt);
    const mentionsUs = MENTIONS_US_RE.test(text);
    const tgt = targetsUs({
      text,
      replyingToUs,
      afterOurReply,
      mentionsUs,
      tier: corr.tier,
    });
    if (!tgt.isCorrection) {
      out.wrongIgnored = out.wrongIgnored || [];
      out.wrongIgnored.push({
        commentId: String(c?.id_str || ''),
        claim: corr.claim,
        tier: corr.tier,
        why: tgt.why,
        // ★ 2026-12-09（B）：把「我们被说的那句」也带上 —— 标注时要能对照看
        ourText: ourText.slice(0, 50000),
        parentId: parentId ? String(parentId) : null,
      });
      continue;
    }
    // ★ 2026-11-27：真的走四分支判定（之前只提取纠正、不判定 → 「说错」闭环是空的）
    //   库内事实由调用方通过 `lookupLib(claim)` 提供：
    //   {libHasData, libAgreesWithPlayer, libHasConflict, isFactError?}
    //   判定不出来时**故意往保守分支落**：
    //     · 一致 → B（道歉+补库）
    //     · 不一致 → C（**不道歉** + 降调讨论）★ 宁可不说错话，也别乱道歉
    //     · 库里没数据 → D（玩家唯一来源 → 认错 + 补库）
    const lib = (typeof lookupLib === 'function' ? lookupLib(corr.claim) : null) || {};
    const verdict = classifyWrong({
      playerCorrected: true,
      libHasConflict: Boolean(lib.libHasConflict),
      libAgreesWithPlayer: Boolean(lib.libAgreesWithPlayer),
      libHasData: Boolean(lib.libHasData),
      isFactError: lib.isFactError !== false,
    });
    out.wrong.push({
      commentId: String(c?.id_str || ''),
      author: String(c?.author?.name || ''),
      authorId: String(c?.author?.id || ''),
      claim: corr.claim,
      // ★★ 2026-12-09（B）：**我们被纠正的那句话** —— LLM 组答时要知道「我们到底说了什么」，
      //   否则道歉会道错、讨论会跑偏（事故帖 874782910052305151 的教训之一）。
      ourText: ourText.slice(0, 50000),
      // ★ 2026-11-30 补：挂载位置（发送层要靠它算父 id）
      //   level 1 = 顶层评论（父 id = 它自己，发楼中楼在它下面）
      //   level 2 = 本身就是楼中楼（父 id = 它的父，发同层楼中楼）
      //   没有这两个字段 → 发送层只能瞎猜挂哪儿（会挂错位置）
      parentId: parentId ? String(parentId) : null,
      level: parentId ? 2 : 1,
      // 库内核实交给调用方（要查答疑库/资料库），这里先标「待核实」
      needLibCheck: true,
      // ★ 是否允许调用方把它写进库（false → 只报告，不改库）
      correctLibrary: correctOn,
      // ★ 四分支判定结果（准绳 §五）
      branch: verdict.branch,
      action: verdict.action,
      why: verdict.why,
      lib: {
        hasData: Boolean(lib.libHasData),
        agreesWithPlayer: Boolean(lib.libAgreesWithPlayer),
        hasConflict: Boolean(lib.libHasConflict),
        entry: lib.entry || null,
      },
      // 置信度固定 50（准绳 §五 细则 3：玩家单方说 = 单一来源，不许抬高）
      correctedClaim: buildCorrectionClaim({
        claim: corr.claim,
        postUrl: '',
        authorId: String(c?.author?.id || ''),
      }),
    });
  }

  return out;
}

/**
 * 「玩家这一句话」是不是明确在提问（补发 kind 分流用）
 *
 * ⚠️ **不能用 qa.mjs 的 `looksLikeQuestion`**：
 *   那是**帖级**判据（「这帖要不要当问题答」），末尾兜底返回 true（原则：尽量回答）。
 *   拿来给单条评论分流，会把「哈哈哈说得对」也判成答疑类 → 补发范围失守。
 *   这里只认**明确疑问信号**：问号，或实义疑问词。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function looksExplicitQuestion(text) {
  const t = String(text || '')
    .replace(/\[(?:表情_[^\]]+|TapTap×[^\]_]+_[^\]]+)\]/g, '')
    .trim();
  if (!t) return false;
  if (/[?？]/.test(t)) return true;
  return /(什么|怎么|怎样|咋样|咋办|如何|为什么|为啥|哪个|哪种|哪些|哪关|哪张|哪里|在哪|多少|几个|几天|几次|多长|能不能|可不可以|可以吗|行不行|有没有|是否|是不是|会不会|要不要|值不值|值得吗|求推荐|求问|求教|求助|请问|问一下|在线等|多久)/.test(
    t
  );
}

/** 时间戳统一成毫秒（TapTap 的 created_time 是秒；增量表里可能已经是毫秒） */
function toMs(v) {
  const n = Number(v || 0);
  if (!n) return 0;
  // < 1e11 认为是秒（1e11 秒 ≈ 5138 年；1e11 毫秒 ≈ 1973 年）
  return n < 1e11 ? n * 1000 : n;
}

/** 摊平成 [{c, parentId}] */
function flattenPairs(comments = []) {
  const flat = [];
  for (const c of comments) {
    flat.push({ c, parentId: null });
    for (const k of c.child_posts || []) flat.push({ c: k, parentId: String(c.id_str || '') });
  }
  return flat;
}