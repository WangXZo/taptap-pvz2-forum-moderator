// 准绳 §十「沉淀拆要点 + superseded」的回归（2026-11-27 · P1-7 / P1-8）
//
// 锁住四件事：
//   ① 条目文件能记 `split: true/false`（拆没拆开，如实标）
//   ② 条目文件能记 `标记: superseded`（旧说法留痕，不删）
//   ③ **被取代的要点不作有效要点** —— 不进正文、不参与置信度、不参与合并
//   ④ 合并时「时间新的赢」→ 旧说法标 superseded（不是删掉）
//
// 跑：node scripts/test-qa-superseded.mjs

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEntryFile, renderEntryFile, validClaimsOf } from './lib/qa-entry.mjs';
import { entryToQa } from './lib/qa.mjs';
import { mergeMany, mergeClaims } from './lib/qa-merge.mjs';
import { appendQaEntry } from './lib/summarize.mjs';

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

console.log('\n== ① 条目文件：split / superseded 的读写往返 ==');
{
  const entry = {
    id: 'q-test',
    question: '测试问法',
    keywords: ['测试'],
    version: '通用',
    updated: '2026-11-27',
    source: 'https://example.com/a',
    split: true,
    claims: [
      { text: '有效要点', confidence: 70, sources: ['https://example.com/a'] },
      { text: '旧说法（已被取代）', confidence: 50, sources: ['https://example.com/b'], superseded: true },
    ],
  };
  const text = renderEntryFile(entry);
  t('frontmatter 写出 split: true', /split:\s*true/.test(text));
  t('被取代的要点写出「标记: superseded」', /标记:\s*superseded/.test(text));
  t('旧说法仍在文件里（不删、可追溯）', text.includes('旧说法（已被取代）'));

  const back = parseEntryFile(text);
  t('读回来 split=true', back.split === true);
  t('读回来被取代的要点 superseded=true', back.claims?.[1]?.superseded === true);
  t('读回来有效要点没有 superseded', !back.claims?.[0]?.superseded);
}

console.log('\n== ② 被取代的要点不作有效要点 ==');
{
  const entry = {
    id: 'q-test2',
    question: '测试问法2',
    keywords: [],
    version: '通用',
    updated: '2026-11-27',
    source: 'https://example.com/a',
    body: '## 要点\n- [70%] 有效要点\n- [50%] 旧说法\n',
    claims: [
      { text: '有效要点', confidence: 70, sources: [] },
      { text: '旧说法', confidence: 50, sources: [], superseded: true },
    ],
  };
  const qa = entryToQa(entry);
  t('validClaims 只剩 1 条', qa.validClaims?.length === 1, `实际 ${qa.validClaims?.length}`);
  t('claims 仍保留 2 条（留痕）', qa.claims?.length === 2);
  t('正文不含被取代的旧说法', !qa.answer.includes('旧说法'), `answer=${qa.answer}`);
  t('正文含有效要点', qa.answer.includes('有效要点'));
  t('置信度按有效要点算（70，不是 50）', qa.confidence === 70, `实际 ${qa.confidence}`);
  t('validClaimsOf 过滤 superseded', validClaimsOf(entry.claims).length === 1);
}

console.log('\n== ③ 合并：被取代的要点不参与合并 ==');
{
  const base = [{ text: '用冰车打困难6', confidence: 50, sources: ['https://a'], superseded: true }];
  const incoming = [{ text: '用冰车打困难6', confidence: 50, sources: ['https://b'] }];
  const r = await mergeClaims(base, incoming);
  t('旧要点（已被取代）没被并入来源', r.claims[0].sources.length === 1, JSON.stringify(r.claims[0].sources));
  t('新说法作为独立要点加入', r.claims.length === 2 && r.added === 1, `claims=${r.claims.length} added=${r.added}`);
}

