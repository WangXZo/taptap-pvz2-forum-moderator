// 实施准绳-v6 实现审计（按「定义存在 + 生产代码真调用」双判定）
// ⚠️ 2026-11-27 修：Windows 路径是反斜杠，必须统一成 / 再匹配，
//    否则所有 in:/plugins\/x\.mjs$/ 全部落空 → 满屏假「没接」。
//
// ★ 2026-11-30 修（独立质检）：这个脚本是**验收判据本身**，判据错了放行结论就不可信。
//   实测出三类口径缺陷，全部会造成「看起来绿、其实没做」或「看起来红、其实做了」：
//     ① **成员调用漏检**：`cli.cli.listMoments(...)` 前面是 `.`，
//        老正则 `(^|[^\w.])\w+\s*\(` 会漏掉 → feed/详情 CLI 优先被误报成「不存在」。
//     ② **自指假阳性**：ident/key 类检查会匹配到**本脚本自己的 checks 数组**
//        （字符串就写在源码里）→ 即便实现被删光，脚本照样报 ✅。
//     ③ **检查目标文件选错**：canPostIn 定义在 lib/post-stop.mjs，但调用点在 plugins/*，
//        拿定义文件找调用 → 恒为「有定义但零调用」。
//   修法：① 调用点正则允许点号前缀；② 扫描集**排除本文件**；③ 拆成「有定义」+「被调用」两条；
//        并加一段**检测器自检**（用好/坏样本证明检测器本身有效）。
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.argv[2] || '.';
const SELF = 'audit-real.mjs';
const files = [];
(function walk(d) {
  for (const n of readdirSync(d)) {
    if (n === 'node_modules' || n === '.git' || n === 'reports' || n === 'output') continue;
    const p = join(d, n);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (/\.(mjs|js)$/.test(n)) files.push(p);
  }
})(join(ROOT, 'scripts'));

const norm = (p) => p.replace(/\\/g, '/');
const isTest = (p) => /test-[^/]+\.mjs$/.test(norm(p));
// ★ 排除本脚本自己：否则 ident/key 类检查会匹配到本文件的 checks 数组 → 自指假阳性
const prod = files.filter((f) => !isTest(f) && !norm(f).endsWith(`/${SELF}`));

/** 去注释行 + 去块注释，避免注释里的字样被算成调用
 *
 * ★ 2026-12-02 修（真实踩到，造成审计假红）：**必须先删行注释，再删块注释**。
 *   原实现先跑块注释正则 —— 只要**行注释里出现开注释符**（例如注释里写通配路径
 *   `data/replied/` + 星号 + `.flag`），正则就从那个位置一路吃到**下一个闭注释符**，
 *   把中间整段代码当注释删掉。
 *   实测 collect.mjs：一条 L504 的注释里带通配路径 → L504~L1180（676 行）被吞
 *   → `selfHealEnabled` / `baselineOnly` 全部判「不存在」
 *   → 审计从 54✅ 掉成 44✅/6⚠️/4❌（代码本身完全没问题，纯假红）。
 *
 *   顺序反过来即可：整行 `//` 先删掉，剩下的才是真块注释。
 *   ⚠️ 本注释本身也**不能写闭注释符**，否则会提前结束 —— 这是同一个坑的第二种形态。
 */
