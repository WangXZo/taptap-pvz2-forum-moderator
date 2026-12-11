// 补沉淀通道回归测试（2026-12-10）
//
// 覆盖的核心事实：
//   ① 「评论晚到」的帖能被重新捞出来（这正是原来漏掉的那一类）
//   ② 评论没增长 → 一次接口都不打、不写库
//   ③ 评论里没有可用答案 → 不写库，但要把评论数记下来（否则每天白打接口）
//   ④ dry-run 只预演：不写库、不改记录
//   ⑤ 幂等：已沉淀过的帖不再进候选
//   ⑥ 「我们发过言」的帖（replied）不走这条通道
//   ⑦ 🔴 静态锁：本模块**绝不发评论**（不导入任何 replier / 发送链路）
//
// 全程离线：db 用临时 SQLite 文件，detail / threadSource / append 全部注入。
//
// 跑法：node scripts/test-digest-catchup.mjs
import { openDb, closeDb, upsertPost, updatePost, logEvent, hasEvent } from './lib/db.mjs';
import { getCommentCount, setCommentCount } from './lib/post-records.mjs';
import {
  listCatchupCandidates,
  runDigestCatchup,
  shouldCatchup,
  extractCommentCount,
  isPermanentError,
  PERMANENT_THRESHOLD,
  DIGEST_EVENT,
} from './lib/digest-catchup.mjs';
import { mkdtempSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
const t = (name, ok, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}${detail ? ' → ' + detail : ''}`);
  }
};

const tmp = mkdtempSync(join(tmpdir(), 'digest-catchup-'));
const dbFile = join(tmp, 't.sqlite');
const db = openDb(dbFile);

/** 造一条「够长、像答案」的评论（buildQaEntry 的闸要求 ≥12 字、无垃圾词） */
const goodComment = (text = '上下路各放一个地锯草，带减休息CD的挂件，休息时给豆继续破韧，结尾喷毒雾就用三叶草吹走') => ({
  id_str: 'c1',
  contents: { json: [{ children: [{ text }] }] },
  author: { name: '玩家甲', id: '999' },
  created_time: 1765000000,
  ups: 3,
  child_posts: [],
});

const mkPost = (id, { qaStatus = 'no_need', publishTime = 0, title = '测试帖' } = {}) => {
  upsertPost(db, { id, title, url: `https://www.taptap.cn/moment/${id}`, publishTime });
  updatePost(db, id, { qa_status: qaStatus });
};

const cfg = (over = {}) => ({
  myUserId: '1',
  reply: { signature: '「版主助手-小鲸鱼」' },
  paths: { qaFile: join(tmp, 'qa', '答疑库.md'), usageFile: join(tmp, 'usage.json') },
  catchup: { enabled: true, everyMinutes: 60, maxPerRun: 10, maxAgeDays: 7 },
  ...over,
});

/** 一次完整跑的脚手架：记录调用次数，避免任何真实网络 */
const runOnce = async (o = {}) => {
  const calls = { detail: 0, load: 0, append: 0 };
  const res = await runDigestCatchup({
    config: cfg(o.config),
    db: o.db || db,
    state: null,
    qa: [],
    usage: { items: {} },
    log: () => {},
    dryRun: Boolean(o.dryRun),
    limit: o.limit ?? 10,
    onlyPost: o.onlyPost || null,
    detailFn: async () => {
      calls.detail++;
      return { moment: { stat: { comments: o.curComments ?? 3 } } };
    },
    threadSourceFactory: () => ({
      load: async () => {
        calls.load++;
        return { ok: true, comments: o.comments ?? [goodComment()], complete: true };
      },
    }),
    appendFn: async () => {
      calls.append++;
      return { added: o.appendAdded !== false };
    },
  });
  return { res, calls };
};

// ── ① 评论晚到 → 能补沉淀 ─────────────────────────────────
console.log('\n== ① 评论晚到（0 → 3）→ 补沉淀 ==');
{
  mkPost('P1');
  setCommentCount(db, 'P1', 0);
  const { res, calls } = await runOnce({ onlyPost: 'P1' });
  t('候选 1 条', res.candidates === 1, String(res.candidates));
  t('判为「评论有增长」', res.grew === 1, String(res.grew));
  t('沉淀 1 条', res.added === 1, String(res.added));
  t('真的调了写入', calls.append === 1, String(calls.append));
  t('评论数回写为 3', getCommentCount(db, 'P1') === 3, String(getCommentCount(db, 'P1')));
  t('拉了评论', calls.load === 1, String(calls.load));
}

