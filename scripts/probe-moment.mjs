#!/usr/bin/env node
// TapTap 帖子只读探针：按帖子 id 打印详情（taptap-cli 全文 + 配图元信息），可选带全量评论。
// 只读：不发帖、不写业务数据（taptap-cli 会在 data/tmp 下生成临时请求文件）。
//
// 用法：
//   node scripts/probe-moment.mjs <momentId>
//   node scripts/probe-moment.mjs <momentId> --comments
import { createTapCli } from './lib/taptap-cli.mjs';
import { loadConfig, SKILL_ROOT } from './lib/paths.mjs';

const momentId = process.argv[2];
const withComments = process.argv.includes('--comments');
if (!momentId || momentId.startsWith('--')) {
  console.error('用法：node scripts/probe-moment.mjs <momentId> [--comments]');
  process.exit(2);
}

const config = await loadConfig();
const appId = String(config?.appId ?? '54031');
const cli = createTapCli({
  binary: config?.taptapCli?.binary || 'taptap-cli',
  root: SKILL_ROOT,
  developerId: Number(config?.taptapCli?.developerId ?? 1),
  timeoutMs: Number(config?.taptapCli?.timeoutMs ?? 30000),
  log: () => {},
});

const r = await cli.getMoment({ appId, momentId });
if (!r.ok) {
  console.log('getMoment FAILED:', JSON.stringify(r).slice(0, 500));
  process.exit(1);
}
const m = r.result || {};
const mm = m.moment || m;
console.log('=== 标题 ===');
console.log(mm.title || m.title || '');
console.log('\n=== 作者/时间 ===');
console.log(JSON.stringify(mm.author || m.author || {}));
console.log('created_time:', mm.created_time, mm.created_time ? new Date(mm.created_time * 1000).toLocaleString('zh-CN') : '');
console.log('updated_time:', mm.updated_time, mm.updated_time ? new Date(mm.updated_time * 1000).toLocaleString('zh-CN') : '');
console.log('stats:', JSON.stringify(mm.stat || mm.stats || {}).slice(0, 300));
console.log('tags:', JSON.stringify(mm.topic || mm.topics || null).slice(0, 200));
console.log('\n=== 正文（content 原样）===');
console.log(String(m.content || mm.content || ''));
console.log('\n=== 图片 ===');
console.log(JSON.stringify(m.images || mm.images || []).slice(0, 1000));
console.log('\n=== 其它 keys ===');
console.log(Object.keys(m).join(','), '| moment keys:', Object.keys(mm).join(',').slice(0, 500));

if (withComments) {
  const t = await cli.listThread({ appId, momentId });
  console.log(`\n=== 讨论 total=${t.total} childTotal=${t.childTotal} ok=${t.ok} ===`);
  const clean = (s) => String(s || '').replace(/\[tapemoji=\d+\]\[\/tapemoji\]/g, '［表情］');
  for (const c of t.replies || []) {
    console.log(`\n[${c.comment_id}] ${c.author?.name}(${c.author?.user_id}) ${new Date((c.created_time || 0) * 1000).toLocaleString('zh-CN')}`);
    console.log(clean(c.content));
    if (c.reply_to) console.log(`  ↳回复@${c.reply_to.name}`);
    for (const k of c.child_replies || c.child_posts || []) {
      console.log(`   └ [${k.comment_id}] ${k.author?.name}(${k.author?.user_id}) ${new Date((k.created_time || 0) * 1000).toLocaleString('zh-CN')}`);
      console.log('     ' + clean(k.content));
      if (k.reply_to) console.log(`     ↳回复@${k.reply_to.name}`);
    }
  }
}
