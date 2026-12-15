#!/usr/bin/env node
// 帖子诊断与状态管理工具
//
// 用法：node scripts/post-admin.mjs <子命令> [参数]
//   fetch <momentId...>            打印这些帖子的问答（含「我」标记）
//   mark-replied <momentId...>     标记为「我已回复」（版主亲手答过的帖子）
//   human-own <momentId>           标记「人工版主已接手」→ bot 让开（入队/处理/巡检三处）
//   human-release <momentId>       解除「人工已接手」标记
//   reset-praised <momentId...>    重置「已夸奖」标记（发失败/误发时重试用）
//   reset-share <momentId...>      重置「已分享互动」标记
//   cleanup <来源链接...>          按来源链接清理：答疑库条目 + 使用统计 + 状态记录
//   diag [条数]                    命中率诊断：每个帖子的最高匹配分 + 各阈值命中数
//   check-removed <momentId...>     查这些帖子还在不在版块里（被「移除」过就查不到了）
//
// 说明：所有路径来自 scripts/config.json，跟着 skill 目录走。
//
// 例子：
//   node scripts/post-admin.mjs fetch 863832282933232344
//   node scripts/post-admin.mjs mark-replied 863832282933232344
//   node scripts/post-admin.mjs diag 10

import { readFile, writeFile } from 'node:fs/promises';
import { loadConfig } from './lib/paths.mjs';
import { listFeed, listComments, extractText, flattenContents } from './lib/http.mjs';
import { loadQaLibrary, matchPost, looksLikeQuestion } from './lib/qa.mjs';
import { loadUsage, entryKeyOf } from './lib/usage.mjs';
import { loadState, STATUS, REASON } from './lib/state.mjs';
import { openPostDb, hasDoneEvent, markDoneEvent } from './lib/post-records.mjs';
import { teamUserIdsOf } from './lib/signature.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
// ⚠️ 2026-11-27 修：以前只过滤 `--flag` 本身，**没过滤它的值** →
//    `human-own 123 --by "人工版主"` 会把「人工版主」当成帖子 id 处理（新建垃圾状态记录）。
//    同样中招的还有 `mark-done --comment <id>` / `--text "..."`。
// 现在：带值 flag 连它的值一起跳过。
const VALUE_FLAGS = new Set(['--note', '--by', '--comment', '--text', '--out', '--limit']);
const rest = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    if (VALUE_FLAGS.has(a) && argv[i + 1] && !argv[i + 1].startsWith('--')) i++; // 连值一起跳
    continue;
  }
  rest.push(a);
}
const argOf = (name, dflt = null) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};

