// 发布产物**依赖完整性**的回归（★ 2026-11-30 独立质检新增）
//
// ## 为什么要这个用例
//
// `publish-repo.mjs` 的 DEFAULT_FILES 是**手写白名单**。漏发一个「被生产代码 import 的模块」→
//   发布物在别人机器上 import 就炸（ERR_MODULE_NOT_FOUND）→ **整个 skill 起不来**，
//   而发布过程**不会报错**（体检①只是 ⚠️ 警告，CI 照样绿灯）。
//
// 实测踩到过：v6 整改新增了 9 个 lib 模块（self-heal / post-stop / post-delta /
//   human-owned / lib-lookup / self-correct / inspect-report / feed-cli / channel），
//   全都没进白名单 → collect.mjs / http.mjs / replier.mjs / reply-nested.mjs 全部 import 不着。
//
// 这个用例把「漏了会炸」变成「CI 当场红」。
//
// 跑：node scripts/test-publish-deps.mjs

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrokenPublishDeps } from './publish-repo.mjs';

// ⚠️ 用 fileURLToPath 推导根目录（不要用 import.meta.dirname：Node 20.11 才有）
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

let passed = 0;
let failed = 0;
function t(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${extra ? `  ${extra}` : ''}`);
  }
}

/** 从 publish-repo.mjs 里抠出 DEFAULT_FILES */
function defaultFiles() {
  const src = read('scripts/publish-repo.mjs');
  const m = src.match(/const\s+DEFAULT_FILES\s*=\s*\[([\s\S]*?)\n\];/);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
}

console.log('\n== ① 当前白名单：发布产物依赖必须完整 ==');
{
  const files = defaultFiles();
  const broken = await findBrokenPublishDeps(files);
  t(
    '发布产物不缺任何被 import 的本地模块',
    broken.length === 0,
    broken.map((b) => `${b.dep} ← ${b.users.join(',')}`).join(' | ')
  );
}

console.log('\n== ② 负向验证：把某个模块从清单里拿掉 → 必须被抓出来 ==');
{
  const files = defaultFiles();
  const victim = 'scripts/lib/channel.mjs';
  t('样本模块在清单里（前提）', files.includes(victim));
  const broken = await findBrokenPublishDeps(files.filter((f) => f !== victim));
  const hit = broken.find((b) => b.dep === victim);
  t('漏发 channel.mjs 会被抓出来', Boolean(hit));
  t('并报出谁在依赖它（replier/reply-nested）', Boolean(hit?.users?.length), JSON.stringify(hit?.users));
}

console.log('\n== ③ 负向验证：漏发 self-heal.mjs（collect.mjs 依赖）==');
{
  const files = defaultFiles();
  const victim = 'scripts/lib/self-heal.mjs';
  const broken = await findBrokenPublishDeps(files.filter((f) => f !== victim));
  const hit = broken.find((b) => b.dep === victim);
  t('漏发 self-heal.mjs 会被抓出来', Boolean(hit));
  t('并报出依赖方 collect.mjs', hit?.users?.includes('scripts/collect.mjs') === true, JSON.stringify(hit?.users));
}

console.log('\n== ④ v6 整改新增的 9 个模块必须在白名单里 ==');
{
  const files = defaultFiles();
  const NEW = [
    'scripts/lib/self-heal.mjs',
    'scripts/lib/post-stop.mjs',
    'scripts/lib/post-delta.mjs',
    'scripts/lib/human-owned.mjs',
    'scripts/lib/lib-lookup.mjs',
    'scripts/lib/self-correct.mjs',
    'scripts/lib/inspect-report.mjs',
    'scripts/lib/feed-cli.mjs',
    'scripts/lib/channel.mjs',
  ];
  for (const f of NEW) t(`白名单含 ${f}`, files.includes(f));
}

console.log('\n== ⑤ 新增回归用例必须在发布清单里（不发布 = clone 后 CI 跑不到）==');
{
  const files = defaultFiles();
  const tests = readdirSync(join(ROOT, 'scripts')).filter((f) => /^test-.*\.mjs$/.test(f));
  const missing = tests.filter((f) => !files.includes(`scripts/${f}`));
  t(`全部 ${tests.length} 套测试都在发布清单里`, missing.length === 0, `缺: ${missing.join(', ')}`);
}

console.log('\n== ⑥ npm test 必须覆盖磁盘上所有测试 ==');
{
  const pkg = JSON.parse(read('package.json'));
  const script = pkg.scripts?.test || '';
  t('npm test 用的是「扫目录的 runner」（加测试文件即自动进 CI，不用改清单）', /run-all-tests\.mjs/.test(script), script);
  // runner 的发现逻辑：扫 scripts/ 下全部 test-*.mjs
  const { listTestFiles } = await import('./run-all-tests.mjs');
  const onDisk = readdirSync(join(ROOT, 'scripts')).filter((f) => /^test-.*\.mjs$/.test(f));
  const found = listTestFiles();
  t(`runner 能发现磁盘上的全部 ${onDisk.length} 套测试`, found.length === onDisk.length, `runner 发现 ${found.length}`);
  const notFound = onDisk.filter((f) => !found.includes(f));
  t('没有测试被 runner 漏掉', notFound.length === 0, notFound.join(', '));
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed) process.exitCode = 1;
