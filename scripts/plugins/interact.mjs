// 插件：interact（互动续聊）—— B4-5，2026-11-19
//
// 从 collect 的 2g（候选+生成）+ 3f（发送）迁出。行为等价：
//   · 玩家回应了我们（@你/回复你/喊你）→ 接一句；纯客套已在 pickInteractions 排除
//   · 同帖×同玩家回过 N 次后降概率（decideInteraction 管）
//   · 玩家在回我们时骂刷屏 → 走**认错口径**（kind=summon 文案），但发送仍走互动通道
//   · 同一条评论若同时是喊话候选 → 归内核认错通道，这里不重复回
//   · 上限：interact.maxPerPost / maxPerRun
//   · 护栏：assertKind + assertNoLeak（与旧块一致）
//   · 事件：interact_reply（按 commentId 去重）

import {
  decideInteraction,
  replyTargetFor,
  playerKey,
  pickInteractions,
  latestReplyState,
  // ★ 2026-12-09：同玩家同父级连发 → 合并成一条
  mergeFollowUps,
  bumpCount,
} from '../lib/interact.mjs';
import { detectCallOut, auditBrief } from '../lib/complaint.mjs';
// ★ 2026-12-04：喊我们的 sure/unsure 分档 + 语气提示
import { isSummonText, summonToneHint } from '../lib/signature.mjs';
import { canPostIn } from '../lib/post-stop.mjs';
import { assertKind } from '../lib/summon.mjs';
import { assertNoLeak } from '../lib/variants.mjs';
import { stripLeadingMention, assertSingleMention } from '../lib/compose-reply.mjs';
import { ourSentCommentIds } from '../lib/post-records.mjs';
import { isOurComment, commentText } from '../lib/signature.mjs';

/**
 * 自己算互动候选（T33，2026-11-20）
 *
 * 为什么插件要自己算：
 *   原来候选由 core 算好放在 `r.interactCandidates` 里 → core 与插件耦合。
 *   T33 删掉 core 的旧块时那段计算一起没了 → 插件拿不到候选 → 通道静默失效。
 *   自算才是真正的解耦（也符合 B4「插件自治」的设计）。
 *
 * 关键改进（T15）：
 *   「我们发过的评论 id」**从数据库拿**（发送时已把 sentCommentId 落库），
 *   列表反查只作兜底 —— 我们的子回复常常不在当轮列表里（旧接口只返前 2 条），
 *   靠列表会漏判「玩家这条是在回我们」→ 玩家回了我们却没人接（帖 872166231715613408 实例）。
 */
function pickCandidates(r, { config = {}, db = null, hasDoneEvent = () => false, log = () => {}, teamIds = [] } = {}) {
  // ① 调用方直接给了候选（老调用方 / 单测）→ 直接用
  if (Array.isArray(r?.interactCandidates) && r.interactCandidates.length) {
    return r.interactCandidates;
  }

  // ② 自己算（T33 之后的正常路径）
  const comments = Array.isArray(r?._comments) ? r._comments : [];
  if (!comments.length) return [];

  // 把一级 + 子回复摊平（与 collect 的 flattenAll 同语义）
  const flat = [];
  for (const c of comments) {
    flat.push({ c, parentId: null });
    for (const k of c.child_posts || []) flat.push({ c: k, parentId: String(c.id_str || '') });
  }

  // ②-0 帖级门控（2026-11-26 大哥规则）：最新回复是我们/队友 → 整帖不续聊
  //
  //   为什么要有这层：逐条判定只能看到「这条是不是在回我们」，
  //   看不到「最后说话的是谁」。我们回完 A 之后，最新回复就是我们了，
  //   这时再去接更早那条 A 的话，就是自说自话。
  //   只有等别人接上（最新回复变成别人的）才该继续。
  // 我们发过的评论 id：数据库优先（跨轮次也在），列表反查兜底
  // ★ 2026-12-08 大哥定：三道判据「或」—— ①签名 ②作者 id ③**数据库记录**（只认自己发的）。
  //   所以先算好 ourIds，帖级门控也要用（原来只有候选层用）。
  const ourIds = new Set([
    ...ourSentCommentIds(db, r.id),
    ...flat.filter((x) => isOurComment(x.c, { config, teamIds })).map((x) => String(x.c?.id_str || '')),
  ].filter(Boolean));

  const latest = latestReplyState(flat, { config, teamIds, ourCommentIds: ourIds });
  if (latest.ours) {
    log(`  [互动] 跳过：${latest.why}（${latest.author || '未知'}：${String(latest.text || '').slice(0, 24)}）→ 等人接话`);
    return [];
  }
  if (latest.why === 'no-comments') return [];

  // ★ 2026-11-27 A1：候选**必须不是我们自己发的**（pickInteractions 里已排除，这里双保险）
  let cands = pickInteractions(flat, { config, ourCommentIds: ourIds, prev: r._prev || {}, teamIds });
  // 幂等：已经接过话的不再接
  cands = cands.filter((x) => !hasDoneEvent(r.id, 'interact_reply', { key: 'commentId', value: String(x.commentId) }));
  return cands;
}

