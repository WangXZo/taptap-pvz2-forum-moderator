/**
 * test-prune-flags.mjs —— `data/replied/*.flag` 批量清理回归
 *
 * ## 为什么要有
 *
 * `data/replied/` 是「这个加好友帖已经回过了」的**凭据**，原来**只增不减**
 * （2026-12-02 实测积了 133 个）。加好友帖时效很短，老 flag 只占目录、拖慢 readdir。
 *
 * 但**不能全删** —— flag 是防「同一帖回两遍」的唯一凭据（跨进程可靠）。
 * 删太早 → 那帖又被扫到时会**重复回复玩家**。所以按天数清，默认 30 天
 * （远大于任何加好友帖的生命周期）。
 */
import { mkdtemp, mkdir, writeFile, readdir, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pruneFlags, claimReply, hasReplied } from './lib/mod-seen.mjs';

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

const dir = await mkdtemp(join(tmpdir(), 'pvz2-flags-'));
const repliedDir = join(dir, 'replied');
await mkdir(repliedDir, { recursive: true });

console.log('\n=== ① 目录不存在 → 不抛，返回 0 ===');
{
  const r = await pruneFlags({ dataDir: join(dir, 'nope') });
  t('返回 {removed:0, kept:0}', r.removed === 0 && r.kept === 0, JSON.stringify(r));
}

console.log('\n=== ② 按 mtime 区分新旧 ===');
{
  const now = Date.now();
  const day = 86400000;
  // 3 个旧（40 天前）+ 2 个新（今天）
  for (const id of ['old1', 'old2', 'old3']) {
    const p = join(repliedDir, `${id}.flag`);
    await writeFile(p, 'pid\ttime\n', 'utf8');
    const old = (now - 40 * day) / 1000;
    await utimes(p, old, old);
  }
  for (const id of ['new1', 'new2']) {
    await writeFile(join(repliedDir, `${id}.flag`), 'pid\ttime\n', 'utf8');
  }
  // 一个非 flag 文件，不该被碰
  await writeFile(join(repliedDir, 'keep.txt'), 'x', 'utf8');

  const before = (await readdir(repliedDir)).length;
  const r = await pruneFlags({ dataDir: dir, keepDays: 30, now });
  const left = (await readdir(repliedDir)).sort();

  t('清掉 3 个（40 天前的）', r.removed === 3, String(r.removed));
  t('留下 2 个（今天的）', r.kept === 2, String(r.kept));
  t('新的还在', left.includes('new1.flag') && left.includes('new2.flag'), JSON.stringify(left));
  t('旧的没了', !left.includes('old1.flag'), JSON.stringify(left));
  t('非 .flag 文件不受影响', left.includes('keep.txt'), JSON.stringify(left));
  t('总数 6 → 3', before === 6 && left.length === 3, `${before} → ${left.length}`);
}

console.log('\n=== ③ keepDays 可调（0 天 = 全清）===');
{
  const r = await pruneFlags({ dataDir: dir, keepDays: 0, now: Date.now() });
  t('keepDays=0 → 把剩余 2 个也清掉', r.removed === 2, String(r.removed));
  const left = (await readdir(repliedDir)).filter((f) => f.endsWith('.flag'));
  t('已无 flag', left.length === 0, JSON.stringify(left));
}

console.log('\n=== ④ 清理不影响「已回复」凭据的正确性 ===');
{
  // 回滚语义：刚 claim 的 flag 不会被立刻清掉（mtime 是现在）
  const c = await claimReply({ dataDir: dir, momentId: 'M1' });
  t('claim 成功', c.ok === true, JSON.stringify(c));
  await pruneFlags({ dataDir: dir, keepDays: 30, now: Date.now() });
  t('★ 刚 claim 的凭据仍在（不会被误清）', (await hasReplied({ dataDir: dir, momentId: 'M1' })) === true, 'false');
}

await rm(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');