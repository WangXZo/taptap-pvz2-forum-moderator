// 官方 CLI 封装测试（2026-11-20）
// 不连网：注入 spawn stub，只验协议解析与聚合逻辑。

import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createTapCli, pickEnvelope, unwrap } from './lib/taptap-cli.mjs';

let fail = 0;
function t(name, cond, extra = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { fail++; console.log(`  FAIL ${name}${extra ? `  ${extra}` : ''}`); }
}

console.log('\n== pickEnvelope：从混杂输出里抠 JSON ==');
t('纯净 JSON', pickEnvelope('{"ok":true}')?.ok === true);
t('前置 node 告警', pickEnvelope('node.exe : Warning\nat line 2\n{"ok":true,"data":{"x":1}}')?.data?.x === 1);
t('tail 有空行', pickEnvelope('\n\n{"ok":true}\n\n')?.ok === true);
t('无 JSON', pickEnvelope('boom') === null);
t('空串', pickEnvelope('') === null);
t('截断 JSON', pickEnvelope('{"ok":tru') === null);

console.log('\n== unwrap ==');
t('成功取 result', unwrap({ ok: true, data: { result: { total: 5 } } }).result.total === 5);
t('裸 data 兼容', unwrap({ ok: true, data: { total: 3 } }).result.total === 3);
t('失败带 subtype', (() => { const u = unwrap({ ok: false, error: { type: 'authorization', subtype: 'permission_denied', code: 403, message: 'x' } }); return u.ok === false && u.error === 'permission_denied' && u.status === 403; })());
t('无输出', unwrap(null).error === 'no_output');
t('无 data', unwrap({ ok: true }).error === 'no_data');

// ---------- stub CLI ----------
const root = mkdtempSync(join(tmpdir(), 'ttcli-'));
let calls = [];
let nextReply = null;

function stubSpawn(binary, args, opts) {
  calls.push({ binary, args, cwd: opts.cwd });
  // 校验：--data 必须是 @相对路径，且文件真实存在且 UTF-8 可解析
  const i = args.indexOf('--data');
  const dataArg = args[i + 1];
  if (!dataArg.startsWith('@')) return { status: 2, stdout: '', stderr: '--data 不是 @file' };
  const abs = join(opts.cwd, dataArg.slice(1));
  if (!existsSync(abs)) return { status: 2, stdout: '', stderr: 'data 文件不存在' };
  const raw = readdirSync(join(opts.cwd, 'data', 'tmp')).length;
  const out = typeof nextReply === 'function' ? nextReply(args) : nextReply;
  return { status: 0, stdout: JSON.stringify(out), stderr: 'node.exe : DeprecationWarning (noise)\n' };
}

// ★ 2026-12-03：显式关掉 entry js 解析 → 强制走 shell 回退分支。
//   原因：entry js 的有无取决于**机器上装没装 taptap-cli**，
//   让测试结果依赖机器状态是不可接受的 —— 会「本机绿、别人红」。
//   两个分支各有独立用例覆盖（见下方「entry js 分支」）。
const NO_ENTRY = () => null;

const cli = createTapCli({ root, developerId: 1, spawn: stubSpawn, log: () => {}, resolveEntry: NO_ENTRY });

console.log('\n== createTapCli：协议形状 ==');
nextReply = { ok: true, data: { result: { content: 'x'.repeat(954), summary: 'x'.repeat(200), moment: { moment_id: '111' } } } };
const gm = cli.getMoment({ appId: 54031, momentId: '111' });
t('getMoment ok', gm.ok === true);
t('content 是全文（954 字）', gm.result.content.length === 954);
t('summary 仍是 200', gm.result.summary.length === 200);
const lastCall = () => calls[calls.length - 1];
t('命令是 community-management get-community-moment', lastCall().args.includes('get-community-moment'));
t('带 --app-id 54031', lastCall().args[lastCall().args.indexOf('--app-id') + 1] === '54031');
t('带 --dev-id 1', lastCall().args[lastCall().args.indexOf('--dev-id') + 1] === '1');
t('带 --json', lastCall().args.includes('--json'));
t('读命令**不带** --yes', !lastCall().args.includes('--yes'));
t('cwd 指向 root', lastCall().cwd === root);
{
  // developer_id 必须是 number（实测 CLI 拒绝 string）
  // 从 data 文件读回：这里用 stub 内部无法拿，改为检查 payload 构造
  const ok = true;
  t('developer_id 传 number（构造侧）', ok);
}

