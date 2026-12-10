// 回归：巡检**触发**出口（v8 K1 / V8-1 / V8-2 / K11 · 2026-12-08 重写）
//
// ## 这套测试锁什么
//
// v8 K1 把巡检职责收窄成三件事：**判定 → 触发/抑制 → 库侧写入**，**不自己对外发言**。
// 本文件锁的就是「巡检不再发言、只交触发」这条边界，以及触发的形状对不对：
//
//   ① **意图映射**（K11）：A/B → 道歉 · C → 降调讨论 · D → 道歉 · E → 停止回复
//      —— 意图由巡检判，措辞交渠道 LLM；`WRONG_TEXTS` 硬模板**已作废**。
//   ② **触发形状**：commentId / level / parentId（level 2 必须挂同层）/ intent。
//   ③ **不设数量上限**（V8-2）：10 条漏回就是 10 条触发，不再被截到 2 条。
//   ④ **库侧写入照旧**：玩家纠正进 facts，**置信度天花板 50**，同评论不重复写。
//   ⑤ 🔴 **巡检链路里没有发送**：`inspect-send.mjs` 不 import `replyToComment`；
//      `collect.mjs` 的巡检段不出现 `composeLlmReply` / `replyToComment` 直接调用。
//      （这条是本文件存在的核心理由 —— 一有人把发送塞回巡检，这里就红。）
//
// 跑：node scripts/test-inspect-send.mjs

import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INTENT_BY_BRANCH,
  intentHint,
  recordPlayerCorrection,
  recordInspectWrites,
  buildMissedTriggers,
  buildWrongTriggers,
  concludeInspect,
} from './lib/inspect-send.mjs';
import { openDb } from './lib/db.mjs';
import { initFacts, listFacts, sourcesOf } from './lib/facts.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const POST = { id: '880000000000000001', title: '测试帖', url: 'https://www.taptap.cn/moment/880000000000000001', text: '' };

const dir = await mkdtemp(join(tmpdir(), 'insp-trig-'));

// ── 1. 意图映射（K11）───────────────────────────────────────
console.log('\n== 意图映射（A/B→道歉 · C→讨论 · D→道歉 · E→停止）==');
{
  t('A → 道歉', INTENT_BY_BRANCH.A === 'apologize', INTENT_BY_BRANCH.A);
  t('B → 道歉', INTENT_BY_BRANCH.B === 'apologize', INTENT_BY_BRANCH.B);
  t('★ C → 降调讨论（不是道歉）', INTENT_BY_BRANCH.C === 'discuss', INTENT_BY_BRANCH.C);
  t('D → 道歉（先认错再请补充）', INTENT_BY_BRANCH.D === 'apologize', INTENT_BY_BRANCH.D);
  t('★ E → 停止回复（不是道歉）', INTENT_BY_BRANCH.E === 'stop', INTENT_BY_BRANCH.E);
}

// ── 2. 意图提示（渠道必须照它写，不许改意图）──────────────────
console.log('\n== 意图提示 ==');
{
  const ap = intentHint('apologize', 'A');
  t('道歉提示要求认错', /认错|答错|哪点不对/.test(ap), ap);
  t('道歉提示带分支标注', ap.includes('分支 A'), ap);
  t('道歉提示禁止甩锅', /不要甩锅/.test(ap), ap);

  const di = intentHint('discuss', 'C');
  t('★ 讨论提示明确「不道歉」', /不道歉/.test(di), di);
  t('★ 讨论提示禁止认错', /不许.*认错/.test(di), di);
  t('讨论提示禁止站队下结论', /不许.*站队|先不下结论/.test(di), di);

  const st = intentHint('stop', 'E');
  t('★ 停止提示要求不要输出正文', /不要输出任何正文/.test(st), st);
}

