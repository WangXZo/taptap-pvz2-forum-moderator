// 回归：插件四通道接 CLI（v8 K5 / V8-5，2026-12-08）
//
// ## 锁住的口径
//
//   「插件四通道丢 CLI 实例 → 实际两级」→ **接 CLI，恢复三级降级链**（CLI → 接口 → 浏览器）。
//   四通道 = 发送层分派的四个 kind：**answer（一级回复）/ praise / summon / interact**。
//
// ## 为什么要单独一套
//
// 这个 bug **不会报错、不会红**：发送照样成功（降级到接口/浏览器），
// 只是①永远用不上最快的 CLI；②`tierStats` 里 cli 档恒为 0，
// 于是「CLI 到底能不能用」这件事**在数据上从来看不见**。
// 所以必须用「cli 是否真的被传下去」这条断言盯着。
//
// 跑：node scripts/test-plugin-cli.mjs

import { readFileSync } from 'node:fs';
import { createSendLayer } from './lib/send-layer.mjs';
import { tierStats } from './lib/channel.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const CONFIG = { reply: { signature: '「版主助手-小鲸鱼」' } };

// ── 1. 发送层：四个 kind 都把 cli 传给底层 ──────────────────
console.log('\n== 1. 四通道都收到 cli ==');
{
  const seen = {};
  const stub = (name) => async (a) => {
    seen[name] = a;
    return { ok: true, newCommentId: `ID_${name}`, detail: { newCommentId: `ID_${name}` } };
  };
  const layer = createSendLayer({
    replyOne: stub('answer'),
    sendPraise: stub('praise'),
    sendSummonReply: stub('summon'),
    sendInteractReply: stub('interact'),
  });
  const fakeCli = { __isCli: true, createReply: async () => ({ ok: true }), createChildReply: async () => ({ ok: true }) };
  const ctx = { config: CONFIG, state: { posts: {}, recentReplies: {} }, runner: null, log: () => {}, cli: fakeCli };

  const plans = [
    { kind: 'answer', postId: 'P', url: 'u', text: '答', done: { kind: 'replied', key: 'postId', value: 'P' } },
    { kind: 'praise', postId: 'P', url: 'u', text: '夸', commentId: 'c1', done: { kind: 'praise_reply', key: 'commentId', value: 'c1' } },
    { kind: 'summon', postId: 'P', url: 'u', text: '应', commentId: 'c2', done: { kind: 'summon_reply', key: 'commentId', value: 'c2' } },
    { kind: 'interact', postId: 'P', url: 'u', text: '接', commentId: 'c3', parentId: 'c3', playerKey: 'k', done: { kind: 'interact_reply', key: 'commentId', value: 'c3' } },
  ];
  for (const p of plans) await layer.send(p, ctx);

  for (const name of ['answer', 'praise', 'summon', 'interact']) {
    t(`${name} 通道收到 cli`, seen[name]?.cli === fakeCli, String(Boolean(seen[name]?.cli)));
  }
  t('四个通道全都被调用过', Object.keys(seen).length === 4, Object.keys(seen).join(','));
}

// ── 2. 不传 cli → 底层收到 null（对照：证明断言不是恒真）───
console.log('\n== 2. 对照：不传就没有 ==');
{
  const seen = {};
  const layer = createSendLayer({
    replyOne: async (a) => { seen.answer = a; return { ok: true, newCommentId: 'X' }; },
    sendPraise: async (a) => { seen.praise = a; return { ok: true, newCommentId: 'X' }; },
  });
  const ctx = { config: CONFIG, state: { posts: {}, recentReplies: {} }, runner: null, log: () => {} };
  await layer.send({ kind: 'answer', postId: 'P', url: 'u', text: 'a', done: { kind: 'replied', key: 'postId', value: 'P' } }, ctx);
  await layer.send({ kind: 'praise', postId: 'P', url: 'u', text: 'b', commentId: 'c', done: { kind: 'praise_reply', key: 'commentId', value: 'c' } }, ctx);
  t('不传 cli → answer 通道为 null', seen.answer?.cli == null, String(seen.answer?.cli));
  t('不传 cli → praise 通道为 null', seen.praise?.cli == null, String(seen.praise?.cli));
}

// ── 3. 生产接线：plugin-runner 与 worker 都把 cli 接上了 ────
console.log('\n== 3. 生产接线（静态锁）==');
{
  const runner = readFileSync(new URL('./lib/plugin-runner.mjs', import.meta.url), 'utf8');
  t('★ plugin-runner 接受 cli 参数', /cli\s*=\s*null/.test(runner) && /@param.*o\.cli/.test(runner));
  t('★ plugin-runner 把 cli 传进 layer.send', /layer\.send\(plan,\s*\{[^}]*cli\s*\}/.test(runner));

  const worker = readFileSync(new URL('./workers/send-worker.mjs', import.meta.url), 'utf8');
  t('★ worker 建了自己的 CLI', /createTapCli\(/.test(worker));
  t('★ worker 把 cli 传给 send', /cli,\s*\n\s*log:/.test(worker) || /cli\s*,/.test(worker));
  t('worker 建不出 CLI 时返回 null（不阻断发送）', /catch\s*\{[\s\S]{0,40}return null/.test(worker));
  t('worker ready 消息带 hasCli（可观测）', /hasCli:\s*Boolean\(cli\)/.test(worker));

  const collect = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('★ collect 把 getTapCli() 传给 runPluginPlans', /runPluginPlans\(\{[\s\S]{0,900}?cli:\s*getTapCli\(\)/.test(collect));
}

// ── 4. 降级链顺序没被改坏（CLI → 接口 → 浏览器）────────────
console.log('\n== 4. 三级顺序 ==');
{
  const nested = readFileSync(new URL('./lib/reply-nested.mjs', import.meta.url), 'utf8');
  t('楼中楼：CLI 分支在接口分支之前', nested.indexOf('cli:') < nested.indexOf('api: async ()'));
  t('楼中楼：opencli 早退在 CLI 之后（CLI 不依赖 opencli）', nested.indexOf('cli:') < nested.indexOf("stage: 'opencli_missing'"));
  const rep = readFileSync(new URL('./lib/replier.mjs', import.meta.url), 'utf8');
  t('一级回复：CLI 分支在接口分支之前', rep.indexOf('cli:') < rep.indexOf('api: async ()'));
}

// ── 5. tierStats 能看到 cli 档（可观测性）──────────────────
console.log('\n== 5. 降级统计能看到 cli ==');
{
  const st = tierStats([
    { tier: 'cli', ok: true },
    { tier: 'cli', ok: false },
    { tier: 'api', ok: true },
  ]);
  t('tierStats 统计出 cli 档', st && (JSON.stringify(st).includes('cli')), JSON.stringify(st));
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);