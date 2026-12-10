#!/usr/bin/env node
// 补沉淀 CLI —— 把「评论晚到」的帖子补一次沉淀（只写答疑库，绝不发评论）
//
// 为什么要这个命令（2026-12-10，大哥：「Skill 流程里处理不了吗？」）：
//   守护进程的「他人已回复 → 沉淀」只在**处理那一帖的瞬间**有效。首处理时评论为 0
//   → 判 no_need（终态）→ 之后有人答题也永不重新入队 → 答案永远进不了答疑库。
//   断链全过程见 lib/digest-catchup.mjs 头注释。
//
//   守护循环里已经挂了自动复查（config.catchup，默认每 60 分钟一轮），
//   本命令用于**手动**补历史某几条 / 预演看会补什么。
//
// 用法：
//   node scripts/digest-catchup.mjs                      # 预演（默认不写库）
//   node scripts/digest-catchup.mjs --apply              # 真写
//   node scripts/digest-catchup.mjs --post <momentId>    # 只看这一条（预演）
//   node scripts/digest-catchup.mjs --post <id> --apply  # 只补这一条
//   node scripts/digest-catchup.mjs --limit 20 --apply   # 改每轮候选数
//
// 参数：
//   --apply            真写答疑库（不加就是 dry-run，只打印）
//   --post <id>        只处理这条（可重复）
//   --limit <n>        候选条数上限（默认取 config.catchup.maxPerRun，10）
//   --max-age-days <n> 只看最近几天（默认取 config.catchup.maxAgeDays，7）
//   --quiet            少打日志

import { loadConfig } from './lib/paths.mjs';
import { loadQaLibrary } from './lib/qa.mjs';
import { loadUsage } from './lib/usage.mjs';
import { loadState } from './lib/state.mjs';
import { openPostDb } from './lib/post-records.mjs';
import { runDigestCatchup } from './lib/digest-catchup.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const argOf = (n, d = null) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const posts = argv.reduce((acc, a, i) => (a === '--post' && argv[i + 1] ? [...acc, argv[i + 1]] : acc), []);

const apply = has('--apply');
const quiet = has('--quiet');
const config = await loadConfig();
const limit = Number(argOf('--limit', config?.catchup?.maxPerRun ?? 10));
const maxAgeDays = Number(argOf('--max-age-days', config?.catchup?.maxAgeDays ?? 7));

const qa = await loadQaLibrary(config.paths.qaFile);
const usage = await loadUsage(config.paths.usageFile);
const state = await loadState(config.paths.stateFile);
const db = openPostDb(config);

const log = quiet ? () => {} : (m) => console.log(m);

console.log(
  `补沉淀 ${apply ? '【写库】' : '【预演】'} · 答疑库 ${qa.length} 条 · ` +
    `候选上限 ${limit} · 只看最近 ${maxAgeDays} 天${posts.length ? ` · 指定 ${posts.length} 条` : ''}\n`
);

const list = posts.length ? posts : [null];
const total = { candidates: 0, checked: 0, grew: 0, added: 0, skipped: 0, items: [] };
for (const p of list) {
  const r = await runDigestCatchup({
    config: { ...config, catchup: { ...(config.catchup || {}), maxAgeDays } },
    db,
    state,
    qa,
    usage,
    log,
    dryRun: !apply,
    limit,
    onlyPost: p,
  });
  for (const k of ['candidates', 'checked', 'grew', 'added', 'skipped']) total[k] += r[k] || 0;
  total.items.push(...(r.items || []));
}

console.log(
  `\n候选 ${total.candidates} · 检查 ${total.checked} · 评论有增长 ${total.grew} · ` +
    `${apply ? '新沉淀' : '可沉淀'} ${apply ? total.added : total.items.length} · 跳过 ${total.skipped}`
);
if (!apply) console.log('（预演不写库、不改记录；要落地加 --apply）');