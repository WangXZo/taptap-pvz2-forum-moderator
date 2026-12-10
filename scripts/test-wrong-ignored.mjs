// 回归：`wrongIgnored` 判过就销账，且不因此永久屏蔽玩家（P1-7，2026-12-08）
//
// ## 大哥口径（原话）
//
// > 「判过就销账，如玩家再次回复（通知、呼喊）可以再次入账（多次回复）」
//
// ## 为什么「销账」不等于「屏蔽」—— 这是本测试的核心
//
// 销账只写 `post_delta.handled = 1`。
// 而「新的」判定（`lib/is-new.mjs`）**根本不读 handled** —— 它看的是
// 「收到通知 **或** 收到呼喊 + 时间边界」。
// ⇒ 玩家再次回复（新通知 / 新呼喊 / 新 commentId）天然会重新入账。
//
// 所以这里要同时锁两件事：
//   ① 巡检把 `wrongIgnored` 的 id 收进 `settled`（真的销账了）
//   ② 「新的」判定**不依赖 handled**（销账不会把玩家永久屏蔽）
// 只锁 ① 不锁 ②，就可能出现「销了账却再也接不到话」的静默漏接。
//
// 跑：node scripts/test-wrong-ignored.mjs

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeNewComments } from './lib/is-new.mjs';
import { openDb } from './lib/db.mjs';
import { upsertDelta, markHandled, pendingComments } from './lib/post-delta.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const collectSrc = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
const lineCode = (s) =>
  s
    .split(/\r?\n/)
    .filter((l) => {
      const x = l.trim();
      return x && !x.startsWith('//') && !x.startsWith('*') && !x.startsWith('/*');
    })
    .join('\n');
const code = lineCode(collectSrc);

// ── 1. 巡检确实把 wrongIgnored 收进 settled ────────────────
console.log('\n== 1. wrongIgnored 销账 ==');
{
  t('★ collect 计算了 ignoredIds', /const ignoredIds\s*=/.test(code));
  t('★ ignoredIds 取自 insp.wrongIgnored', /ignoredIds[\s\S]{0,200}?insp\.wrongIgnored/.test(code));
  t('★★ ignoredIds 并进 settled', /const settled\s*=\s*\[\.\.\.new Set\(\[\.\.\.staleIds,\s*\.\.\.wrongIds,\s*\.\.\.ignoredIds\]\)\]/.test(code));
  t('settled 会去 markHandled', /markHandled\(postDb,\s*String\(id\),\s*settled\)/.test(code));
}

// ── 2. 🔴 「新的」判定不读 handled（销账≠屏蔽）────────────
console.log('\n== 2. 销账不会永久屏蔽（关键）==');
{
  const isNewSrc = readFileSync(new URL('./lib/is-new.mjs', import.meta.url), 'utf8');
  // 只看 judgeNewComments 的函数体（注释里提到 handled 是说明文字，不算依赖）
  const iJudge = isNewSrc.indexOf('export function judgeNewComments');
  const iNext = isNewSrc.indexOf('export function handledIdsFromVerdict');
  const judgeBody = iJudge >= 0 && iNext > iJudge
    ? lineCode(isNewSrc.slice(iJudge, iNext))
    : '';
  t('找得到 judgeNewComments 函数体', judgeBody.length > 200, String(judgeBody.length));
  t('🔴 判定函数体里没有 handled（销账不会影响「新的」判定）', !/handled/.test(judgeBody),
    (judgeBody.match(/handled/g) || []).length + ' 处');
  t('判定只依赖 通知 / 呼喊 / 时间边界',
    /notified\.has\(/.test(judgeBody) && /isCallingUs\(/.test(judgeBody) && /boundaryAt/.test(judgeBody));
}

// ── 3. 端到端：销账后玩家再说话 → 仍被判定为「新的」──────
console.log('\n== 3. 端到端（销账后仍能重新入账）==');
{
  const dir = await mkdtemp(join(tmpdir(), 'wrongign-'));
  const db = openDb(join(dir, 'd.sqlite'));
  const config = { myUserId: 'ME', reply: { signature: '「版主助手-小鲸鱼」' }, summon: { aliases: [] } };
  const teamIds = ['ME'];
  const mk = (id, text, sec) => ({
    id_str: id,
    author: { id: 'P1', name: '玩家' },
    contents: { json: [{ children: [{ text }] }] },
    created_time: sec,
  });

  const first = { c: mk('C1', '这关怎么过', 100), parentId: null };
  // ① 先入账（handled=0）
  upsertDelta(db, 'POST', [{ id: 'C1', authorId: 'P1', createdAt: 100 }], {});
  t('初次入账 → 待处理里有 C1', (pendingComments(db, 'POST') || []).length === 1);

  // ② 销账（模拟巡检判过就销账）
  markHandled(db, 'POST', ['C1']);
  t('★ 销账后 pending 清空', (pendingComments(db, 'POST') || []).length === 0, JSON.stringify(pendingComments(db, 'POST')));

  // ③ 玩家**再次**回复（新评论 + 新通知）→ 必须重新算「新的」
  const second = { c: mk('C2', '小鲸鱼在吗', 300), parentId: null };
  const v = judgeNewComments({
    comments: [first, second],
    config,
    teamIds,
    notifiedCommentIds: ['C2'],
    ourLastSpokeAt: 200 * 1000,
    now: 999999999,
  });
  t('★★ 销账后玩家再说话 → 仍然算「新的」', v.isNew.some((x) => x.commentId === 'C2'), JSON.stringify(v.isNew));
  t('旧的已销账那条不会被重算成新的（时间边界挡住）',
    !v.isNew.some((x) => x.commentId === 'C1'), JSON.stringify(v.isNew.map((x) => x.commentId)));

  // ④ 落库：新评论保持 handled=0
  upsertDelta(db, 'POST', [{ id: 'C2', authorId: 'P1', createdAt: 300 }], {});
  t('★ 新评论进表且为待处理', (pendingComments(db, 'POST') || []).length === 1);
  db.close();
  await rm(dir, { recursive: true, force: true });
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);