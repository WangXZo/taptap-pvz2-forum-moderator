/**
 * test-qa-govern-entries.mjs —— entries 模式治理回归（U1 双源收敛）
 *
 * ## 为什么必须有这套
 *
 * 2026-12-01 发现两件事，任何一件单独看都不会炸，合起来会**让条目彻底消失**：
 *
 * ① 真源早已是 `qa/entries/`（一条一文件），但 `governQa` 读的是废弃的单文件
 *    `qa/答疑库.md` → 治理根本没作用到 bot 使用的库上。
 * ② 拆分迁移留下过 `q-xxx.md` 与 `q-xxx-2.md` 这类**同 id 双文件**。
 *    把它们交给 `findNearDuplicates` 会判成一组近重复，而 keep/drop 的
 *    **id 和 question 完全相同** → 用 question 做 key 过滤时**两条一起被过滤掉**
 *    → 该条目彻底从库里消失（dry-run 实测复现）。
 *
 * 本测试锁住：
 *   · 同 id 重复文件 → 去重后 **保留 1 条**（不是 0 条）
 *   · 去重保留「信息更全」的那条（claims 多 / 有来源）
 *   · junk 命中 → 移动文件（只移动不删除）
 *   · 近重复合并不丢 claims
 *   · dry-run 不改任何文件
 */
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { governEntries } from './lib/qa-govern.mjs';
import { renderEntryFile } from './lib/qa-entry.mjs';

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

const dir = await mkdtemp(join(tmpdir(), 'qa-gov-ent-'));
const entriesDir = join(dir, 'qa', 'entries');
const archiveDir = join(dir, 'qa', '归档');
await mkdir(entriesDir, { recursive: true });

const cfg = {
  qaGovern: { enabled: true, auto: true, dedupThreshold: 0.94, neverCitedDays: 45 },
  qa: { supersededEntries: true },
};

// ── 造 5 个条目文件 ──
// A 组：同 id 两个文件（-2 是拆分迁移遗留）
const A_rich = {
  id: 'q-幻彩定制',
  question: '28号新版本会有幻彩定制吗',
  keywords: ['幻彩', '定制', '28号'],
  split: true,
  confidence: 50,
  claims: [
    { text: '应该没有幻彩定制', confidence: 50, sources: ['https://a'] },
    { text: '上线的应该是豆藤超装', confidence: 50, sources: ['https://a'] },
  ],
};
const A_poor = {
  id: 'q-幻彩定制',
  question: '28号新版本会有幻彩定制吗',
  keywords: ['幻彩'],
  body: '应该没有，上线的应该是豆藤超装',
  claims: [{ text: '应该没有，上线的应该是豆藤超装', sources: [] }],
};
// B：正常条目
const B = { id: 'q-正常', question: '钻石怎么花最划算', keywords: ['钻石'], claims: [{ text: '留着抽卡', sources: ['https://b'] }] };
// C：junk（求码）
const C = { id: 'q-junk', question: '求个天宫码', keywords: ['天宫码'], claims: [{ text: '求码', sources: [] }] };
// D：另一条正常条目（用于确认不受牵连）
const D = { id: 'q-正常2', question: '困难6怎么过', keywords: ['困难6'], claims: [{ text: '用磁力菇', sources: ['https://d'] }] };

await writeFile(join(entriesDir, 'q-幻彩定制.md'), renderEntryFile(A_rich), 'utf8');
await writeFile(join(entriesDir, 'q-幻彩定制-2.md'), renderEntryFile(A_poor), 'utf8');
await writeFile(join(entriesDir, 'q-正常.md'), renderEntryFile(B), 'utf8');
await writeFile(join(entriesDir, 'q-junk.md'), renderEntryFile(C), 'utf8');
await writeFile(join(entriesDir, 'q-正常2.md'), renderEntryFile(D), 'utf8');

console.log('\n=== ① dry-run：不能改任何文件，但统计要准 ===');
{
  const before = (await readdir(entriesDir)).length;
  const g = await governEntries({ entriesDir, archiveDir, usage: {}, config: cfg, apply: false });

  t('mode = entries', g.mode === 'entries', g.mode);
  t('before = 文件数 5', g.before === 5, String(g.before));
  t('识别出 1 个同 id 重复文件', g.deduped === 1, String(g.deduped));
  t('junk 命中 1 条（求天宫码）', g.junk.length === 1, String(g.junk.length));
  t('去重 + 剔除后 = 3 条', g.after === 3, String(g.after));
  t('changed = true', g.changed === true, String(g.changed));

  // ★ 最关键的一条：同 id 条目**不能消失**
  const kept = g.keep.filter((e) => /幻彩定制/.test(e.question || ''));
  t('★ 同 id 重复后仍保留 1 条（不是 0 条）', kept.length === 1, String(kept.length));
  t('保留的是信息更全的那条（2 条 claims）', (kept[0]?.claims || []).length === 2, String((kept[0]?.claims || []).length));

  const after = (await readdir(entriesDir)).length;
  t('dry-run 未改动文件数', after === before, `${before} → ${after}`);
  const stillHasDup = (await readdir(entriesDir)).includes('q-幻彩定制-2.md');
  t('dry-run 未移走重复文件', stillHasDup, String(stillHasDup));
}

console.log('\n=== ② apply：移动文件（只移动不删除）+ 保留者重写 ===');
{
  const g = await governEntries({ entriesDir, archiveDir, usage: {}, config: cfg, apply: true });
  const left = (await readdir(entriesDir)).sort();
  t('apply 后 entries 只剩 3 个文件', left.length === 3, JSON.stringify(left));
  t('重复文件已移走', !left.includes('q-幻彩定制-2.md'), JSON.stringify(left));
  t('junk 文件已移走', !left.includes('q-junk.md'), JSON.stringify(left));
  t('保留者文件还在', left.includes('q-幻彩定制.md'), JSON.stringify(left));

  // 归档里能找回（"只移动不删除"）
  const archDir = g.archivedFiles.movedDir;
  const archived = archDir ? (await readdir(archDir)).sort() : [];
  t('归档目录里能找回被移走的文件', archived.includes('q-幻彩定制-2.md') && archived.includes('q-junk.md'), JSON.stringify(archived));

  // 保留者内容仍在（不是被清空）
  const txt = await readFile(join(entriesDir, 'q-幻彩定制.md'), 'utf8');
  t('保留者文件内容没被清空', txt.length > 30 && /豆藤超装/.test(txt), txt.slice(0, 60));
}

console.log('\n=== ③ 再跑一次应当无变化（幂等）===');
{
  const g = await governEntries({ entriesDir, archiveDir, usage: {}, config: cfg, apply: true });
  t('二次运行 changed = false', g.changed === false, String(g.changed));
  t('二次运行 before = after = 3', g.before === 3 && g.after === 3, `${g.before}/${g.after}`);
}

await rm(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');