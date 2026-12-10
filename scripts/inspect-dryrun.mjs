#!/usr/bin/env node
// 巡检判定 · **本地干跑采样**（2026-12-09 大哥要求）
//
// ## 为什么需要
//
// D2 指标要样本，但「等实机跑」太慢（一轮 2 分钟、样本攒几天）。
// 大哥要求：**直接翻历史帖子，本地执行验证一下（不实际发送），生成 CSV 让他判定。**
//
// ## 安全边界（重要）
//
//   · **不发送任何东西** —— 只调 `inspectPost`（它本身只判定，发送是另一条链路）
//   · **不碰 live 库** —— 把 live 的 `post-records.sqlite` **复制到 work/ 下**用副本跑
//   · **不写 live reports** —— 输出到 `--out` 指定位置
//   ⇒ 跑完对 live 零影响。
//
// ## 用法
//
//   node scripts/inspect-dryrun.mjs                       # 默认最近 12 个帖
//   node scripts/inspect-dryrun.mjs --posts 30            # 翻 30 帖
//   node scripts/inspect-dryrun.mjs --out xxx.csv         # 指定输出
//   node scripts/inspect-dryrun.mjs --db <live库路径>      # 指定源库（会复制成副本）
//
// 输出：`<out>.csv` + `<out>.jsonl`（原始样本，可喂 inspect-accuracy）

import { copyFileSync, existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig, SKILL_ROOT } from './lib/paths.mjs';
import { createTapCli } from './lib/taptap-cli.mjs';
import { adaptCliReply } from './lib/thread-source.mjs';
import { buildThreadTree } from './lib/thread-context.mjs';
import { inspectPost } from './lib/self-heal.mjs';
import { commentText, teamUserIdsOf, isOurComment, isSummonText } from './lib/signature.mjs';
import { detectCallOut } from './lib/complaint.mjs';
import { recordInspectSamples } from './lib/inspect-samples.mjs';
import { makeLibLookup } from './lib/lib-lookup.mjs';

function arg(name, dflt = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : dflt;
}

const N_POSTS = Number(arg('--posts', 12));
// ★ 2026-12-09：支持**指定帖 id**（逗号分隔）——
//   用来「拿已知有样本的帖重跑」，验证修复前后判定变化（比等实机快）。
const POST_IDS = String(arg('--post-ids', ''))
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);
const OUT = resolve(arg('--out', join(SKILL_ROOT, '..', '..', '..', 'work', 'dryrun-samples.csv')));
// ⚠️ 不写死本机路径（发布检查禁止）：
//   默认用 **本 skill 自己的 data 目录**；镜像里没库时用 `--db` 指到 live。
const LIVE_DB = resolve(arg('--db', join(SKILL_ROOT, 'data', 'post-records.sqlite')));
const WORK_DB = OUT.replace(/\.csv$/i, '') + '.sqlite';

const config = await loadConfig();
const appId = String(config.appId);
const teamIds = teamUserIdsOf(config);
const dry = config.watch?.delta?.baselineOnly !== undefined ? { ...config } : config;
// 干跑强制：只判定不执行（即便配置里 D3 也当 D2 处理）
dry.watch = { ...(dry.watch || {}), interact: { ...(dry.watch?.interact || {}), selfHealEnabled: false } };

const log = (m) => console.log(m);
const cli = createTapCli({
  binary: config?.taptapCli?.binary || 'taptap-cli',
  root: SKILL_ROOT,
  developerId: Number(config?.taptapCli?.developerId ?? 1),
  timeoutMs: 90000,
  log: () => {},
});

// ── ① 准备隔离的库副本（绝不碰 live）─────────────────────
if (!existsSync(LIVE_DB)) {
  console.error(`源库不存在：${LIVE_DB}\n用 --db 指定，或先跑一次实机让库生成。`);
  process.exit(2);
}
mkdirSync(dirname(WORK_DB), { recursive: true });
copyFileSync(LIVE_DB, WORK_DB);
log(`[干跑] 库副本：${WORK_DB}`);
const db = new DatabaseSync(WORK_DB, { readOnly: true });

// 答疑库条目（供「说错」四分支的库内核实；拿不到就空跑，不影响漏回判定）
let qaEntries = [];
try {
  const { loadQaLibrary } = await import('./lib/qa.mjs');
  const qaFile = config.paths?.qaFile || join(SKILL_ROOT, 'qa', '答疑库.md');
  qaEntries = (await loadQaLibrary(qaFile)) || [];
  log(`[干跑] 答疑库 ${qaEntries.length} 条`);
} catch (e) {
  log(`[干跑] 答疑库加载失败（${e?.message || e}）→ 库内核实按「无数据」处理`);
}

