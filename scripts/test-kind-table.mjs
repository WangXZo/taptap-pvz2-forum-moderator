// 回归：kind 表三处一致（v8 K10 / V8-6，2026-12-08）
//
// ## 为什么要有这套测试
//
// `canPostIn` 的「该收手」是**按 kind 分流**的：
//   凑热闹类 → 停 · 答疑类 → 永远照常 · 其他类 → 照常
//
// 新增一个通道却忘了登记 kind → 它静默落进「其他类」→ **永远停不下来**（刷屏风险），
// 而且没有任何报错。这套测试就是盯着这件事的。
//
// ## 历史漏项（本轮补齐）
//
// `设计稿-终版-v6.md:69-76` 的 kind 表只有 4 条，**少了 `chat` / `refuse` / `proactive`**。
// 那张表**不是**权威 —— 以 `lib/post-stop.mjs` 的 `KIND_SCOPE` 为准。
// 这里同时锁住「代码里用到的通道 kind 全都有归属」。
//
// 跑：node scripts/test-kind-table.mjs

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHATTER_KINDS,
  ANSWER_KINDS,
  OTHER_KINDS,
  KIND_SCOPE,
  kindScopeOf,
  isChatterKind,
  canPostIn,
} from './lib/post-stop.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

// ── 1. 三个集合齐全 ────────────────────────────────────────
console.log('\n== 1. kind 三档齐全 ==');
{
  for (const k of ['proactive', 'praise', 'comfort', 'share', 'chat']) {
    t(`凑热闹类含 ${k}`, CHATTER_KINDS.has(k), JSON.stringify([...CHATTER_KINDS]));
  }
  t('答疑类含 answer', ANSWER_KINDS.has('answer'), JSON.stringify([...ANSWER_KINDS]));
  for (const k of ['interact', 'summon', 'refuse']) {
    t(`其他类含 ${k}`, OTHER_KINDS.has(k), JSON.stringify([...OTHER_KINDS]));
  }
  // ★ 历史漏项：这三个必须有归属（设计稿-终版-v6 的表里没有）
  for (const k of ['chat', 'refuse', 'proactive']) {
    t(`★ 历史漏项 ${k} 有归属`, Boolean(KIND_SCOPE[k]), JSON.stringify(KIND_SCOPE[k]));
  }
}

// ── 2. 三档互不重叠、并集 = 全表 ───────────────────────────
console.log('\n== 2. 三档不重叠 ==');
{
  const all = [...CHATTER_KINDS, ...ANSWER_KINDS, ...OTHER_KINDS];
  t('三集合无重复', new Set(all).size === all.length, JSON.stringify(all));
  const mapped = Object.keys(KIND_SCOPE);
  t('KIND_SCOPE 覆盖三集合全部', all.every((k) => mapped.includes(k)), JSON.stringify(mapped));
  t('KIND_SCOPE 无多余项', mapped.every((k) => all.includes(k)), JSON.stringify(mapped));
  for (const k of mapped) {
    const expected = CHATTER_KINDS.has(k) ? 'chatter' : ANSWER_KINDS.has(k) ? 'answer' : 'other';
    t(`归属一致：${k} → ${expected}`, KIND_SCOPE[k] === expected, KIND_SCOPE[k]);
  }
}

// ── 3. kindScopeOf / isChatterKind ─────────────────────────
console.log('\n== 3. 归属查询 ==');
{
  t('proactive → chatter', kindScopeOf('proactive') === 'chatter');
  t('chat → chatter', kindScopeOf('chat') === 'chatter');
  t('answer → answer', kindScopeOf('answer') === 'answer');
  t('refuse → other', kindScopeOf('refuse') === 'other');
  t('interact → other', kindScopeOf('interact') === 'other');
  t('summon → other', kindScopeOf('summon') === 'other');
  t('未知 kind → other（不停）', kindScopeOf('brand_new_kind') === 'other');
  t('空 kind → other（不停）', kindScopeOf('') === 'other' && kindScopeOf(undefined) === 'other');
  t('isChatterKind 对 chat 为真', isChatterKind('chat') === true);
  t('isChatterKind 对 answer 为假', isChatterKind('answer') === false);
  t('isChatterKind 对 refuse 为假', isChatterKind('refuse') === false);
}