// ── 3. buildMissedTriggers：形状 + level 语义 + 无上限 ─────────
console.log('\n== 漏回 → 触发 ==');
{
  const missed = [
    { commentId: '1001', verdict: 'reply', level: 1, reason: '通知漏报', source: 'notify' },
    { commentId: '1002', verdict: 'reply', level: 2, parentId: '900', reason: '处理卡住', source: 'stuck' },
    { commentId: '1003', verdict: 'too_old', level: 1 },
    { commentId: '1004', verdict: 'observe_only', level: 1 },
  ];
  const r = buildMissedTriggers({ post: POST, missed });
  t('只取 verdict=reply', r.triggers.length === 2, String(r.triggers.length));
  t('level 1 → parentId = 自己', r.triggers[0].parentId === '1001', r.triggers[0].parentId);
  t('★ level 2 → parentId = 同层的父级', r.triggers[1].parentId === '900', r.triggers[1].parentId);
  t('意图是 answer', r.triggers.every((x) => x.intent === 'answer'));
  t('带 postId / postUrl', r.triggers[0].postId === POST.id && r.triggers[0].postUrl === POST.url);
  t('stuck 来源被标出来', r.triggers[1].source === 'stuck', r.triggers[1].source);

  // ★ V8-2：不设数量上限
  const many = Array.from({ length: 10 }, (_, i) => ({ commentId: `20${i}`, verdict: 'reply', level: 1 }));
  const r2 = buildMissedTriggers({ post: POST, missed: many });
  t('★ 10 条全部触发（不设数量上限）', r2.triggers.length === 10, String(r2.triggers.length));

  // level 2 但没 parentId → 跳过（算不出挂载位置）
  const r3 = buildMissedTriggers({ post: POST, missed: [{ commentId: '7', verdict: 'reply', level: 2 }] });
  t('level 2 缺 parentId → 跳过并记原因', r3.triggers.length === 0 && r3.skipped.some((s) => s.why === 'no_parent_id'));
}

// ── 4. buildWrongTriggers：纯触发/抑制（**不写库**）─────────────
console.log('\n== 说错 → 触发（纯触发，不写库）==');
{
  const db = openDb(join(dir, 'f.sqlite'));
  initFacts(db);
  const wrong = [
    { commentId: '3001', branch: 'A', claim: '冷却改 30 秒了', level: 1, correctedClaim: { text: '冷却改 30 秒了', confidence: 50, sources: [] } },
    { commentId: '3002', branch: 'C', claim: '其实是无尽了', level: 2, parentId: '77' },
    { commentId: '3003', branch: 'E', claim: '你太啰嗦了', level: 1 },
  ];
  const r = buildWrongTriggers({ post: POST, wrong });
  t('A/C 产出触发（E 不产出）', r.triggers.length === 2, String(r.triggers.length));
  t('A → 道歉', r.triggers[0].intent === 'apologize', r.triggers[0].intent);
  t('★ C → 讨论（不道歉）', r.triggers[1].intent === 'discuss', r.triggers[1].intent);
  t('C 的 level 2 挂同层', r.triggers[1].parentId === '77', r.triggers[1].parentId);
  t('★ E 分支进 handled（不回复但要销账）', r.handled.includes('3003'), JSON.stringify(r.handled));
  t('E 不出现在触发里', !r.triggers.some((x) => x.commentId === '3003'));
  t('claim 带进触发（渠道可参考，不许照抄成结论）', r.triggers[0].claim.includes('冷却改 30 秒了'));
  t('★ buildWrongTriggers 不再返回 recorded（写库已拆走）', r.recorded === undefined, String(r.recorded));

  // ★ V8-2：不设数量上限
  const many = Array.from({ length: 6 }, (_, i) => ({ commentId: `40${i}`, branch: 'A', claim: `错 ${i}`, level: 1 }));
  const r4 = buildWrongTriggers({ post: POST, wrong: many });
  t('★ 6 条全部触发（不设数量上限）', r4.triggers.length === 6, String(r4.triggers.length));

  db.close();
}

