// 插件：inspect（巡检触发的执行渠道）—— v8 K1 / V8-1，2026-12-08
//
// ## 这个插件存在的理由
//
// v8 K1 把巡检职责拆成两半：
//   · **巡检**（`lib/self-heal.mjs` + `lib/inspect-send.mjs`）：只做**判定**（含意图/结论）、
//     **触发 / 抑制**、**库侧写入**。**不自己对外发言。**
//   · **渠道**（本插件 → 统一发送层）：真正组答 + 发送。
//
// 原来巡检自己 `composeLlmReply` + `replyToComment`，等于在渠道之外
// **又造了一条发帖路径**：措辞走硬模板（B-5 已判死）、去环要维护两套、观察期没法只判不发。
//
// ## 它消费什么
//
// `collect.mjs` 把巡检产出的 trigger 挂到逐帖结果上（`r._inspectTriggers`），
// 本插件在 `planBatch` 里消费。trigger 形如：
//   {postId, postUrl, commentId, level, parentId, intent, branch, claim, reason, source}
//     intent: 'answer'（漏回补答）| 'apologize'（道歉）| 'discuss'（降调讨论）
//
// ## 三条纪律
//
//  1. 🔴 **渠道不得改意图**（K11）：意图由巡检判，本插件只负责「按这个意图把话说出来」。
//     提示词里明确给死，生成后也按意图做一次关键词自检（道歉必须认错 / 讨论不许认错）。
//  2. 🔴 **发前二次去重**（去环）：判定与发送之间状态会变，发前再查一次
//     `hasDoneEvent('inspect_reply')`。
//  3. 🔴 **不设数量上限**（V8-2）：安全靠源头判据，不靠「每轮只做 N 条」。
//     该收手的帖由 `canPostIn` 抑制（不是靠数量闸）。

import { canPostIn } from '../lib/post-stop.mjs';
import { assertKind } from '../lib/summon.mjs';
import { assertNoLeak } from '../lib/variants.mjs';
import { intentHint } from '../lib/inspect-send.mjs';

/** 意图 → 发帖时该按哪一类过「该收手」闸（K9：三类互不销账） */
function kindForIntent(intent) {
  // 漏回补答 = 答疑类（该收手时不拦答疑）
  if (intent === 'answer') return 'answer';
  // 道歉 / 降调讨论 = 其他类（该收手时不拦这一类）
  return 'interact';
}

/**
 * 生成后的**意图自检**（防止渠道把道歉写成硬怼、或把讨论写成一味道歉）
 * @returns {{ok:boolean, why?:string}}
 */
export function checkIntentKept(text, intent) {
  const t = String(text || '');
  if (intent === 'apologize') {
    // 道歉必须真的认错
    if (!/(抱歉|对不起|是我说错|我答错|我说错|答得不准|记错了)/.test(t)) {
      return { ok: false, why: '道歉分支没认错' };
    }
    return { ok: true };
  }
  if (intent === 'discuss') {
    // 降调讨论**不许**认错（认错等于把对的说成错的）
    if (/(抱歉|对不起|是我说错|我答错|我说错)/.test(t)) {
      return { ok: false, why: '讨论分支却认了错（意图被改）' };
    }
    return { ok: true };
  }
  return { ok: true };
}

export default {
  id: 'inspect',
  name: '巡检触发的执行渠道',

  async planBatch(results = [], ctx = {}) {
    const {
      config = {},
      log = () => {},
      compose = null,
      hasDoneEvent = () => false,
      state = null,
    } = ctx;
    if (!compose) return null;

    const plans = [];
    for (const r of results || []) {
      const triggers = Array.isArray(r?._inspectTriggers) ? r._inspectTriggers : null;
      if (!triggers || !triggers.length) continue;

      for (const tg of triggers) {
        const commentId = String(tg.commentId || '');
        const intent = String(tg.intent || '');
        if (!commentId || !intent || intent === 'stop') continue;

        // ① 该收手 → 抑制（不是数量闸）
        const gate = canPostIn(state, r.id, { kind: kindForIntent(intent) });
        if (!gate.ok) {
          log(`  [巡检·渠道] 《${String(r.title || '').slice(0, 18)}》→ 不发（${gate.reason}）`);
          continue;
        }

        // ② 发前二次去重（去环）：这条已经由巡检渠道回过 → 不再回
        try {
          if (hasDoneEvent(r.id, 'inspect_reply', { key: 'commentId', value: commentId })) {
            log(`  [巡检·渠道] ${commentId} 已回过 → 跳过（去环）`);
            continue;
          }
        } catch {
          /* 查询失败不拦（宁可多发一次，也不要永久漏接） */
        }

        // ③ 按**意图**生成措辞（渠道不得改意图）
        const hint =
          `${intentHint(intent, tg.branch)}\n` +
          (tg.claim ? `\n玩家的说法（不要照抄成结论，只作参考）：${tg.claim}\n` : '') +
          (tg.source === 'wrong'
            ? ''
            : `\n这是**漏回补答**：玩家在这帖问过、我们当时没接上。请直接回答他的问题。\n`);

        const gen = await compose({
          config,
          kind: intent === 'answer' ? 'answer' : 'interact',
          tree: r._threadTree || null,
          targetId: commentId,
          hint,
          log,
        });
        if (!gen?.ok) {
          log(`  [巡检·渠道] ${commentId} 生成失败（${gen?.reason || 'llm_failed'}）→ 跳过`);
          continue;
        }
        const body = gen.body || gen.text || '';

        // ④ 护栏（与其它通道同一套）
        const kindChk = assertKind(body);
        const safe = assertNoLeak(body);
        const intentChk = checkIntentKept(body, intent);
        const blocked = !kindChk.ok
          ? kindChk.hit
          : !safe.ok
            ? `泄露自检命中「${safe.hit}」`
            : !intentChk.ok
              ? intentChk.why
              : null;
        if (blocked) {
          log(`  [拦截] 《${String(r.title || '').slice(0, 18)}》巡检渠道回复被拦（${blocked}）→ 不发`);
          continue;
        }

        plans.push({
          plugin: 'inspect',
          // answer 走一级回复语义、apologize/discuss 走楼中楼（与互动续聊同层）
          kind: intent === 'answer' ? 'answer' : 'interact',
          level: Number(tg.level || 1),
          postId: String(r.id),
          url: r.url,
          title: r.title,
          text: body,
          commentId,
          parentId: String(tg.parentId || commentId),
          priority: intent === 'answer' ? 70 : 65,
          mutexKey: `post:${r.id}`,
          // ★ 幂等键用**独立 kind**：不与互动续聊的 interact_reply 混（各管一件事）
          done: { kind: 'inspect_reply', key: 'commentId', value: commentId },
          meta: { scene: `inspect_${intent}`, intent, branch: String(tg.branch || '') },
        });
        log(
          `\n  -> 巡检·渠道：${String(r.title || '').slice(0, 20)}（${intent}${tg.branch ? `·${tg.branch}` : ''}／${commentId}）`
        );
      }
    }
    return plans.length ? plans : null;
  },
};