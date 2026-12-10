/**
 * test-summon-tone.mjs —— 「玩家喊我们」的 sure/unsure 分档与语气提示
 *
 * ## 为什么有这套
 *
 * 2026-12-04 大哥定的新口径：
 *   > 「小鲸鱼在吗」算「冲我们来」的。
 *   > 如果（置信度不够）语气中可以包含尝试与确定是否喊我们的预期，并+回复。
 *
 * 拆成三件可测的事：
 *   ① **判定**：「小鲸鱼在吗」要能判成「在喊我们」（`summon:true`）
 *   ② **分档**：确定喊 vs 不确定喊（「小鲸鱼是谁」「有人叫小鲸鱼吗」→ unsure）
 *   ③ **语气**：unsure 档的提示里必须带「试探 + 确认是不是在喊我们」
 *
 * ★ 并且 **巡检通道也要认**（`findMissedReplies` 之前只看投诉，不看喊话 → 漏接）。
 */

import { strict as assert } from 'node:assert';
import { isSummonText, summonToneHint, findTag } from './lib/signature.mjs';
import { findMissedReplies } from './lib/self-heal.mjs';

let pass = 0;
let fail = 0;
const fails = [];
function t(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    fails.push(`${name}${extra !== undefined ? ` → ${extra}` : ''}`);
    console.log(`  ✗ ${name}${extra !== undefined ? ` → ${extra}` : ''}`);
  }
}

const config = {
  reply: { signature: '「版主助手-小鲸鱼」' },
  summon: { aliases: ['大肥鱼', '肥鱼', '吃白米饭的'] },
};

console.log('\n=== ① 判定：「小鲸鱼在吗」算在喊我们 ===');
{
  const r = isSummonText('小鲸鱼在吗', config);
  t('「小鲸鱼在吗」→ summon=true', r.summon === true, JSON.stringify(r));
  t('「小鲸鱼在吗」→ confidence=sure', r.confidence === 'sure', JSON.stringify(r));
  t('「小鲸鱼在吗」→ 命中标签=小鲸鱼', r.alias === '小鲸鱼', JSON.stringify(r));
}
{
  const cases = [
    ['小鲸鱼在不在', true, 'sure'],
    ['小鲸鱼，戴夫杯怎么玩', true, 'sure'],
    ['小鲸鱼救命', true, 'sure'],
    ['小鲸鱼?', true, 'sure'],
    ['@小鲸鱼 在吗', true, 'sure'],
    ['大肥鱼出来玩', true, 'sure'],
    ['肥鱼求助', true, 'sure'],
  ];
  for (const [text, wantSummon, wantConf] of cases) {
    const r = isSummonText(text, config);
    t(`「${text}」→ summon=${wantSummon} / ${wantConf}`, r.summon === wantSummon && r.confidence === wantConf, JSON.stringify(r));
  }
}

console.log('\n=== ② 分档：不确定是不是在喊我们 ===');
{
  const cases = [
    ['小鲸鱼是谁', 'unsure'],
    ['有人叫小鲸鱼吗', 'unsure'],
    ['小鲸鱼是什么东西', 'unsure'],
    ['听说有个小鲸鱼', 'unsure'],
    ['小鲸鱼', 'unsure'],
    ['这游戏有小鲸鱼这个角色吗', 'unsure'],
  ];
  for (const [text, want] of cases) {
    const r = isSummonText(text, config);
    t(`「${text}」→ confidence=${want}`, r.summon === true && r.confidence === want, JSON.stringify(r));
  }
}

console.log('\n=== ③ 不是喊我们的，不要误判 ===');
{
  const cases = ['这关怎么过', '哈哈谢谢', '戴夫杯什么时候开', '植物怎么升级'];
  for (const text of cases) {
    const r = isSummonText(text, config);
    t(`「${text}」→ summon=false`, r.summon === false, JSON.stringify(r));
  }
}

console.log('\n=== ④ 我们自己发的（带签名）不算喊话 ===');
{
  const r = isSummonText('这是答案正文 「版主助手-小鲸鱼」', config);
  t('自己发的带签名 → summon=false', r.summon === false, JSON.stringify(r));
}

console.log('\n=== ⑤ 语气提示：unsure 必须带「试探 + 确认」 ===');
{
  const sure = isSummonText('小鲸鱼在吗', config);
  const unsure = isSummonText('小鲸鱼是谁', config);
  const hSure = summonToneHint(sure);
  const hUnsure = summonToneHint(unsure);
  t('sure 档提示非空', hSure.length > 0);
  t('sure 档说「别装没看见」', /别装没看见/.test(hSure), hSure);
  t('unsure 档提示非空', hUnsure.length > 0);
  t('unsure 档含「试探」', /试探/.test(hUnsure), hUnsure);
  t('unsure 档含「确认」', /确认/.test(hUnsure), hUnsure);
  t('unsure 档含「是在叫我吗」示例', /是在叫我吗/.test(hUnsure), hUnsure);
  t('非喊话 → 提示为空', summonToneHint({ summon: false }) === '');
}

console.log('\n=== ⑥ 巡检通道也要认「喊我们」（之前只看投诉 → 漏接）===');
{
  // 玩家在**我们的一级评论下面**回话，且明明显然在喊我们
  const ours = {
    id_str: 'O1',
    author: { id: '999000001', name: '版主本人' },
    contents: { json: [{ type: 'paragraph', children: [{ text: '答一句 「版主助手-小鲸鱼」' }] }] },
    created_time: 1000,
    child_posts: [
      {
        id_str: 'N1',
        author: { id: '666', name: '玩家' },
        contents: { json: [{ type: 'paragraph', children: [{ text: '小鲸鱼在吗' }] }] },
        created_time: 1000,
        __text: '小鲸鱼在吗',
      },
    ],
  };
  const out = findMissedReplies({
    db: null,
    postId: 'P1',
    comments: [ours],
    config,
    teamIds: ['999000001'],
    hasDoneEvent: () => false,
    onSkip: null,
  });
  // findMissedReplies 要求评论在增量表 pending 里；这里 db=null → pending 空 → 记 not_pending
  // 但**它必须被识别为「冲我们」**（而不是被当成无关闲聊直接 continue 掉）
  const skipped = [];
  const out2 = findMissedReplies({
    db: null,
    postId: 'P1',
    comments: [ours],
    config,
    teamIds: ['999000001'],
    hasDoneEvent: () => false,
    onSkip: (info) => skipped.push(info),
  });
  t(
    '「小鲸鱼在吗」被识别为「冲我们」（进 onSkip 假阴候选，而不是被当闲聊丢掉）',
    skipped.some((s) => s.why === 'not_pending'),
    JSON.stringify(skipped.map((s) => s.why))
  );
  t('out2 结构正常', Array.isArray(out2.missed || out2) || Array.isArray(out2), JSON.stringify(out2).slice(0, 120));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');
