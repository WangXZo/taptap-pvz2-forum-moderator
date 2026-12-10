/**
 * inspect-review.mjs —— 把巡检判定样本渲染成**人能直接核对的表**
 *
 * ## 为什么要这个（大哥 2026-12-01 的质问）
 *
 * 「这个表呢？还有这个你不主动说我怎么知道要核对什么？」
 *
 * 说得对。原来只有两样东西：
 *   · `lib/inspect-samples.mjs` 落 jsonl（机器格式，人不好读）
 *   · `scripts/inspect-accuracy.mjs` 算准确率（**要人先填完 label 才有数**）
 * 中间那一步 —— **「把样本变成一张人能看、能勾的表，并说清该判什么」** —— 没做。
 * 于是「攒到 50 条再导表」等于把活推给对方，而对方连判什么都不知道。
 *
 * ## 判读规则（这就是「要核对什么」）
 *
 * 三类判定，人只需要回答**一个问题**：
 *
 * | kind | 机器在说什么 | 你要回答的唯一问题 | 填什么 |
 * |---|---|---|---|
 * | `missed` | 「这条玩家评论漏回了，该补」 | **这条到底该不该回？** | 该回→`ok` / 不该回→`false_positive` |
 * | `wrong` | 「这条是玩家在纠正我们」 | **它真的是在纠正我们吗？** | 是→`ok` / 不是→`false_positive` |
 * | `wrong_ignored` | 「这条像纠正，但没冲着我们，放过了」 | **是不是其实该算纠正？** | 该算→`false_negative` / 不该算→`ok` |
 *
 * ⚠️ 判「该不该回」时的口径（准绳 §六）：
 *   · **答疑类必回** —— 玩家在问问题（哪怕问得很随意）
 *   · **凑热闹类可不回** —— 纯感慨、纯吐槽、纯打招呼
 *   · **人工已接手的帖不回**（bot 让开）
 *   · **钱/账号/封禁/求码 不自动表态**（转人工）
 *
 * ⚠️ 判「是不是纠正」时的口径（准绳 §五 + C4 前提）：
 *   · 必须是**冲我们说的**（回复我们的评论 / 明确提到我们）
 *   · 必须**晚于我们发言**（我们先说的才可能说错）
 *   · 玩家在我们开口**之前**说的、或只是**补充信息** → **不是纠正**
 *   · 事故参照：玩家说「应用商店更新了最新版才能进」= 补充信息，**不是纠正**
 *
 * ## 用法
 *
 *   node scripts/inspect-review.mjs                      # 读最新 jsonl → 出表
 *   node scripts/inspect-review.mjs --from-reports       # 从历史巡检报告 md 提取（补历史）
 *   node scripts/inspect-review.mjs --file <jsonl>       # 指定样本文件
 *   node scripts/inspect-review.mjs --out <路径.md>      # 指定输出（同时写同名 .csv）
 *
 * 输出两张表（同名）：
 *   · `<out>.md`  —— 人读的表，带判读说明
 *   · `<out>.csv` —— 可直接用 Excel 打开，填 `humanLabel` / `review` 两列
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const SKILL = resolve(HERE, '..');
const REPORTS = join(SKILL, 'reports');

function parseArgs(argv) {
  const out = { file: null, out: null, fromReports: false, reports: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file' && argv[i + 1]) out.file = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) out.out = argv[++i];
    else if (argv[i] === '--reports' && argv[i + 1]) out.reports = argv[++i];
    else if (argv[i] === '--from-reports') out.fromReports = true;
  }
  return out;
}

/**
 * **全部**样本 jsonl（按日期升序）
 *
 * ★ 2026-12-04 改：原来只取最新一个 → 核对表只反映当天的判定，
 *   前几天的样本（含更早的漏接/说错判定）**根本进不了核对表**。
 *   实测：核对表停在 2026-12-01，而 12-02 / 12-03 又各产出了新样本。
 *   ⇒ 改为跨日聚合（去重逻辑在后面统一做）。
 */
function allSampleFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^巡检判定样本-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort()
    .map((f) => join(dir, f));
}

function loadJsonl(file) {
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* 坏行跳过 */
    }
  }
  return rows;
}

// ── 从历史巡检报告 md 提取判定 ──────────────────────────────
// 为什么要这条路径：样本 jsonl 是 2026-12-01 才加的，之前的判定只留在 md 报告里。
// 不补出来的话，「攒 50 条」还要从零开始等。
const REPORT_LINE = /^- \*\*(.+?)\*\*\s*《(.+?)》\s*(.*?)：(.*)$/;