console.log('\n== ④ 合并：自动沉淀「时间新的赢」→ 旧说法标 superseded ==');
{
  const older = {
    id: 'q-auto',
    question: '这个关卡怎么过',
    keywords: ['关卡'],
    updated: '2026-11-01',
    source: 'https://example.com/old',
    claims: [{ text: '旧说法：带冰车就行', confidence: 50, sources: ['https://example.com/old'] }],
  };
  const newer = {
    id: 'q-auto',
    question: '这个关卡怎么过',
    keywords: ['关卡', '冰车'],
    updated: '2026-11-20',
    source: 'https://example.com/new',
    claims: [{ text: '新说法：带冰车加机枪', confidence: 70, sources: ['https://example.com/new'] }],
  };
  const res = await mergeMany([{ origin: 'a', entries: [older] }, { origin: 'b', entries: [newer] }]);
  const merged = res.entries.find((e) => e.id === 'q-auto');
  const oldClaim = merged?.claims?.find((c) => c.text.includes('旧说法'));
  const newClaim = merged?.claims?.find((c) => c.text.includes('新说法'));
  t('旧说法还在（不删）', Boolean(oldClaim));
  t('旧说法标了 superseded', oldClaim?.superseded === true);
  t('新说法没被标 superseded', !newClaim?.superseded);
  t('统计里有 superseded 计数', (res.stats?.superseded || 0) >= 1, JSON.stringify(res.stats));
}

