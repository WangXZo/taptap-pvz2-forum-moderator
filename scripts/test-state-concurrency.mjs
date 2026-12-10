// 验证：并发写 state 不丢数据（这是帖级并发的前提）
//
// 背景：原来 collect 每次「load 整份快照 → 改 → save 整份快照」。
//   5 个帖并发就变成：各自 load 同一份旧快照 → 各改各的 → 各存整份
//   → 后写的覆盖先写的 → **丢 4 个帖的状态**。
//   历史真发生过的同类事故：state.json 被冲掉，丢了 172 条移除记录。
//
// 本测试模拟 5 个并发 worker 各自写自己那条帖，验证 5 条全部保留。

import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState, saveState, saveStateMerged, withStateLock } from './lib/state.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const dir = await mkdtemp(join(tmpdir(), 'state-conc-'));
const file = join(dir, 'state.json');

// 初始：5 条帖都是 pending
const init = { version: 2, posts: {}, runs: [] };
for (let i = 1; i <= 5; i++) init.posts[`P${i}`] = { title: `帖${i}`, status: 'pending' };
await saveState(file, init);

console.log('=== ① 合并写：5 个并发 worker 各写自己那条 ===');
// 模拟真实的 runOnce：每个 worker 先 load（拿到**同一份旧快照**），再改，再合并写
await Promise.all(
  [1, 2, 3, 4, 5].map((i) =>
    (async () => {
      const st = await loadState(file); // ← 都拿到同一份旧快照（这就是危险源）
      st.posts[`P${i}`] = { ...st.posts[`P${i}`], status: 'replied', replyText: `回复${i}` };
      await withStateLock(file, () =>
        saveStateMerged(file, st, { postIds: [`P${i}`], globals: [] })
      );
    })()
  )
);

const after = await loadState(file);
const allReplied = [1, 2, 3, 4, 5].every((i) => after.posts[`P${i}`]?.status === 'replied');
const textsOk = [1, 2, 3, 4, 5].every((i) => after.posts[`P${i}`]?.replyText === `回复${i}`);
t('5 条并发写全部保留（没有互相覆盖）', allReplied, `实际 ${JSON.stringify(Object.fromEntries([1,2,3,4,5].map(i=>[`P${i}`, after.posts[`P${i}`]?.status])))}`);
t('每条帖的 replyText 都是自己的（没有串写）', textsOk);

console.log('\n=== ② 对照：整份覆盖写会丢数据（证明这个测试有意义）===');
await saveState(file, init);
await Promise.all(
  [1, 2, 3, 4, 5].map((i) =>
    (async () => {
      const st = await loadState(file);
      st.posts[`P${i}`] = { ...st.posts[`P${i}`], status: 'replied' };
      // 故意用**整份覆盖**（这是修复前的行为）
      await withStateLock(file, () => saveState(file, st));
    })()
  )
);
const broken = await loadState(file);
const brokenCount = [1, 2, 3, 4, 5].filter((i) => broken.posts[`P${i}`]?.status === 'replied').length;
t('整份覆盖确实会丢（<5 条变 replied）', brokenCount < 5, `实际保留 ${brokenCount}/5`);

console.log('\n=== ③ 全局字段能合并写 ===');
await saveState(file, { version: 2, posts: { P1: { status: 'pending' } }, runs: [] });
const st2 = await loadState(file);
st2.interactPending = { P1: { reason: '回复/@我' } };
await withStateLock(file, () => saveStateMerged(file, st2, { postIds: [], globals: ['interactPending'] }));
const after2 = await loadState(file);
t('interactPending 写进去了', Boolean(after2.interactPending?.P1));

console.log('\n=== ④ 锁内抛异常不卡死后续 ===');
let ran = false;
await withStateLock(file, () => {
  throw new Error('故意失败');
}).catch(() => {});
await withStateLock(file, () => {
  ran = true;
});
t('前一个锁内抛异常后，后续仍能执行', ran);

await rm(dir, { recursive: true, force: true });

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');