// ── 4. canPostIn 行为：该收手时按 kind 分流 ────────────────
console.log('\n== 4. canPostIn 分流行为 ==');
{
  const state = { posts: { P1: { chatterStop: { why: '回太多' } } } };
  for (const k of ['proactive', 'praise', 'comfort', 'share', 'chat']) {
    t(`该收手 → ${k} 停`, canPostIn(state, 'P1', { kind: k }).ok === false, k);
  }
  for (const k of ['answer', 'interact', 'summon', 'refuse']) {
    t(`该收手 → ${k} 照常`, canPostIn(state, 'P1', { kind: k }).ok === true, k);
  }
  t('该收手的 scope 标记为 chatter', canPostIn(state, 'P1', { kind: 'chat' }).scope === 'chatter');

  const s2 = { posts: { P2: { humanOwned: { why: '人工接手' } } } };
  for (const k of ['answer', 'interact', 'chat', 'refuse']) {
    t(`人工接手 → ${k} 让开`, canPostIn(s2, 'P2', { kind: k }).ok === false, k);
  }
}

// ── 5. ★ 代码里用到的通道 kind 全都有归属 ─────────────────
console.log('\n== 5. 代码里的通道 kind 都登记了 ==');
{
  // 只扫「通道 kind」：canPostIn / kind: 'xxx' / assertKind
  const dirs = ['scripts', 'scripts/lib', 'scripts/plugins'];
  const known = new Set(Object.keys(KIND_SCOPE));
  // 这些不是通道 kind，而是 post_event 事件名 / 测试字面量，排除
  const EVENT_KINDS = new Set([
    'replied', 'refused', 'sent', 'praise_reply', 'interact_reply', 'share_reply',
    'summon_reply', 'comfort_reply', 'code_praise', 'inspect_reply', 'wrong_reply',
    'removed', 'remove_paused', 'remove_unverified', 'manual_remove', 'revisit', 'scanned',
    // 以下都不是「发不发帖」的通道 kind：
    'post', // thread-context：树里的节点类型
    'oppose', 'supplement', // plugins/comment：评论分类（反对/补充），不决定发不发
    'missed', 'wrong', 'missed_skipped', 'wrong_ignored', // 巡检判定分类
    'call', 'ident', 'key', 'order', // audit-real：审计规格
    'reply_failed', 'reply_only', // mod-task：版务任务状态
  ]);
  const found = new Set();
  const re = /kind\s*:\s*'([a-z_]+)'/g;
  // 这些文件里的 `kind:` 不是「发不发帖」的通道 kind，不参与本检查：
  //   audit-real.mjs       → 审计规格里的 call/ident/key/order
  //   mod-task.mjs         → 版务任务状态 reply_failed/reply_only
  //   inspect-samples.mjs  → 判定样本分类 missed/wrong
  const NON_CHANNEL_FILES = new Set(['audit-real.mjs', 'mod-task.mjs', 'inspect-samples.mjs']);
  for (const d of dirs) {
    let files = [];
    try { files = readdirSync(d).filter((f) => f.endsWith('.mjs')); } catch { continue; }
    for (const f of files) {
      if (f.startsWith('test-')) continue; // 测试里的假数据不算
      if (NON_CHANNEL_FILES.has(f)) continue; // 非发帖模块
      const src = readFileSync(join(d, f), 'utf8');
      let m;
      while ((m = re.exec(src))) {
        const k = m[1];
        if (!known.has(k) && !EVENT_KINDS.has(k)) found.add(`${d}/${f}:${k}`);
      }
    }
  }
  t(
    '★ 没有「未登记的通道 kind」',
    found.size === 0,
    [...found].slice(0, 8).join(', ')
  );

  // canPostIn 的调用点必须传 kind（不传就是 'interact'，可能误判）
  const plugSrc = readdirSync('scripts/plugins').filter((f) => f.endsWith('.mjs'));
  for (const f of plugSrc) {
    const src = readFileSync(join('scripts/plugins', f), 'utf8');
    if (!/canPostIn\(/.test(src)) continue;
    const calls = src.match(/canPostIn\([^)]*\)/g) || [];
    t(`${f} 的 canPostIn 都显式传了 kind`, calls.every((c) => /kind\s*:/.test(c)), calls.join(' | '));
  }
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);