console.log('\n== ⑤ 沉淀：开关关着 → 不调 LLM，整段入库，split:false ==');
{
  const dir = mkdtempSync(join(tmpdir(), 'qc-split-'));
  try {
    const { readdirSync } = await import('node:fs');
    const res = await appendQaEntry(
      join(dir, '答疑库.md'),
      { question: '沉淀问法', answer: '这是一段比较长的答案，应该整段入库才对。', keywords: ['沉淀'], source: 'https://example.com/s1', confidence: 50 },
      { entriesDir: join(dir, 'entries'), config: { qa: { splitOnSediment: false }, llm: {} }, log: () => {} }
    );
    t('写进条目目录', res.where === 'entries' && res.added === true);
    t('返回 split:false（没拆开就如实标）', res.split === false, `实际 ${res.split}`);
    const files = readdirSync(join(dir, 'entries'));
    t('条目文件存在', files.length === 1, JSON.stringify(files));
    const parsed = parseEntryFile(readFileSync(join(dir, 'entries', files[0]), 'utf8'));
    t('frontmatter 里 split: false', parsed.split === false, `实际 ${parsed.split}`);
    t('整段作为唯一要点', parsed.claims.length === 1);
  } catch (e) {
    t('沉淀写入不抛错', false, String(e?.message || e));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n== ⑥ 沉淀：开关开着但拆分失败（注入失败桩）→ 仍要写入，且 split:false ==');
{
  // ⚠️ 这里**必须注入失败桩**，不能靠「把 LLM 指向关着的端口」：
  //    线上 LLM 层有兜底/重试，偶尔会真返回可解析内容 → 断言时红时绿（本用例确实这样红过）。
  //    注入之后，这条断言只取决于我们给的桩。
  const dir = mkdtempSync(join(tmpdir(), 'qc-split2-'));
  try {
    const { readdirSync } = await import('node:fs');
    const res = await appendQaEntry(
      join(dir, '答疑库.md'),
      { question: '沉淀问法2', answer: '这是一段比较长的答案，拆分挂了也得能写进去。', keywords: ['沉淀'], source: 'https://example.com/s2', confidence: 50 },
      {
        entriesDir: join(dir, 'entries'),
        config: { qa: { splitOnSediment: true }, llm: {} },
        splitClaims: async () => {
          throw new Error('模拟拆分失败（LLM 不可用）');
        },
        log: () => {},
      }
    );
    t('拆分失败也写进去了', res.added === true);
    t('拆不出来 → split:false', res.split === false, `实际 ${res.split}`);
    const files = readdirSync(join(dir, 'entries'));
    t('条目文件存在', files.length === 1, JSON.stringify(files));
    const parsed = parseEntryFile(readFileSync(join(dir, 'entries', files[0]), 'utf8'));
    t('frontmatter 里 split: false', parsed.split === false, `实际 ${parsed.split}`);
    t('整段作为唯一要点', parsed.claims.length === 1, `实际 ${parsed.claims.length}`);
    t('整段内容没丢（一字不差）', parsed.claims[0]?.text === '这是一段比较长的答案，拆分挂了也得能写进去。');
  } catch (e) {
    t('拆分失败也不抛错', false, String(e?.message || e));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n== ⑥b 沉淀：拆分成功（注入成功桩）→ split:true，多条要点逐条落文件 ==');
{
  const dir = mkdtempSync(join(tmpdir(), 'qc-split3-'));
  try {
    const { readdirSync } = await import('node:fs');
    const res = await appendQaEntry(
      join(dir, '答疑库.md'),
      {
        question: '拆要点问法',
        answer: '优先买神器保龄球；卡波建议塔黄空吸到最高再点下一波',
        keywords: ['拆要点'],
        source: 'https://example.com/s3',
        confidence: 50,
      },
      {
        entriesDir: join(dir, 'entries'),
        config: { qa: { splitOnSediment: true }, llm: {} },
        splitClaims: async () => ({
          claims: [{ text: '优先买神器保龄球' }, { text: '卡波建议塔黄空吸到最高再点下一波' }],
        }),
        log: () => {},
      }
    );
    t('拆分成功 → split:true', res.split === true, `实际 ${res.split}`);
    const files = readdirSync(join(dir, 'entries'));
    const parsed = parseEntryFile(readFileSync(join(dir, 'entries', files[0]), 'utf8'));
    t('frontmatter 里 split: true', parsed.split === true, `实际 ${parsed.split}`);
    t('落成 2 条要点（不是整段一条）', parsed.claims.length === 2, `实际 ${parsed.claims.length}`);
    t('要点正文逐条保留', parsed.claims.map((c) => c.text).join('|') === '优先买神器保龄球|卡波建议塔黄空吸到最高再点下一波');
    t('每条要点都带来源', parsed.claims.every((c) => (c.sources || []).includes('https://example.com/s3')));
    t('文件里有「## 要点」段', /^#{1,3}\s*要点\s*$/m.test(parsed.body), parsed.body.slice(0, 40));
  } catch (e) {
    t('拆分成功路径不抛错', false, String(e?.message || e));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('\n== ⑦ 配置项 qa.supersededEntries：关掉 → 不标记（退回旧行为）==');
{
  const mkPair = () => [
    {
      origin: 'a',
      entries: [{
        id: 'q-sw',
        question: '开关这条怎么过',
        keywords: ['开关'],
        updated: '2026-11-01',
        source: 'https://example.com/sw-old',
        claims: [{ text: '旧说法：慢慢打', confidence: 50, sources: ['https://example.com/sw-old'] }],
      }],
    },
    {
      origin: 'b',
      entries: [{
        id: 'q-sw',
        question: '开关这条怎么过',
        keywords: ['开关', '快'],
        updated: '2026-11-20',
        source: 'https://example.com/sw-new',
        claims: [{ text: '新说法：直接上五阶', confidence: 70, sources: ['https://example.com/sw-new'] }],
      }],
    },
  ];

  // 开（默认）：旧说法标 superseded
  const on = await mergeMany(mkPair(), { supersededEntries: true });
  const onOld = on.entries.find((e) => e.id === 'q-sw')?.claims?.find((c) => c.text.includes('旧说法'));
  t('supersededEntries=true → 旧说法标 superseded', onOld?.superseded === true);

  // 关：旧说法不标记（但也不删）
  const off = await mergeMany(mkPair(), { supersededEntries: false });
  const offEntry = off.entries.find((e) => e.id === 'q-sw');
  const offOld = offEntry?.claims?.find((c) => c.text.includes('旧说法'));
  t('supersededEntries=false → 旧说法不标 superseded', offOld?.superseded !== true);
  t('supersededEntries=false → 旧说法仍在（不删）', Boolean(offOld));
  t('supersededEntries=false → 统计计数为 0', (off.stats?.superseded || 0) === 0, JSON.stringify(off.stats));
}

console.log('\n== ⑧ 配置项落地：config.json / schema.json 真有这两个键（准绳 §十一）==');
{
  const { readFileSync: rf } = await import('node:fs');
  const cfg = JSON.parse(rf(new URL('../scripts/config.json', import.meta.url), 'utf8'));
  const schema = JSON.parse(rf(new URL('../scripts/config/schema.json', import.meta.url), 'utf8'));
  t('config.json qa.splitOnSediment 存在', cfg.qa?.splitOnSediment === true, String(cfg.qa?.splitOnSediment));
  t('config.json qa.supersededEntries 存在', cfg.qa?.supersededEntries === true, String(cfg.qa?.supersededEntries));
  t('schema.json 有 qa.splitOnSediment', Boolean(schema.groups?.qa?.fields?.['splitOnSediment']));
  t('schema.json 有 qa.supersededEntries', Boolean(schema.groups?.qa?.fields?.['supersededEntries']));
  t('schema.json 有 taptapCli.feedIntent', Boolean(schema.groups?.taptapCli?.fields?.['feedIntent']));
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed) process.exitCode = 1;
