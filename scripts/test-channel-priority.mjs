// 回归：通道优先级（大哥 2026-11-27 定稿的全局约束）
//
// > 「所有各个操作流程中，应优先使用 taptap CLI，其次使用接口，
// >  最后兜底使用通过 OpenCLI 使用浏览器。」
//
// 这套测试锁住三件事：
//   ① 降级顺序必须是 CLI → 接口 → 浏览器（不许颠倒）
//   ② CLI 失败不重试、直接降级，且记录原因
//   ③ 关键操作确实接上了 CLI（发楼中楼 / 发一级回复 / 拉 feed / 拉详情）

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTierFallback, tierStats, TIER_PRIORITY_NOTE } from './lib/channel.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(resolve(HERE, rel), 'utf8');

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

/** 去掉注释再查（避免把警示注释当成实现） */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

console.log('=== ① 降级顺序：CLI → 接口 → 浏览器 ===');
{
  const calls = [];
  const r = await withTierFallback({
    op: 'test',
    tiers: {
      cli: () => {
        calls.push('cli');
        return { ok: false, error: 'no_scope' };
      },
      api: () => {
        calls.push('api');
        return { ok: false, error: 'waf' };
      },
      browser: () => {
        calls.push('browser');
        return { ok: true, stage: 'ui_sent' };
      },
    },
    log: () => {},
  });
  t('顺序是 cli → api → browser', JSON.stringify(calls) === JSON.stringify(['cli', 'api', 'browser']), calls.join(','));
  t('最终成功在 browser', r.ok === true && r.tier === 'browser');
  t('记录了 3 次尝试', r.attempts.length === 3);
  t('CLI 失败原因被记录', r.attempts[0].error === 'no_scope');
}

console.log('\n=== ② CLI 成功时不该碰后面两级 ===');
{
  const calls = [];
  const r = await withTierFallback({
    op: 'test',
    tiers: {
      cli: () => {
        calls.push('cli');
        return { ok: true, result: { id: 'C1' } };
      },
      api: () => {
        calls.push('api');
        return { ok: true };
      },
      browser: () => {
        calls.push('browser');
        return { ok: true };
      },
    },
    log: () => {},
  });
  t('只用 CLI', calls.length === 1 && calls[0] === 'cli');
  t('tier=cli', r.tier === 'cli');
  t('拿到 CLI 结果', r.result?.result?.id === 'C1', JSON.stringify(r.result));
}

console.log('\n=== ③ CLI 抛异常也降级（不整体崩）===');
{
  const calls = [];
  const r = await withTierFallback({
    op: 'test',
    tiers: {
      cli: () => {
        calls.push('cli');
        throw new Error('spawn EPERM');
      },
      api: () => {
        calls.push('api');
        return { ok: true };
      },
      browser: () => {
        calls.push('browser');
        return { ok: true };
      },
    },
    log: () => {},
  });
  t('CLI 抛异常 → 降级到 api 成功', r.ok === true && r.tier === 'api');
  t('异常被记录', r.attempts[0].error.includes('EPERM'));
}

console.log('\n=== ④ 某级未实现 → 跳过（不算失败）===');
{
  const r = await withTierFallback({
    op: 'test',
    tiers: { api: () => ({ ok: true }) },
    log: () => {},
  });
  t('CLI 未实现 → skipped', r.attempts[0].skipped === true);
  t('落到 api 成功', r.tier === 'api');
}

console.log('\n=== ⑤ 三级全失败 → ok:false 且带完整原因 ===');
{
  const r = await withTierFallback({
    op: 'test',
    tiers: {
      cli: () => ({ ok: false, error: 'a' }),
      api: () => ({ ok: false, error: 'b' }),
      browser: () => ({ ok: false, error: 'c' }),
    },
    log: () => {},
  });
  t('ok=false', r.ok === false);
  t('错误串含三级', r.error.includes('cli:a') && r.error.includes('api:b') && r.error.includes('browser:c'));
}

console.log('\n=== ⑥ 统计：降级率看得见 ===');
{
  const st = tierStats([
    { tier: 'cli' }, { tier: 'cli' }, { tier: 'api' }, { tier: 'browser' }, { tier: '' },
  ]);
  t('统计各通道次数', st.cli === 2 && st.api === 1 && st.browser === 1 && st.failed === 1, JSON.stringify(st));
}

console.log('\n=== ⑦ 代码层面：关键操作确实接了 CLI ===');
{
  const cliSrc = stripComments(read('./lib/taptap-cli.mjs'));
  t('CLI 有 createReply（发一级回复）', /create-community-moment-reply['"]/.test(cliSrc));
  t('CLI 有 createChildReply（发楼中楼）', /create-community-moment-reply-child['"]/.test(cliSrc));
  t('CLI 有 listMoments（拉 feed）', /list-community-moments['"]/.test(cliSrc));
  t('CLI 有 getMoment（帖子详情）', /get-community-moment['"]/.test(cliSrc));

  const nestedSrc = stripComments(read('./lib/reply-nested.mjs'));
  t('发楼中楼默认走 auto（不是 ui 优先）', /via\s*=\s*'auto'/.test(nestedSrc));
  t('发楼中楼接了 CLI', nestedSrc.includes('createChildReply'));
  // ★ 2026-11-27：CLI/接口两级已收拢到统一降级层（lib/channel.mjs 的 withTierFallback），
  //   日志文案随之改成「走接口失败 → 降级」，不再有字面「降级到接口」。
  //   所以这里改成**查结构**（有没有统一降级层 + 有没有 api 这一级），而不是查文案。
  t(
    'CLI 失败会降级到接口',
    /withTierFallback/.test(nestedSrc) && /\bapi:\s*async/.test(nestedSrc),
    '应走 withTierFallback 且注册了 api 级'
  );

  const threadSrc = stripComments(read('./lib/thread-source.mjs'));
  t('拉评论 CLI 优先', threadSrc.includes('cli.listThread'));
  t('拉评论可降级旧接口', threadSrc.includes('legacyList'));

  // 文档口径
  t('channel.mjs 写明优先级', TIER_PRIORITY_NOTE.includes('CLI') && TIER_PRIORITY_NOTE.includes('浏览器'));
}

console.log('\n=== ⑧ 通道优先级没有在别处被反转 ===');
{
  // 发楼中楼：不许再把 via 默认成 'ui'
  const nestedSrc = stripComments(read('./lib/reply-nested.mjs'));
  t('replyToComment 的 via 默认值不是 ui', !/via\s*=\s*'ui'/.test(nestedSrc));
}

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');