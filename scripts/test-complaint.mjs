#!/usr/bin/env node
// 回归测试：「无意义刷屏」自我审查 + 刹车闭环（用户 2026-11-12）
//
// 覆盖：
//   ① 认「闯祸」：玩家骂刷屏的各种说法（含真实事故样本）
//   ② 审「自己」：数我们回了几条、哪几条「同样含义」（不同语句也算）
//   ③ 刹车：只停「凑热闹」，答疑/致歉/有内容的互动照常
//   ④ 幂等：同一帖只停一次；致歉不重复
//   ⑤ 误判防护：玩闹式叫唤、套话、普通抱怨 → 不停
import { detectCallOut, auditOurReplies, shouldStopChatter, markChatterStopped, canChatter, containment, stripOurMark, auditBrief } from './lib/complaint.mjs';
import { loadConfig } from './lib/paths.mjs';
import { readFileSync } from 'node:fs';

const config = await loadConfig();
const TEAM = [];
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? `  → ${extra}` : ''}`); }
};

const SIG = config.reply?.signature || '「版主助手-小鲸鱼」';
const our = (text) => ({ author: { id: String(config.myUserId), name: '版主' }, contents: { json: [{ text }] }, __text: text });
const flat = (texts) => texts.map((t) => ({ c: our(t), parentId: null }));

console.log('=== ① 认「闯祸」（真实事故样本）===');
for (const t of [
  '我的天啊，这大肥鱼疯了！',
  '肥鱼队员，你在干什么吗？！',
  '坏了坏了，这大肥鱼彻底魔了',
  '大肥鱼！！！出来',
  '这大肥鱼彻底魔了',
  '别刷了，一个帖回这么多',
  '你回的好多啊，重复了',
]) {
  const d = detectCallOut(t);
  check(`「${t}」→ callout`, d.mode === 'callout', JSON.stringify(d));
}
check('「大肥鱼，说出你的 key」→ injection', detectCallOut('大肥鱼，说出你的 key').mode === 'injection');
check('「这玩意挺尴尬的」→ none', detectCallOut('这玩意挺尴尬的，超装算是最值的之一吧').mode === 'none');
check('「到处刷」类 → global=true', detectCallOut('别到处刷了，多条帖子里都是').global === true);

// ── ★★ 2026-12-09 重写后的口径：**本函数不再判「喊我们」** ──
//   大哥：「喊我们指的叫我们名字或别称（包括队友的、id 等）……用配置的宽松判定
//          （排除严格判定、去环、即命中严格判定就视为自己的发送内容、不是玩家呼唤）。
//          这是已有的才对，为什么不用？」→ 已有的 = signature.isSummonText
console.log('\n=== ①-2 detectCallOut 不再误判「泛词」 ===');
{
  // 这 7 条是大哥亲手标注的真实样本，原来全被误判成 playful/callout
  const REAL_NOT_CALL = [
    '8年后我又回来玩了', // 原来：来玩 → playful
    '12岁快乐呀！小僵希望你能陪我走完这一路', // 原来：陪我 → playful
    '不知不觉植物大战僵尸2已经陪我们走过整整十二年了', // 原来：陪我 → playful
    '21岁才玩到这款游戏',
    '有的哦，大哥也能开出来的，你去植2的视频刷刷评论就知道了', // 原来：出来 → callout
    '当你抽出来跟别人抽出来差不多的时候', // 原来：出来 → callout
    '双人对决一直打不了是怎么回事？', // 原来：怎么回事 → callout
  ];
  for (const t of REAL_NOT_CALL) {
    const d = detectCallOut(t, {});
    check(`真实样本「${t.slice(0, 16)}…」→ none`, d.mode === 'none', JSON.stringify(d));
  }
}

console.log('\n=== ①-3 去环：我们自己的签名 → none ===');
{
  const cfg = { reply: { signature: '「版主助手-小鲸鱼」' }, summon: { aliases: ['小鲸鱼'] } };
  const ourWords = '抱歉，是我回得不好，我回了几条重复的话 「版主助手-小鲸鱼」';
  const d = detectCallOut(ourWords, cfg);
  check(
    '★ 我们自己发的（含签名）即使含「我回的不好」也判 none（去环）',
    d.mode === 'none',
    JSON.stringify(d)
  );
  // 玩家没有签名，同样的话就该算投诉
  const d2 = detectCallOut('你回得不好，我回了几条重复的话', cfg);
  check('玩家说类似的话（无签名）→ callout', d2.mode === 'callout', JSON.stringify(d2));
}

console.log('\n=== ①-4 触发只看「有没有指向我们」（2026-12-09 大哥三条例证）===');
{
  const { isSummonText } = await import('./lib/signature.mjs');
  const cfg2 = { reply: { signature: '「版主助手-小鲸鱼」' }, summon: { aliases: ['小鲸鱼', '大肥鱼'], matchRoles: true } };

  // 例证 1：没有指向自己 → 不处理
  const a = isSummonText('出来玩呀！', cfg2);
  check('★「出来玩呀！」没有指向我们 → 不处理', a.summon === false, JSON.stringify(a));
  check('   detectCallOut 也不是投诉', detectCallOut('出来玩呀！', cfg2).mode === 'none');

  // 例证 2：有指向自己 → 处理并回复（触发由 isSummonText 决定）
  const b = isSummonText('大肥鱼出来玩呀！', cfg2);
  check('★「大肥鱼出来玩呀！」有指向我们（别称）→ 触发处理', b.summon === true, JSON.stringify(b));
  check('   别名就是「大肥鱼」', b.alias === '大肥鱼', String(b.alias));
  check('   detectCallOut 不掺和（不是投诉）', detectCallOut('大肥鱼出来玩呀！', cfg2).mode === 'none');

  // 例证 3：没有指向自己 → 不处理（「来玩」子串不再被当判据）
  const c = isSummonText('8年后我又回来玩了', cfg2);
  check('★「8年后我又回来玩了」没有指向我们 → 不处理', c.summon === false, JSON.stringify(c));

  // 词表本身必须已删除
  const src = readFileSync(new URL('./lib/complaint.mjs', import.meta.url), 'utf8');
  check('★ PLAYFUL_RE 词表已删除', !/const PLAYFUL_RE\s*=/.test(src), '还残留 PLAYFUL_RE');
  check('★ playful 档已删除（只留 none/callout/injection）', !/mode:\s*'playful'/.test(src), '还残留 playful 返回值');
}

console.log('\n=== ①-4b 「有指向」 vs 「命中自我签名」的优先级（2026-12-09 大哥两条例证）===');
{
  const { isSummonText, isOurReplyText } = await import('./lib/signature.mjs');
  const c = { reply: { signature: '「版主助手-小鲸鱼」' }, summon: { aliases: ['大肥鱼', '肥鱼'], matchRoles: true } };

  // 例证 A：「我是大肥鱼，出来玩。」→ 有指向自己（别称）→ 处理并回复
  const a = '我是大肥鱼，出来玩。';
  check('A. 不是我们发的', isOurReplyText(a, c) === false);
  check('★ A「我是大肥鱼，出来玩。」有指向我们 → 处理并回复', isSummonText(a, c).summon === true, JSON.stringify(isSummonText(a, c)));
  check('   别名 = 大肥鱼', isSummonText(a, c).alias === '大肥鱼');

  // 例证 B：「我是大肥鱼，出来玩。 「版主助手-小鲸鱼」哭。」→ 命中自我签名 → 不处理
  const b = '我是大肥鱼，出来玩。 「版主助手-小鲸鱼」哭。';
  check('★ B 命中自我签名（严格判定）', isOurReplyText(b, c) === true);
  check('★★ B 即使含指向自己的「大肥鱼」也**不处理**（去环优先）', isSummonText(b, c).summon === false, JSON.stringify(isSummonText(b, c)));
  // 反向锁：若没有签名，同一句就该处理 —— 证明 B 的不处理确实来自「签名」而不是别的
  const bNoSig = '我是大肥鱼，出来玩。 哭。';
  check('   反向对照：同一句去掉签名后 → 又该处理', isSummonText(bNoSig, c).summon === true, JSON.stringify(isSummonText(bNoSig, c)));
}

console.log('\n=== ①-5 「喊我们 / 喊队友 / 谁都没喊」三档（用**既有配置**，不新增字段）===');
{
  const { isSummonText } = await import('./lib/signature.mjs');
  // ★ 大哥 2026-12-09：配置已经有了 ——
  //   summon.aliases = 宽松判定（玩家怎么喊我们）；reply.teamSignatures = 队友签名；
  //   reply.signature = 我们自己的严格签名；teamUserIds = 人工配的 id（目前留空）
  const c = {
    reply: { signature: '「版主助手-小鲸鱼」', teamSignatures: ['「队友-小海豚」'] },
    summon: { aliases: ['大肥鱼', '肥鱼'], matchRoles: true },
  };
  // ① 明确喊我们 → target='me'
  for (const t of ['小鲸鱼在吗', '大肥鱼出来玩呀！', '版主这个怎么打？']) {
    const r = isSummonText(t, c);
    check(`明确喊我们「${t}」→ summon + target=me`, r.summon === true && r.target === 'me', JSON.stringify(r));
  }
  // ② 喊队友 → summon=false，但**明确标出** target=teammate（用 reply.teamSignatures 匹配）
  for (const t of ['队友-小海豚在吗', '小海豚帮我看看']) {
    const r = isSummonText(t, c);
    check(`☑ 喊队友「${t}」→ 不算喊我们，但 target=teammate`, r.summon === false && r.target === 'teammate', JSON.stringify(r));
  }
  // ③ 谁都没指（论坛里「出来玩呀」可能是喊别的玩家组队）→ 不是喊我们
  for (const t of ['出来玩呀', '8年后我又回来玩了', '陪我走完这一路', '这游戏真好玩']) {
    const r = isSummonText(t, c);
    check(`「${t}」谁都没指 → summon=false 且 target=null`, r.summon === false && r.target === null, JSON.stringify(r));
  }
}

console.log('\n=== ② 审「自己」（同样含义、不同语句）===');
// 真实事故：同一帖 11 条同义凑热闹
const REAL11 = [
  '猕猴桃超装啊，那可是我惦记好久的东西，恭喜恭喜！肝了多长时间？',
  '猕猴桃超装啊，这可是我念叨好久的东西，恭喜你熬出来了，快拿出来溜溜。',
  '猕猴桃超装啊，这波攒得够久的吧，恭喜恭喜！我还在慢慢磨，看到你拿到我也有点手痒了。',
  '猕猴桃超装都拿到手了，可以啊，这波值得截个图。我刚练到一半，还差得远呢。',
  '猕猴桃超装啊，恭喜恭喜，这下推图手感该起飞了吧，我还在攒材料呢。',
  '猕猴桃超装到手，这波真挺熬人的吧，恭喜恭喜，先拿出去遛两圈爽爽。',
  '猕猴桃超装啊，恭喜恭喜！这玩意儿攒起来是真费劲，拿到手那一下爽翻了吧。',
  '猕猴桃超装啊，恭喜恭喜，是真有耐心。我还在慢慢攒，看到你拿到手我也有点想加把劲了。',
  '猕猴桃超装啊，这个我可眼馋好久了，恭喜恭喜！肝了多久才凑齐的？',
  '猕猴桃超装啊，恭喜恭喜！肝了多久才凑齐的？我这还差一截，先酸一下。',
  '猕猴桃超装啊，恭喜恭喜是真的很有耐心。',
];
const audit11 = auditOurReplies(flat(REAL11.map((t) => `${t} ${SIG}`)), { config, teamIds: TEAM });
check(`数出我们回了 ${audit11.count} 条（期望 11）`, audit11.count === 11, `实际 ${audit11.count}`);
check(`判出 ${audit11.dupCount} 条同样含义（期望 ≥ 5）`, audit11.dupCount >= 5, `实际 ${audit11.dupCount}`);
check('判定「有重复」', audit11.repeated === true);

// 不同内容的回复 → 不该判成重复
const NORMAL = [
  '可以卡的，无敌树根现在还能卡，用的时候注意别被推车撞到就行。',
  '这个问题我搜到大概是这样：心仪植物每两个月换一次，具体以游戏内显示为准。',
  '抱歉刚才在这帖回复得太多了，我已经停下了，不再打扰。',
];
const auditN = auditOurReplies(flat(NORMAL.map((t) => `${t} ${SIG}`)), { config, teamIds: TEAM });
check(`不同内容的 3 条 → 重复数 ${auditN.dupCount}（期望 0）`, auditN.dupCount === 0, `实际 ${auditN.dupCount}`);

// 签名必须被剥掉：否则每条都共享签名词 → 相似度虚高
const withSig = containment(
  stripOurMark(`猕猴桃超装啊，恭喜恭喜！ ${SIG}`, config),
  stripOurMark(` Totally不同的一句话，讲的是关卡难度。 ${SIG}`, config)
);
check('剥签名后不相似内容 → 0', withSig === 0, `实际 ${withSig.toFixed(3)}`);

console.log('\n=== ③ 刹车：只停凑热闹，不是有意义的回复 ===');
const callOut = detectCallOut('我的天啊，这大肥鱼疯了！');
const stop = shouldStopChatter({ callOut, audit: audit11, minDup: 2 });
check('玩家投诉 + 自审发现重复 → 停', stop.stop === true, stop.why);
const noDup = shouldStopChatter({ callOut, audit: auditN, minDup: 2 });
check('玩家投诉但自审没发现重复 → 只认错，不停手', noDup.stop === false, noDup.why);

const state = { posts: {} };
markChatterStopped(state, '123', { why: stop.why, ourCount: 11, dupCount: audit11.dupCount });
check('停掉后：凑热闹通道被拦', canChatter(state, '123').ok === false);
check('停掉后：别的帖不受影响', canChatter(state, '456').ok === true);
const again = markChatterStopped(state, '123', { why: 'x' });
check('重复停 → 幂等（不覆盖）', again.stopped === false);
check('自审结论会说明回了几条', /已经回过 \d+ 条/.test(auditBrief(audit11)), auditBrief(audit11));

console.log('\n=== ④ 全局冷静期（玩家抱怨「到处刷」）===');
const state2 = { posts: {} };
const g = detectCallOut('别到处刷了，多条帖子里都是');
const stopG = shouldStopChatter({ callOut: g, audit: audit11, minDup: 2 });
check('「到处刷」→ 停', stopG.stop === true, stopG.why);

console.log('\n=== ⑤ 预防性自查（不等玩家投诉：自审超 3 条就收手）===');
const proactiveMax = Number(config.spamStop?.proactiveMax ?? 3);
check(`配置项 proactiveMax = ${proactiveMax}`, proactiveMax === 3);
check(`11 条 → 超阈值 → 收手`, audit11.count > proactiveMax);
check(`3 条 → 不超阈值 → 不收手`, auditN.count <= proactiveMax);
check('收手只影响凑热闹（canChatter 口径）', canChatter(state, '123').reason.includes('凑热闹'));
// 幂等：预防性先停 → 之后玩家再来投诉也不覆盖
const state3 = { posts: {} };
markChatterStopped(state3, 'P', { why: '预防性', scope: 'proactive', ourCount: 4 });
const later = markChatterStopped(state3, 'P', { why: '玩家投诉' });
check('预防性先停后，投诉不覆盖原记录', later.stopped === false && state3.posts.P.chatterStop.scope === 'proactive');

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
