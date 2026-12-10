// 回归：巡检自治自愈（2026-11-27 大哥定论）
//
// 大哥原话：
//   「回访（30 分钟）= 纯只读巡检 → 发现漏回/说错/该收手 → 写报告，不发帖」—— 不对
//   「可以写报告，但不是为了写报告，请自行处理不要给人工。要自治。」
//   「漏回，核实后，走对应流程（通知验证、走回复流程）。」
//   「说错，核实后，走对应流程（道歉、走回复流程）。」
//   「该收手，核实后，走对应流程（标记该帖，对应流程不再回复）。」
//
// 这套测试锁住三类判据 + 说错四分支 + 方向区分。

import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectPost,
  findMissedReplies,
  extractCorrection,
  classifyWrong,
  checkShouldStop,
  applyStop,
} from './lib/self-heal.mjs';
import { openDb } from './lib/db.mjs';
import { upsertDelta, markHandled, pendingComments, deltaStats } from './lib/post-delta.mjs';
import { appendInspectReport, recordNotifyHealth } from './lib/inspect-report.mjs';

let pass = 0;
const fails = [];
const HERE = dirname(fileURLToPath(import.meta.url));
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const config = {
  myUserId: '10000001',
  teamUserIds: ['10000002'],
  reply: { signature: '「版主助手-小鲸鱼」' },
  summon: { aliases: ['大肥鱼'] },
  spamStop: { proactiveMax: 3, dupSim: 0.3 },
  watch: {
    // ★ 2026-12-04：显式写 `selfHealEnabled: true`。
    //   之前这个键**不存在**，测试靠 fail-open（`!== false` → 缺键即 true）才有
    //   「应该补发」的场景。现在总闸改成 `=== true`（**键缺失 = 默认关**，fail-safe），
    //   所以测试必须**显式表达意图**：要补发的场景写 true，要只记录的场景写 false。
    //   「键缺失」的行为由 test-d2-readiness ⑦-1 专门守着。
    interact: {
      inspectDelayMin: 10,
      inspectMaxAgeHours: 2,
      inspectReplyKinds: ['answer'],
      stopMaxPerPost: 3,
      selfHealEnabled: true,
    },
  },
};
const teamIds = [config.myUserId, ...config.teamUserIds];

const mk = (id, authorId, text, t0) => ({
  id_str: String(id),
  author: { name: `u${authorId}`, id: String(authorId) },
  contents: { json: [{ type: 'paragraph', children: [{ text }] }] },
  created_time: t0,
  __text: text,
});

const dir = await mkdtemp(join(tmpdir(), 'selfheal-'));
const dbFile = join(dir, 'rec.sqlite');
const db = openDb(dbFile);

console.log('=== ① 增量表：待处理 / 已处理 ===');
{
  const comments = [
    { id: 'C1', authorId: '395809907', createdAt: 1000 },
    { id: 'C2', authorId: '395809907', createdAt: 2000 },
  ];
  upsertDelta(db, 'P1', comments);
  const before = pendingComments(db, 'P1');
  t('新建后 2 条待处理', before.length === 2, `实际 ${before.length}`);
  markHandled(db, 'P1', ['C1']);
  const after = pendingComments(db, 'P1');
  t('标记 C1 已处理后只剩 1 条', after.length === 1 && after[0].comment_id === 'C2');
  const st = deltaStats(db);
  t('统计有数据', st.comments >= 2, JSON.stringify(st));
}

console.log('\n=== ② 首日基线：全部标 handled=1（只建基线不回）===');
{
  upsertDelta(db, 'P2', [{ id: 'B1', authorId: '395809907', createdAt: 1000 }], { handled: true });
  const pend = pendingComments(db, 'P2');
  t('基线模式下无待处理', pend.length === 0, `实际 ${pend.length}`);
}