// ── ② 评论没增长 → 一次都不打 ─────────────────────────────
console.log('\n== ② 评论没增长 → 不打接口、不写库 ==');
{
  mkPost('P2');
  setCommentCount(db, 'P2', 5);
  const { res, calls } = await runOnce({ onlyPost: 'P2', curComments: 5 });
  t('没判成有增长', res.grew === 0, String(res.grew));
  t('没拉评论', calls.load === 0, String(calls.load));
  t('没写入', calls.append === 0, String(calls.append));
}

// ── ③ 评论有增长但没有可用答案 ────────────────────────────
console.log('\n== ③ 有增长但没有可用答案 → 不写库，但要记评论数 ==');
{
  mkPost('P3');
  setCommentCount(db, 'P3', 0);
  const { res, calls } = await runOnce({ onlyPost: 'P3', comments: [{ id_str: 'x', contents: { json: [{ children: [{ text: '哈哈' }] }] }, author: { name: 'a' }, child_posts: [] }] });
  t('没沉淀', res.added === 0, String(res.added));
  t('没写库', calls.append === 0, String(calls.append));
  t('评论数仍回写（避免反复打接口）', getCommentCount(db, 'P3') === 3, String(getCommentCount(db, 'P3')));
}

// ── ④ dry-run ─────────────────────────────────────────────
console.log('\n== ④ dry-run：只预演 ==');
{
  mkPost('P4');
  setCommentCount(db, 'P4', 0);
  const { res, calls } = await runOnce({ onlyPost: 'P4', dryRun: true });
  t('给出可沉淀项', res.items.length === 1 && res.items[0].dry === true, JSON.stringify(res.items));
  t('没写库', calls.append === 0, String(calls.append));
  t('没改评论数记录', getCommentCount(db, 'P4') === 0, String(getCommentCount(db, 'P4')));
}

// ── ⑤ 幂等：已经沉淀过的不再进候选 ────────────────────────
console.log('\n== ⑤ 幂等：已沉淀 → 不再进候选 ==');
{
  mkPost('P5');
  setCommentCount(db, 'P5', 0);
  logEvent(db, 'P5', DIGEST_EVENT, { question: 'x' });
  const cands = listCatchupCandidates({ db, onlyPost: 'P5' });
  t('候选里没有它', cands.length === 0, JSON.stringify(cands.map((c) => c.id)));
}

// ── ⑤b 永久不可访问 → 记 2 次才收敛 ────────────────────────
console.log('\n== ⑤b 永久错误：记 2 次就收敛 ==');
{
  t('认「你无权执行此操作」是永久错误', isPermanentError('API /moment/v3/detail 失败: 你无权执行此操作') === true);
  t('认 404 是永久错误', isPermanentError('HTTP 404 not found') === true);
  t('网络超时不算永久（要重试）', isPermanentError('timeout / ECONNRESET') === false);
  t('阈值是 2（大哥口径）', PERMANENT_THRESHOLD === 2);

  mkPost('P5b');
  setCommentCount(db, 'P5b', 0);
  const calls = { n: 0 };
  const boom = async () => {
    calls.n++;
    throw new Error('API /moment/v3/detail 失败: 你无权执行此操作');
  };
  const mk = (detailFn) =>
    runDigestCatchup({
      config: cfg({}),
      db,
      state: null,
      qa: [],
      usage: { items: {} },
      log: () => {},
      dryRun: false,
      onlyPost: 'P5b',
      detailFn,
      threadSourceFactory: () => ({ load: async () => ({ ok: true, comments: [] }) }),
      appendFn: async () => ({ added: false }),
    });

  // 第 1 次：给一次机会（不收敛）
  const r1 = await mk(boom);
  t('第 1 次：跳过', r1.skipped === 1, JSON.stringify(r1));
  t('第 1 次：不计 permanent', r1.permanent === 0, JSON.stringify(r1));
  t('第 1 次：不落 digest 事件', hasEvent(db, 'P5b', DIGEST_EVENT) === false);
  t('第 1 次后仍在候选（下轮再试）', listCatchupCandidates({ db, onlyPost: 'P5b' }).length === 1);

  // 第 2 次：认定永久 → 收敛
  const r2 = await mk(boom);
  t('第 2 次：计入 permanent', r2.permanent === 1, JSON.stringify(r2));
  t('第 2 次：落 digest 事件', hasEvent(db, 'P5b', DIGEST_EVENT) === true);
  t('🔴 记满 2 次后不再进候选', listCatchupCandidates({ db, onlyPost: 'P5b' }).length === 0);

  // 第 3 次：根本不会再被调用
  const before = calls.n;
  await mk(boom);
  t('后续不再调用 detailFn', calls.n === before, before + ' -> ' + calls.n);
}