// ── ② 选帖：**优先翻我们参与过的帖**（那里才有「玩家回我们 / 喊我们」的样本）──
//   只翻最新帖没用：新帖里没人跟我们说话 → 全是「跟我们无关」→ 一条判定都不会产生。
log(`[干跑] 取候选帖（目标 ${N_POSTS} 个）…`);
const fromDb = [];
try {
  for (const r of db
    .prepare(
      `SELECT post_id, COUNT(*) c, MAX(ts) last FROM post_event
        WHERE kind IN ('interact_reply','replied','praise_reply','summon_reply','missed_reply','reply')
        GROUP BY post_id ORDER BY last DESC LIMIT ?`
    )
    .all(Math.max(N_POSTS, 20))) {
    fromDb.push(String(r.post_id));
  }
} catch (e) {
  log(`[干跑] 从库取帖失败（${e?.message || e}）→ 只用最新帖`);
}

const posts = [];
const seenPid = new Set();
if (POST_IDS.length) {
  for (const id of POST_IDS) {
    if (seenPid.has(id)) continue;
    seenPid.add(id);
    posts.push({ id, from: 'explicit' });
  }
  log(`[干跑] 使用指定的 ${posts.length} 个帖`);
} else {
  for (const pid of fromDb.slice(0, N_POSTS)) {
    if (!pid || seenPid.has(pid)) continue;
    seenPid.add(pid);
    posts.push({ id: pid, from: 'db' });
  }
}
// 不够就补最新帖（**只在没指定 --post-ids 时补**）
if (!POST_IDS.length && posts.length < N_POSTS) {
  const lf = cli.listMoments({ appId, pageSize: 30 });
  for (const x of (lf?.result ?? lf)?.list || []) {
    const id = String(x.moment_id || '');
    if (!id || seenPid.has(id)) continue;
    if (Number((x.stat || {}).comments || 0) <= 0) continue;
    seenPid.add(id);
    posts.push({ id, from: 'feed' });
    if (posts.length >= N_POSTS) break;
  }
}
log(`[干跑] 候选帖 ${posts.length} 个（库里我们参与过的 ${posts.filter((p) => p.from === 'db').length} 个 + 最新补 ${posts.filter((p) => p.from === 'feed').length} 个）`);