console.log('\n=== ③ 漏回判定：四个条件 ===');
{
  // 我们的评论 + 玩家回我们 + 增量表里有 + 没回过
  const ours = mk('O1', config.myUserId, '给你2碎片 「版主助手-小鲸鱼」', 1000);
  ours.child_posts = [mk('N1', '395809907', '2碎片好啊！', 2000)];
  upsertDelta(db, 'P3', [{ id: 'N1', authorId: '395809907', createdAt: Date.now() - 20 * 60000 }]);
  const missed = findMissedReplies({
    db,
    postId: 'P3',
    comments: [ours],
    config,
    teamIds,
    hasDoneEvent: () => false,
  });
  t('（1-2-3-4 全满足）判为漏回', missed.length === 1, `实际 ${missed.length}`);
  t('漏回原因是「回复了我们」', missed[0]?.reason === '回复了我们');

  // 已经回过 → 不算漏回
  const missed2 = findMissedReplies({
    db,
    postId: 'P3',
    comments: [ours],
    config,
    teamIds,
    hasDoneEvent: (pid, kind, opts) => kind === 'interact_reply',
  });
  t('已回过 → 不算漏回', missed2.length === 0, `实际 ${missed2.length}`);

  // 自己发的 → 不算漏回
  const selfReply = mk('O2', config.myUserId, '自己接自己 「版主助手-小鲸鱼」', 3000);
  const ours2 = mk('O1b', config.myUserId, '给你2碎片 「版主助手-小鲸鱼」', 1000);
  ours2.child_posts = [selfReply];
  upsertDelta(db, 'P4', [{ id: 'O2', authorId: config.myUserId, createdAt: Date.now() - 20 * 60000 }]);
  const missed3 = findMissedReplies({
    db,
    postId: 'P4',
    comments: [ours2],
    config,
    teamIds,
    hasDoneEvent: () => false,
  });
  t('自己发的 → 不算漏回', missed3.length === 0, `实际 ${missed3.length}`);
}