// ── ⑥ replied 的帖不走这条通道 ────────────────────────────
console.log('\n== ⑥ 我们发过言的帖（replied）不进候选 ==');
{
  mkPost('P6', { qaStatus: 'replied' });
  const cands = listCatchupCandidates({ db, maxAgeDays: 0, limit: 50 });
  t('replied 不在候选里', !cands.some((c) => c.id === 'P6'), JSON.stringify(cands.map((c) => c.id)));
  mkPost('P7', { qaStatus: 'manual' });
  const cands2 = listCatchupCandidates({ db, maxAgeDays: 0, limit: 50 });
  t('manual 在候选里', cands2.some((c) => c.id === 'P7'), JSON.stringify(cands2.map((c) => c.id)));
}

// ── ⑦ 静态锁：绝不发评论 ──────────────────────────────────
console.log('\n== ⑦ 🔴 静态锁：本模块不碰任何发送链路 ==');
{
  const src = readFileSync(new URL('./lib/digest-catchup.mjs', import.meta.url), 'utf8');
  const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const bad of ['replier', 'praise', 'send-layer', 'reply-send', 'create-comment', 'moment-comment/v1/create']) {
    t(`不导入/不调用 ${bad}`, !code.includes(bad), bad);
  }
  t('没有 fetch/POST 发送', !/method:\s*['"]POST['"]/.test(code));
}

// ── ⑧ shouldCatchup 节流 ──────────────────────────────────
console.log('\n== ⑧ shouldCatchup 节流 ==');
{
  t('从没跑过 → 该跑', shouldCatchup({}, { everyMinutes: 60 }) === true);
  const now = new Date('2026-12-10T12:00:00Z');
  t('刚跑过 → 不跑', shouldCatchup({ lastCatchupAt: '2026-12-10T11:30:00Z' }, { everyMinutes: 60, now }) === false);
  t('超过间隔 → 该跑', shouldCatchup({ lastCatchupAt: '2026-12-10T10:00:00Z' }, { everyMinutes: 60, now }) === true);
}

// ── ⑨ extractCommentCount 兼容各种字段名 ──────────────────
console.log('\n== ⑨ 评论数字段兼容 ==');
{
  t('moment.stat.comments', extractCommentCount({ moment: { stat: { comments: 8 } } }) === 8);
  t('comment_count', extractCommentCount({ moment: { comment_count: 5 } }) === 5);
  t('缺失 → NaN（不猜 0）', Number.isNaN(extractCommentCount({ moment: {} })));
}

// ── ⑩ 真实 appendQaEntry 只写文件（不联网：entry 已成型）──
console.log('\n== ⑩ 真实写入落到 qa/entries（用 splitClaims 关闭的路径）==');
{
  mkPost('P10');
  setCommentCount(db, 'P10', 0);
  const qaDir = join(tmp, 'qa2');
  const res = await runDigestCatchup({
    config: cfg({ paths: { qaFile: join(qaDir, '答疑库.md'), usageFile: join(tmp, 'usage2.json') } }),
    db,
    state: null,
    qa: [],
    usage: { items: {} },
    log: () => {},
    dryRun: false,
    onlyPost: 'P10',
    detailFn: async () => ({ moment: { stat: { comments: 2 } } }),
    threadSourceFactory: () => ({ load: async () => ({ ok: true, comments: [goodComment()] }) }),
  });
  t('沉淀成功', res.added === 1, JSON.stringify(res.items));
  const entriesDir = join(qaDir, 'entries');
  const files = existsSync(entriesDir) ? readdirSync(entriesDir) : [];
  t('写出条目文件', files.length >= 1, JSON.stringify(files));
  if (files.length) {
    const body = readFileSync(join(entriesDir, files[0]), 'utf8');
    t('条目里有要点', body.includes('## 要点'), body.slice(0, 80));
  }
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
// ⚠️ 收尾顺序有讲究：**先关 SQLite 句柄**，再设退出码。
//   Windows 上 node:sqlite 的 DatabaseSync 没关就调 process.exit → 命中 libuv 断言
//   （UV_HANDLE_CLOSING）→ 退出码非 0 → 全量测试把它判成失败。
//   改用 process.exitCode，让事件循环自然收尾。
try {
  closeDb(db);
} catch {
  /* 已关闭或不支持 */
}
process.exitCode = fail === 0 ? 0 : 1;