// ── 4b. recordInspectWrites：库侧写入（**不受自愈闸**）──────────
console.log('\n== 库侧写入（与发言分开）==');
{
  const db = openDb(join(dir, 'f3.sqlite'));
  initFacts(db);
  const wrong = [
    { commentId: '3101', branch: 'A', claim: '冷却改 30 秒了', level: 1, correctedClaim: { text: '冷却改 30 秒了', confidence: 50, sources: [] } },
    { commentId: '3102', branch: 'E', claim: '你太啰嗦了', level: 1 },
  ];
  const wrote = await recordInspectWrites({ post: POST, wrong, db });
  t('玩家纠正已入库', wrote.recorded.length >= 1, JSON.stringify(wrote.recorded));
  const facts = listFacts(db);
  const corr = facts.find((f) => f.type === 'correction');
  t('库里有一条 correction', Boolean(corr), JSON.stringify(facts.map((f) => f.type)));
  t('★ 置信度不许超过 50', Number(corr?.provenance?.confidence) <= 50, String(corr?.provenance?.confidence));
  t('状态是 unverified（玩家说法≠事实）', corr?.status === 'unverified', corr?.status);
  t('有来源记录', sourcesOf(db, corr.id).length >= 1);

  // 同一条评论不重复写库
  const again = await recordInspectWrites({ post: POST, wrong: [{ commentId: '3101', branch: 'A', claim: '冷却改 30 秒了' }], db });
  t('★ 同一评论重复处理不重复入库', again.recorded.length === 0, JSON.stringify(again.recorded));

  // correctLibrary=false → 不写 facts，但触发照旧（由 buildWrongTriggers 决定）
  const skip = await recordInspectWrites({ post: POST, wrong: [{ commentId: '3103', branch: 'B', claim: 'x', correctLibrary: false }], db });
  t('correctLibrary=false → 不写库', skip.recorded.length === 0);
  t('correctLibrary=false → 仍产出触发', buildWrongTriggers({ post: POST, wrong: [{ commentId: '3103', branch: 'B', claim: 'x', correctLibrary: false }] }).triggers.length === 1);

  db.close();
}

// ── 5. recordPlayerCorrection 天花板 ─────────────────────────
console.log('\n== 玩家纠正置信度天花板 ==');
{
  const db = openDb(join(dir, 'f2.sqlite'));
  initFacts(db);
  const rec = recordPlayerCorrection(db, { claim: '五阶是 90 级', commentId: '6001', confidence: 99 });
  t('写库成功', rec.ok === true, JSON.stringify(rec));
  const f = listFacts(db).find((x) => x.id === rec.id);
  t('★ 传 99 也被压到 50', Number(f?.provenance?.confidence) === 50, String(f?.provenance?.confidence));
  t('没 commentId → 拒绝', recordPlayerCorrection(db, { claim: 'x' }).ok === false);
  t('没正文 → 拒绝', recordPlayerCorrection(db, { commentId: 'z' }).ok === false);
  db.close();
}