/** 剥掉报告里粘在正文尾巴上的处置备注（「（已 140 小时，只留证据）」「（补发已关闭…）」这类）
 *
 * 用 indexOf 切而不是正则：备注里**嵌套括号**（「（补发已关闭（selfHealEnabled=false），仅记录）」），
 * 正则很难写对，实测会漏出「，仅记录）」这种残尾。
 */
function stripNoteTail(s) {
  let t = String(s || '');
  for (const mark of ['（已', '（补发已关闭', '（才', '（超过']) {
    const i = t.indexOf(mark);
    if (i >= 0) t = t.slice(0, i);
  }
  return t.trim();
}

/**
 * 这条判定**值不值得人核对**
 *
 * 排除 `too_old` / `too_new`：它们说的是「时间窗过了/还没到」，不是「判得对不对」。
 *   · too_old —— 超过 2 小时时效窗，无论该不该回都不会回 → 人判「该不该回」没有落点
 *   · too_new —— 才几分钟，还在等通知通道 → 同理
 * 把这两种塞进核对表，只会让大哥面对一堆「没法判」的行，白耗注意力。
 */
function worthReviewing(verdict) {
  const v = String(verdict || '');
  return v !== 'too_old' && v !== 'too_new';
}

function loadFromReports(dir) {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => /^巡检-\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .sort();
  const rows = [];
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(REPORT_LINE);
      if (!m) continue;
      const [, tagRaw, title, author, rest] = m;
      const tag = tagRaw.trim();
      // 报告里作者后面可能带冒号，rest 是「说的话 → 处置」
      const [saidPart, actionPart] = String(rest).split('→');
      const said = stripNoteTail(String(saidPart || '').trim());
      const action = stripNoteTail(String(actionPart || '').trim());

      let kind = '';
      let verdict = '';
      if (/说错/.test(tag)) {
        kind = 'wrong';
        const b = tag.match(/分支\s*([A-E])/);
        verdict = b ? b[1] : tag;
      } else if (/太旧/.test(tag)) {
        kind = 'missed';
        verdict = 'too_old';
      } else if (/observe_only/.test(tag)) {
        kind = 'missed';
        verdict = 'observe_only';
      } else if (/漏回|补发/.test(tag)) {
        kind = 'missed';
        verdict = 'reply';
      } else {
        // 其他标签（该收手等）不进核对表
        continue;
      }
      if (!worthReviewing(verdict)) continue;
      rows.push({
        ts: f.replace('巡检-', '').replace('.md', ''),
        kind,
        postId: '',
        title,
        commentId: '',
        author,
        text: said.slice(0, 200),
        verdict,
        note: action.slice(0, 120),
        fromReport: f,
        humanLabel: '',
        review: '',
      });
    }
  }
  return rows;
}

// ── 判读说明 ─────────────────────────────────────────────
const KIND_META = {
  missed: {
    label: '漏回判定',
    question: '这条玩家评论**该不该回**？',
    ok: '该回（机器判对了）',
    bad: 'false_positive = 不该回，机器多判了',
    badLabel: 'false_positive',
  },
  wrong: {
    label: '说错判定',
    question: '玩家**真的在纠正我们**吗？',
    ok: '是纠正（机器判对了）',
    bad: 'false_positive = 不是纠正，机器误判（会误道歉）',
    badLabel: 'false_positive',
  },
  wrong_ignored: {
    label: '「疑似纠正但放过了」',
    question: '这条**是不是其实该算纠正**？',
    ok: '不该算（机器放过是对的）',
    bad: 'false_negative = 该算纠正，机器漏判了',
    badLabel: 'false_negative',
  },
  missed_skipped: {
    label: '「看着像该回、机器拦掉了」',
    question: '这条玩家在跟我们说话，机器认为**不用回** —— 到底该不该回？',
    ok: '不该回（机器拦对了）',
    bad: 'false_negative = 该回，机器漏判了（这是召回口径的关键）',
    badLabel: 'false_negative',
  },
};