// ── ③ 逐帖跑巡检（干跑）──────────────────────────────────
const samples = [];
let done = 0;
for (const p of posts) {
  done++;
  const tag = `[${done}/${posts.length}] ${p.id}`;
  try {
    // 详情（标题 + 全文，走 CLI→页面→匿名）
    let title = '';
    let postText = '';
    try {
      const { getMomentDetail } = await import('./lib/http.mjs');
      const det = await getMomentDetail(p.id, { config });
      if (det?.ok) {
        title = String(det?.moment?.topic?.title || det?.moment?.title || '');
        postText = String(det?.moment?.topic?.summary || det?.content || '');
      }
    } catch {
      /* 详情拿不到就空着，不影响判定 */
    }

    const th = await cli.listThread({ appId, momentId: p.id, pageSize: 50 });
    if (!th?.ok) {
      log(`  ${tag} 拉评论失败 → 跳过`);
      continue;
    }
    const comments = (th.replies || th.result?.replies || []).map((r) => {
      const one = adaptCliReply(r);
      // ⚠️ 两个字段可能给同一批（`child_posts` 是 `child_replies` 的别名，见 taptap-cli 的 2026-12-09 改动）
      //   → 必须按 comment_id 去重，否则同一个子回复会被算两遍（debug 里 `#407701106` 出现两次就是这个）。
      const rawKids = [...(r.child_posts || []), ...(r.child_replies || [])];
      const uniqKids = new Map();
      for (const k of rawKids) uniqKids.set(String(k?.comment_id || ''), k);
      one.child_posts = [...uniqKids.values()].map((k) => adaptCliReply(k));
      return one;
    });
    // __text（巡检靠它判）
    for (const c of comments) {
      c.__text = commentText(c);
      for (const k of c.child_posts || []) k.__text = commentText(k);
    }

    const DEBUG = process.argv.includes('--debug');

    const insp = inspectPost({
      db,
      postId: p.id,
      comments,
      state: { posts: {} },
      config: dry,
      teamIds,
      post: { title, text: postText },
      hasDoneEvent: () => false, // 干跑：不查 done 事件（否则历史「已回过」全被跳过）
      notifiedCommentIds: [],
      lookupLib: makeLibLookup(qaEntries, { facts: [] }),
    });

    if (DEBUG) {
      const flat = [];
      for (const c of comments) {
        flat.push({ c, parentId: null });
        for (const k of c.child_posts || []) flat.push({ c: k, parentId: String(c.id_str || '') });
      }
      const ours = flat.filter((x) => isOurComment(x.c, { config: dry, teamIds }));
      const sums = flat.filter((x) => isSummonText(x.c.__text || '', dry).summon);
      const calls = flat.filter((x) => detectCallOut(x.c.__text || '', dry).mode !== 'none');
      log(
        `    [debug] 评论 ${flat.length} 条（一级 ${comments.length}）· 认出我们 ${ours.length} · 喊我们 ${sums.length} · 投诉词 ${calls.length}` +
          ` · missed=${(insp.missed || []).length} candidates=${(insp.candidates || []).length}`
      );
      if (sums.length) log(`      喊我们: ${sums.slice(0, 3).map((x) => `「${String(x.c.__text).slice(0, 20)}」`).join(' ')}`);
      if (ours.length) log(`      我们: ${ours.slice(0, 3).map((x) => `#${x.c.id_str}`).join(' ')}`);
    }

    const s = recordInspectSamples({
      config: dry,
      post: { id: p.id, title, text: postText },
      insp,
    });
    if (s.count) {
      // recordInspectSamples 落的是 live reports 路径；这里改为内存收集
      log(`  ${tag} 判出 ${s.count} 条（${title.slice(0, 16)}）`);
    } else {
      log(`  ${tag} 无判定（${title.slice(0, 16)}）`);
    }
    // 直接自己收集（不依赖落盘文件）
    const ts = new Date().toISOString();
    for (const m of insp.missed || []) samples.push({ ts, kind: 'missed', ...row(postOf(p, title, postText), m.commentId, m.author, m.text, m.verdict, m.note, m) });
    for (const w of insp.wrong || []) samples.push({ ts, kind: 'wrong', ...row(postOf(p, title, postText), w.commentId, w.author, w.claim || w.text, w.branch, w.why, w) });
    for (const w of insp.wrongIgnored || []) samples.push({ ts, kind: 'wrong_ignored', ...row(postOf(p, title, postText), w.commentId, '', w.claim || w.text, 'ignored', w.why, w) });
    for (const c of insp.candidates || []) samples.push({ ts, kind: 'missed_skipped', ...row(postOf(p, title, postText), c.commentId, '', c.text, 'skipped', c.why, c) });
  } catch (e) {
    log(`  ${tag} 异常：${e?.message || e}`);
  }
}

function postOf(p, title, text) {
  return { id: p.id, title, text };
}
function row(post, commentId, author, text, verdict, note, extra = {}) {
  return {
    postId: String(post.id),
    title: String(post.title || ''),
    postText: String(post.text || ''),
    commentId: String(commentId || ''),
    author: String(author || ''),
    text: String(text || ''),
    verdict: String(verdict || ''),
    note: String(note || ''),
    parentId: extra?.parentId || null,
    parentText: String(extra?.parentText || ''),
    parentAuthor: String(extra?.parentAuthor || ''),
    parentIsOurs: Boolean(extra?.parentIsOurs),
    ourText: String(extra?.ourText || ''),
    humanLabel: '',
    review: '',
  };
}
db.close();

// ── ④ 写 jsonl + csv ──────────────────────────────────────
const jsonl = OUT.replace(/\.csv$/i, '') + '.jsonl';
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(jsonl, samples.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');

const ASK = {
  missed: '这条该不该回？（填 该回 / 不该回）',
  missed_skipped: '这条该不该回？（填 该回 / 不该回）',
  wrong: '这条是不是在纠正我们？（填 是纠正 / 不是纠正）',
  wrong_ignored: '这条是不是在纠正我们？（填 是纠正 / 不是纠正）',
};
function q(s) {
  // ★ CSV 字段里的**换行必须压成空格** —— 否则一行被拆成多行（实测：活动帖正文含换行
  //   → 生成一堆 `[undefined]` 的碎行，整个表不可读）。
  return `"${String(s ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/"/g, "'")}"`;
}
const head = ['#', 'kind', '你要回答', '帖标题', '帖正文', '帖链接', '玩家', '玩家说的话', '父评论', '机器判定', '机器依据', 'humanLabel', 'review'];
const lines = [head.join(',')];
samples.forEach((s, i) => {
  const parentCell = s.parentText ? `${s.parentIsOurs ? '[我们] ' : s.parentAuthor ? `[${s.parentAuthor}] ` : ''}${s.parentText}` : '';
  lines.push(
    [
      i + 1,
      s.kind,
      q(ASK[s.kind] || ''),
      q(s.title || '(无标题)'),
      q(s.postText),
      q(`https://www.taptap.cn/moment/${s.postId}`),
      s.author || '',
      q(s.text),
      q(parentCell),
      q(s.verdict),
      q(s.note),
      '',
      '',
    ].join(',')
  );
});
writeFileSync(OUT, '\uFEFF' + lines.join('\n'), 'utf8');

const byKind = {};
for (const s of samples) byKind[s.kind] = (byKind[s.kind] || 0) + 1;
console.log(`\n[干跑完成] 共 ${samples.length} 条`);
console.log('  分布:', JSON.stringify(byKind));
console.log(`  CSV : ${OUT}`);
console.log(`  JSONL: ${jsonl}`);
console.log(`  库副本（可删）: ${WORK_DB}`);
console.log('\n⚠️ 全程**没有发送任何内容**，live 库与 reports 均未改动。');