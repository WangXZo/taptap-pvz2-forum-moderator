// 算巡检判定的准确率（准绳 §十三 D2 档的通过标准）
//
// ## 为什么需要这个
//
// 准绳 §十三 给 D2 档定了两个数：
//   · **漏接判定 ≥ 90%**
//   · **「说错」误判 ≤ 10%**
//
// 但这俩都要拿「真值」比。系统的真值只有人有 → 必须先有**可核对的样本**。
// 样本由 `lib/inspect-samples.mjs` 落（每轮巡检自动记），
// 人核对后填 `humanLabel` 字段，这个脚本负责算数。
//
// ## 怎么用
//
// 1. 打开样本文件（reports\巡检判定样本-YYYY-MM-DD.jsonl）
// 2. 逐条看 `text`（玩家说了什么），填 `humanLabel`：
//      · `ok`            = 判对了
//      · `false_positive`= 误判（把不是纠正的说成纠正 / 把该补的当成不该补）
//      · `false_negative`= 漏判（明明是纠正却没判出来）
//    也可以填 `review` 写一句人话备注。
// 3. 跑：`node scripts/inspect-accuracy.mjs [--file <样本文件>]`
//
// ## 输出
//
//   · 漏接判定准确率（≥90% 才算过 D2）
//   · 说错误判率（≤10% 才算过 D2）
//   · 逐条未核对的（提醒还差多少样本）
//
// 跑：node scripts/inspect-accuracy.mjs

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const SKILL = resolve(HERE, '..');

function parseArgs(argv) {
  const out = { file: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file' && argv[i + 1]) out.file = argv[++i];
  }
  return out;
}

/**
 * 找出**全部**样本文件（按日期升序）
 *
 * ★ 2026-12-04 改：原来只取**最新一个**（`files[files.length - 1]`）。
 *   后果：样本是**按天**分文件的，而某一类判定可能连续几天都不出现
 *   （例：12-03 文件里全是 wrong_ignored，12-02 文件里才有 1 条 missed）
 *   → 漏接类样本**永远进不了视野** → 输出「漏接样本 0 条」
 *   → 人会误以为「漏接判定从没产过样本」，而实际有。
 *   ⇒ 改成**跨日聚合**，并把统计的文件范围打出来。
 */
function sampleFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^巡检判定样本-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort()
    .map((f) => join(dir, f));
}

function loadRows(file) {
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    try {
      rows.push(JSON.parse(line));
    } catch {}
  }
  return rows;
}

/**
 * 算一个类别的准确率
 *
 * @param {Array} rows 该类别的样本行
 * @returns {{checked:number, correct:number, accuracy:number|null, fp:number, fn:number, pending:number}}
 */
export function scoreOf(rows) {
  const labeled = rows.filter((r) => ['ok', 'false_positive', 'false_negative'].includes(String(r.humanLabel || '')));
  const correct = labeled.filter((r) => r.humanLabel === 'ok').length;
  const fp = labeled.filter((r) => r.humanLabel === 'false_positive').length;
  const fn = labeled.filter((r) => r.humanLabel === 'false_negative').length;
  return {
    checked: labeled.length,
    correct,
    accuracy: labeled.length ? correct / labeled.length : null,
    fp,
    fn,
    pending: rows.length - labeled.length,
  };
}

// ---------- 主流程 ----------
// ⚠️ 只在**直接运行**时执行（被 import 时只提供 scoreOf，供测试用）
const IS_MAIN = Boolean(process.argv[1] && /inspect-accuracy\.mjs$/.test(process.argv[1]));