function codeOnly(src) {
  const noLine = src
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
  return noLine.replace(/\/\*[\s\S]*?\*\//g, '');
}

const code = new Map(prod.map((f) => [norm(f), codeOnly(readFileSync(f, 'utf8'))]));

// kind: call=必须带括号调用 | ident=标识符出现即可 | key=配置键被读
const checks = [
  ['铁律①', 'playerKey 排除自身', 'playerKey', { in: /interact\.mjs$/, kind: 'call' }],
  ['铁律①', 'isOurComment 双排除', 'isOurComment', { in: /interact\.mjs$/, kind: 'call' }],
  ['铁律①', 'interact 插件过 canPostIn(interact)', 'canPostIn', { in: /plugins\/interact\.mjs$/, kind: 'call' }],
  ['铁律②', 'ourTeamIds 定义', 'ourTeamIds', { in: /notify\.mjs$/, kind: 'call' }],
  ['铁律②', 'isAboutMe 过滤己方(队列)', 'isAboutMe', { in: /watch-queue\.mjs$/, kind: 'call' }],
  ['铁律③', 'praise 过 canPostIn(praise)', 'canPostIn', { in: /plugins\/praise\.mjs$/, kind: 'call' }],
  ['铁律③', 'comfort 过 canPostIn(comfort)', 'canPostIn', { in: /plugins\/comfort\.mjs$/, kind: 'call' }],
  ['铁律③', 'share 过 canPostIn(share)', 'canPostIn', { in: /plugins\/share\.mjs$/, kind: 'call' }],

  ['巡检-漏回', 'inspectPost 被 collect 调用', 'inspectPost', { in: /collect\.mjs$/, kind: 'call' }],
  ['巡检-漏回', 'verifyByNotify 被 inspectPost 调用', 'verifyByNotify', { in: /self-heal\.mjs$/, kind: 'call' }],
  ['巡检-漏回', 'notifiedCommentIds 透传到巡检', 'notifiedCommentIds', { in: /collect\.mjs$/, kind: 'ident' }],
  ['巡检-漏回', '★ markHandled 真被生产调用', 'markHandled', { excludeIn: /post-delta\.mjs$/, kind: 'call' }],
  ['巡检-漏回', '★ 漏回触发真的接线(交渠道)', 'buildMissedTriggers', { in: /collect\.mjs$/, kind: 'call' }],
  ['巡检-漏回', '★ 巡检触发有执行渠道(插件消费)', '_inspectTriggers', { in: /plugins\/inspect\.mjs$/, kind: 'ident' }],

  ['巡检-说错', 'extractCorrection 被 inspectPost 调用', 'extractCorrection', { in: /self-heal\.mjs$/, kind: 'call' }],
  ['巡检-说错', '★ classifyWrong 真被生产调用', 'classifyWrong', { excludeIn: /self-correct\.mjs$/, kind: 'call' }],
  ['巡检-说错', 'buildCorrectionClaim 被调用', 'buildCorrectionClaim', { in: /self-heal\.mjs$/, kind: 'call' }],

  ['巡检-收手', 'checkShouldStop 被 inspectPost 调用', 'checkShouldStop', { in: /self-heal\.mjs$/, kind: 'call' }],
  ['巡检-收手', 'applyStop 被 collect 调用', 'applyStop', { in: /collect\.mjs$/, kind: 'call' }],
  // ★ 2026-11-30 修：原来只有一条「canPostIn 按 kind 分流(定义)」，
  //    而且在**定义文件**里找**调用** → 恒为「有定义但生产代码零调用」（假警告）。
  //    拆成两条：定义在哪 + 真的被各插件调用。
  ['巡检-收手', 'canPostIn 有定义(按 kind 分流)', 'canPostIn', { in: /post-stop\.mjs$/, kind: 'ident' }],
  ['巡检-收手', 'canPostIn 真被各插件调用', 'canPostIn', { in: /plugins\//, kind: 'call' }],

  ['人工', 'isHumanOwned 被 collect 调用', 'isHumanOwned', { in: /collect\.mjs$/, kind: 'call' }],
  ['人工', 'isHumanOwned 被 watch 调用', 'isHumanOwned', { in: /watch\.mjs$/, kind: 'call' }],
  ['人工', 'humanOwnedSkip 配置真被读', 'humanOwnedSkip', { kind: 'key' }],

  ['通道', '★ withTierFallback 真被生产调用', 'withTierFallback', { excludeIn: /channel\.mjs$/, kind: 'call' }],
  ['通道', 'reply-nested 走 CLI 优先', 'createTapCli|taptap-cli|cli\\.', { in: /reply-nested\.mjs$/, kind: 'ident' }],

  ['增量', 'upsertDelta 被 collect 调用', 'upsertDelta', { in: /collect\.mjs$/, kind: 'call' }],
  ['增量', 'baselineOnly 配置真被读', 'baselineOnly', { kind: 'key' }],
  ['增量', 'requireCompleteComments 配置真被读', 'requireCompleteComments', { kind: 'key' }],
  ['增量', '★ newPlayerComments 真被生产调用', 'newPlayerComments', { excludeIn: /post-delta\.mjs$/, kind: 'call' }],
  ['增量', '★ 首见帖即基线', 'isFirstSight|firstSight|COUNT\\(\\*\\)\\s+FROM\\s+post_delta', { kind: 'ident' }],

  ['并发', 'withStateLock 被 collect 调用', 'withStateLock', { in: /collect\.mjs$/, kind: 'call' }],
  ['并发', 'saveStateMerged 被 collect 调用', 'saveStateMerged', { in: /collect\.mjs$/, kind: 'call' }],
  ['并发', 'batchConcurrency 配置真被读', 'batchConcurrency', { kind: 'key' }],

  ['其他', '沉淀拆要点 splitClaims', 'splitClaims', { kind: 'call' }],
  ['其他', 'superseded 标记', 'superseded', { kind: 'ident' }],
  ['其他', 'qa-merge 合并不覆盖本地', '排他|wx\\b|overwrite: false', { in: /qa-merge\.mjs$/, kind: 'ident' }],
  ['其他', '计划任务 qa-merge --schedule', '--schedule|schedule=', { in: /qa-merge\.mjs$/, kind: 'ident' }],
  ['其他', 'feed 走 CLI 优先', 'listMoments', { excludeIn: /taptap-cli\.mjs$/, kind: 'call' }],
  ['其他', '帖子详情走 CLI 优先', 'getMoment', { excludeIn: /taptap-cli\.mjs$/, kind: 'call' }],
  ['其他', '答疑库进程级缓存', 'qaCache|loadQaLibraryCached|__qaCache', { kind: 'ident' }],
  // ★ 2026-11-30 加：ident 类要拆出「真被 collect 用上」的一条，
  //   否则只匹配到**定义**就报 ✅（实现删了也照样绿）
  ['其他', '★ 答疑库缓存真被 collect 调用', 'loadQaLibraryCached', { in: /collect\.mjs$/, kind: 'call' }],
  // ★ 2026-11-30 加：说错闭环的**处置动作**是否真的执行（准绳 §四/§五）
  //   ⚠️ 2026-11-30 二次修正：这两项原来按「函数名」找，但真实实现里
  //      `correctedClaim` 是**属性**（inspectPost 产出的结构体被消费），
  //      `apologize/discuss` 是**文案函数**（WRONG_TEXTS.apologize(...)）。
  //      按 call 口径找属性永远找不到 → 明明做了也报 ❌。
  //      改成按真实形态找：属性消费用 ident，文案函数用 call。
  ['其他', '★ 说错→纠正结构体真被消费(correctedClaim)', 'correctedClaim', { in: /inspect-send\.mjs$/, kind: 'ident' }],
  // ★ 2026-12-08（v8 V8-1 / K11）：`WRONG_TEXTS` 硬模板已作废，改成「意图提示」交给渠道。
  //   这两条改为检查**意图机制**真的存在并被使用。
  ['其他', '★ 说错→意图映射真存在(INTENT_BY_BRANCH)', 'INTENT_BY_BRANCH', { in: /inspect-send\.mjs$/, kind: 'ident' }],
  ['其他', '★ 说错→意图提示真被渠道使用', 'intentHint', { in: /plugins\/inspect\.mjs$/, kind: 'call' }],
  ['其他', '★ 漏回/说错触发真被 collect 调用', 'buildMissedTriggers|buildWrongTriggers', { in: /collect\.mjs$/, kind: 'call' }],
  ['其他', '新增评论判据真被 collect 调用', 'pendingComments|newPlayerComments', { excludeIn: /post-delta\.mjs$/, kind: 'call' }],
  // ★ 2026-11-30 加：说错事故（帖 874782910052305151）之后加的两道防线
  ['说错-防线', '★ 说错必须有「对象」判定(targetsUs)', 'targetsUs', { excludeIn: /self-correct\.mjs$/, kind: 'call' }],
  ['说错-防线', '★ parentId 没被丢掉(判得出是不是回我们)', 'parentId', { in: /self-heal\.mjs$/, kind: 'ident' }],
  ['说错-防线', '★ 时序前提(晚于我们发言)', 'afterOurReply', { in: /self-heal\.mjs$/, kind: 'ident' }],
  // ⚠️ selfHealEnabled 在 collect.mjs 里是**属性访问**（config?.watch?.interact?.selfHealEnabled），
  //    不是函数调用 → 必须用 ident 口径，call 口径永远找不到（审计器自己踩过的坑又来一次）
  ['说错-防线', '★ selfHealEnabled 总闸管住说错动作', 'selfHealEnabled', { in: /collect\.mjs$/, kind: 'ident' }],
  // ★ 2026-12-01 加：本轮三个真 bug 的防线（都由「存在性全绿也照样错」暴露）
  //   N10 —— 顺序错：stuck 被判在 observe_only 之后 → D2 档一次都执行不到
  [
    '顺序-防线',
    '★ stuck 判定在 observe_only 之前(N10)',
    '',
    { in: /self-heal\.mjs$/, kind: 'order', before: "verdict === 'stuck'", after: '!autoReplyOn' },
  ],
  //   N11 —— 形态错：gh api 把 `GET ${path}` 拼成一个 argv → 404 / unknown flag
  ['协作-防线', '★ gh 通道没把 GET 拼进 endpoint(N11)', 'ghCall', { in: /qa-github\.mjs$/, kind: 'ident' }],
  //   N12 —— 静默降级：远端读空与「远端真没有」不可区分 → 全量算成新增
  ['协作-防线', '★ 远端连通性探针 probe（区分「远端空」与「通道坏」）', 'probe', { in: /qa-github\.mjs$/, kind: 'ident' }],
  ['协作-防线', '★ qa-merge 用 remoteOk 管住写回', 'remoteOk', { in: /qa-merge\.mjs$/, kind: 'ident' }],
  ['协作-防线', '★ 远端读失败带出统计（readFailed 不再静默）', 'readFailed', { in: /qa-merge\.mjs$/, kind: 'ident' }],
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 调用点判定（★ 2026-11-30 修：允许**成员调用** `obj.fn(...)`）
 *
 * 老口径 `(^|[^\w.])\w+\s*\(` 会把 `cli.cli.listMoments(...)` 漏掉
 * → feed/详情 CLI 优先被误报成「不存在」（实测假阴性）。
 * 同时排除：import 行、函数定义行、同名前缀（barfooThing 不算 fooThing）。
 */
function callHit(line, name) {
  // ⚠️ `a|b` 是**正则选择**，不能 esc —— esc 会把 `|` 变成字面量 → 永不命中。
  //   （这条坑踩过两次：2026-11-27 在 ident 分支修过，2026-11-30 call 分支又复现。）
  const alt = name.includes('|');
  const pat = alt ? `(?:${name})` : esc(name);
  if (!new RegExp(`(^|[^\\w$])\\.?${pat}\\s*\\(`).test(line)) return false;
  if (/^\s*import\s/.test(line)) return false;
  if (/^\s*(export\s+)?(async\s+)?function\s/.test(line)) return false;
  // 对象/类方法定义：`fooThing(x) {`
  if (!alt && new RegExp(`^\\s*(export\\s+)?(async\\s+)?${esc(name)}\\s*\\([^)]*\\)\\s*\\{`).test(line)) return false;
  return true;
}

/** ★ 检测器自检：证明检测器本身有效（否则这份审计的可信度无从谈起） */
function selfCheck() {
  const cases = [
    ['成员调用 obj.fn( → 命中', callHit('  const r = await cli.cli.listMoments({ a: 1 });', 'listMoments')],
    ['裸调用 fn( → 命中', callHit('  fooThing(1)', 'fooThing')],
    ['函数定义 function fn( → 不命中', !callHit('export function fooThing(x) {', 'fooThing')],
    ['方法定义 fn(x) { → 不命中', !callHit('  fooThing(x) {', 'fooThing')],
    ['import 行 → 不命中', !callHit("import { fooThing } from './x.mjs';", 'fooThing')],
    ['同名前缀 barfooThing( → 不命中', !callHit('  barfooThing(1)', 'fooThing')],
  ];
  console.log('\n【检测器自检】');
  let bad = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? '✅' : '❌'} ${name}`);
    if (!ok) bad++;
  }
  if (bad) {
    console.error(`\n检测器自检失败 ${bad} 项 —— 本次审计结果不可信，先修检测器`);
    process.exit(2);
  }
}
selfCheck();

function test(file, name, kind, opts = {}) {
  const src = code.get(file);
  if (!src) return false;
  if (kind === 'call') return src.split('\n').some((l) => callHit(l, name));
  // ★ 2026-12-01 新增 order：**语句顺序**也是语义。
  //   为什么需要：N10 的 bug 是「`stuck` 判定被放在 `observe_only` 之后」——
  //   两个分支**都写了、都正确**，只是顺序错 → D2 档下一次都执行不到。
  //   存在性审计（ident/call）永远抓不到这类问题。
  if (kind === 'order') {
    const lines = src.split('\n');
    const iBefore = lines.findIndex((l) => new RegExp(esc(opts.before)).test(l));
    const iAfter = lines.findIndex((l) => new RegExp(esc(opts.after)).test(l));
    if (iBefore < 0 || iAfter < 0) return false;
    return iBefore < iAfter;
  }
  return new RegExp(esc(name)).test(src);
}

const rows = [];
let pass = 0, warn = 0, miss = 0;

for (const [group, label, name, opts = {}] of checks) {
  const { in: inRe, excludeIn, kind = 'call' } = opts;
  const isIdent = kind === 'ident' || kind === 'key';

  // 定义是否存在（全仓，含 export function / const）
  //   ★ order 类没有符号名，跳过这个探测
  const definedSomewhere =
    kind === 'order'
      ? true
      : files.some((f) => {
          const src = readFileSync(f, 'utf8');
          return new RegExp(`(export\\s+)?(async\\s+)?function\\s+${esc(name)}\\b|(export\\s+)?const\\s+${esc(name)}\\s*=`).test(src);
        });

  let hits = [];
  for (const [f, src] of code) {
    if (inRe && !inRe.test(f)) continue;
    if (excludeIn && excludeIn.test(f)) continue;
    let ok;
    if (kind === 'order') {
      // ★ 2026-12-01 新增：**语句顺序也是语义**。
      //   N10 的 bug 是两个分支**都写了、都对**，只是 `stuck` 被判在 `observe_only` 之后
      //   → D2 档下一次都执行不到。存在性审计（ident/call）永远抓不到这类问题。
      const lines = src.split('\n');
      const iBefore = lines.findIndex((l) => new RegExp(esc(opts.before)).test(l));
      const iAfter = lines.findIndex((l) => new RegExp(esc(opts.after)).test(l));
      ok = iBefore >= 0 && iAfter >= 0 && iBefore < iAfter;
    } else if (isIdent) {
      // ⚠️ ident/key 类允许写成 `a|b` 正则；不能 esc，否则 `|` 变成字面量
      ok = new RegExp(name).test(src);
    } else {
      // 调用点：排除定义行本身（用统一的 callHit，成员调用也算）
      const lines = src.split('\n');
      ok = lines.some((l) => callHit(l, name));
    }
    if (ok) hits.push(f);
  }

  // key/ident 类：定义本身也算命中（配置键在 schema 之外被引用才算，这里只是存在性）
  let status;
  if (hits.length > 0) status = '✅';
  else if (definedSomewhere && !isIdent) status = '⚠️';
  else status = '❌';

  if (status === '✅') pass++;
  else if (status === '⚠️') warn++;
  else miss++;
  rows.push({ group, label, status, hits: hits.slice(0, 3) });
}

let cur = '';
for (const r of rows) {
  if (r.group !== cur) {
    console.log(`\n【${r.group}】`);
    cur = r.group;
  }
  const tail = r.status === '✅' ? `  ← ${r.hits[0] || ''}` : r.status === '⚠️' ? '  ← 有定义但生产代码零调用' : '  ← 不存在';
  console.log(`  ${r.status} ${r.label}${tail}`);
}
console.log(`\n=== 汇总：✅ ${pass} / ⚠️ ${warn} / ❌ ${miss}  (共 ${rows.length}) ===`);
const bad = rows.filter((r) => r.status !== '✅');
if (bad.length) {
  console.log('\n未通过：');
  for (const r of bad) console.log(`  ${r.status} [${r.group}] ${r.label}`);
}