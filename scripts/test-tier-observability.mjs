// 回归：降级层一致性（P2-6 / P2-7，2026-12-08）
//
// ## 两个问题
//
// **P2-6**：`withTierFallback` 本身**支持** `tiers.browser`，但 `reply-nested.mjs` /
//   `replier.mjs` 只把 cli/api 传进去，**浏览器段整段写在层外** →
//   `attempts` 里永远没有 browser 项 → `tierStats()` 永远算不出
//   「有几次是靠最慢的浏览器通道成功的」，也就看不出「CLI 一直在坏」。
//
// **P2-7**：trace 里没有 `tier` 字段 → 即使 attempts 记了，统计也没有数据源。
//
// ## 本轮的改法（与「把 270 行搬进 tiers.browser」等价但风险小得多）
//
//   1. 浏览器段的**每个出口**都过 `doneBrowser()` → 往同一条 `attempts` 里记
//      `{tier:'browser', ok, error}`，并把 attempts 回传给调用方。
//   2. `send-layer.bookkeep` 用 `tierOf(result)` 取「最后成功的那一级」写进 trace。
//   3. `tierStats()`（原本就支持 browser）于是有了数据源。
//
// 这样行为与结构不变（零代码搬移），但**观测链路打通了**。
//
// 跑：node scripts/test-tier-observability.mjs

import { readFileSync } from 'node:fs';
import { tierOf } from './lib/send-layer.mjs';
import { tierStats } from './lib/channel.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

// ── 1. tierOf：取「最后成功的那一级」────────────────────────
console.log('\n== 1. tierOf ==');
{
  t('cli 直接成功', tierOf({ ok: true, attempts: [{ tier: 'cli', ok: true }] }) === 'cli');
  t('cli 失败 → api 成功', tierOf({ ok: true, attempts: [{ tier: 'cli', ok: false }, { tier: 'api', ok: true }] }) === 'api');
  t('★ cli/api 都失败 → browser 成功', tierOf({ ok: true, attempts: [
    { tier: 'cli', ok: false }, { tier: 'api', ok: false }, { tier: 'browser', ok: true },
  ] }) === 'browser');
  t('三级全失败 → failed', tierOf({ ok: false, attempts: [
    { tier: 'cli', ok: false }, { tier: 'api', ok: false }, { tier: 'browser', ok: false },
  ] }) === 'failed');
  t('没有 attempts → 空串（兼容旧调用方）', tierOf({ ok: true }) === '');
  t('null 不炸', tierOf(null) === '');
  t('多个成功取最后一个', tierOf({ attempts: [{ tier: 'cli', ok: true }, { tier: 'browser', ok: true }] }) === 'browser');
}

// ── 2. tierStats 能吃这些值 ────────────────────────────────
console.log('\n== 2. tierStats ==');
{
  const st = tierStats([
    { op: 'sendChildReply', tier: 'cli' },
    { op: 'sendChildReply', tier: 'api' },
    { op: 'sendChildReply', tier: 'browser' },
    { op: 'sendChildReply', tier: 'failed' },
  ]);
  t('cli 计 1', st.cli === 1, JSON.stringify(st));
  t('api 计 1', st.api === 1);
  t('★ browser 计 1（原来永远是 0）', st.browser === 1, JSON.stringify(st));
  t('failed 计 1', st.failed === 1);
}

// ── 3. 两个发送器：浏览器级**真的**是 tiers.browser ─────────
console.log('\n== 3. 浏览器级已搬进 tiers.browser（字面意义的 B）==');
{
  for (const f of ['reply-nested.mjs', 'replier.mjs']) {
    const src = readFileSync(new URL(`./lib/${f}`, import.meta.url), 'utf8');
    t(`${f}: tiers 里有 browser 档`, /browser:\s*async \(\) => sendViaBrowser\(\)/.test(src), '没找到 browser 档');
    t(`${f}: 有独立函数 sendViaBrowser`, /async function sendViaBrowser\(\)/.test(src));
    const iTierCall = src.indexOf('withTierFallback({');
    const iBrowserTier = src.indexOf('browser: async () => sendViaBrowser()');
    const iFn = src.indexOf('async function sendViaBrowser()');
    t(
      `★ ${f}: browser 档在 withTierFallback 的 tiers 内`,
      iTierCall > 0 && iBrowserTier > iTierCall && iBrowserTier < iFn,
      `tierCall=${iTierCall} browserTier=${iBrowserTier} fn=${iFn}`
    );
    t(
      `${f}: 三级全失败有统一出口`,
      /return \{ ok: false, stage: tier\.error \|\| 'all_failed', attempts: tier\.attempts \}/.test(src)
    );
    t(`${f}: 成功时把 attempts 带回`, /attempts: tier\.attempts,/.test(src));
  }
}

// ── 4. 记录只记一次（浏览器的成败交给统一层）─────────────
console.log('\n== 4. 记录只记一次 ==');
{
  const src = readFileSync(new URL('./lib/reply-nested.mjs', import.meta.url), 'utf8');
  t('★ reply-nested: doneBrowser 是纯透传', /const doneBrowser = \(r\) => r;/.test(src));
  t('reply-nested: 不再自己 push attempts', !/browserAttempt/.test(src), '还残留 browserAttempt');
}

// ── 5. bookkeep 真的把 tier 写进 trace ─────────────────────
console.log('\n== 5. trace 带 tier（P2-7 的数据源）==');
{
  const src = readFileSync(new URL('./lib/send-layer.mjs', import.meta.url), 'utf8');
  t('★ bookkeep 用 tierOf 算 tier', /tierOf\(result\)/.test(src));
  t('★ trace 事件里带 tier 字段', /\.\.\.\(tierOf\(result\) \? \{ tier: tierOf\(result\) \} : \{\}\)/.test(src));
  t('tierOf 已导出（可单测）', /export function tierOf/.test(src));
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);