// 回归：巡检判定样本 + 准确率计算（2026-12-01）
//
// 锁的是准绳 §十三 D2 档的两个通过标准能不能落地：
//   · 漏接判定 ≥ 90%
//   · 「说错」误判 ≤ 10%
//
// 这两个数必须有「真值」比 —— 真值只有人有（人看那条评论是不是在纠正我们）。
// 所以要锁住：**判定落成可核对的样本** + **样本能算出准确率**。
//
// ⚠️ 这套东西是 11-30 事故的直接产物：
//   那天接线全绿（audit 49/49），实跑却发了一条不该发的道歉。
//   → 「接线对」不等于「判得对」，必须有可核对的样本。

import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordInspectSamples, sampleFile } from './lib/inspect-samples.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const dir = await mkdtemp(join(tmpdir(), 'insp-sample-'));
const cfg = { paths: { reportsDir: dir } };

console.log('\n== ① 样本落盘 ==');
{
  const insp = {
    missed: [
      {
        commentId: 'M1',
        author: '玩家甲',
        text: '这个怎么快速刷钻石啊？',
        verdict: 'reply',
        source: 'inspect',
        notify: { verdict: 'notify_missed' },
        kind: 'answer',
        note: '通知漏报 → 巡检补发',
      },
      {
        commentId: 'M2',
        author: '玩家乙',
        text: '不对，是30波',
        verdict: 'stuck',
        source: 'stuck',
        notify: { verdict: 'stuck' },
        kind: 'answer',
        note: '通知已到但处理卡住',
      },
    ],
    wrong: [
      {
        commentId: 'W1',
        author: '玩家丙',
        claim: '现在是12波',
        branch: 'B',
        action: { apologize: true },
        lib: { hasData: true, agreesWithPlayer: true },
        why: '库内与玩家一致 → 我们错',
      },
    ],
    wrongIgnored: [
      {
        commentId: 'W2',
        author: '玩家丁',
        claim: '应用商店更新了最新版才能进',
        tier: 'weak',
        why: '时效词 + 不是回我们的 → 只是陈述事实',
      },
    ],
  };

  const r = recordInspectSamples({ config: cfg, post: { id: 'P1', title: '测试帖' }, insp });
  t('落了样本', r.count === 4, `实际 ${r.count}`);

  const f = sampleFile(cfg);
  const lines = (await readFile(f, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  t('样本行数 = 4', lines.length === 4, String(lines.length));

  const m = lines.find((x) => x.commentId === 'M1');
  t('漏回样本带 verdict', m?.verdict === 'reply', String(m?.verdict));
  t('漏回样本带通知验证结论', m?.notify === 'notify_missed', String(m?.notify));
  t('漏回样本带玩家原话', String(m?.text || '').includes('钻石'), String(m?.text));

  const st = lines.find((x) => x.commentId === 'M2');
  t('stuck 也落样本', Boolean(st), 'stuck 没落');
  t('★ stuck 标出来了（人能看出它没被补发）', st?.verdict === 'stuck', String(st?.verdict));

  const w = lines.find((x) => x.commentId === 'W1');
  t('说错样本带分支', w?.branch === 'B', String(w?.branch));
  t('说错样本带库内事实', w?.libHasData === true && w?.libAgrees === true);

  const ig = lines.find((x) => x.commentId === 'W2');
  t('★ 「不成立」的也落样本（漏判就藏在这批里）', Boolean(ig), 'wrongIgnored 没落');
  t('不成立样本标了 tier', ig?.tier === 'weak', String(ig?.tier));

  t('每条都有人工核对位（空 = 待核对）', lines.every((x) => x.humanLabel === '' && x.review === ''));

  // ── 幂等：同一批不重复写 ──
  const r2 = recordInspectSamples({ config: cfg, post: { id: 'P1', title: '测试帖' }, insp });
  t('同一条不重复落', r2.count === 0, `实际 ${r2.count}`);
  const lines2 = (await readFile(f, 'utf8')).split('\n').filter(Boolean);
  t('文件行数没变', lines2.length === 4, String(lines2.length));

  // ── 隐私：不落作者 id ──
  t('不落作者 id', !JSON.stringify(lines).includes('423728594'), '样子里没有 id 才算对');
}

console.log('\n== ①b 落盘失败要报出来（不能静默吞）==');
{
  // 写到一个**不存在的只读位置** → 必然失败
  const badCfg = { paths: { reportsDir: join(dir, 'no-such-dir', 'x', 'y') } };
  // 先把父目录造成不可写（用文件占位）
  const { writeFile: wf } = await import('node:fs/promises');
  await wf(join(dir, 'blocker'), 'x', 'utf8');
  const blockedCfg = { paths: { reportsDir: join(dir, 'blocker', 'sub') } };
  const r = recordInspectSamples({
    config: blockedCfg,
    post: { id: 'P9', title: 'x' },
    insp: { missed: [{ commentId: 'Z1', author: 'a', text: 't', verdict: 'reply' }] },
  });
  t('★ 落盘失败时带出 error', Boolean(r.error), JSON.stringify(r));
  t('★ 落盘失败时 count=0', r.count === 0);
}

console.log('\n== ② 准确率计算 ==');
{
  const { scoreOf } = await import('./scripts/inspect-accuracy.mjs').catch(() => import('./inspect-accuracy.mjs'));
  // 算准确率的纯函数（脚本主流程不跑，因为 import 时 argv 里没有参数）
  const rows = [
    { humanLabel: 'ok' },
    { humanLabel: 'ok' },
    { humanLabel: 'ok' },
    { humanLabel: 'ok' },
    { humanLabel: 'false_positive' },
    { humanLabel: '' },
  ];
  const s = scoreOf(rows);
  t('已核对 5 条', s.checked === 5, String(s.checked));
  t('待核对 1 条', s.pending === 1, String(s.pending));
  t('判对 4 条', s.correct === 4, String(s.correct));
  t('误判 1 条', s.fp === 1, String(s.fp));
  t('准确率 = 80%', Math.abs(s.accuracy - 0.8) < 1e-9, String(s.accuracy));

  const empty = scoreOf([{ humanLabel: '' }]);
  t('没核对时准确率 = null（不算 0%）', empty.accuracy === null, String(empty.accuracy));
}

await rm(dir, { recursive: true, force: true });

console.log('');
if (fails.length) {
  console.log(`❌ ${fails.length} 项未通过：`);
  for (const f of fails) console.log(`   · ${f}`);
  process.exit(1);
}
console.log(`✅ 全部通过（${pass} 项断言）`);
