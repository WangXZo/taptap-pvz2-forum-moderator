// 回归：通知通道健康度（2026-12-04）
//
// ★ 这套测试守的是一个**曾经恒为 100%** 的指标：
//   live 实测 `reports/巡检-通知健康-2026-12.md` 五次记录全是 missed/checked = 100%。
//   但通知接口每轮都正常返回 8 条（live logs/watch.log 实证）——
//   真根因是「通知到过的评论 id」从没被**持久**记下来，巡检永远拿到空集合。
//
// 守三件事：
//   ① 落库机制本身（写进去、查得到、能裁剪）
//   ② **行为级**：落库后，巡检对同一批候选的判定从 notify_missed 变成 stuck
//   ③ **反向护栏**：没落库的候选仍然必须判 notify_missed
//      （防止「为了让指标好看，把所有候选都当成通知到过」）

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.mjs';
import {
  ensureNotifyTable,
  recordNotifySeen,
  notifiedCommentIdsOf,
  pruneNotifySeen,
  notifyStats,
} from './lib/notify-store.mjs';
import { mergeNotifiedCommentIds } from './collect.mjs';
import { verifyByNotify } from './lib/self-heal.mjs';
import { upsertDelta } from './lib/post-delta.mjs';

let pass = 0;
const fails = [];
const HERE = dirname(fileURLToPath(import.meta.url));
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const dir = await mkdtemp(join(tmpdir(), 'notify-health-'));
const db = openDb(join(dir, 'test.sqlite'));