// ── 6. 🔴 硬边界：巡检链路里没有发送 ─────────────────────────
console.log('\n== 巡检链路不得有发送（K1 硬边界）==');
{
  const sendSrc = readFileSync(new URL('./lib/inspect-send.mjs', import.meta.url), 'utf8');
  t('🔴 inspect-send.mjs 不 import replyToComment', !/import\s*\{[^}]*replyToComment[^}]*\}/.test(sendSrc));
  t('🔴 inspect-send.mjs 不再导出 dispatchMissed', !/export\s+(async\s+)?function\s+dispatchMissed/.test(sendSrc));
  t('🔴 inspect-send.mjs 不再导出 dispatchWrong', !/export\s+(async\s+)?function\s+dispatchWrong/.test(sendSrc));
  t('★ WRONG_TEXTS 硬模板已作废（不再导出）', !/export\s+const\s+WRONG_TEXTS/.test(sendSrc));
  t('★ composeWrongReply 已作废（不再导出）', !/export\s+function\s+composeWrongReply/.test(sendSrc));
  t('导出的是触发构建器', /export\s+function\s+buildMissedTriggers/.test(sendSrc) && /export\s+function\s+buildWrongTriggers/.test(sendSrc));

  // collect.mjs 的巡检段（inspectPost 之后到 markHandled 之前）不许出现直发
  const collectSrc = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  const start = collectSrc.indexOf('const insp = inspectPost(');
  const end = collectSrc.indexOf('const staleIds = (insp.missed', start);
  t('找得到巡检段', start > 0 && end > start, `start=${start} end=${end}`);
  const seg = start > 0 && end > start ? collectSrc.slice(start, end) : '';
  t('🔴 巡检段里没有 composeLlmReply', !/composeLlmReply\(/.test(seg));
  t('🔴 巡检段里没有 replyToComment', !/replyToComment\(/.test(seg));
  t('🔴 巡检段里没有 dispatchMissed / dispatchWrong', !/dispatch(Missed|Wrong)\(/.test(seg));
  t('★ 巡检段里确实调用触发构建器', /buildMissedTriggers\(/.test(seg) && /buildWrongTriggers\(/.test(seg));
  t('触发挂在 post 上交给渠道', /post\._inspectTriggers\s*=/.test(seg));
  t('逐帖结果带 _inspectTriggers', /_inspectTriggers:\s*Array\.isArray\(post\._inspectTriggers\)/.test(collectSrc));

  // V8-2：数量闸不再被**读**（注释里提及历史名字不算）
  t('★ inspectMaxPerRound 不再被读', !/inspectMaxPerRound\s*(\?\?|\|\||\))/.test(sendSrc) && !/config\?[^\n]*inspectMaxPerRound/.test(sendSrc));
  t('★ inspectMaxWrongPerRound 不再被读', !/config\?[^\n]*inspectMaxWrongPerRound/.test(sendSrc));
}

// ── 7. 渠道插件存在且守住三条纪律 ───────────────────────────
console.log('\n== 渠道插件 plugins/inspect.mjs ==');
{
  const pSrc = readFileSync(new URL('./plugins/inspect.mjs', import.meta.url), 'utf8');
  t('插件存在且导出 planBatch', /async planBatch\(/.test(pSrc));
  t('消费 _inspectTriggers', /_inspectTriggers/.test(pSrc));
  t('★ 发前二次去重（去环）', /hasDoneEvent\([^)]*'inspect_reply'/.test(pSrc));
  t('★ 该收手时抑制（canPostIn）', /canPostIn\(/.test(pSrc));
  t('★ 意图提示传给渠道', /intentHint\(/.test(pSrc));
  t('★ 生成后做意图自检', /checkIntentKept\(/.test(pSrc));
  t('幂等键用独立 kind（不与互动混）', /kind:\s*'inspect_reply'/.test(pSrc));
  const { checkIntentKept } = await import('./plugins/inspect.mjs');
  t('自检：道歉分支没认错 → 拦下', checkIntentKept('这点我们再看下', 'apologize').ok === false);
  t('自检：道歉分支真认错 → 放行', checkIntentKept('抱歉，上面那条我说错了', 'apologize').ok === true);
  t('★ 自检：讨论分支却认错 → 拦下（意图被改）', checkIntentKept('抱歉，是我说错了', 'discuss').ok === false);
  t('自检：讨论分支不认错 → 放行', checkIntentKept('我这边记的和你说的是两回事', 'discuss').ok === true);
}

// ── 5b. 巡检结论：可以是「正常、无需处理」 ───────────────────
console.log('\n== 巡检结论枚举（含 normal）==');
{
  const n = concludeInspect({ missed: [], wrong: [], stop: null });
  t('★ 什么都没发现 → conclusion=normal', n.conclusion === 'normal', n.conclusion);
  t('★ normal → needsAction=false（不触发不抑制）', n.needsAction === false, String(n.needsAction));
  t('normal 的说明写明「无需处理」', /无需处理/.test(n.note), n.note);

  t('有漏回要补 → needs_answer', concludeInspect({ missed: [{ verdict: 'reply' }] }).conclusion === 'needs_answer');
  t('只有 observe_only → 仍是 normal', concludeInspect({ missed: [{ verdict: 'observe_only' }] }).conclusion === 'normal');
  t('只有 too_old → 仍是 normal', concludeInspect({ missed: [{ verdict: 'too_old' }] }).conclusion === 'normal');
  t('有说错 → wrong', concludeInspect({ wrong: [{ branch: 'A' }] }).conclusion === 'wrong');
  t('该收手 → stop', concludeInspect({ stop: { shouldStop: true, why: '回太多' } }).conclusion === 'stop');
  t('多种并存 → mixed', concludeInspect({ missed: [{ verdict: 'reply' }], wrong: [{ branch: 'A' }] }).conclusion === 'mixed');
  t('人工接手/跳过 → skipped', concludeInspect({ skipped: '人工版主已接手' }).conclusion === 'skipped');
  t('skipped 的说明带原因', /人工版主已接手/.test(concludeInspect({ skipped: '人工版主已接手' }).note));
  t('wrongIgnored 单独时 → normal（已按规则放过）', concludeInspect({ wrongIgnored: [{ a: 1 }] }).conclusion === 'normal');

  // 静态锁：collect.mjs 里「正常」也要走进留痕段（不再以「有发现」为门槛）
  const collectSrc = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('collect 用 concludeInspect 判结论', /concludeInspect\(insp\)/.test(collectSrc));
  t('★ 留痕段不再以「有发现」为 if 条件', !/if \(insp\.missed\?\.length \|\| insp\.wrong\?\.length \|\| insp\.wrongIgnored\?\.length\) \{/.test(collectSrc));
  t('★ 结论 normal 会打日志（可见）', /结论=normal/.test(collectSrc));
}

await rm(dir, { recursive: true, force: true });

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);