/** 机器判定的中文说明（让人看得懂 verdict 是什么） */
function verdictZh(kind, verdict, note) {
  const v = String(verdict || '');
  const map = {
    reply: '通知漏报 → 应补发',
    observe_only: '补发已关闭（D2 档）→ 仅记录',
    too_new: '太新，等通知通道',
    too_old: '超过 2 小时时效窗 → 只留证据',
    gated: '被停发/人工接手挡住',
    kind_skipped: '非答疑类，不在补发范围',
    stuck: '通知到过但处理卡住 → 重新入队',
    ignored: '像纠正但没冲着我们 → 放过',
  };
  if (kind === 'wrong') return `分支 ${v}（${v === 'C' ? '降调讨论，不道歉' : '道歉' }）`;
  return map[v] || v || '-';
}

/** Markdown 单元格转义 */
const cell = (s, n = 60) =>
  String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .slice(0, n);

/** CSV 单元格转义 */
const csv = (s) => `"${String(s ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;

// ---------- 主流程 ----------
const args = parseArgs(process.argv.slice(2));
// `--reports` 允许指向别的报告目录（例如 live 的 reports）——
// 生产数据在 live，而 work 是编辑副本，两边 reports 不共享。
const REPORTS_DIR = args.reports ? resolve(args.reports) : REPORTS;
let rows = [];

if (args.fromReports) {
  rows = loadFromReports(REPORTS_DIR);
} else {
  const files = args.file ? [resolve(args.file)] : allSampleFiles(REPORTS_DIR);
  for (const f of files) {
    if (existsSync(f)) rows.push(...loadJsonl(f));
  }
  if (files.length > 1) {
    console.log(`（已聚合 ${files.length} 天的样本文件）`);
  }
}

if (!rows.length) {
  console.log('没有可核对的判定样本。');
  console.log('');
  console.log('  样本从两处来：');
  console.log('    · 每天巡检自动落：reports\\巡检判定样本-YYYY-MM-DD.jsonl（2026-12-01 起）');
  console.log('    · 历史巡检报告：reports\\巡检-YYYY-MM-DD.md → 加 --from-reports 提取');
  console.log('');
  console.log('  现在一条都没有，说明这段时间巡检没产生「漏回/说错」判定。');
  console.log('  这不是故障 —— D2 档下大部分帖不触发判定。');
  process.exit(0);
}

// 去重：同一帖 + 同一评论 + 同一 kind 只留一行
//   （2026-11-30 的报告里同一条判定重复了 18 次 —— 人核对时那是纯噪音）
const seen = new Set();
const uniq = [];
for (const r of rows) {
  // 时效窗类的判定不进核对表（无论该不该回都不会回 → 人判不出东西）
  if (!worthReviewing(r.verdict)) continue;
  const k = `${r.kind}|${r.postId || r.title}|${r.commentId || r.text}`;
  if (seen.has(k)) continue;
  seen.add(k);
  uniq.push(r);
}

const filteredOut = rows.filter((r) => !worthReviewing(r.verdict)).length;
const dupRemoved = rows.length - uniq.length - filteredOut;

// 按 kind 分组
const groups = { missed: [], wrong: [], wrong_ignored: [], missed_skipped: [] };
for (const r of uniq) (groups[r.kind] ||= []).push(r);

// ── 生成 Markdown ──
const L = [];
L.push('# 巡检判定核对表');
L.push('');
L.push(`> 生成时间：${new Date().toLocaleString('zh-CN')}　·　原始 ${rows.length} 条 → **待核对 ${uniq.length} 条**`);
if (filteredOut) L.push(`> · 已剔除 ${filteredOut} 条「时效窗」判定（too_old / too_new）—— 那类无论该不该回都不会回，人判不出东西`);
if (dupRemoved) L.push(`> · 已合并 ${dupRemoved} 条重复记录（同一条判定被多轮重复写入）`);
L.push('');
L.push('**怎么填**：打开同名 `.csv`（Excel 可开），只填最后两列 `humanLabel` 和 `review`。');
L.push('`humanLabel` 就填 `ok` / `false_positive` / `false_negative` 三个词之一（见下表）。');
L.push('');
L.push('## 怎么核对（只看这三张表，每行只回答一个问题）');
L.push('');
L.push('| 表 | 机器在说什么 | **你要回答的唯一问题** | 判对填 | 判错填 |');
L.push('|---|---|---|---|---|');
for (const k of ['missed', 'wrong', 'wrong_ignored', 'missed_skipped']) {
  const m = KIND_META[k];
  L.push(`| ${m.label} | 见下表「机器判定」列 | ${m.question} | \`ok\` | \`${m.badLabel}\` |`);
}
L.push('');
L.push('**判「该不该回」的口径**（准绳 §六）：答疑类必回 · 纯感慨/吐槽/打招呼可不回 · 人工已接手的不回 · 钱/账号/封禁/求码 不自动表态。');
L.push('');
L.push('**判「是不是纠正」的口径**（准绳 §五 + C4）：必须**冲我们说的**（回复我们或明确提到我们）+ **晚于我们发言**。');
L.push('玩家在我们开口**之前**说的、或只是补充信息 → **不是纠正**。');
L.push('');
L.push('> 事故参照：玩家说「应用商店更新了最新版才能进」= 补充信息，**不是纠正**。');
L.push('> 当时机器判成分支 B 并道了歉 —— 这就是要靠这张表抓出来的错。');
L.push('');