try {
  // ---------- ① 落库机制 ----------
  console.log('\n=== ① 落库机制 ===');
  t('建表成功', ensureNotifyTable(db) === true);
  t('建表幂等（第二次也成功）', ensureNotifyTable(db) === true);

  const n1 = recordNotifySeen(db, [
    { commentId: 'C1', postId: 'P1' },
    { commentId: 'C2', postId: 'P1' },
    { commentId: 'C3', postId: 'P2' },
  ]);
  t('一次写 3 条', n1 === 3, `实际 ${n1}`);

  const n2 = recordNotifySeen(db, [{ commentId: 'C1', postId: 'P1' }]);
  t('重复写同一 id 不算新增条数（幂等）', n2 === 0, `实际 ${n2}`);

  const s1 = notifiedCommentIdsOf(db, 'P1');
  t('P1 查到 2 个 id', s1.size === 2, `实际 ${s1.size}`);
  t('P1 的 id 正确', s1.has('C1') && s1.has('C2'), [...s1].join(','));
  t('P2 的 id 不串到 P1', !s1.has('C3'));

  t('空 id 不入库', recordNotifySeen(db, [{ commentId: '', postId: 'P9' }]) === 0);
  t('查不存在的帖 → 空集合', notifiedCommentIdsOf(db, 'P_NOT_EXIST').size === 0);

  const st = notifyStats(db);
  t('统计：3 个 id / 2 个帖', st.comments === 3 && st.posts === 2, JSON.stringify(st));

  // 裁剪
  recordNotifySeen(db, [{ commentId: 'OLD', postId: 'P3' }], Date.now() - 30 * 24 * 3600 * 1000);
  const pruned = pruneNotifySeen(db, 7 * 24 * 3600 * 1000);
  t('裁掉 30 天前的记录', pruned === 1, `实际 ${pruned}`);
  t('裁剪后查不到旧 id', notifiedCommentIdsOf(db, 'P3').size === 0);
  t('裁剪不动窗口内的', notifiedCommentIdsOf(db, 'P1').size === 2);

  // ---------- ② 并集：队列项 ∪ 库里 ----------
  console.log('\n=== ② mergeNotifiedCommentIds（队列项 ∪ 库里）===');
  const merged = mergeNotifiedCommentIds(db, 'P1', ['C2', 'FROM_QUEUE']);
  t('库里 2 个 + 队列项 1 个新的 = 3', merged.length === 3, JSON.stringify(merged));
  t('含队列项独有的', merged.includes('FROM_QUEUE'));
  t('含库里的 C1', merged.includes('C1'));

  const mergedEmpty = mergeNotifiedCommentIds(db, 'P_NOT_EXIST', []);
  t('库里没记录 + 队列项空 → 空数组', mergedEmpty.length === 0);

  // ---------- ③ 行为级：判定从 notify_missed 变 stuck ----------
  console.log('\n=== ③ 行为级：verifyByNotify ===');
  // 巡检的漏回候选 id 与通知落库的 id 同属一套 id 空间（实测：都在 post_delta.comment_id）
  upsertDelta(db, 'P1', [{ id: 'C1' }, { id: 'C2' }], { handled: false });

  const before = verifyByNotify('C1', []);
  t('没落库 → notify_missed（漏报）', before.notified === false && before.verdict === 'notify_missed', JSON.stringify(before));

  const after = verifyByNotify('C1', mergeNotifiedCommentIds(db, 'P1', []));
  t('★ 落库后 → notified=true / stuck（通知到了，只是没处理完）',
    after.notified === true && after.verdict === 'stuck', JSON.stringify(after));

  const notInTable = verifyByNotify('C_NOT_SEEN', mergeNotifiedCommentIds(db, 'P1', []));
  t('★ 反向护栏：库/队列都没有的 id 仍判 notify_missed',
    notInTable.notified === false && notInTable.verdict === 'notify_missed', JSON.stringify(notInTable));

  // 队列项那份单独也能用（老路径不回归）
  const fromQueueOnly = verifyByNotify('C1', ['C1']);
  t('队列项那份仍有效（老路径不回归）',
    fromQueueOnly.notified === true && fromQueueOnly.verdict === 'stuck', JSON.stringify(fromQueueOnly));

  // ---------- ④ 生产接线 ----------
  console.log('\n=== ④ 生产接线（源码断言，防再被摘掉）===');
  const readFile = await import('node:fs/promises');
  const watchSrc = await readFile.readFile(join(HERE, 'watch.mjs'), 'utf8');
  const collectSrc = await readFile.readFile(join(HERE, 'collect.mjs'), 'utf8');

  t('watch.mjs 真的调用了 recordNotifySeen', /recordNotifySeen\(/.test(watchSrc));
  t('watch.mjs 记录前先过 isAboutMe（不能把点赞也记进去）',
    /aboutUs\s*=\s*notes\.filter\(\s*\(n\)\s*=>\s*isAboutMe\(/.test(watchSrc) ||
    /freshAboutUsPostIds\(notes/.test(watchSrc));
  t('watch.mjs 有裁剪调用', /pruneNotifySeen\(/.test(watchSrc));
  t('collect.mjs 真的调用了 mergeNotifiedCommentIds', /mergeNotifiedCommentIds\(/.test(collectSrc));
  t('collect.mjs 巡检处并上了库里那份',
    /notifiedCommentIds:\s*mergeNotifiedCommentIds\(postDb/.test(collectSrc));

  // ---------- ⑤ 通知 20s：真的被读到且真的生效 ----------
  console.log('\n=== ⑤ 通知 20s（准绳阶段3）===');
  {
    const cfg = JSON.parse(await readFile.readFile(join(HERE, '..', 'scripts', 'config.json'), 'utf8'));
    t('config 里 notifyEverySeconds = 20', cfg?.watch?.sources?.notifyEverySeconds === 20,
      String(cfg?.watch?.sources?.notifyEverySeconds));
    t('★ watch.mjs 真的读了 notifyEverySeconds',
      /notifyEverySeconds/.test(watchSrc), '通知间隔配置没有任何代码引用 = 改了也不生效');
    t('★ 通知间隔换算成毫秒（* 1000）',
      /notifyEverySeconds[^)]*\)\s*\*\s*1000/.test(watchSrc) || /Number\(src\.notifyEverySeconds \?\? 120\) \* 1000/.test(watchSrc));
    t('通知源是独立节流的（shouldPullSource）',
      /shouldPullSource\(\{[\s\S]{0,200}?lastAt:\s*LAST_PULL\.notify/.test(watchSrc));
    // 独立节流本身的行为（纯函数，已在 test-watch-queue 覆盖，这里再钉一次连接关系）
    const { shouldPullSource } = await import('./lib/watch-queue.mjs');
    const now = Date.now();
    t('20s 内不再拉（独立节流生效）', shouldPullSource({ lastAt: now - 5_000, everyMs: 20_000, nowMs: now }) === false);
    t('超过 20s 才拉', shouldPullSource({ lastAt: now - 25_000, everyMs: 20_000, nowMs: now }) === true);
  }

  // ---------- ⑥ 「新鲜的关于我们通知」判据（主通道对已回过的帖不失明）----------
  console.log('\n=== ⑥ freshAboutUsPostIds（修 interactPending 生产零写入）===');
  {
    const { freshAboutUsPostIds } = await import('./lib/watch-queue.mjs');
    const nowMs = Date.now();
    const H = 3600 * 1000;
    const notes = [
      { momentId: 'P_NEW', commentId: 'C1', time: Math.floor((nowMs - 10 * 60 * 1000) / 1000) },
      { momentId: 'P_OLD', commentId: 'C2', time: Math.floor((nowMs - 5 * 24 * H) / 1000) },
      { momentId: 'P_NOTIME', commentId: 'C3', time: 0 },
    ];
    const aboutUs = (n) => n.momentId !== 'P_LIKE';
    const s = freshAboutUsPostIds(notes, { isAboutMe: aboutUs, sinceMs: nowMs - 2 * H });
    t('新鲜的关于我们通知 → 收进来了', s.has('P_NEW'), [...s].join(','));
    t('★ 窗口外的旧通知 → 不收（否则升级后一次性回一堆）', !s.has('P_OLD'));
    t('★ 时间缺失的 → 不收（保守：宁可漏不爆发）', !s.has('P_NOTIME'));

    // 不是「关于我们」的（点赞等）→ 不收
    const s2 = freshAboutUsPostIds(
      [{ momentId: 'P_LIKE', commentId: 'C4', time: Math.floor((nowMs - 60 * 1000) / 1000) }],
      { isAboutMe: aboutUs, sinceMs: nowMs - 2 * H }
    );
    t('不是「关于我们回复的」→ 不收', s2.size === 0, [...s2].join(','));

    // 生产接线
    t('★ watch.mjs 真的用了 freshAboutUsPostIds', /freshAboutUsPostIds\(/.test(watchSrc));
    t('★ shouldSkipNotify 里对「新鲜的」放行', /freshAboutUs\.has\(String\(id\)\)\)\s*return false/.test(watchSrc));
  }
} finally {
  try { db.close(); } catch {}
  await rm(dir, { recursive: true, force: true });
}

console.log(`\n=== 汇总：${pass} 通过 / ${fails.length} 失败 ===`);
if (fails.length) {
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
