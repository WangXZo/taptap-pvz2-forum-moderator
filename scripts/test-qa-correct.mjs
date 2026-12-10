// 回归：玩家纠正 → 更新答疑库 + 更新置信度（2026-12-08 大哥定）
//
// ## 口径（逐条锁住）
//
//   1. 涉及问题回答的纠正 → 更新答疑库 + 更新置信度
//   2. 匹配不到 → **新建待核条目**（`pending: true`），方便事后治理
//   3. 用 skill **现有逻辑**：拆要点 `splitClaims` · 初判 `seedClaimConfidence` ·
//      合并 `mergeClaims` · 冲突降级 `aggregateClaimConfidence`（negative>0 → 30）
//   4. **不取代**（旧说法不标 superseded，只把置信度降到 30）
//   5. E 分支（不是事实错）→ **完全不碰答疑库**
//   6. 玩家单方来源 → 置信度**天花板 50**，任何分支都不许抬高
//
// 跑：node scripts/test-qa-correct.mjs

import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyCorrectionToQa, findEntryForClaim } from './lib/qa-correct.mjs';
import { renderEntryFile, parseEntryFile, readAllEntries, CONF } from './lib/qa-entry.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const dir = await mkdtemp(join(tmpdir(), 'qa-correct-'));
const entriesDir = join(dir, 'entries');
await mkdir(entriesDir, { recursive: true });

/** 造一条已有答疑（旧说法，置信 70：两渠道一致） */
function seedEntry(name, { id, question, claims }) {
  const e = {
    id,
    question,
    keywords: [],
    version: '通用',
    updated: '2026-12-01',
    source: 'https://example.com/src',
    split: claims.length > 1,
    claims,
  };
  return writeFile(join(entriesDir, `${name}.md`), renderEntryFile(e), 'utf8');
}

await seedEntry('q-冷却时间', {
  id: 'q-冷却时间',
  question: '双人对决冷却时间是多少',
  claims: [
    { text: '双人对决冷却时间是 60 秒', confidence: 70, sources: ['https://a.com/1', 'https://b.com/2'] },
    { text: '冷却期间不能换卡', confidence: 70, sources: ['https://a.com/1', 'https://b.com/2'] },
  ],
});

// ── 1. 四分支：E 不碰答疑库 ─────────────────────────────────
console.log('\n== 1. 分支闸 ==');
{
  const before = (await readAllEntries(entriesDir)).length;
  const r = await applyCorrectionToQa({
    entriesDir,
    claim: '你太啰嗦了',
    branch: 'E',
    postUrl: 'https://x.com/p',
    commentId: '901',
    apply: true,
  });
  t('E 分支 → ok=false（不处理）', r.ok === false, JSON.stringify(r));
  t('E 分支 → 原因写明 branch_skip', String(r.reason).startsWith('branch_skip'), r.reason);
  t('★ E 分支 → 答疑库条目数没变', (await readAllEntries(entriesDir)).length === before);

  const r2 = await applyCorrectionToQa({ entriesDir, claim: 'x', branch: '', commentId: '902' });
  t('空分支 → 不处理', r2.ok === false && String(r2.reason).startsWith('branch_skip'));
  const r3 = await applyCorrectionToQa({ entriesDir, claim: '', branch: 'A', commentId: '903' });
  t('空正文 → 不处理', r3.ok === false && r3.reason === 'no_claim');
}

// ── 2. 匹配命中：新增要点 + 冲突降 30 + 不取代 ───────────────
console.log('\n== 2. 命中条目：新增要点 + 冲突降 30（不取代）==');
{
  const r = await applyCorrectionToQa({
    entriesDir,
    claim: '双人对决冷却时间是 30 秒，不是 60 秒',
    question: '双人对决冷却时间是多少',
    postUrl: 'https://player.com/c/111',
    commentId: '111',
    branch: 'A',
    apply: true,
    // 注入拆分：模拟拆出 1 条（不调 LLM）
    splitClaimsImpl: async ({ answer }) => ({ claims: [{ text: answer }] }),
  });
  t('命中已有条目', r.ok === true && r.created === false, JSON.stringify(r));
  t('按问法匹配', r.how === 'question', r.how);

  const all = await readAllEntries(entriesDir);
  const e = all.find((x) => x.id === 'q-冷却时间');
  const byText = (s) => e.claims.find((c) => c.text.includes(s));

  const old = byText('60 秒');
  const neu = byText('30 秒');
  t('★ 旧说法还在（不删）', Boolean(old), JSON.stringify(e.claims.map((c) => c.text)));
  t('★ 旧说法没被标 superseded（大哥定：不取代）', old && !old.superseded, JSON.stringify(old));
  t('★★ 旧说法置信度降到 30（冲突）', Number(old?.confidence) === CONF.PENDING, String(old?.confidence));
  t('旧说法被标了冲突票（negative>0）', Number(old?.negative) > 0, String(old?.negative));
  t('★ 新说法已入库', Boolean(neu), JSON.stringify(e.claims.map((c) => c.text)));
  t('★ 新说法置信度 ≤50（玩家单方来源天花板）', Number(neu?.confidence) <= 50, String(neu?.confidence));
  t('新说法带来源链接', (neu?.sources || []).includes('https://player.com/c/111'), JSON.stringify(neu?.sources));
}

