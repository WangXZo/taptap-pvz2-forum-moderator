#!/usr/bin/env node
// 答疑库 N 路合并（2026-11-25 多协作改造 P4.5）
//
// ## 合并哪几路
//
//   ① GitHub main         别人合过的
//   ② GitHub contrib/*    各人免 PR 直提的分支
//   ③ 本地运行副本        守护进程自动沉淀
//   ④ 本地真源            手上正在改的
//
// ## 写回哪些地方
//
//   config.collab.merge.writeBack：github-main / local-runtime / local-src
//
// ## 每日定时：窗口内随机时刻 + 幂等锁
//
//   config.collab.merge.window = {start:'02:00', end:'05:00'}（本地时间，每个提交者自定）
//   每天在窗口内随机定一个时刻执行；锁文件记录当日时刻与执行状态 → 一天只跑一次。
//   目的是**避开多人同时拉取/提交**（撞 API 限流、撞分支、撞同一文件）。
//
// ## 用法
//
//   node scripts/qa-merge.mjs --status          # 只看各路差异，不写
//   node scripts/qa-merge.mjs --dry-run         # 出合并计划（默认）
//   node scripts/qa-merge.mjs --apply           # 真合并并写回
//   node scripts/qa-merge.mjs --apply --now     # 忽略随机时刻，立即执行（手动补跑）
//   node scripts/qa-merge.mjs --schedule        # 调度模式：到点才跑（供 cron/计划任务调用）

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { loadConfig, expand } from './lib/paths.mjs';
import { readAllEntries, parseEntryFile, renderEntryFile, writeEntryFile } from './lib/qa-entry.mjs';
import { mergeMany } from './lib/qa-merge.mjs';
import { createRemotes } from './lib/qa-github.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (n, d = '') => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const config = await loadConfig();
const collab = config.collab || {};
const C = { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', d: '\x90m', b: '\x1b[1m', x: '\x1b[0m' };
const log = (m) => console.log(m);

// ── 路径 ──
const ENTRIES_DIR = expand(collab.entriesDir || '{{SKILL}}/qa/entries');
const QA_FILE = config.paths.qaFile;
const LOCK_FILE = expand(collab.merge?.lockFile || '{{SKILL}}/data/merge-lock.json');
const REMOTE = config.paths.remoteRepo; // 不存在也没关系
const SRC_ENTRIES = arg('src-dir') || ''; // 可选：本地真源条目目录

// ── 时间窗口与随机时刻 ──

/** 解析 'HH:MM' → 当天分钟数 */
function parseHm(s, fallback) {
  const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  return h * 60 + min;
}

/** 当天日期字符串（本地时区） */
function today(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 今天的随机时刻：窗口 [start,end] 内取一个（分钟粒度）
 * ⚠️ 同一天必须**稳定**（不能每次调用都重掷），所以由锁文件记住。
 */
function scheduledMinutes(dateStr, window, lock) {
  const start = parseHm(window?.start, 2 * 60);
  const end = parseHm(window?.end, 5 * 60);
  const span = Math.max(1, end - start);
  if (lock?.date === dateStr && Number.isFinite(lock?.scheduledMinute)) return lock.scheduledMinute;
  // 用日期做种子 → 同一天同机器算出同一个值（不依赖外部随机源，跨进程也一致）
  let h = 0;
  for (const ch of dateStr) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return start + (h % span);
}

async function readLock() {
  try {
    return JSON.parse(await readFile(LOCK_FILE, 'utf8'));
  } catch {
    return null;
  }
}
async function writeLock(lock) {
  await mkdir(dirname(LOCK_FILE), { recursive: true });
  await writeFile(LOCK_FILE, JSON.stringify(lock, null, 2), 'utf8');
}

// ── 各路来源 ──

async function loadLocalEntries(dir) {
  if (!dir) return [];
  try {
    return await readAllEntries(dir);
  } catch {
    return [];
  }
}

/** 读远端某分支的条目
 *
 * ★ 2026-12-01 修（统计口径）：原来三条失败路径**全部静默**
 *   —— `listEntries` 失败返空数组、`readEntry` 失败 continue、`parseEntryFile` 失败 catch 掉。
 *   于是「远端整个读不到」和「远端确实没有条目」在调用方**长得一模一样**：
 *   合并时全部本地条目都被算成「新增」（日志里出现过「新增 191」，而远端实际有 189 条）。
 *   这跟 N11（gh api 参数拼错 → 全 404）叠加，造成「跨设备协作看起来在跑、其实从没通过」。
 *   现在把列/读/解析三档计数带出去，让调用方能告警，不再混为一谈。
 *
 * @returns {{entries:Array, listed:number, readFailed:number, parseFailed:number}}
 */
async function loadRemoteEntries(remote, branch, prefix = 'qa/entries/') {
  const list = await remote.listEntries(branch, { prefix });
  const out = [];
  let readFailed = 0;
  let parseFailed = 0;
  for (const f of list) {
    const r = await remote.readEntry(f.path, branch);
    if (!r?.content) {
      readFailed++;
      continue;
    }
    try {
      const e = parseEntryFile(r.content);
      e.__path = f.path;
      e.__sha = r.sha;
      out.push(e);
    } catch {
      parseFailed++;
    }
  }
  return { entries: out, listed: list.length, readFailed, parseFailed };
}

// ── 主流程 ──

async function collectSources(remote) {
  const sources = [];
  // ① GitHub main
  if (remote?.available) {
    const mainRes = await loadRemoteEntries(remote, remote.defaultBranch);
    sources.push({ origin: `github:${remote.defaultBranch}`, entries: mainRes.entries, health: mainRes });
    // ② GitHub contrib/*
    const prefix = collab.merge?.contribPrefix || 'contrib/';
    const branches = await remote.listBranches(prefix);
    for (const b of branches) {
      const res = await loadRemoteEntries(remote, b);
      if (res.entries.length) sources.push({ origin: `github:${b}`, entries: res.entries, health: res });
    }
  }
  // ③ 本地运行副本
  const runtimeDir = arg('runtime-dir') || ENTRIES_DIR;
  sources.push({ origin: 'local-runtime', entries: await loadLocalEntries(runtimeDir) });
  // ④ 本地真源（可选）
  // ★ 2026-12-08（P1-11）：没配就**明说跳过**。原来这里是纯 `if`，
  //   配了 `writeBack: '...,local-src'` 但没给 `collab.localSrcDir` 时
  //   **既不加载也不打印一行** → 看日志的人以为「已经合并过了」。
  if (SRC_ENTRIES) {
    sources.push({ origin: 'local-src', entries: await loadLocalEntries(SRC_ENTRIES) });
  } else {
    log(`${C.y}跳过 local-src：没配 collab.localSrcDir（或 --src-dir）${C.x}`);
  }
  return sources;
}

/** 合并结果 → 按 id 分组，供写回 */
function groupById(entries) {
  const map = new Map();
  for (const e of entries) {
    const id = e.id || e.question;
    map.set(id, e);
  }
  return map;
}

/**
 * 本地写回（准绳 §十：**不覆盖本地**）
 *
 * ⚠️ 2026-11-27 改：原来对已存在的条目直接 `overwrite: true` ——
 *   等于「合并结果无条件覆盖本地正在编辑的内容」。
 *   风险：并行两条线都在写 `qa/entries/`（合并写回 vs 守护自动沉淀），
 *        谁后写谁赢 → 本地手改的条目可能被合并结果冲掉。
 *
 * 现在：**排他创建 + 只并来源**
 *   · 已存在 → 不再整份覆盖；只把「本地没有的来源」并进去（来源是可追溯证据，并进去不丢信息）
 *   · 要点内容不同 → 记进冲突报告，等人复核（不自动裁决）
 *   · 不存在 → 新建
 */
async function writeBackLocal(dir, entries) {
  await mkdir(dir, { recursive: true });
  const existing = new Set(await readdir(dir).catch(() => []));
  let wrote = 0;
  let merged = 0;
  let skipped = 0;
  const conflicts = [];

  for (const e of entries) {
    const name = `${e.id}.md`;
    if (!existing.has(name)) {
      await writeEntryFile(dir, e, { overwrite: false });
      wrote++;
      continue;
    }

    // 已存在 → 排他：只并来源，不覆盖正文
    let cur;
    try {
      cur = parseEntryFile(await readFile(join(dir, name), 'utf8'));
    } catch {
      skipped++;
      continue;
    }
    const curSources = new Set((cur.claims || []).flatMap((c) => c.sources || []));
    const newSources = (e.claims || []).flatMap((c) => c.sources || []);
    const onlyNew = newSources.filter((s) => s && !curSources.has(s));

    if (!onlyNew.length) {
      skipped++; // 内容与来源都已在本地 → 一律不动
      continue;
    }

    // 只把新来源并进同义要点；找不到同义要点 → 作为补充要点并列（不覆盖原要点）
    for (const s of onlyNew) {
      const target =
        (cur.claims || []).find((c) => (e.claims || []).some((x) => x.text === c.text)) || null;
      if (target) {
        target.sources = [...new Set([...(target.sources || []), s])];
      } else {
        cur.claims = cur.claims || [];
        cur.claims.push({ text: '(来源补充)', confidence: 50, sources: [s] });
      }
    }
    await writeEntryFile(dir, cur, { overwrite: true });
    merged++;

    // 要点正文不同 → 记冲突（不自动裁决，准绳要求「矛盾→标 conflict」）
    const curTexts = (cur.claims || []).map((c) => String(c.text || '').trim()).filter(Boolean);
    const newTexts = (e.claims || []).map((c) => String(c.text || '').trim()).filter(Boolean);
    const diff = newTexts.filter((t) => t && !curTexts.includes(t));
    if (diff.length) {
      conflicts.push({ entry: e.id, type: 'local_diff', detail: `合并结果有 ${diff.length} 个要点本地没有（未覆盖，仅并来源）` });
    }
  }
  return { wrote, updated: merged, skipped, conflicts };
}

async function writeBackRemote(remote, entries) {
  const prefix = 'qa/entries/';
  let wrote = 0;
  let updated = 0;
  let skipped = 0;
  const current = new Map((await remote.listEntries(remote.defaultBranch, { prefix })).map((f) => [f.path, f.sha]));
  for (const e of entries) {
    const path = `${prefix}${e.id}.md`;
    const content = renderEntryFile(e);
    const sha = current.get(path) || null;
    const r = await remote.writeEntry(path, content, { branch: remote.defaultBranch, sha, message: `chore(qa): 更新条目 ${e.id}` });
    if (r.ok) {
      if (sha) updated++;
      else wrote++;
    } else if (r.conflict) {
      skipped++; // 别人刚写过 → 跳过，下轮再合
    } else {
      skipped++;
    }
  }
  return { wrote, updated, skipped };
}

// ── 入口 ──

const dateStr = today();
const window = collab.merge?.window || { start: '02:00', end: '05:00' };
const lock = await readLock();
const schedMin = scheduledMinutes(dateStr, window, lock);
const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// 调度模式：没到点就退出（供 cron 每 15 分钟调一次）
if (has('--schedule')) {
  if (lock?.date === dateStr && lock?.ranAt) {
    log(`${C.d}[调度] 今天（${dateStr}）已执行过（${lock.ranAt}），跳过${C.x}`);
    process.exit(0);
  }
  if (nowMin < schedMin && !has('--now')) {
    log(`${C.d}[调度] 今日随机时刻 ${hhmm(schedMin)}（窗口 ${hhmm(parseHm(window.start, 120))}~${hhmm(parseHm(window.end, 300))}），还没到${C.x}`);
    process.exit(0);
  }
}

// 远端
const remotes = createRemotes(collab);
const remote = remotes[0] || null;
if (remote && !remote.available) log(`${C.y}远端不可用：${remote.reason}${C.x}`);

// ★ 2026-12-01：先探连通性。**「通道坏了」和「远端真的空」必须分清** ——
//   listEntries/getRefSha 都会把错误吞成 []/null，两者在调用方同形，
//   于是远端读空时全部本地条目被算成「新增」（实测「新增 189」，远端其实有 189 条）。
let remoteOk = Boolean(remote?.available);
if (remoteOk) {
  const pr = await remote.probe();
  if (!pr.ok) {
    remoteOk = false;
    log(`${C.y}⚠️ 远端连通性探测失败：${pr.error}${C.x}`);
    log(`${C.y}   → 本轮按「远端不可比」处理：不读远端，也不会把本地条目误算成新增${C.x}`);
  }
}

const sources = await collectSources(remoteOk ? remote : null);
log(`${C.b}各路来源${C.x}`);
for (const s of sources) {
  const h = s.health;
  let note = '';
  if (h) {
    if (h.listed > 0 && s.entries.length === 0) {
      // 列出有、一条没读到 → 远端等于没比上，必须说出来（否则看起来只是「远端没条目」）
      note = `  ${C.y}⚠️ 列出 ${h.listed} 条却一条未读到（读失败 ${h.readFailed} / 解析失败 ${h.parseFailed}）${C.x}`;
    } else if (h.readFailed || h.parseFailed) {
      note = `  ${C.y}（读失败 ${h.readFailed} / 解析失败 ${h.parseFailed}）${C.x}`;
    }
  }
  log(`  ${s.origin.padEnd(28)} ${s.entries.length} 条${note}`);
}

// 合并
// ★ 准绳 §十：`qa.supersededEntries` 控制「旧说法标 superseded」这一机制
//   true（默认）= 旧说法留痕但不作有效要点；false = 退回旧行为（旧说法仍参与判定）
const supersededEntries = config.qa?.supersededEntries !== false;
const merged = await mergeMany(sources, { supersededEntries });
const stats = merged.stats;
log(`\n${C.b}合并结果${C.x}`);
log(`  条目总数：${merged.entries.length}`);

// ★ 2026-12-01（C5 口径）：远端不可比时，「新增 N」这个数字**根本不该显示出来**。
//   初版只打了黄字警告，数字照旧是 189 —— 那还是会把人数误导成「今天新沉淀 189 条」。
//   C5 原文要求「**不得**把本地条目算成新增」，所以这里直接**不输出数字**。
//
//   两种「不可比」都要算进来：
//     ① 连通性探不通（remoteOk=false）
//     ② 通道通、列出了条目，但一条都没读出来（blind）
const blindSrc = sources.find(
  (s) => String(s.origin).startsWith('github:') && s.health?.listed > 0 && s.entries.length === 0
);
const remoteComparable = !(remote?.available && !remoteOk) && !blindSrc;
log(
  `  新增：${remoteComparable ? stats.added : '?（远端不可比，此数无意义）'}  ` +
    `合并要点：${stats.merged}  冲突：${merged.conflicts.length}`
);

{
  const configured = Boolean(remote?.available);
  if (configured && !remoteOk) {
    log(
      `${C.y}⚠️ 远端本轮不可比（连通性探测失败）→「新增」这一项**算不出来**（已置为 ?），` +
        `因为全部本地条目都没得比。写回前务必先修通道。${C.x}`
    );
  } else if (blindSrc) {
    log(
      `${C.y}⚠️ 远端 ${blindSrc.origin} 列出 ${blindSrc.health.listed} 条却一条未读到 →` +
        `「新增」已置为 ?（远端不可比）。写回前务必先修通道。${C.x}`
    );
  }
}

if (merged.conflicts.length) {
  log(`\n${C.y}冲突（需人复核）${C.x}`);
  for (const c of merged.conflicts.slice(0, 10)) {
    log(`  [${c.type}] ${c.entry || ''} ${c.origin || ''} ${c.detail || c.text || ''}`);
  }
}

if (has('--status')) {
  process.exit(0);
}

if (!has('--apply')) {
  log(`\n${C.d}[dry-run] 加 --apply 真写回${C.x}`);
  process.exit(0);
}

// ── 写回 ──
const targets = String(collab.merge?.writeBack || 'local-runtime').split(',').map((s) => s.trim()).filter(Boolean);
// ★ 2026-11-27：本地写回产生的冲突要并进冲突报告（准绳：矛盾→标 conflict，不自动裁决）
const localConflicts = [];
for (const t of targets) {
  try {
    if (t === 'github-main' && remote?.available && remoteOk) {
      const r = await writeBackRemote(remote, merged.entries);
      log(`写回 github-main：新增 ${r.wrote}，更新 ${r.updated}，跳过 ${r.skipped}`);
    } else if (t === 'local-runtime') {
      const r = await writeBackLocal(ENTRIES_DIR, merged.entries);
      log(`写回 local-runtime（${ENTRIES_DIR}）：新增 ${r.wrote}，并来源 ${r.updated}，不动 ${r.skipped}`);
      if (r.conflicts?.length) localConflicts.push(...r.conflicts);
    } else if (t === 'local-src' && SRC_ENTRIES) {
      const r = await writeBackLocal(SRC_ENTRIES, merged.entries);
      log(`写回 local-src（${SRC_ENTRIES}）：新增 ${r.wrote}，并来源 ${r.updated}，不动 ${r.skipped}`);
      if (r.conflicts?.length) localConflicts.push(...r.conflicts);
    } else if (t === 'local-src') {
      // ★ 2026-12-08（P1-11）：**必须留一行**。原来落到这里什么都不打印 = 静默跳过。
      log(`${C.y}跳过写回 local-src：没配 collab.localSrcDir（或 --src-dir）${C.x}`);
    } else if (t === 'github-main') {
      // 远端没探通 → 显式说明跳过（原来这里什么都不打印，等于静默不写）
      log(`${C.y}跳过写回 github-main：远端本轮不可比${C.x}`);
    } else {
      // ★ 2026-12-08（P1-11）：**配错了也要吭声**。
      //   以前 `writeBack` 里写错一个值（如 'local_source'）→ 整条 if 链都不命中 → 一声不响。
      log(`${C.y}跳过写回「${t}」：不认识的目标（只支持 github-main / local-runtime / local-src）${C.x}`);
    }
  } catch (e) {
    log(`${C.r}写回 ${t} 失败：${e.message}${C.x}`);
  }
}
// 本地差异也算冲突（合并不覆盖本地，但要留记录给人看）
if (localConflicts.length) {
  merged.conflicts.push(...localConflicts);
  log(`${C.y}本地写回发现 ${localConflicts.length} 处差异（未覆盖本地，已记入冲突报告）${C.x}`);
}

// 冲突报告
if (merged.conflicts.length) {
  const dir = expand(config.paths.archiveDir || '{{SKILL}}/qa/归档');
  await mkdir(dir, { recursive: true });
  const f = join(dir, `答疑库-合并冲突-${dateStr}.md`);
  const body = [
    `# 答疑库合并冲突 · ${dateStr}`,
    '',
    `> 合并时发现 ${merged.conflicts.length} 处冲突，未自动裁决，请人工复核。`,
    '',
    ...merged.conflicts.map((c) => `- **${c.type}** ${c.entry || ''}（来源：${c.origin || ''}）${c.detail || c.text || ''}`),
    '',
  ].join('\n');
  await writeFile(f, body, 'utf8');
  log(`冲突报告：${f}`);
}

// 锁
// ★ 2026-12-04（C5 口径，锁文件侧）：远端不可比时 `stats.added` 是**假的**
//   （本地条目数被全算成「新增」）。以前原样入锁 → 锁文件里落 `added: 197`，
//   任何读锁文件的下游（doctor / 报告 / 协作方）都会当成「今日新增 197 条」，
//   与准绳 §十 C5「**不得**把本地条目算成新增」直接冲突，
//   而且**日志说「?」而锁文件说「197」** —— 两个口径打架。
//   现在：不可比时 `added` 置 **null**（不是 0 —— null 表示「这个数不可用」），
//   并用 `addedComparable:false` 显式标记。
const lockStats = remoteComparable
  ? { ...stats, addedComparable: true }
  : { ...stats, added: null, addedComparable: false };
const newLock = { date: dateStr, scheduledMinute: schedMin, ranAt: new Date().toISOString(), stats: lockStats };
await writeLock(newLock);
log(`\n${C.g}合并完成${C.x}（今日随机时刻 ${hhmm(schedMin)}，已记锁）`);