const config = await loadConfig();
const MY_ID = String(config.myUserId || '');
// 🆕 2026-11-23（F4）：**队友也要标出来**。
//   以前只看 myUserId —— 队友（config.teamUserIds，如 622***）回过帖，诊断里一点看不出来，
//   「队友已经处理过、bot 又来一遍」只能靠肉眼比对数字 id 才发现（大哥 2026-11-23 报的现场）。
//   判定口径与运行期一致：teamUserIdsOf（我的 + teamUserIds，自动剔掉脱敏占位）。
const TEAM_IDS = teamUserIdsOf(config);
/** 这条评论是谁发的：'' | ' ★我' | ' ★队友' */
const authorMark = (c) => {
  const uid = String(c?.author?.id || '');
  if (!uid || !TEAM_IDS.includes(uid)) return '';
  return uid === MY_ID ? ' ★我' : ' ★队友';
};
// ★ 2026-12-15：把 `reply_to` 打出来 —— 「回复 @某人」在平台侧就是这个字段。
//   诊断「我们的回复没 @ 到人」时，这里一眼就能看出归属有没有写进去。
const replyToMark = (c) => {
  const n = String(c?.reply_to?.name || '');
  return n ? ` ↳回复@${n}` : '';
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cmdFetch() {
  if (!rest.length) {
    console.error('用法：post-admin.mjs fetch <momentId...>');
    process.exit(1);
  }
  for (const id of rest) {
    const c = await listComments({ momentId: id, from: 0, limit: 30 });
    console.log(`\n================ 帖子 ${id} ================`);
    console.log(`链接：https://www.taptap.cn/moment/${id}`);
    for (const x of c.list || []) {
      console.log(`[${x.id_str}] ${x.author?.name}(${x.author?.id})${authorMark(x)}${replyToMark(x)}: ${flattenContents(x.contents)}`);
      for (const ch of x.child_posts || []) {
        console.log(`    └ [${ch.id_str}] ${ch.author?.name}(${ch.author?.id})${authorMark(ch)}${replyToMark(ch)}: ${flattenContents(ch.contents)}`);
      }
    }
    await sleep(1800);
  }
}

async function patchState(ids, fn, label, { createIfMissing = false } = {}) {
  const state = await loadState(config.paths.stateFile);
  let n = 0;
  for (const id of ids) {
    if (!state.posts[id]) {
      // 「人工接管」可能发生在 bot 还没碰过的帖上 → 要能创建记录
      if (!createIfMissing) {
        console.log(`跳过 ${id}（状态库里没有）`);
        continue;
      }
      state.posts[id] = { title: '', firstSeen: new Date().toISOString() };
      console.log(`新建状态记录 ${id}`);
    }
    fn(state.posts[id]);
    n++;
    console.log(`已处理 ${id}（${state.posts[id].title || ''}）`);
  }
  await writeFile(config.paths.stateFile, JSON.stringify(state, null, 2), 'utf8');
  console.log(`${label}：共 ${n} 条`);
}

async function cmdMarkReplied() {
  await patchState(
    rest,
    (p) => {
      p.status = STATUS.REPLIED;
      p.reason = REASON.ALREADY_REPLIED;
      p.replied = true;
      p.repliedAt = p.repliedAt || new Date().toISOString();
    },
    '标记已回复'
  );
}

async function cmdHumanOwn() {
  const ids = rest;
  if (!ids.length) {
    console.error('用法：post-admin.mjs human-own <momentId> [--note "..."] [--by "谁"]');
    return;
  }
  const note = argOf('--note', '') || '';
  const by = argOf('--by', '') || '人工版主';
  await patchState(
    ids,
    (p) => {
      p.humanOwned = {
        at: new Date().toISOString(),
        by,
        why: '人工版主已接手',
        note: String(note).slice(0, 200),
      };
    },
    '标记人工接管（bot 让开）',
    { createIfMissing: true }
  );
  console.log('提示：bot 会在入队 / 处理 / 巡检三处让开该帖；解除用 human-release。');
}

async function cmdHumanRelease() {
  await patchState(
    rest,
    (p) => {
      delete p.humanOwned;
    },
    '解除人工接管标记'
  );
}

async function cmdResetPraised() {
  await patchState(
    rest,
    (p) => {
      p.praised = false;
      p.praisedAt = null;
    },
    '重置夸奖标记'
  );
}

async function cmdResetShare() {
  await patchState(
    rest,
    (p) => {
      p.shareCommented = false;
      p.shareAt = null;
    },
    '重置分享互动标记'
  );
}

/** 按来源链接清理：答疑库条目 + 使用统计 + 状态记录 */
async function cmdCleanup() {
  if (!rest.length) {
    console.error('用法：post-admin.mjs cleanup <来源链接...>');
    process.exit(1);
  }
  const sources = new Set(rest);
  const ids = new Set([...sources].map((u) => u.split('/').pop()));

  // 1) 答疑库
  const qaRaw = await readFile(config.paths.qaFile, 'utf8').catch(() => '');
  const kept = qaRaw
    .split(/\n(?=##\s)/g)
    .filter((b) => !/^##\s/m.test(b) || ![...sources].some((s) => b.includes(s)));
  const removedQa = qaRaw.split(/\n(?=##\s)/g).filter((b) => /^##\s/m.test(b) && [...sources].some((s) => b.includes(s))).length;
  await writeFile(config.paths.qaFile, kept.join('\n'), 'utf8');
  console.log(`答疑库：删除 ${removedQa} 条`);

  // 2) 使用统计
  const usage = JSON.parse(await readFile(config.paths.usageFile, 'utf8').catch(() => '{"items":{}}'));
  let removedUsage = 0;
  for (const k of Object.keys(usage.items || {})) {
    if ([...sources].includes(usage.items[k].source)) {
      delete usage.items[k];
      removedUsage++;
    }
  }
  await writeFile(config.paths.usageFile, JSON.stringify(usage, null, 2), 'utf8');
  console.log(`使用统计：删除 ${removedUsage} 条`);

  // 3) 状态库
  const state = await loadState(config.paths.stateFile);
  let removedPosts = 0;
  for (const id of ids) {
    if (state.posts[id]) {
      delete state.posts[id];
      removedPosts++;
    }
  }
  await writeFile(config.paths.stateFile, JSON.stringify(state, null, 2), 'utf8');
  console.log(`状态库：删除 ${removedPosts} 条`);
}

/** 命中率诊断：为什么「待回复」是 0 */
async function cmdDiag() {
  const top = Number(rest[0] || 10);
  const qa = await loadQaLibrary(config.paths.qaFile);
  const usage = await loadUsage(config.paths.usageFile);
  console.log(`答疑库 ${qa.length} 条\n`);

  const feed = await listFeed({ groupId: config.groupId, from: 0, limit: top, sort: 'created' });
  const rows = [];
  for (const item of feed.list) {
    const { title, text } = extractText(item);
    const t = title || text;
    if (!t) continue;
    const cands = matchPost(text, qa, 3, { usage });
    rows.push({
      title: t.replace(/\n/g, ' / ').slice(0, 42),
      isQ: looksLikeQuestion(text),
      top: cands[0] ? Number(cands[0].score.toFixed(3)) : 0,
      entry: cands[0]?.entry.question?.slice(0, 22) || '-',
      kw: cands[0] ? `${cands[0].hits}/${cands[0].keywordsTotal}` : '-',
      auto: !!cands[0]?.entry?.auto,
    });
    await sleep(1500);
  }

  console.log('标题'.padEnd(44) + '提问  最高分  命中词  最接近的条目');
  console.log('-'.repeat(110));
  for (const r of rows.sort((a, b) => b.top - a.top)) {
    console.log(
      r.title.padEnd(44) +
        (r.isQ ? ' 是  ' : ' 否  ') +
        String(r.top).padEnd(8) +
        String(r.kw).padEnd(8) +
        (r.auto ? '[沉淀] ' : '') +
        r.entry
    );
  }
  const qs = rows.filter((r) => r.isQ).map((r) => r.top).sort((a, b) => b - a);
  console.log(`\n提问帖 ${qs.length} 条，最高 ${qs[0] ?? 0}，中位 ${qs[Math.floor(qs.length / 2)] ?? 0}`);
  for (const th of [0.75, 0.65, 0.55, 0.45]) {
    console.log(`  阈值 ${th} → 命中 ${qs.filter((s) => s >= th).length} 条`);
  }
  console.log(`\n提示：命中的是「自己的沉淀条目」不算真命中（那条帖已被他人回答）；`);
  console.log('     真正的缺口看 scripts/report-gaps.mjs 生成的 reports/gaps.md');
}

/**
 * recheck：用**当前规则**重新判定指定的帖子，并补做沉淀与夸奖
 *
 * 为什么需要：
 *   规则改过之后，早先判错的帖子**不会自己翻案** —— 翻案只在扫描窗口内生效，
 *   而老帖子早已滑出窗口，状态里的错判会永远留在报表里。
 *   （实例：「未来礼盒什么时候返场」在旧规则下缺「什么/返场」被判成非提问帖，
 *     其实是提问帖，且已有玩家回答。）
 *
 * 用法：node scripts/post-admin.mjs recheck <momentId...> [--praise]
 *   不带 --praise：只重新判定 + 沉淀答案，不发任何评论
 *   带  --praise：额外把楼中楼夸奖发出去
 */
async function cmdRecheck() {
  if (!rest.length && !argv.includes('--all')) {
    console.error('用法：post-admin.mjs recheck <momentId...> [--praise] | recheck --all [--limit N]');
    process.exit(1);
  }
  const doPraise = argv.includes('--praise');
  const { classify } = await import('./lib/classify.mjs');
  const { buildQaEntry, appendQaEntry } = await import('./lib/summarize.mjs');
  const { pickPraiseTarget } = await import('./lib/praise.mjs');
  const { commentText } = await import('./lib/signature.mjs');
  const { sendPraise } = await import('./lib/praise-send.mjs');
  const { makeRunner, doctorOk } = await import('./lib/replier.mjs');
  const { statOf, recordCitation } = await import('./lib/usage.mjs');

  const state = await loadState(config.paths.stateFile);
  const qa = await loadQaLibrary(config.paths.qaFile);
  const usage = await loadUsage(config.paths.usageFile);
  let runner = null;

  // --all：批量**预演**（只看标题，不抓评论、不改状态、不发送）
  // ⚠️ 只看标题是近似的：正文里可能还有「有没有人互换」这类疑问词，
  //    守护进程用「标题+正文」判定，所以批量结果仅供参考 ——
  //    要真正改状态必须加 --apply，且最好逐条用 recheck <id> 核实。
  if (argv.includes('--all')) {
    const apply = argv.includes('--apply');
    const limit = Number(rest[0] || 50);
    const ids = Object.keys(state.posts || {}).slice(0, limit);
    console.log(`批量重判 ${ids.length} 个历史帖（只看标题）${apply ? '  —— 将写入状态' : '  —— 仅预演，不改状态'}\n`);
    const flipped = [];
    for (const id of ids) {
      const prev = state.posts[id];
      const post = {
        id,
        url: prev.url,
        title: prev.title || '',
        text: prev.title || '',
        publishTime: prev.publishTime || 0,
        commentCount: prev.commentCount || 0,
        iReplied: prev.replied && prev.reason !== REASON.OTHERS_REPLIED,
        othersReplied: prev.reason === REASON.OTHERS_REPLIED,
        replyCount: prev.replyCount || 0,
      };
      const verdict = classify(post, { qa, config, state });
      if (verdict.status !== prev.status || verdict.reason !== prev.reason) {
        flipped.push({ id, title: post.title, from: `${prev.status}/${prev.reason}`, to: `${verdict.status}/${verdict.reason}` });
        if (apply) {
          prev.status = verdict.status;
          prev.reason = verdict.reason;
          prev.replied = verdict.status === STATUS.REPLIED;
        }
      }
    }
    if (apply) await writeFile(config.paths.stateFile, JSON.stringify(state, null, 2), 'utf8');
    console.log(`发现 ${flipped.length} 条判定可能不同：`);
    for (const f of flipped) console.log(`  ${f.id}  《${f.title}》\n      ${f.from} → ${f.to}`);
    if (!apply) {
      console.log('\n（预演模式，未改动状态）');
      console.log('  加 --apply 才写入；但批量只看标题，**准确做法是逐条**：');
      console.log('  node scripts/post-admin.mjs recheck <id> [--praise]   ← 会抓评论、按标题+正文判定');
    }
    return;
  }

  for (const id of rest) {
    const prev = state.posts[id];
    if (!prev) {
      console.log(`跳过 ${id}（状态库里没有，先让它进一次扫描窗口）`);
      continue;
    }
    const title = prev.title || '';

    // 1) 读评论，重建 post
    let comments = [];
    try {
      const c = await listComments({ momentId: id, from: 0, limit: 30 });
      comments = c.list || [];
    } catch (e) {
      console.log(`  [跳过] ${id}：读评论失败 ${e.message}`);
      continue;
    }
    const uid = String(config.myUserId || '__none__');
    const mine =
      comments.some((x) => String(x.author?.id || '') === uid) ||
      comments.some((x) => (x.child_posts || []).some((ch) => String(ch.author?.id || '') === uid));
    const others = comments.some((x) => String(x.author?.id || '') !== uid);

    const post = {
      id,
      url: prev.url || `https://www.taptap.cn/moment/${id}`,
      title,
      text: title,
      author: prev.author || '',
      publishTime: prev.publishTime || 0,
      commentCount: comments.length,
      iReplied: mine,
      othersReplied: others && !mine,
      replyCount: comments.length,
    };

    // 2) 用当前规则重新判定
    const verdict = classify(post, { qa, config, state });
    const oldStatus = prev.status;
    const oldReason = prev.reason;
    const changed = oldStatus !== verdict.status || oldReason !== verdict.reason;

    console.log(`\n《${title}》`);
    console.log(`  原判定：${oldStatus}/${oldReason}`);
    console.log(`  新判定：${verdict.status}/${verdict.reason}${changed ? '   ← 有变化' : ''}`);

    prev.status = verdict.status;
    prev.reason = verdict.reason;
    prev.replied = verdict.status === STATUS.REPLIED;
    prev.lastSeen = new Date().toISOString();

    // 3) 他人已答 → 沉淀答案（每帖只做一次）
    if (verdict.reason === REASON.OTHERS_REPLIED && comments.length && !prev.learnedQa) {
      const entry = buildQaEntry({
        post,
        comments,
        myUserId: config.myUserId,
        signature: config.reply?.signature || '',
      });
      if (entry) {
        const res = await appendQaEntry(config.paths.qaFile, entry);
        if (res.added) {
          const st = statOf(usage, entryKeyOf(entry.question), { source: entry.source });
          st.createdAt = new Date().toISOString();
          prev.learnedQa = true;
          console.log(`  [沉淀] 《${entry.question}》 ← 摘自 ${entry.fromAuthor}`);
        }
      }
    }

    // 4) 夸奖（可选）
    if (doPraise && verdict.reason === REASON.OTHERS_REPLIED && !prev.praised) {
      const target = pickPraiseTarget(comments, {
        myUserId: config.myUserId,
        minScore: config.praise?.minScore ?? 1,
      });
      if (target) {
        // 夸奖也走 LLM（2026-11-04 起不用模板）：按三层上下文夸到具体点上
        const { buildThreadTree } = await import('./lib/thread-context.mjs');
        const { composeReply } = await import('./lib/compose-reply.mjs');
        const withText = (cm) => ({
          ...cm,
          __text: commentText(cm),
          child_posts: (cm.child_posts || []).map(withText),
        });
        const tree = buildThreadTree(
          { id, title: post.title, text: post.text, author: post.author, authorId: post.authorId },
          comments.map(withText)
        );
        const gen = await composeReply({
          config,
          kind: 'praise',
          tree,
          targetId: String(target.targetCommentId),
        });
        if (!gen.ok) {
          console.log(`  [跳过] 夸奖生成失败（${gen.reason}）`);
        } else {
        const praiseText = gen.text;
        const emoji = gen.emoji;
        if (!runner) {
          runner = makeRunner({ opencliMain: config.reply.opencliMain, session: config.reply.session });
          if (!doctorOk(runner).ok) {
            console.log('  [FAIL] opencli 不可用，跳过夸奖');
            runner = null;
          }
        }
        if (runner) {
          console.log(`  [夸奖] ${target.author}（评论 ${target.targetCommentId}，表情 ${emoji}）`);
          const r = await sendPraise({
            config,
            state,
            postId: id,
            commentId: target.targetCommentId,
            url: post.url,
            text: praiseText,
            runner,
            log: (m) => console.log('  ' + m),
          });
          if (!r.ok) console.log(`  [FAIL] 夸奖失败（${r.stage}）`);
        }
        }
      }
    }

    await sleep(1800);
  }

  await writeFile(config.paths.stateFile, JSON.stringify(state, null, 2), 'utf8');
  await writeFile(config.paths.usageFile, JSON.stringify(usage, null, 2), 'utf8');
  console.log('\n状态库与使用统计已更新');
}

/**
 * 查这些帖子还在不在版块里
 *
 * 背景：「移除」之后，**帖子详情页还能打开**（标题、正文、评论都还在），
 * 唯一的变化是它从版块列表里消失了 —— 所以判断移除是否生效，要看**列表**而不是详情页。
 */
async function cmdCheckRemoved() {
  if (!rest.length) {
    console.error('用法：post-admin.mjs check-removed <momentId...>');
    process.exit(1);
  }
  const ids = rest.map(String);
  const found = new Map();

  for (let from = 0; from < 50; from += 10) {
    const data = await listFeed({
      groupId: config.groupId,
      from,
      limit: 10,
      sort: config.collect.sort || 'created',
      type: config.collect.type,
    });
    const list = data.list || [];
    if (!list.length) break;
    for (const it of list) {
      const id = String(it.moment?.id_str || '');
      if (ids.includes(id)) found.set(id, extractText(it).title);
    }
    if (ids.every((id) => found.has(id))) break;
    await sleep(1200);
  }

  console.log('');
  for (const id of ids) {
    if (found.has(id)) console.log(`  ✗ 仍在版块里：${id}  《${found.get(id).slice(0, 30)}》`);
    else console.log(`  ✓ 已不在版块里（被移除过）：${id}`);
  }
}

/**
 * 补一条「已经做过」事件（修数据用）
 *
 * 场景（2026-11-10 真发生）：分享/夸奖/互动这些「一帖只做一次」的动作，
 * 幂等凭据原来只写在 state.json 的帖记录上；那条记录被搬进 SQLite 后凭据就丢了，
 * 于是同一帖被反复当成「还没互动过」。补一条事件等于把门关上，不用改历史代码。
 *
 * 用法：node scripts/post-admin.mjs mark-done <momentId> <kind> [--comment <commentId>] [--text "..."]
 *   kind：share_reply / code_praise / praise_reply / interact_reply / summon_reply
 */
async function cmdMarkDone() {
  const [id, kind] = rest;
  if (!id || !kind) {
    console.error('用法：post-admin.mjs mark-done <momentId> <kind> [--comment <commentId>] [--text "..."]');
    process.exit(1);
  }
  const commentId = argOf('--comment', null);
  const text = argOf('--text', null);
  const db = openPostDb(config);
  const detail = {
    ...(commentId ? { commentId: String(commentId) } : {}),
    ...(text ? { text: String(text).slice(0, 80) } : {}),
    at: new Date().toISOString(),
    by: 'post-admin mark-done',
  };
  markDoneEvent(db, id, kind, detail);
  const has = hasDoneEvent(db, id, kind, commentId ? { key: 'commentId', value: commentId } : null);
  console.log(`已记事件：${id} ${kind}（现在查得到=${has}）`);
}

const CMDS = {
  fetch: cmdFetch,
  'mark-replied': cmdMarkReplied,
  'human-own': cmdHumanOwn,
  'human-release': cmdHumanRelease,
  'reset-praised': cmdResetPraised,
  'reset-share': cmdResetShare,
  'mark-done': cmdMarkDone,
  cleanup: cmdCleanup,
  diag: cmdDiag,
  recheck: cmdRecheck,
  'check-removed': cmdCheckRemoved,
};

if (!cmd || !CMDS[cmd]) {
  console.log('帖子工具：node scripts/post-admin.mjs <子命令>');
  console.log('  fetch / mark-replied / human-own / human-release / reset-praised / reset-share / mark-done / cleanup / diag / recheck');
  console.log('  详细说明见 references/admin.md');
  process.exit(cmd ? 1 : 0);
}

await CMDS[cmd]();
