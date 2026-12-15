/**
 * test-qa-github.mjs —— 协作线 gh 通道回归
 *
 * 为什么专门建这套：**这条线此前一个测试都没有**。
 * 结果是 `gh api` 的参数拼接错了一个多月，外界表现为
 *   读 → 「gh: Not Found (HTTP 404)」
 *   写 → 「unknown flag: --method PUT contents/...」
 * 而合并每次都显示「写回 github-main：新增 0，跳过 191」——
 * 看起来像「没变化」，实际是**跨设备协作从来没通过**。
 *
 * 根因（N11，2026-12-01 修）：把 `GET ${path}` / `--method ${m} ${path}`
 * 拼成**一个 argv 元素**，execFileSync 原样交给 gh：
 *   · `gh api "GET repos/..."`  → gh 把 "GET repos/..." 当 endpoint → 404
 *   · `gh api "--method PUT ..."` → gh 把它当 flag → unknown flag
 * 正确形态：`gh api <endpoint> [--method M] [--input -]`
 */
import { execFileSync } from 'node:child_process';
import { createGithubRemote } from './lib/qa-github.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fails.push(`${name}${extra !== undefined ? ` → ${extra}` : ''}`);
    console.log(`  ✗ ${name}${extra !== undefined ? ` → ${extra}` : ''}`);
  }
};

/** 记录调用、返回预设 JSON 的假 runner */
function mkRunner(reply) {
  const calls = [];
  const runner = (args, opts) => {
    calls.push({ args, hasInput: Boolean(opts && opts.input), input: opts && opts.input });
    return JSON.stringify(typeof reply === 'function' ? reply(args) : reply);
  };
  return { runner, calls };
}

const cfg = { owner: 'WangXZo', repo: 'taptap-pvz2-forum-moderator', access: 'gh-cli', defaultBranch: 'main' };

console.log('\n=== ① 参数形态：endpoint 必须是独立 argv 元素 ===');
{
  const { runner, calls } = mkRunner({ object: { sha: 'deadbeef' } });
  const r = createGithubRemote(cfg, { runner });
  await r.getRefSha('main');
  const args = calls[0].args;
  t('第一个参数是 api 子命令', args[0] === 'api', JSON.stringify(args));
  // ★ 2026-12-04 修正：endpoint 必须带 `repos/{owner}/{repo}` 前缀。
  //   原来这里断言的是**错的**形态（`git/ref/heads/main`，没有前缀），
  //   于是「测试全绿 + 功能全坏」—— 跨设备协作线至今从未通过。
  //   实测：`gh api git/ref/heads/main` → 404；带前缀 → 200。
  t(
    'endpoint 带 repos/{owner}/{repo} 前缀',
    args[1] === 'repos/WangXZo/taptap-pvz2-forum-moderator/git/ref/heads/main',
    JSON.stringify(args[1])
  );
  t('GET 不写 "GET " 前缀', !args.some((a) => /^GET\s/.test(String(a))), JSON.stringify(args));
  t('GET 不带 --method', !args.includes('--method'), JSON.stringify(args));
}

console.log('\n=== ② PUT 形态：--method 与值必须分开 ===');
{
  const { runner, calls } = mkRunner({ content: { sha: 'newsha', path: 'qa/entries/a.md' } });
  const r = createGithubRemote(cfg, { runner });
  const res = await r.writeEntry('qa/entries/a.md', '正文', { sha: 'oldsha' });
  const args = calls[0].args;
  t('写成功', res.ok === true, JSON.stringify(res));
  t(
    'endpoint 独立且带 repo 前缀',
    args[1] === 'repos/WangXZo/taptap-pvz2-forum-moderator/contents/qa/entries/a.md',
    JSON.stringify(args[1])
  );
  t('--method 是独立 flag', args.includes('--method'), JSON.stringify(args));
  t('--method 后面紧跟 PUT（不是拼成一串）', args[args.indexOf('--method') + 1] === 'PUT', JSON.stringify(args));
  t('没有任何元素把 --method 和路径拼在一起', !args.some((a) => /--method\s+\S+\s+\S+/.test(String(a))), JSON.stringify(args));
  t('--input 与 - 分开两个元素', args.includes('--input') && args[args.indexOf('--input') + 1] === '-', JSON.stringify(args));
  t('body 走 stdin 而不是命令行', calls[0].hasInput === true && /"content"/.test(calls[0].input), calls[0].input?.slice(0, 60));
}