if (IS_MAIN) {
  const args = parseArgs(process.argv.slice(2));
  const reportsDir = join(SKILL, 'reports');
  // ★ 2026-12-04：默认聚合**全部**样本文件（跨日）；--file 仍可指定单文件
  const files = args.file ? [resolve(args.file)] : sampleFiles(reportsDir);

  if (!files.length || !files.some((f) => existsSync(f))) {
    console.log('没找到巡检判定样本文件。');
    console.log('  · 样本由每轮巡检自动落在 reports\\巡检判定样本-YYYY-MM-DD.jsonl');
    console.log('  · 如果还没有 → 说明巡检还没跑过，或 selfHeal 判定还没产生样本');
    process.exit(0);
  }

  const rows = [];
  for (const f of files) {
    if (existsSync(f)) rows.push(...loadRows(f));
  }
  console.log(`样本文件（${files.length} 个）：`);
  for (const f of files) console.log(`  · ${f}`);
  console.log(`总样本：${rows.length} 条\n`);

  const missed = rows.filter((r) => r.kind === 'missed');
  const wrong = rows.filter((r) => r.kind === 'wrong');
  const ignored = rows.filter((r) => r.kind === 'wrong_ignored');
  // ★★ 2026-12-09（大哥问「missed_skipped 不参与指标是什么」）：
  //   `missed_skipped` = **「看着像该回、但被某个闸拦掉」的假阴候选**（`self-heal.mjs` 的 `onSkip` 产出）。
  //   它是**召回的唯一来源** —— 不纳入的话，指标①只能算「精确率」（判出来的里对多少），
  //   而准绳指标 8 的口径是「漏接判定 ≥90%」，本质是**召回**（该回的里判出了多少）。
  //
  //   注意两者的 humanLabel **方向相反**：
  //     · `missed`         ：机器**判了**漏回 → 你答「该回」= ok；「不该回」= false_positive
  //     · `missed_skipped` ：机器**拦掉了**   → 你答「该回」= **false_negative**；「不该回」= ok
  const skipped = rows.filter((r) => r.kind === 'missed_skipped');

  console.log('=== ① 漏接判定（准绳 §十三：通过标准 ≥ 90%）===');
  {
    const s = scoreOf(missed);
    const sk = scoreOf(skipped);
    console.log(`  [精确率] 机器判了漏回的 ${missed.length} 条，已核对 ${s.checked} 条，待核对 ${s.pending} 条`);
    if (s.accuracy === null) {
      console.log('    准确率：**还没法算**（一条都没核对）');
      console.log('    → 打开样本文件，把 humanLabel 填成 ok / false_positive / false_negative');
    } else {
      const pct = (s.accuracy * 100).toFixed(1);
      console.log(`    准确率：${pct}%（${s.correct}/${s.checked}）`);
      console.log(`    误判 ${s.fp} 条 · 漏判 ${s.fn} 条`);
      console.log(`    ${s.accuracy >= 0.9 ? '✅ 过精确率线（≥90%）' : '❌ 未过精确率线（需 ≥90%）'}`);
    }

    // ★ 召回：被闸拦掉的假阴候选
    console.log(`\n  [召回] 被闸拦掉的假阴候选 ${skipped.length} 条，已核对 ${sk.checked} 条，待核对 ${sk.pending} 条`);
    if (!sk.checked) {
      console.log('    召回：**还没法算**（假阴候选一条都没核对）');
      console.log('    → 这批的 humanLabel：你答「该回」要填 `false_negative`（= 真漏接）；答「不该回」填 `ok`');
    } else {
      // 该回的总数 = missed 里标 ok 的 + missed_skipped 里标 false_negative 的
      const shouldReplyStopped = sk.checked - sk.correct; // 假阴候选里「其实该回」的
      const shouldReplyTotal = s.correct + shouldReplyStopped;
      const recall = shouldReplyTotal ? s.correct / shouldReplyTotal : null;
      console.log(`    假阴候选里「其实该回」的：${shouldReplyStopped} 条`);
      if (recall === null) {
        console.log('    召回：**还没法算**（该回的总数为 0，样本太偏）');
      } else {
        console.log(`    召回率（估算）：${(recall * 100).toFixed(1)}%（${s.correct}/${shouldReplyTotal}）`);
        console.log(`    ${recall >= 0.9 ? '✅ 过召回线（≥90%）' : '❌ 未过召回线（需 ≥90%）'}`);
      }
    }
  }

  console.log('\n=== ② 说错误判（准绳 §十三：通过标准 ≤ 10%）===');
  {
    const s = scoreOf(wrong);
    console.log(`  判为「说错」的样本 ${wrong.length} 条，已核对 ${s.checked} 条，待核对 ${s.pending} 条`);
    console.log(`  另有 ${ignored.length} 条「疑似纠正但不成立」—— 这批也要核（漏判就藏在这）`);
    const all = [...wrong, ...ignored];
    const s2 = scoreOf(all);
    if (s2.accuracy === null) {
      console.log('  误判率：**还没法算**（一条都没核对）');
    } else {
      const mis = s2.fp + s2.fn;
      const rate = s2.checked ? mis / s2.checked : 0;
      console.log(`  准确率：${(s2.accuracy * 100).toFixed(1)}%（${s2.correct}/${s2.checked}）`);
      console.log(`  误判率：${(rate * 100).toFixed(1)}%（误判 ${mis} / 核对 ${s2.checked}）`);
      console.log(`  ${rate <= 0.1 ? '✅ 过 D2 标准（≤10%）' : '❌ 未过 D2 标准（需 ≤10%）'}`);
    }
  }

  console.log('\n=== ③ 待核对的（最多 10 条）===');
  {
    const pending = rows.filter((r) => !['ok', 'false_positive', 'false_negative'].includes(String(r.humanLabel || '')));
    if (!pending.length) {
      console.log('  全部核对完了 ✓');
    } else {
      console.log(`  共 ${pending.length} 条待核对：`);
      for (const r of pending.slice(0, 10)) {
        console.log(`   · [${r.kind}] 《${String(r.title || '').slice(0, 16)}》 ${r.author || '玩家'}：${String(r.text || '').slice(0, 40)}`);
        console.log(`     判定：${r.verdict || '-'}${r.note ? `｜${r.note}` : ''}`);
      }
    }
  }
}