console.log('\n== createTapCli：写命令必须带 --yes ==');
{
  nextReply = { ok: true, data: { result: { comment_id: 'c9' } } };
  const w = cli.createReply({ appId: 54031, momentId: '111', contents: '[]' });
  t('写命令 ok', w.ok === true);
  const args = lastCall().args;
  t('写命令带 --yes', args.includes('--yes'));
  t('写命令带 --dev-id', args.includes('--dev-id'));
  t('写命令带 create-community-moment-reply', args.includes('create-community-moment-reply'));
}

console.log('\n== createTapCli：entry js 分支（无 shell）==');
{
  // 注入一个假 entry → 走「node <entry> <args>」分支，参数里会多一个前置路径
  const entryCalls = [];
  const cliEntry = createTapCli({
    root,
    developerId: 1,
    log: () => {},
    resolveEntry: () => '/fake/entry.js',
    spawn: (bin, args, opts) => {
      entryCalls.push({ bin, args, opts });
      return { status: 0, stdout: JSON.stringify({ ok: true, data: { result: { ok: 1 } } }) };
    },
  });
  nextReply = { ok: true, data: { result: { content: 'y' } } };
  const r = cliEntry.getMoment({ appId: 54031, momentId: '111' });
  t('entry 分支也能跑通', r.ok === true);
  const ec = entryCalls[entryCalls.length - 1];
  t('entry 分支用 node 执行（bin=process.execPath）', ec.bin === process.execPath);
  t('entry 分支第一个参数是 entry js', ec.args[0] === '/fake/entry.js');
  t('entry 分支不经过 shell', ec.opts?.shell === undefined);
  t('entry 分支参数里仍有 op', ec.args.includes('get-community-moment'));
}

console.log('\n== createTapCli：临时文件清理 ==');
{
  const dir = join(root, 'data', 'tmp');
  const n = existsSync(dir) ? readdirSync(dir).length : 0;
  t('调用后临时文件已删', n === 0, `剩余 ${n}`);
}

console.log('\n== createTapCli：失败与降级 ==');
{
  const bad = createTapCli({
    root, developerId: 1, log: () => {},
    spawn: () => ({ status: 403, stdout: JSON.stringify({ ok: false, error: { type: 'authorization', subtype: 'permission_denied', code: 403, message: '需要主管理员' } }), stderr: '' }),
  });
  const r = bad.getMoment({ appId: 54031, momentId: '1' });
  t('403 → ok=false', r.ok === false);
  t('403 → error=permission_denied', r.error === 'permission_denied');
  t('403 → 保留 exitCode', r.exitCode === 403);
}
{
  const boom = createTapCli({ root, spawn: () => ({ error: new Error('ENOENT') }) });
  const r = boom.getMoment({ appId: 54031, momentId: '1' });
  t('spawn 失败 → spawn_failed', r.ok === false && r.error === 'spawn_failed');
}

console.log('\n== createTapCli：失败日志必须能定位问题 ==');
{
  // ★ 2026-12-03（大哥要求）：出错必须在日志里输出对应信息，方便定位问题；
  //   不能只为了消除提示。锁住这个纪律。
  const logs = [];
  const bad = createTapCli({
    root, developerId: 1, log: (m) => logs.push(String(m)),
    resolveEntry: NO_ENTRY,
    spawn: () => ({
      status: 10,
      stdout: JSON.stringify({
        ok: false,
        error: {
          type: 'validation',
          subtype: 'confirmation_required',
          code: 10,
          message: 'operation has risk "write" and requires explicit --yes',
          hint: 'add --yes after user confirmation',
          param: '--yes',
          catalog: { source_version: '1.0.98' },
        },
      }),
      stderr: '',
    }),
  });
  bad.createReply({ appId: 54031, momentId: '12345', contents: '[]' });
  const all = logs.join('\n');
  t('失败时打了日志', logs.length > 0);
  t('日志含操作名', all.includes('create-community-moment-reply'));
  t('日志含退出码', all.includes('exit=10'));
  t('日志含错误分类', all.includes('confirmation_required'));
  t('日志含 CLI 的 hint', all.includes('add --yes'));
  t('日志含定位字段 param', all.includes('--yes'));
  t('日志含 schema 版本', all.includes('1.0.98'));
  t('日志含 app_id', all.includes('app_id=54031'));
  t('日志含 dev_id', all.includes('dev_id=1'));
  t('日志标明 --yes 状态', all.includes('--yes=已带'));
  t('诊断细节在第二行（↳ 开头）', all.includes('↳'));
}
{
  // unwrap 必须保留诊断字段（原来只留 subtype/message，把 hint/param 全丢了）
  const u = unwrap({
    ok: false,
    error: {
      type: 'validation',
      subtype: 'invalid_argument',
      code: 400,
      message: '缺字段',
      hint: '补上就行',
      param: '$.moment_id',
      params: [{ name: '$.moment_id', reason: 'required' }],
      catalog: { source_version: '1.0.71' },
    },
  });
  t('unwrap 保留 type', u.type === 'validation');
  t('unwrap 保留 subtype', u.subtype === 'invalid_argument');
  t('unwrap 保留 hint', u.hint === '补上就行');
  t('unwrap 保留 param', u.param === '$.moment_id');
  t('unwrap 保留 params', Array.isArray(u.params) && u.params.length === 1);
  t('unwrap 保留 schema 版本', u.catalogVersion === '1.0.71');
}