console.log('\n=== ②b 所有 endpoint 都必须带 repo 前缀（防再犯）===');
{
  // 逐个方法过一遍，抓出「某个方法忘了加前缀」的漏网
  const { runner, calls } = mkRunner((args) => {
    const ep = String(args[1] || '');
    if (ep.includes('/git/ref/heads/')) return { object: { sha: 'sha1' } };
    if (ep.includes('/git/trees/')) return { tree: [] };
    if (ep.includes('/contents/')) return { content: Buffer.from('x').toString('base64'), sha: 's9', path: 'p' };
    if (ep.includes('/branches')) return [{ name: 'main' }];
    return {};
  });
  const r = createGithubRemote(cfg, { runner });
  await r.getRefSha('main');
  await r.probe();
  await r.listEntries('main');
  await r.readEntry('qa/entries/a.md', 'main');
  await r.listBranches();
  const bad = calls.filter((c) => !String(c.args[1] || '').startsWith('repos/WangXZo/taptap-pvz2-forum-moderator/'));
  t('每个调用的 endpoint 都带 repo 前缀', bad.length === 0, JSON.stringify(bad.map((b) => b.args[1])));
}

console.log('\n=== ③ 只读接口的路径与回读 ===');
{
  const { runner, calls } = mkRunner((args) => {
    const ep = args[1] || '';
    if (ep.includes('/git/ref/')) return { object: { sha: 'sha1' } };
    if (ep.includes('/git/trees/')) {
      return {
        tree: [
          { type: 'blob', path: 'qa/entries/a.md', sha: 's1', size: 10 },
          { type: 'blob', path: 'qa/entries/b.txt', sha: 's2', size: 10 },
          { type: 'tree', path: 'qa/entries/sub', sha: 's3', size: 0 },
        ],
      };
    }
    if (ep.includes('/contents/')) {
      return { content: Buffer.from('条目正文', 'utf8').toString('base64'), sha: 's9', path: 'qa/entries/a.md' };
    }
    return {};
  });
  const r = createGithubRemote(cfg, { runner });

  const list = await r.listEntries('main');
  // 树里共 3 项：a.md（要）/ b.txt（非 md，不要）/ sub（目录 blob? 不，是 tree，不要）
  t('listEntries 只取 .md blob（排除目录与非 md）', list.length === 1 && list[0].path === 'qa/entries/a.md', JSON.stringify(list));

  const rd = await r.readEntry('qa/entries/a.md', 'main');
  t('readEntry 解出正文', rd?.content === '条目正文', rd?.content);
  const rdCall = calls.find((c) => String(c.args[1]).includes('/contents/'));
  t('readEntry 带 ref 参数', /[?&]ref=main/.test(String(rdCall?.args[1])), rdCall?.args[1]);
}

console.log('\n=== ④ 失败形态：不可用不该抛异常 ===');
{
  const r = createGithubRemote({ owner: '', repo: '' }, { runner: () => '{}' });
  t('没配 owner/repo → available=false', r.available === false, r.available);
  t('listEntries 退化为空数组（不抛）', Array.isArray(await r.listEntries()), 'ok');

  // 上传失败时 writeEntry 返回 ok:false 而不是抛
  const boom = createGithubRemote(cfg, {
    runner: () => {
      throw Object.assign(new Error('boom'), { status: 409 });
    },
  });
  const w = await boom.writeEntry('qa/entries/x.md', 'x', {});
  t('写入冲突 → {ok:false, conflict:true}（不抛）', w.ok === false && w.conflict === true, JSON.stringify(w));
}