let n = 0;
for (const k of ['missed', 'wrong', 'wrong_ignored', 'missed_skipped']) {
  const list = groups[k];
  if (!list.length) continue;
  const m = KIND_META[k];
  L.push(`## ${m.label}（${list.length} 条）`);
  L.push('');
  L.push('| # | 帖 | 玩家 | 玩家说的话 | 机器判定 | 机器给的依据 | **humanLabel** | 备注 |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const r of list) {
    n++;
    L.push(
      `| ${n} | ${cell(r.title, 18)} | ${cell(r.author || '-', 10)} | ${cell(r.text, 60)} | ${cell(
        verdictZh(k, r.verdict, r.note),
        28
      )} | ${cell(r.note || '-', 30)} | \`\` | \`\` |`
    );
  }
  L.push('');
}

L.push('---');
L.push('');
L.push('## 填完之后');
L.push('');
L.push('把这张表的 `humanLabel` 列填回样本 jsonl（或直接在 CSV 里填），然后跑：');
L.push('');
L.push('```powershell');
L.push('node scripts/inspect-accuracy.mjs            # 算准确率，直接判过没过 D2');
L.push('```');
L.push('');
L.push('D2 通过标准：**漏接判定 ≥ 90%**、**说错误判 ≤ 10%**。');

const outMd = args.out ? resolve(args.out) : join(SKILL, 'reports', `巡检核对表-${new Date().toISOString().slice(0, 10)}.md`);
const outCsv = outMd.replace(/\.md$/i, '.csv');

/** 写表；失败要说清怎么绕开（沙盒里写 live 目录会 EPERM） */
function writeOut(path, content, label) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
  } catch (e) {
    console.error(`\n写 ${label} 失败：${e.code || e.message}`);
    console.error(`  目标：${path}`);
    if (String(e.code) === 'EPERM' || /operation not permitted/i.test(String(e.message))) {
      console.error('  原因：当前环境不允许写这个目录（沙盒只允许写会话工作区）。');
      console.error('  → 加 `--out <可写路径>` 指定输出，例如：');
      console.error('     node scripts/inspect-review.mjs --out output/巡检核对表.md');
    }
    process.exit(1);
  }
}

writeOut(outMd, L.join('\n'), 'Markdown 表');

// ── 生成 CSV（便于 Excel 填）──
const csvLines = ['#,kind,标题,玩家,玩家说的话,机器判定,机器依据,humanLabel,review'];
let cn = 0;
for (const k of ['missed', 'wrong', 'wrong_ignored', 'missed_skipped']) {
  for (const r of groups[k]) {
    cn++;
    csvLines.push(
      [cn, k, r.title, r.author, r.text, verdictZh(k, r.verdict, r.note), r.note, '', ''].map(csv).join(',')
    );
  }
}
// BOM 让 Excel 正确识别 UTF-8
writeOut(outCsv, '\uFEFF' + csvLines.join('\r\n'), 'CSV 表');

console.log(`样本 ${rows.length} 条，去重后 ${uniq.length} 条`);
console.log(`  · 判为漏回   ${groups.missed.length} 条`);
console.log(`  · 判为说错   ${groups.wrong.length} 条`);
console.log(`  · 疑似纠正放过 ${groups.wrong_ignored.length} 条`);
console.log(`  · 看着该回被拦掉 ${groups.missed_skipped.length} 条  ← 召回靠它`);
if (dupRemoved) console.log(`  （合并 ${dupRemoved} 条重复记录）`);
console.log('');
console.log(`表已生成：`);
console.log(`  ${outMd}`);
console.log(`  ${outCsv}`);
console.log('');
console.log('核对方法：每行只回答一个问题（见 md 表头的判读说明），判对填 ok，判错填 false_positive / false_negative。');