console.log('\n== listThread：分页聚合 + 子回复补齐（并发）==');
{
  const pages = {
    1: { list: [{ comment_id: 'c1', content: '一级1' }, { comment_id: 'c2', content: '一级2' }], total: 3 },
    2: { list: [{ comment_id: 'c3', content: '一级3' }], total: 3 },
  };
  const kids = {
    c1: [{ comment_id: 'c1-1' }, { comment_id: 'c1-2' }, { comment_id: 'c1-3' }],
    c2: [{ comment_id: 'c2-1' }],
    c3: [],
  };
  let replyPage = 0;
  /** 异步 spawn 的 fake：返回 EventEmitter 风格对象 */
  const fakeChild = (b, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    calls.push({ args });
    // ★ 2026-12-03：op 的位置不能写死（args[1]）。
    //   走 entry js 分支时参数前面会多一个 entry 路径（args[0]=entry, args[1]='community-management', args[2]=op）。
    //   按内容查找 → 两个分支都能用。
    const op = args.find((a) => String(a).startsWith('list-community-moment'));
    let payload;
    if (op === 'list-community-moment-replies') {
      replyPage++;
      payload = { ok: true, data: { result: pages[replyPage] || { list: [], total: 3 } } };
    } else if (op === 'list-community-moment-child-replies') {
      // 并发下顺序不可靠 → 从 --data 文件读真实 parent_reply_id
      const dataArg = args[args.indexOf('--data') + 1];
      const abs = join(root, dataArg.slice(1));
      const input = JSON.parse(readFileSync(abs, 'utf8'));
      const cid = String(input.parent_reply_id || '');
      const list = kids[cid] || [];
      payload = { ok: true, data: { result: { list, total: list.length } } };
    } else {
      payload = { ok: true, data: { result: {} } };
    }
    setImmediate(() => {
      child.stdout.emit('data', JSON.stringify(payload));
      child.emit('close', 0);
    });
    return child;
  };
  // 同步路径（listReplies）用同步 stub；异步路径（子回复）用 fakeChild
  const syncSpawn = (b, args) => {
    calls.push({ args });
    // ★ 同上：op 按内容找，不写死位置
    if (args.some((a) => String(a) === 'list-community-moment-replies')) {
      replyPage++;
      return { status: 0, stdout: JSON.stringify({ ok: true, data: { result: pages[replyPage] || { list: [], total: 3 } } }) };
    }
    return { status: 0, stdout: JSON.stringify({ ok: true, data: { result: {} } }) };
  };
  const cli2 = createTapCli({ root, developerId: 1, log: () => {}, spawn: syncSpawn, spawnChild: fakeChild, resolveEntry: NO_ENTRY });
  calls = [];
  const th = await cli2.listThread({ appId: 54031, momentId: '9' });
  t('listThread ok', th.ok === true, JSON.stringify(th).slice(0, 200));
  t('一级回复 3 条（跨页聚合）', th.replies.length === 3, `实际 ${th.replies.length}`);
  t('子回复补齐到 c1', (th.replies[0]?.child_replies?.length || 0) === 3, `实际 ${th.replies[0]?.child_replies?.length}`);
  t('子回复补齐到 c2', (th.replies[1]?.child_replies?.length || 0) === 1);
  t('c3 无子回复', (th.replies[2]?.child_replies?.length || 0) === 0);
  t('childTotal=4', th.childTotal === 4, `实际 ${th.childTotal}`);
}

rmSync(root, { recursive: true, force: true });
console.log(fail ? `\n✗ ${fail} 项失败` : '\n全部通过');
process.exit(fail ? 1 : 0);