// ── 3. 置信度天花板：传高也不抬高 ───────────────────────────
console.log('\n== 3. 置信度天花板 ==');
{
  await seedEntry('q-五阶', {
    id: 'q-五阶',
    question: '五阶植物多少级解锁',
    claims: [{ text: '五阶植物 80 级解锁', confidence: 80, sources: ['https://a.com/x', 'https://b.com/y'] }],
  });
  const r = await applyCorrectionToQa({
    entriesDir,
    claim: '五阶植物是 90 级解锁',
    question: '五阶植物多少级解锁',
    postUrl: 'https://player.com/c/222',
    commentId: '222',
    branch: 'D',
    apply: true,
    splitClaimsImpl: async () => ({ claims: [{ text: '五阶植物是 90 级解锁', confidence: 99 }] }),
  });
  t('D 分支处理成功', r.ok === true, JSON.stringify(r));
  const e = (await readAllEntries(entriesDir)).find((x) => x.id === 'q-五阶');
  const neu = e.claims.find((c) => c.text.includes('90 级'));
  t('★ 即使拆分给了 99，也被压到 ≤50', Number(neu?.confidence) <= 50, String(neu?.confidence));
  const old = e.claims.find((c) => c.text.includes('80 级'));
  t('★ D 分支：没有可降的旧要点 → 旧说法置信度不动（80）', Number(old?.confidence) === 80, String(old?.confidence));
}

// ── 4. 匹配不到 → 新建待核条目（pending 标记）────────────────
console.log('\n== 4. 匹配不到 → 新建待核条目 ==');
{
  const before = (await readAllEntries(entriesDir)).length;
  const r = await applyCorrectionToQa({
    entriesDir,
    claim: '潘妮秘宝每天刷新时间是凌晨 4 点',
    question: '潘妮秘宝几点刷新',
    postUrl: 'https://player.com/c/333',
    commentId: '333',
    branch: 'D',
    apply: true,
    splitClaimsImpl: async ({ answer }) => ({ claims: [{ text: answer }, { text: '刷新后当日次数重置' }] }),
  });
  t('新建成功', r.ok === true && r.created === true, JSON.stringify(r));
  t('created 标记为 true', r.created === true);
  t('★ 拆出了 2 条要点（用了现有拆分逻辑）', r.claimsAdded === 2, String(r.claimsAdded));
  t('split 标记 true', r.split === true, String(r.split));

  const all = await readAllEntries(entriesDir);
  t('条目数 +1', all.length === before + 1, `${before} → ${all.length}`);
  const neu = all.find((x) => x.id === r.entryId);
  t('★ 待核标记 pending=true（方便事后治理）', neu?.pending === true, JSON.stringify(neu?.pending));
  t('作者标为 player_correction', neu?.author === 'player_correction', neu?.author);
  t('带来源链接', neu?.source === 'https://player.com/c/333', neu?.source);
  t('每点置信度 ≤50', (neu?.claims || []).every((c) => Number(c.confidence) <= 50), JSON.stringify(neu?.claims?.map((c) => c.confidence)));

  // 落盘文本里真的写了 pending（不是只在内存）
  const raw = await readFile(join(entriesDir, `${r.entryId}.md`), 'utf8');
  t('★ 文件里真的写了 pending: true', /^pending: true$/m.test(raw), raw.split('\n').slice(0, 8).join(' | '));
  t('文件能解析回来 pending=true', parseEntryFile(raw).pending === true);
}

// ── 5. 拆分失败 → 整段一条，如实标 split:false ───────────────
console.log('\n== 5. 拆分失败退回整段 ==');
{
  const r = await applyCorrectionToQa({
    entriesDir,
    claim: '某个只在玩家嘴里出现过的新说法',
    question: '一个全新的问题',
    postUrl: 'https://player.com/c/444',
    commentId: '444',
    branch: 'B',
    apply: true,
    splitClaimsImpl: async () => { throw new Error('LLM 挂了'); },
  });
  t('拆分抛错也不失败', r.ok === true, JSON.stringify(r));
  t('★ 如实标 split:false', r.split === false, String(r.split));
  t('整段当 1 条要点', r.claimsAdded === 1, String(r.claimsAdded));
}

// ── 6. dry-run（apply:false）不落盘 ─────────────────────────
console.log('\n== 6. apply:false 不写盘 ==');
{
  const before = (await readAllEntries(entriesDir)).length;
  const r = await applyCorrectionToQa({
    entriesDir,
    claim: '一个不该落盘的说法',
    question: '不该落盘的问题',
    postUrl: 'https://player.com/c/555',
    commentId: '555',
    branch: 'A',
    apply: false,
    splitClaimsImpl: async ({ answer }) => ({ claims: [{ text: answer }] }),
  });
  t('计算成功', r.ok === true, JSON.stringify(r));
  t('★ apply:false → 条目数没变', (await readAllEntries(entriesDir)).length === before);
}

// ── 7. findEntryForClaim 定位 ───────────────────────────────
console.log('\n== 7. 条目定位 ==');
{
  const all = await readAllEntries(entriesDir);
  const hitQ = findEntryForClaim(all, { claim: '冷却到底多少秒', question: '双人对决冷却时间是多少' });
  t('按问法定位到冷却条目', hitQ?.entry?.id === 'q-冷却时间', hitQ?.entry?.id);
  const hitC = findEntryForClaim(all, { claim: '双人对决冷却时间是 60 秒' });
  t('★ 没给问法时，靠内容也能定位', hitC?.entry?.id === 'q-冷却时间', `${hitC?.entry?.id} how=${hitC?.how}`);
  const miss = findEntryForClaim(all, { claim: '完全不相干的一句话内容' });
  t('不相干内容 → 匹配不到', miss === null, JSON.stringify(miss?.entry?.id));
}

await rm(dir, { recursive: true, force: true });

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);