console.log('\n=== ④ 漏回时效窗（10 分钟 ~ 2 小时）===');
{
  const nowMs = Date.now();
  const secAgo = (min) => Math.floor((nowMs - min * 60000) / 1000); // TapTap created_time 是秒

  const ours = mk('O3', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours.child_posts = [mk('N2', '395809907', '这个怎么快速刷钻石啊？', secAgo(2))];
  upsertDelta(db, 'P5', [{ id: 'N2', authorId: '395809907', createdAt: nowMs - 2 * 60000 }]);
  const tooNew = inspectPost({
    db, postId: 'P5', comments: [ours], state: {}, config, teamIds, hasDoneEvent: () => false, nowMs,
  });
  t('才 2 分钟 → too_new（等通知通道）', tooNew.missed[0]?.verdict === 'too_new', JSON.stringify(tooNew.missed[0]));

  const ours2 = mk('O4', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours2.child_posts = [mk('N3', '395809907', '这个怎么快速刷钻石啊？', secAgo(30))];
  upsertDelta(db, 'P6', [{ id: 'N3', authorId: '395809907', createdAt: nowMs - 30 * 60000 }]);
  const okWin = inspectPost({
    db, postId: 'P6', comments: [ours2], state: {}, config, teamIds, hasDoneEvent: () => false, nowMs,
  });
  t('30 分钟 → reply（该补）', okWin.missed[0]?.verdict === 'reply', JSON.stringify(okWin.missed[0]));

  const ours3 = mk('O5', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours3.child_posts = [mk('N4', '395809907', '这个怎么快速刷钻石啊？', secAgo(180))];
  upsertDelta(db, 'P7', [{ id: 'N4', authorId: '395809907', createdAt: nowMs - 3 * 3600000 }]);
  const tooOld = inspectPost({
    db, postId: 'P7', comments: [ours3], state: {}, config, teamIds, hasDoneEvent: () => false, nowMs,
  });
  t('3 小时 → too_old（只留证据）', tooOld.missed[0]?.verdict === 'too_old', JSON.stringify(tooOld.missed[0]));

  // ★ 2026-11-30：**非提问的漏回不补**（准绳 §六 kind 分流 / §十一 inspectReplyKinds 只回答疑类）
  //   以前 kind 被硬编码成 'interact' → 这个配置从没生效过，什么漏回都补。
  const ours4 = mk('O6', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours4.child_posts = [mk('N7', '395809907', '哈哈哈说得对', secAgo(30))];
  upsertDelta(db, 'P9', [{ id: 'N7', authorId: '395809907', createdAt: nowMs - 30 * 60000 }]);
  const notQ = inspectPost({
    db, postId: 'P9', comments: [ours4], state: {}, config, teamIds, hasDoneEvent: () => false, nowMs,
  });
  t(
    '★ 非提问的漏回 → kind_skipped（只补答疑类）',
    notQ.missed[0]?.verdict === 'kind_skipped',
    JSON.stringify(notQ.missed[0]?.verdict)
  );
  t('★ 非提问带出 kind=interact', notQ.missed[0]?.kind === 'interact', String(notQ.missed[0]?.kind));
}

console.log('\n=== ⑤ 人工接手的帖：巡检完全跳过 ===');
{
  const state = { posts: { P8: { humanOwned: { why: '人工版主已接手', by: '版主', note: '已接手' } } } };
  const r = inspectPost({ db, postId: 'P8', comments: [], state, config, teamIds, hasDoneEvent: () => false });
  t('人工接手 → skipped', Boolean(r.skipped) && r.skipped.includes('人工版主已接手'), r.skipped || '(空)');
  t('人工接手 → 无漏回', r.missed.length === 0);
  t('人工接手 → 无收手判定', r.stop === null);
  // ★ 开关可关（准绳 §十一 humanOwnedSkip）
  const cfgOff = { ...config, watch: { ...config.watch, humanOwnedSkip: false } };
  const r2 = inspectPost({ db, postId: 'P8', comments: [], state, config: cfgOff, teamIds, hasDoneEvent: () => false });
  t('humanOwnedSkip=false → 不跳过（开关生效）', r2.skipped === null);
}

console.log('\n=== ⑥ 说错：四分支矩阵 ===');
{
  const A = classifyWrong({ playerCorrected: false, libHasConflict: true, libAgreesWithPlayer: false, libHasData: true });
  t('A（库内冲突、无玩家纠正）→ 道歉', A.branch === 'A' && A.action.apologize === true);

  const B = classifyWrong({ playerCorrected: true, libHasConflict: false, libAgreesWithPlayer: true, libHasData: true });
  t('B（库内与玩家一致）→ 道歉', B.branch === 'B' && B.action.apologize === true);

  const C = classifyWrong({ playerCorrected: true, libHasConflict: true, libAgreesWithPlayer: false, libHasData: true });
  t('C（库内与玩家冲突）→ **不道歉**、降调讨论', C.branch === 'C' && C.action.apologize === false && C.action.discuss === true && C.action.soften === true);
  t('C → 补库（补充玩家纠正）', C.action.correctLibrary === true);

  const D = classifyWrong({ playerCorrected: true, libHasConflict: false, libAgreesWithPlayer: false, libHasData: false });
  t('D（无库内数据）→ 道歉 + 讨论', D.branch === 'D' && D.action.apologize === true && D.action.discuss === true);
  t('D → 补库', D.action.correctLibrary === true);

  const E = classifyWrong({ playerCorrected: false, libHasConflict: false, libAgreesWithPlayer: false, libHasData: false, isFactError: false });
  t('E（不是事实错）→ 停止回复', E.branch === 'E' && E.action.stopReplying === true && E.action.apologize === false);

  const none = classifyWrong({ playerCorrected: false, libHasConflict: false, libAgreesWithPlayer: false, libHasData: true });
  t('没纠正、没冲突 → none（不动）', none.branch === 'none');
}

console.log('\n=== ⑦ 纠正词识别 ===');
{
  t('「不对，早就改了」→ 是纠正', extractCorrection('不对，早就改了').isCorrection === true);
  t('「官方改了」→ 是纠正', extractCorrection('官方改了，现在是新的').isCorrection === true);
  t('「说错了吧」→ 是纠正', extractCorrection('你说错了吧').isCorrection === true);
  t('「哈哈谢谢」→ 不是纠正', extractCorrection('哈哈谢谢').isCorrection === false);

  // ★ 2026-11-30 事故驱动：纠正词拆强/弱两档
  //   弱档 = 只说明「东西变了」，必须另有「对象」证据才成立
  t('强档：不对 → 命中', extractCorrection('不对').tier === 'strong');
  t('弱档：更新了 → 命中但标 weak', extractCorrection('应用商店更新了最新版才能进').tier === 'weak');
  t('弱档：已经改 → 命中但标 weak', extractCorrection('已经改成30秒冷却了').tier === 'weak');
  t('非纠正：完全没信号', extractCorrection('这游戏真好玩').tier === undefined);
  t('弱档命中但要靠判定层挡（词法层允许）', extractCorrection('这游戏更新了啊').tier === 'weak');
}

console.log('\n=== ⑦b 事故回归：帖 874782910052305151 的真实数据 ===');
{
  // ★ 真实时间线（live 库倒推）：
  //   11-26 02:15  玩家 423728594 发【顶层】评论 406330806「应用商店更新了最新版才能进」
  //   11-26 09:13  我们回了一条 praise_reply「对，应用商店更新到最新版才进，这个提醒太顶了」
  //   11-30 15:06  巡检把玩家那条判成「玩家纠正我们」→ 真发了道歉（事故）
  const t0 = Math.floor((Date.now() - 4 * 3600000) / 1000); // 我们的发言（较晚）
  const tPlayer = Math.floor((Date.now() - 6 * 3600000) / 1000); // 玩家先说的（较早）

  const playerTop = mk('406330806', '423728594', '应用商店更新了最新版才能进', tPlayer);
  const ourPraise = mk('406344533', config.myUserId, '对，应用商店更新到最新版才进，这个提醒太顶了 「版主助手-小鲸鱼」', t0);

  // 库内与玩家一致（答疑库确实有这条）→ 会判成 B 分支 → 道歉
  const lookupLib = () => ({ libHasData: true, libAgreesWithPlayer: true, libHasConflict: false });

  const r = inspectPost({
    db,
    postId: 'ACC1',
    comments: [playerTop, ourPraise],
    state: {},
    config,
    teamIds,
    hasDoneEvent: () => false,
    nowMs: Date.now(),
    lookupLib,
  });

  t('★ 事故场景：判不出「说错」（0 条）', r.wrong.length === 0, `实际 ${r.wrong.length}：${JSON.stringify(r.wrong)}`);
  t('★ 事故场景：进了「不成立」清单', (r.wrongIgnored || []).length === 1, JSON.stringify(r.wrongIgnored));
  t(
    '★ 不成立原因写清了',
    Boolean((r.wrongIgnored || [])[0]?.why),
    JSON.stringify(r.wrongIgnored)
  );

  // ── 正例：玩家**回我们**说「不对」→ 必须能判出来 ──
  const ourAnswer = mk('O10', config.myUserId, '无尽模式一共12波 「版主助手-小鲸鱼」', t0);
  const playerReply = mk('N10', '395809907', '不对，是30波', t0 + 60);
  ourAnswer.child_posts = [playerReply];
  const r2 = inspectPost({
    db,
    postId: 'ACC2',
    comments: [ourAnswer],
    state: {},
    config,
    teamIds,
    hasDoneEvent: () => false,
    nowMs: Date.now(),
    lookupLib,
  });
  t('正例：回我们说「不对」→ 判出 1 条说错', r2.wrong.length === 1, `实际 ${r2.wrong.length}`);
  t('正例：分支 = B（库内与玩家一致）', r2.wrong[0]?.branch === 'B', String(r2.wrong[0]?.branch));
  t('正例：B 分支要道歉', r2.wrong[0]?.action?.apologize === true);

  // ── 正例：没回我们但明确提到我们 + 晚于我们发言 → 也算 ──
  const ourAnswer2 = mk('O11', config.myUserId, '无尽模式一共12波 「版主助手-小鲸鱼」', t0);
  const playerTop2 = mk('N11', '395809907', '不对，你说的是12波吧？现在是30波', t0 + 120);
  const r3 = inspectPost({
    db,
    postId: 'ACC3',
    comments: [ourAnswer2, playerTop2],
    state: {},
    config,
    teamIds,
    hasDoneEvent: () => false,
    nowMs: Date.now(),
    lookupLib,
  });
  t('正例：提到我们 + 晚于我们发言 → 判出', r3.wrong.length === 1, `实际 ${r3.wrong.length}`);

  // ── 反例：提到我们但**早于**我们发言 → 不算（我们还没开口）──
  const playerEarly = mk('N12', '395809907', '不对，官方改了', tPlayer);
  const r4 = inspectPost({
    db,
    postId: 'ACC4',
    comments: [mk('O12', config.myUserId, '当前版本12波 「版主助手-小鲸鱼」', t0), playerEarly],
    state: {},
    config,
    teamIds,
    hasDoneEvent: () => false,
    nowMs: Date.now(),
    lookupLib,
  });
  t('★ 反例：早于我们发言 → 不算说错', r4.wrong.length === 0, `实际 ${r4.wrong.length}`);

  // ── 反例：同一条纠正不重复发现（幂等门）──
  const r5 = inspectPost({
    db,
    postId: 'ACC2',
    comments: [ourAnswer],
    state: {},
    config,
    teamIds,
    hasDoneEvent: (pid, kind, m) => kind === 'wrong_reply' && m?.value === 'N10',
    nowMs: Date.now(),
    lookupLib,
  });
  t('★ 同一条纠正不重复发现', r5.wrong.length === 0, `实际 ${r5.wrong.length}`);
}

console.log('\n=== ⑧ 该收手：条数 + 方向 ===');
{
  // 我们回 5 条 + 玩家骂我们 → 收手
  const comments = [];
  const head = mk('H1', config.myUserId, '凑热闹一句 「版主助手-小鲸鱼」', 1000);
  head.child_posts = [
    mk('K1', config.myUserId, '凑热闹二 「版主助手-小鲸鱼」', 1001),
    mk('K2', config.myUserId, '凑热闹三 「版主助手-小鲸鱼」', 1002),
    mk('K3', config.myUserId, '凑热闹四 「版主助手-小鲸鱼」', 1003),
    mk('K4', '395809907', '别刷了，烦不烦', 1004),
  ];
  comments.push(head);
  const r1 = checkShouldStop({ comments, config, teamIds });
  t('回 4 条 + 玩家「别刷了」→ 收手', r1.shouldStop === true, r1.why);
  t('识别到不满信号', r1.signals.length >= 1);

  // 我们回 5 条 + 玩家骂游戏（不是骂我们）→ 不收手
  const c2 = [];
  const h2 = mk('H2', config.myUserId, '凑热闹一 「版主助手-小鲸鱼」', 1000);
  h2.child_posts = [
    mk('K5', config.myUserId, '凑热闹二 「版主助手-小鲸鱼」', 1001),
    mk('K6', config.myUserId, '凑热闹三 「版主助手-小鲸鱼」', 1002),
    mk('K7', config.myUserId, '凑热闹四 「版主助手-小鲸鱼」', 1003),
    mk('K8', '395809907', '我要退游了，垃圾游戏', 1004),
  ];
  c2.push(h2);
  const r2 = checkShouldStop({ comments: c2, config, teamIds });
  t('玩家骂**游戏**（退游）→ **不收手**', r2.shouldStop === false, r2.why);

  // 收手标记写入 state
  const st = { posts: {} };
  const ar = applyStop({ state: st, postId: 'P9', why: '测试', ourCount: 4, signals: [] });
  t('applyStop 写入标记', ar.stopped === true && Boolean(st.posts.P9.chatterStop));
  const ar2 = applyStop({ state: st, postId: 'P9', why: '再来', ourCount: 5, signals: [] });
  t('重复收手返回 stopped=false', ar2.stopped === false);
}

console.log('\n=== ⑨ 巡检报告（证据留痕）===');
{
  const rdir = join(dir, 'reports');
  const f = await appendInspectReport({
    dir: rdir,
    result: {
      missed: [{ author: '离妃开出花', text: '前面那五关还好', verdict: 'reply', note: '补发' }],
      wrong: [{ author: '123', claim: '不对，官方改了', branch: 'B', action: { apologize: true, correctLibrary: true } }],
      stop: { shouldStop: true, why: '回 4 条 + 玩家不满' },
    },
    post: { id: 'P10', title: '测试帖', url: 'https://example.com/1' },
  });
  const md = await readFile(f, 'utf8');
  t('报告写了表头', md.includes('巡检报告'));
  t('报告标明「不是待办清单」', md.includes('不是待办清单') || md.includes('证据留痕'));
  t('含漏接条', md.includes('已自动补发') && md.includes('离妃开出花'));
  t('含说错条（分支 B）', md.includes('分支 B') && md.includes('道歉'));
  t('含该收手条', md.includes('该收手'));

  const hf = await recordNotifyHealth({ dir: rdir, checked: 50, missed: 1 });
  const hmd = await readFile(hf, 'utf8');
  t('通知健康表写了漏报率', hmd.includes('2.0%') || hmd.includes('漏报'));
}


console.log('\n=== ⑩ 通知验证（准绳 §四 核心核实）===');
{
  const nowMs = Date.now();
  const ours = mk('O6', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours.child_posts = [mk('N5', '395809907', '这个怎么快速刷钻石啊？', Math.floor((nowMs - 30 * 60000) / 1000))];
  upsertDelta(db, 'P11', [{ id: 'N5', authorId: '395809907', createdAt: nowMs - 30 * 60000 }]);

  // ① 通知收到过 → 判定「处理卡住」，不算漏报
  const r1 = inspectPost({
    db, postId: 'P11', comments: [ours], state: {}, config, teamIds, hasDoneEvent: () => false, nowMs,
    notifiedCommentIds: ['N5'],
  });
  const m1 = r1.missed[0];
  // ★ 2026-11-30 语义修正（准绳 §四 原文）：
  //   「收到过 → 不是漏接，是**处理卡住** → **重新入队**+告警」
  //   「没收到 → 通知漏报 → 按类型决定补不补」
  //   两者处置不同 → stuck **不由巡检补发**（正常通道同一轮会处理它，
  //   巡检抢答会用答疑文案抢掉一条本该接话的评论）。
  t('通知收到过 → verdict=stuck（交回正常通道，不抢答）', m1?.verdict === 'stuck', JSON.stringify(m1?.verdict));
  t('通知收到过 → source=stuck（不是漏报）', m1?.source === 'stuck', m1?.source);
  t('通知收到过 → note 提到「处理卡住」', /处理卡住/.test(m1?.note || ''), m1?.note);
  t('通知收到过 → 漏报数=0', r1.notifyHealth?.missed === 0, JSON.stringify(r1.notifyHealth));
  t('★ 通知收到过 → 不进 ready（巡检不补发它）', !r1.missed.some((x) => x.verdict === 'reply'), JSON.stringify(r1.missed.map((x) => x.verdict)));

  // ② 通知没收到 → 判定「通知漏报」
  const r2 = inspectPost({
    db, postId: 'P11', comments: [ours], state: {}, config, teamIds, hasDoneEvent: () => false, nowMs,
    notifiedCommentIds: [],
  });
  const m2 = r2.missed[0];
  t('通知没收到 → source=inspect（漏报兜底）', m2?.source === 'inspect', m2?.source);
  t('通知没收到 → verdict=reply（巡检补发）', m2?.verdict === 'reply', JSON.stringify(m2?.verdict));
  t('通知没收到 → note 提到「通知漏报」', /通知漏报/.test(m2?.note || ''), m2?.note);
  t('通知没收到 → 漏报数=1', r2.notifyHealth?.missed === 1, JSON.stringify(r2.notifyHealth));
}

console.log('\n=== ⑪ 补发开关 selfHealEnabled（D1/D2 观察期只发现不补）===');
{
  const nowMs = Date.now();
  const ours = mk('O7', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours.child_posts = [mk('N6', '395809907', '这个怎么快速刷钻石啊？', Math.floor((nowMs - 30 * 60000) / 1000))];
  upsertDelta(db, 'P12', [{ id: 'N6', authorId: '395809907', createdAt: nowMs - 30 * 60000 }]);
  const cfgOff = { ...config, watch: { ...config.watch, interact: { ...config.watch.interact, selfHealEnabled: false } } };
  const r = inspectPost({
    db, postId: 'P12', comments: [ours], state: {}, config: cfgOff, teamIds, hasDoneEvent: () => false, nowMs,
  });
  t('selfHealEnabled=false → verdict=observe_only（只记录不补）', r.missed[0]?.verdict === 'observe_only', r.missed[0]?.verdict);
}

console.log('\n=== ⑪b stuck 判定顺序（N10：不能被 kind/gate/observe_only 抢先）===');
{
  // 事故背景（2026-12-01）：`stuck` 分支持写完就**一次都没真执行过** ——
  //   它被判在 kind_skipped / gated / observe_only **之后**，而当前正好是 D2 档
  //   （selfHealEnabled=false）→ `!autoReplyOn` 先命中 → 一律 observe_only。
  //   准绳 §四「收到过 → 处理卡住 → 重新入队+告警」于是形同不存在。
  //   stuck 的处置是「交回正常通道」，与补发白名单、自愈总闸**都无关** → 必须前置。
  const nowMs = Date.now();
  const ours = mk('O7b', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours.child_posts = [mk('N6b', '395809907', '这个怎么快速刷钻石啊？', Math.floor((nowMs - 30 * 60000) / 1000))];
  upsertDelta(db, 'P12b', [{ id: 'N6b', authorId: '395809907', createdAt: nowMs - 30 * 60000 }]);

  const cfgOff = { ...config, watch: { ...config.watch, interact: { ...config.watch.interact, selfHealEnabled: false } } };
  const cfgOn = { ...config, watch: { ...config.watch, interact: { ...config.watch.interact, selfHealEnabled: true } } };

  // ① D2 档（自愈关）+ 通知到过 → 必须判 stuck，不能被 observe_only 抢先
  const r1 = inspectPost({
    db, postId: 'P12b', comments: [ours], state: {}, config: cfgOff, teamIds,
    hasDoneEvent: () => false, nowMs, notifiedCommentIds: ['N6b'],
  });
  t('D2 档 + 通知到过 → stuck（不是 observe_only）', r1.missed[0]?.verdict === 'stuck', r1.missed[0]?.verdict);
  t('stuck 的 note 写明「重新入队」', /重新入队/.test(String(r1.missed[0]?.note || '')), r1.missed[0]?.note);

  // ② D3 档（自愈开）+ 通知到过 → 仍判 stuck（巡检不抢答，交回正常通道）
  const r2 = inspectPost({
    db, postId: 'P12b', comments: [ours], state: {}, config: cfgOn, teamIds,
    hasDoneEvent: () => false, nowMs, notifiedCommentIds: ['N6b'],
  });
  t('D3 档 + 通知到过 → 仍判 stuck（不补发）', r2.missed[0]?.verdict === 'stuck', r2.missed[0]?.verdict);
  t('stuck 不计入「通知漏报」', r2.notifyHealth?.missed === 0, JSON.stringify(r2.notifyHealth));

  // ③ 对照：通知**没到过** → 才是漏报分支（observe_only / reply）
  const r3 = inspectPost({
    db, postId: 'P12b', comments: [ours], state: {}, config: cfgOff, teamIds,
    hasDoneEvent: () => false, nowMs, notifiedCommentIds: [],
  });
  t('通知没到过 → 不是 stuck', r3.missed[0]?.verdict !== 'stuck', r3.missed[0]?.verdict);
  t('通知没到过 + D2 → observe_only', r3.missed[0]?.verdict === 'observe_only', r3.missed[0]?.verdict);

  // ④ 凑热闹类（非疑问句）+ 通知到过 → 仍判 stuck（不被 kind_skipped 抢先）
  const ours2 = mk('O7c', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours2.child_posts = [mk('N6c', '395809907', '哈哈好的谢谢', Math.floor((nowMs - 30 * 60000) / 1000))];
  upsertDelta(db, 'P12c', [{ id: 'N6c', authorId: '395809907', createdAt: nowMs - 30 * 60000 }]);
  const r4 = inspectPost({
    db, postId: 'P12c', comments: [ours2], state: {}, config: cfgOff, teamIds,
    hasDoneEvent: () => false, nowMs, notifiedCommentIds: ['N6c'],
  });
  t('凑热闹类 + 通知到过 → 仍判 stuck（不被 kind_skipped 抢先）', r4.missed[0]?.verdict === 'stuck', r4.missed[0]?.verdict);
}

console.log('\n=== ⑪c 假阴候选（onSkip）：冲我们说话但被闸拦掉 → 必须留痕 ===');
{
  // 为什么：指标 8「漏接判定 ≥ 90%」是**召回**口径。
  //   只记「判出来的」只能算精确率 —— 判不出来的那些永远看不见，召回无从谈起。
  //   所以 findMissedReplies 加了 onSkip，把「冲我们来的、却被闸拦掉」的吐给巡检。
  const nowMs = Date.now();

  // ① 冲我们来的，但不在增量表 pending 里
  const ours = mk('O7d', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours.child_posts = [mk('N6d', '395809907', '不对，那个是错的', Math.floor((nowMs - 30 * 60000) / 1000))];
  const r = inspectPost({
    db, postId: 'P12d', comments: [ours], state: {}, config, teamIds,
    hasDoneEvent: () => false, nowMs, notifiedCommentIds: [],
  });
  const c = (r.candidates || []).find((x) => x.commentId === 'N6d');
  t('不在 pending 但冲我们来的 → 留痕 not_pending', Boolean(c) && c.why === 'not_pending', JSON.stringify(r.candidates));
  t('候选不影响漏回判定结果（missed 仍为空）', (r.missed || []).length === 0, String((r.missed || []).length));

  // ② 冲我们来的，但机器认为我们已回过
  const ours2 = mk('O7e', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  ours2.child_posts = [mk('N6e', '395809907', '谢谢，明白了', Math.floor((nowMs - 30 * 60000) / 1000))];
  upsertDelta(db, 'P12e', [{ id: 'N6e', authorId: '395809907', createdAt: nowMs - 30 * 60000 }]);
  const r2 = inspectPost({
    db, postId: 'P12e', comments: [ours2], state: {}, config, teamIds,
    hasDoneEvent: (_p, k, m) => k === 'interact_reply' && m?.value === 'N6e',
    nowMs, notifiedCommentIds: [],
  });
  const c2 = (r2.candidates || []).find((x) => x.commentId === 'N6e');
  t('已回过 → 留痕 already_replied', Boolean(c2) && c2.why === 'already_replied', JSON.stringify(r2.candidates));

  // ③ 对照：跟我们无关的普通楼中楼 → 不留痕（否则样本全是噪音）
  const ours3 = mk('O7f', config.myUserId, '答一句 「版主助手-小鲸鱼」', 1000);
  const other = mk('N6f', '111111', '哈哈哈', Math.floor((nowMs - 30 * 60000) / 1000));
  other.child_posts = [mk('N6g', '222222', '同乐同乐', Math.floor((nowMs - 30 * 60000) / 1000))];
  const r3 = inspectPost({
    db, postId: 'P12f', comments: [other], state: {}, config, teamIds,
    hasDoneEvent: () => false, nowMs, notifiedCommentIds: [],
  });
  t('与我们无关的楼中楼 → 不留痕（防噪音）', (r3.candidates || []).length === 0, JSON.stringify(r3.candidates));
}

console.log('\n=== ⑫ 档位不矛盾（准绳 §十三）===');
{
  const cfg = JSON.parse(await readFile(join(HERE, 'config.json'), 'utf8'));
  const bo = cfg.watch?.delta?.baselineOnly;
  const sh = cfg.watch?.interact?.selfHealEnabled;
  // D1: true/false · D2: false/false · D3: false/true
  const combo = `${bo}/${sh}`;
  t('档位是合法组合（D1/D2/D3 之一）', ['true/false', 'false/false', 'false/true'].includes(combo), combo);
  // ★ 2026-11-27：大哥指示「直接切 D2」→ 当前档位 = D2（false/false）
  //   D2 语义：只巡检不自愈 —— 漏回/说错都只记录，不补发、不改库。
  t('当前是 D2 只巡检不自愈（baselineOnly=false + selfHeal=false）', bo === false && sh === false, combo);
}


db.close();
await rm(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');