/** 团队成员 id（我们 + 队友） */
function teamIdsOf(config) {
  return [config?.myUserId, ...(config?.teamUserIds || [])]
    .map((x) => String(x || '').trim())
    .filter((x) => x && !x.includes('*'));
}

/** 同一玩家在候选里出现几次 = 连续追问次数（与 collect 内同名函数同实现） */
function countFollowUps(candidates, cand) {
  const key = String(cand?.authorId || cand?.author || '');
  return (candidates || []).filter((c) => String(c?.authorId || c?.author || '') === key).length;
}

export default {
  id: 'interact',
  name: '互动续聊',

  async planBatch(results = [], ctx = {}) {
    // ★ rng：概率闸的随机源（2026-11-27 准绳 §十四 指标 3 的确定性验收）
    //   默认 Math.random（线上行为不变）；测试必须注入固定序列/计数器，
    //   否则「同帖同玩家回过 N 次后 50% 概率」这一支会让断言随机红绿。
    const {
      config = {},
      log = () => {},
      compose = null,
      hasDoneEvent = () => false,
      db = null,
      state = null,
      rng = Math.random,
    } = ctx;
    if (config.interact?.enabled === false || !compose) return null;

    const perPost = Number(config.interact?.maxPerPost ?? 1);
    const teamIds = teamIdsOf(config);
    const plans = [];

    for (const r of results || []) {
      if (r._codeAsking) continue;
      // ★ 2026-11-27 A5：发前查「该帖能不能发」。
      //   以前互动通道**不查刹车闸** —— 11-25 14:10 记了「自动收手」，14:10:15 照样发。
      //   现在统一走 lib/post-stop.mjs：
      //     · humanOwned（人工版主接手）→ bot 完全让开
      //     · chatterStop（该收手）→ 只停凑热闹类；互动续聊属于「其他类」，照常
      const gate = canPostIn(state, r.id, { kind: 'interact' });
      if (!gate.ok) {
        log(`  [互动] 《${String(r.title || '').slice(0, 18)}》→ 不发（${gate.reason}）`);
        continue;
      }
      // T33：候选**自己算**（原来由 core 算好塞在 r.interactCandidates 里）。
      //   core 那个计算已随旧块一起删除 → 插件自算才是真正的解耦。
      //   而且自算能用上 T15 的数据库查询：**我们发过的评论 id 从库里拿**，
      //   不再靠「当轮评论列表按作者 id 反查」（我们的子回复常不在列表里 → 漏判）。
      const cands = pickCandidates(r, { config, db, hasDoneEvent, log, teamIds });
      if (!cands.length) continue;

      // ★★ 2026-12-09（大哥口径）：**同玩家 + 同父级 + 连发 → 合并回一条**
      //   「没有固定时间窗口」→ 用**时序连续性**判（中间没有别人插话）。
      //   `r._flat` 是当轮该帖的**全量**评论（含历史），用来判「中间有没有别人插话」。
      const mergedCands = mergeFollowUps(cands, r._flat || null);
      if (mergedCands.length !== cands.length) {
        log(
          `  [互动·合并] 《${String(r.title || '').slice(0, 18)}》${cands.length} 条候选 → ` +
            `${mergedCands.length} 条（同玩家同父级连发已合并）`
        );
      }

      let made = 0;
      for (const cand of mergedCands) {
        if (made >= perPost) {
          log(`  [互动] 《${String(r.title || '').slice(0, 18)}》本帖互动已达上限 ${perPost} → 其余留到下一轮`);
          break;
        }
        // 幂等：这条评论已接过话
        if (hasDoneEvent(r.id, 'interact_reply', { key: 'commentId', value: String(cand.commentId) })) continue;

        const counts = (r._prev || {}).interactCounts || {};
        const followUps = countFollowUps(mergedCands, cand);
        const d = decideInteraction(cand, { counts, config, teamIds, followUps, rng });
        if (!d.reply) {
          log(`  [互动] ${cand.author || '玩家'}「${String(cand.text).slice(0, 18)}」→ 不回（${d.reason}）`);
          continue;
        }
        // ★★ 2026-12-10（大哥「解析延拓」）：`d.count` = **期望回复条数**
        //   （`probabilityAfterLimit` 的整数部分必回 + 小数部分是再下一条的概率）。
        //   · 默认 0.5 → count ∈ {0,1}，行为与旧版**完全一致**
        //   · 调到 1.6 → count ∈ {1,2}：第一条必回，第二条 60%
        //   `maxCountPerCand`（默认 2）是防刷屏硬上限，调到 5 也不会真连发 5 条。
        const want = Math.max(
          1,
          Math.min(Number(d.count ?? 1), Math.max(1, Number(config?.interact?.maxCountPerCand ?? 2)))
        );
        if (want > 1) {
          log(`  [互动·多条] ${cand.author || '玩家'} 期望 ${d.expected ?? d.probability} 条 → 本条候选按 ${want} 条回`);
        }
        for (let rep = 0; rep < want; rep++) {
          if (made >= perPost) {
            log(`  [互动] 《${String(r.title || '').slice(0, 18)}》本帖互动已达上限 ${perPost} → 其余留到下一轮`);
            break;
          }
        const target = replyTargetFor(cand);
        const callout = detectCallOut(String(cand.text || ''), config);
        const apologize = callout.mode === 'callout';
        // 同一评论同时是喊话候选 → 交内核认错通道，不重复回
        if (apologize && (r.summonCandidates || []).some((x) => String(x.commentId) === String(cand.commentId))) {
          log(`  [互动] ${cand.author || '玩家'}「${String(cand.text).slice(0, 18)}」→ 是投诉，交给认错通道，不重复回`);
          break;
        }

        // ★ 2026-12-04（大哥定口径）：喊我们分两档，**语气不同**
        //   sure   = 确定在喊我们 → 正常接话
        //   unsure = 不确定 → **也要回**，但语气带「试探 + 确认是不是在喊我们」
        const summonHit = isSummonText(String(cand.text || ''), config);
        const toneHint = summonToneHint(summonHit);

        const hint = apologize
          ? '对方是在**指出我们刷屏/乱回**（他在回我们的话）。' +
            (auditBrief(r.ourAudit) ? `${auditBrief(r.ourAudit)}\n` : '') +
            '处理方式：① 认真看整栋楼上下文，数清我们在这个帖回了几条；' +
            '② 是我们的问题就直接认（重复回/回太多/答非所问都算），说清哪条不对，别狡辩、别甩锅；' +
            '③ 认完就收手 —— 不许再补第二条、不许再凑热闹；' +
            '④ 不许替官方表态、不许承诺处理结果。'
          : toneHint
            ? toneHint
            : target.mention
              ? `对方是「${target.mention}」。你是在**同层楼中楼**里回他 —— **直接接话，正文里不要写 @ 和对方名字**（系统会自动带上一次），也别在开头重复称呼。`
              : `你是在「${target.label}」里回他，称呼用「${cand.author || '对方'}」。`;

        const gen = await compose({
          config,
          kind: apologize ? 'summon' : 'interact',
          tree: r._threadTree || null,
          targetId: String(cand.commentId),
          // ★ 2026-12-09：合并组的其余几条也交给 LLM —— **综合成一条回复**
          alsoReplyTo: Array.isArray(cand.mergedIds)
            ? cand.mergedIds.filter((id) => String(id) !== String(cand.commentId))
            : [],
          hint:
            rep > 0
              ? `${hint}\n\n【这是对同一条评论的第 ${rep + 1} 条回复】必须与前面那条**明显不同** —— 换角度、补细节或顺势追问；绝不把第一条换个说法重说一遍。`
              : hint,
          log,
        });
        if (!gen?.ok) {
          log(`  [互动] 生成失败（${gen?.reason}）→ 跳过`);
          break;
        }
        const kindChk = assertKind(gen.body || gen.text);
        const safe = assertNoLeak(gen.body || gen.text);
        const blocked = !kindChk.ok ? kindChk.hit : !safe.ok ? `泄露自检命中「${safe.hit}」` : null;
        if (blocked) {
          log(`  [拦截] 《${String(r.title || '').slice(0, 18)}》的互动回复被护栏拦下（${blocked}）→ 不发`);
          break;
        }
        // ★★ 2026-12-15（大哥报「回复时脚本不会 @ 对应的人」）：改成**平台原生归属**。
        //
        //   原来这里构造 mention 节点，但两头都断了：
        //     · 提示词明确让模型「正文里不要写 @ 和对方名字」
        //     · 正文又过了一遍 `stripLeadingMention`（去掉开头的 @）
        //     · 而 `buildContentsWithMentions*` 只在**正文里找到 `@名字`** 时才生成节点
        //   ⇒ 实际永远生成 0 个节点，等于一个都没 @（传了也是死参数）。
        //
        //   平台真正的「回复 @某人」是接口字段 `reply_to_id`（CLI：`reply_to_reply_id`）。
        //   实测帖 881881558045165473 的子回复列表：玩家的 3 条 `reply_to` 都有值，
        //   我们发的 3 条全是 `null` —— 因为我们一直把它传成空串。
        const replyToId = String(target.replyToId || '');
        let text = stripLeadingMention(gen.text);
        const atChk = assertSingleMention(text, target.mention);
        if (!atChk.ok) {
          text = stripLeadingMention(gen.text);
          log(`  [修正] 《${String(r.title || '').slice(0, 18)}》${atChk.hit} → 收敛为 1 个`);
        }
        log(`\n  -> 互动续聊：${String(r.title || '').slice(0, 20)}（@${cand.author || '玩家'}）`);
        plans.push({
          plugin: 'interact',
          kind: 'interact',
          level: target.level || 1,
          postId: String(r.id),
          url: r.url,
          title: r.title,
          text,
          commentId: String(cand.commentId),
          parentId: target.parentId || '',
          // ★ S2（2026-12-07 · P1-10）：**写键必须与读键同源** ——
          //   原来这里 `playerKey(cand)` 不传 teamIds/config，而 decideInteraction 内部传了
          //   → 判定用 `__self__`、落库用真实 authorId，读写键分叉，哨兵白触发。
          playerKey: playerKey(cand, { teamIds, config }),
          mention: target.mention || '',
          /** ★ 2026-12-15：被回复的评论 id（"回复 @某人"），取代原来不生效的 mentions */
          replyToId,
          priority: 60,
          mutexKey: `post:${r.id}`,
          // ★★ 2026-12-09：**插件路径也要记 interactCounts** ——
          //   实测这里原来**完全不写**（只有旧块 `sendInteractReply` 写），
          //   而 `decideInteraction` 又读它 → **`samePlayerLimit` 在生产上是死的**
          //   （counts 永远 0，降概率永不生效）。
          //   同时按**合并组大小**计（大哥：连发 3 条回 1 条，也该算说了 3 次）。
          stateFlags: {
            interactCounts: bumpCount(
              (r._prev || {}).interactCounts || {},
              playerKey(cand, { teamIds, config }),
              undefined,
              Array.isArray(cand.mergedIds) ? cand.mergedIds.length : 1
            ),
          },
          done: {
            kind: 'interact_reply',
            key: 'commentId',
            // ★★ 2026-12-09：合并组要**整组标记**（数组）——
            //   只标主体那一条的话，组里其余几条下轮又会被判「没回」→ 重复回复。
            value: Array.isArray(cand.mergedIds) ? cand.mergedIds.map(String) : String(cand.commentId),
          },
          meta: { scene: apologize ? 'interact_apologize' : 'interact' },
        });
        made++;
        }
      }
    }
    return plans.length ? plans : null;
  },
};