console.log('\n=== ⑥ 连通性探针 probe（区分「远端真的空」和「通道坏了」）===');
{
  // 为什么必须有：getRefSha/listEntries 都吞错 → 「404/EPERM」和「远端空」同形，
  //   合并于是把全部本地条目算成「新增」（实测「新增 189」，远端其实有 189 条）。
  const { runner, calls } = mkRunner({ object: { sha: 'abc1234' } });
  const r = createGithubRemote(cfg, { runner });
  const pr = await r.probe();
  t('probe 成功 → ok=true 且带 sha', pr.ok === true && pr.sha === 'abc1234', JSON.stringify(pr));
  t('probe 走 ref 端点', String(calls[0].args[1]).includes('/git/ref/heads/'), calls[0].args[1]);

  const boom = createGithubRemote(cfg, {
    runner: () => {
      throw Object.assign(new Error('spawnSync gh EPERM'), { status: null });
    },
  });
  const pr2 = await boom.probe();
  t('probe 失败 → ok=false 且带出 error（不吞）', pr2.ok === false && /EPERM/.test(String(pr2.error)), JSON.stringify(pr2));
  t('getRefSha 仍返回 null（保持原有调用方兼容）', (await boom.getRefSha('main')) === null, 'null');
}

console.log('\n=== ⑤ 真实 gh 冒烟（QA_GH_LIVE=1 才跑，防再静默 404）===');
if (process.env.QA_GH_LIVE === '1') {
  // ⚠️ 先探环境：DSH 沙盒会拦 node 的 spawn（`spawnSync gh EPERM`），
  //    那是**环境限制**，不是代码缺陷 —— 生产进程脱离沙盒跑，不受影响。
  //    不能把「跑不了」误报成「测试失败」，否则这条冒烟永红、就被删了。
  let canSpawn = false;
  try {
    execFileSync('gh', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    canSpawn = true;
  } catch {
    canSpawn = false;
  }
  if (!canSpawn) {
    console.log('  (环境限制：沙盒拦截 node spawn → 真实 gh 冒烟改由 pwsh 手工执行，例如：');
    console.log('   gh api "repos/WangXZo/taptap-pvz2-forum-moderator/git/ref/heads/main")');
  } else {
    const r = createGithubRemote(cfg, {});
    const sha = await r.getRefSha('main');
    t('真实 gh 能取到 main 的 sha（不再是 404）', /^[0-9a-f]{7,40}$/.test(String(sha || '')), String(sha));
    const entries = await r.listEntries('main');
    // ★ 必须是「真列出东西」，不能拿「空数组也算 Array」糊过去（假阳性）
    t('真实 gh 能列出远端条目（count > 0）', entries.length > 0, `count=${entries.length}`);
  }
} else {
  console.log('  (跳过：设置 QA_GH_LIVE=1 可跑真实 gh；沙盒内 spawn 会被拦)');
}

console.log('\n=== ⑨ 写回前必须脱敏（真实昵称不得进远端历史）===');
{
  const { runner, calls } = mkRunner({ content: { sha: 'newsha', path: 'qa/entries/x.md' } });
  const r = createGithubRemote(cfg, { runner });
  const raw = ['---', 'id: q-气笑了', 'question: 气笑了。', 'author: 某玩家', 'signature: 某玩家', '---', '', '## 要点', '- [65%] 在吗在吗？'].join('\n');
  const res = await r.writeEntry('qa/entries/q-气笑了.md', raw, {});
  t('writeEntry 成功', res.ok === true, JSON.stringify(res));
  const put = calls.find((c) => c.hasInput);
  t('PUT 带 body', Boolean(put));
  if (put) {
    const body = JSON.parse(String(put.input || '{}'));
    const sent = Buffer.from(String(body.content || ''), 'base64').toString('utf8');
    t('🔴 真实昵称没有进远端', !sent.includes('某玩家'), sent.slice(0, 120));
    // 昵称经 maskValue → 首字 + 6 个 * + 尾字（换样例值时必须同步这条期望）
    t('已替换成遮罩形式', sent.includes('某******家'), sent.slice(0, 120));
    t('signature 行被整行去掉（内部字段）', !/signature/.test(sent), sent.slice(0, 160));
  }
}

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');
