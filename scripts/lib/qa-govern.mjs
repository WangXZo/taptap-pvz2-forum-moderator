// QA 自治治理统一入口（O3，2026-11-18）：分层 junk 剔除 → 语义近重复合并 → 归档 + 报告。
// 原则：**只移动不删除**（归档可恢复）；默认 auto（大哥 2026-11-18 决策），出报告供抽检/回滚线索。
import { readFile, writeFile, mkdir, copyFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { renderEntry } from './archive.mjs';
import { scanJunkLayered, scanJunkOfEntries, DEFAULT_JUNK_PATTERNS, DEFAULT_NOISE_PATTERNS } from './qa-junk.mjs';
import { findNearDuplicates, mergeInto, normQuestion } from './qa-dedup.mjs';
import { listEntryFiles, readEntryFile, writeEntryFile } from './qa-entry.mjs';

const p2 = (n) => String(n).padStart(2, '0');
const stampOf = (d) => `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`;

/** 从原始 Markdown 解析条目（与 archive.renderEntry 对称）。
 *  ⚠️ 2026-11-19 审查：原版只取 question/keywords/answer，**丢掉 来源/版本/签名/总结时间/语义确认** ——
 *  治理重写主库时这些元数据会静默消失（实测花盆挂件的「语义确认：true」即如此丢失）。
 *  字段必须与 renderEntry 白名单一一对应。 */
export function parseQaEntries(raw) {
  const out = [];
  const parts = String(raw || '').split(/\n(?=##\s)/g);
  for (const b of parts.slice(1)) {
    if (!/^##\s/m.test(b)) continue;
    const question = (b.match(/^##\s*(?:问：)?(.*)$/m)?.[1] || '').trim();
    const meta = (name) => (b.match(new RegExp(`^-\\s*${name}：(.*)$`, 'm'))?.[1] || '').trim();
    const kwLine = meta('关键词');
    const answer = b.split(/\n---\n/)[1] || '';
    const semRaw = meta('语义确认');
    out.push({
      id: normQuestion(question),
      question,
      keywords: kwLine.split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
      version: meta('版本') || null,
      signature: meta('签名') || null,
      source: meta('来源') || null,
      summarizedAt: meta('总结时间') || null,
      semanticConfirm: semRaw ? /true|是|yes/i.test(semRaw) : false,
      answer: answer.trim(),
    });
  }
  return out;
}

/**
 * 执行 QA 治理。
 * @param {object} o
 * @param {string} o.qaFile
 * @param {string} o.archiveDir
 * @param {Array}  [o.entries]  已解析条目（不给则从 qaFile 解析）
 * @param {object} [o.usage]
 * @param {object} [o.config]
 * @param {boolean} [o.apply]
 * @param {Date} [o.now]
 * @returns {Promise<{junk:Array, groups:Array, keep:Array, before:number, after:number, changed:boolean, archivedFiles:object, report:string}>}
 */
export async function governQa({ qaFile, archiveDir, entries = null, usage = {}, config = {}, apply = true, now = new Date() }) {
  const gcfg = config?.qaGovern || {};
  let raw = '';
  try {
    raw = await readFile(qaFile, 'utf8');
  } catch {
    return { junk: [], groups: [], keep: [], before: 0, after: 0, changed: false, archivedFiles: {}, report: '（答疑库读不到，跳过治理）' };
  }
  const list = entries || parseQaEntries(raw);
  const citedOf = (q) => {
    const st = usage.items?.[q] || usage.items?.[normQuestion(q)];
    return Number(st?.cited || 0);
  };

  // ① 分层 junk/噪声
  const scanned = scanJunkLayered(raw, {
    junkPatterns: gcfg.junkPatterns || DEFAULT_JUNK_PATTERNS,
    noisePatterns: gcfg.noisePatterns || DEFAULT_NOISE_PATTERNS,
    citedOf,
    shortQuestionLen: Number(gcfg.shortQuestionLen ?? 0), // 默认 0=关闭组合判据（防误伤有效短问答）
    shortAnswerLen: Number(gcfg.shortAnswerLen ?? 12),
  });

  // ② 语义近重复（在保留集上做）
  const keepQuestions = new Set(
    scanned.keep.map((b) => (b.match(/^##\s*(?:问：)?(.*)$/m)?.[1] || '').trim()).filter(Boolean)
  );
  const survivors = list.filter((e) => keepQuestions.has(e.question));
  const { groups } = findNearDuplicates(survivors, {
    threshold: Number(gcfg.dedupThreshold ?? 0.94),
    citedOf: (id) => {
      const st = usage.items?.[id];
      return Number(st?.cited || 0);
    },
  });

  const dropIds = new Set();
  const merged = [];
  for (const g of groups) {
    merged.push(mergeInto(g.keep, g.drop));
    for (const d of g.drop) dropIds.add(d.question);
  }
  const mergedByQ = new Map(merged.map((m) => [m.question, m]));

  // ★ 2026-12-01 修（N13）：`finalList` 必须基于 **list**，不能基于 `survivors`
  //
  //   原来：`finalList = survivors.filter(...)`。而 `survivors` 只是「在单文件里找得到同名问题」
  //   的那个**子集**（entries 与单文件对不上时会被过滤掉）。
  //   ⇒ 两个后果，都很严重：
  //     ① `after` 统计错：实测报告出现过「190 → 0 条」，看着像库被清空
  //     ② **`g.keep` 会丢条目**：collect 里 `qaForArchive = g.keep`，
  //        不匹配的那几条会**从后续归档流程里消失**（数据静默丢失）
  //   `survivors` 的正确用途只是「近重复检查的候选集」，不参与最终结果。
  const junkQuestions = new Set(scanned.hits.map((h) => h.question).filter(Boolean));
  const finalList = list
    .filter((e) => !junkQuestions.has(e.question) && !dropIds.has(e.question))
    .map((e) => mergedByQ.get(e.question) || e);

  const before = list.length;
  const after = finalList.length;
  const changed = scanned.hits.length > 0 || groups.length > 0;

  const archivedFiles = {};
  if (apply && changed) {
    await mkdir(archiveDir, { recursive: true }).catch(() => {});
    const stamp = stampOf(now);
    // junk/噪声归档
    if (scanned.hits.length) {
      const f = `${archiveDir}/答疑库-治理剔除-${stamp}.md`;
      const body =
        `# 答疑库 · 治理剔除（${stamp}）\n\n` +
        `> junk 层=求码/加好友/广告（命中即剔，不看引用）；噪声层=无信息标题（引用>0 豁免）。\n` +
        `> **只移动不删除**，可拷回 qa/答疑库.md。\n\n---\n` +
        scanned.hits.map((h) => `\n<!-- ${h.layer}：${h.pattern} -->\n${h.block.trim()}\n`).join('');
      await writeFile(f, body, 'utf8');
      archivedFiles.junk = f;
    }
    // 近重复归档
    if (groups.length) {
      const f = `${archiveDir}/答疑库-治理合并-${stamp}.md`;
      const body =
        `# 答疑库 · 语义近重复合并（${stamp}）\n\n` +
        `> 阈值 ${gcfg.dedupThreshold ?? 0.94}；关键数字冲突（如困难6/困难8）**不合并**。\n` +
        `> 保留者正文已追加「同义问法」。被并条目**只移动不删除**。\n\n---\n` +
        groups
          .map(
            (g) =>
              `\n<!-- 合并到：《${g.keep.question}》 相似度 ${g.similarity} -->\n` +
              g.drop.map((d) => renderEntry(d)).join('\n')
          )
          .join('');
      await writeFile(f, body, 'utf8');
      archivedFiles.merged = f;
    }
    // 主库重写（备份后）
    const backup = `${qaFile}.before-govern-${stamp}`;
    await copyFile(qaFile, backup).catch(() => {});
    const head =
      `# 植物大战僵尸2 · 答疑库\n\n` +
      `> 本文件就是答疑数据库，直接在这里加/改问答即可。改完不用改代码，下一轮自动生效。\n` +
      `> 上次治理：${now.toISOString().slice(0, 16).replace('T', ' ')}（剔除 ${scanned.hits.length} / 合并 ${groups.length} 组 / ${before}→${after} 条）\n\n` +
      `> 格式：\`## 问：\` 问法 / \`- 关键词：\` 匹配词 / \`- 签名：\` 可选 / \`---\` 正文起点\n\n`;
    await writeFile(qaFile, head + finalList.map(renderEntry).join('\n'), 'utf8');
    archivedFiles.backup = backup;
  }

  const report = renderGovernReport({ scanned, groups, before, after, now, apply });
  return { junk: scanned.hits, groups, keep: finalList, before, after, changed, archivedFiles, report, exempted: scanned.exempted };
}

/**
 * **entries 模式**的治理（U1 双源收敛 —— 直接作用于真源）
 *
 * ★ 2026-12-01：`governQa` 读的是 `qaFile`（单文件 `qa/答疑库.md`），
 *   但那是 2026-11-26 起的**废弃回退**，真源是 `qa/entries/`（一条一文件）。
 *   ⇒ 治理扫的根本不是 bot 使用的库，结果再对也没作用到真源上。
 *
 * 对 `entries/` 直接治理：
 *   · 同 id 重复文件（拆分迁移遗留的 `q-xxx.md` / `q-xxx-2.md`）→ 读取阶段去重，多余文件归档
 *   · junk / noise 命中 → 移动文件归档（只移动不删除）
 *   · 近重复 → 被并者归档，保留者**重写**（keywords 已并、claims 已合）
 *
 * @param {object} o
 * @param {string} o.entriesDir    一条一文件目录（真源）
 * @param {string} o.archiveDir    归档目录
 * @param {object} [o.usage]
 * @param {object} [o.config]
 * @param {boolean} [o.apply]
 * @param {Date} [o.now]
 */
export async function governEntries({ entriesDir, archiveDir, usage = {}, config = {}, apply = true, now = new Date() }) {
  const gcfg = config?.qaGovern || {};
  const files = await listEntryFiles(entriesDir);

  const keyOf = (e) => String(e?.id || normQuestion(e?.question) || '').trim();
  const richer = (a, b) => {
    const score = (x) =>
      (x.claims || []).length * 10 +
      ((x.claims || []).some((c) => (c.sources || []).length) ? 5 : 0) +
      (x.split ? 3 : 0);
    return score(b) > score(a) ? b : a;
  };

  // ★ 关键：**读取阶段先合并「同 id 重复文件」**。
  //   若交给 findNearDuplicates，会判成一组近重复，而 keep/drop 的 id 与 question 完全相同
  //   → 用 key 过滤时两条一起消失（实测 dry-run 复现过）。所以在源头按 key 去重。
  const byKey = new Map(); // key → 最佳 entry
  const fileOf = new Map(); // key → 保留的文件名
  const dupes = []; // 被去重掉的重复文件（apply 时移走）
  for (const f of files) {
    let e;
    try {
      e = await readEntryFile(entriesDir, f);
    } catch {
      continue; // 坏文件跳过
    }
    const k = keyOf(e);
    if (!k) continue;
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, e);
      fileOf.set(k, f);
      continue;
    }
    const best = richer(prev, e);
    if (best !== prev) {
      dupes.push({ file: fileOf.get(k), question: prev.question });
      byKey.set(k, best);
      fileOf.set(k, f);
    } else {
      dupes.push({ file: f, question: e.question });
    }
  }
  const list = [...byKey.values()];

  if (!list.length) {
    return {
      junk: [],
      groups: [],
      keep: [],
      before: files.length,
      after: 0,
      changed: false,
      archivedFiles: {},
      report: '（entries 目录为空或读不到，跳过治理）',
      mode: 'entries',
    };
  }

  const citedOf = (q) => {
    const st = usage.items?.[q] || usage.items?.[normQuestion(q)];
    return Number(st?.cited || 0);
  };

  const scanned = scanJunkOfEntries(list, {
    junkPatterns: gcfg.junkPatterns || DEFAULT_JUNK_PATTERNS,
    noisePatterns: gcfg.noisePatterns || DEFAULT_NOISE_PATTERNS,
    citedOf,
    shortQuestionLen: Number(gcfg.shortQuestionLen ?? 0),
    shortAnswerLen: Number(gcfg.shortAnswerLen ?? 12),
  });

  const { groups } = findNearDuplicates(scanned.keep, {
    threshold: Number(gcfg.dedupThreshold ?? 0.94),
    citedOf: (id) => Number(usage.items?.[id]?.cited || 0),
  });

  const dropKeys = new Set();
  const merged = [];
  for (const g of groups) {
    merged.push(mergeInto(g.keep, g.drop));
    for (const d of g.drop) dropKeys.add(keyOf(d));
  }
  // 一律用 key（id 优先），**不能用 question**：同 id 的 keep/drop question 相同，
  // 用 question 做 key 会把保留者和被并者一起过滤掉 → 条目消失。
  const mergedByKey = new Map(merged.map((m) => [keyOf(m), m]));

  const junkKeys = new Set(
    scanned.hits.map((h) => keyOf(h.entry || {}) || String(h.question || '')).filter(Boolean)
  );
  const finalList = list
    .filter((e) => {
      const k = keyOf(e);
      return k && !junkKeys.has(k) && !dropKeys.has(k);
    })
    .map((e) => mergedByKey.get(keyOf(e)) || e);

  // before = **文件数**（含重复文件）；after = 去重 + 治理后的真实条目数
  const before = files.length;
  const after = finalList.length;
  const changed = scanned.hits.length > 0 || groups.length > 0 || dupes.length > 0;

  const archivedFiles = {};
  if (apply && changed) {
    const stamp = stampOf(now);
    const outDir = join(archiveDir, `entries-治理-${stamp}`);
    await mkdir(outDir, { recursive: true }).catch(() => {});

    let moved = 0;
    const moveOne = async (f) => {
      if (!f) return;
      const src = join(entriesDir, f);
      try {
        await rename(src, join(outDir, f));
        moved++;
      } catch {
        try {
          await copyFile(src, join(outDir, f));
          await unlink(src);
          moved++;
        } catch {
          /* 单个失败不阻塞其余 */
        }
      }
    };
    // ① 被剔除 / 被合并掉的
    for (const k of new Set([...junkKeys, ...dropKeys])) await moveOne(fileOf.get(k));
    // ② 同 key 的重复文件
    for (const d of dupes) await moveOne(d.file);
    archivedFiles.movedDir = outDir;
    archivedFiles.moved = moved;

    // ③ 合并后的保留者 → 重写文件
    let updated = 0;
    for (const m of merged) {
      try {
        await writeEntryFile(entriesDir, m, { overwrite: true });
        updated++;
      } catch {
        /* 单个失败不阻塞 */
      }
    }
    archivedFiles.updated = updated;
  }

  const report = renderGovernReport({ scanned, groups, before, after, now, apply });
  return {
    junk: scanned.hits,
    groups,
    keep: finalList,
    before,
    after,
    changed,
    archivedFiles,
    report,
    exempted: scanned.exempted,
    deduped: dupes.length,
    mode: 'entries',
  };
}

/** 治理报告（Markdown） */
export function renderGovernReport({ scanned = {}, groups = [], before = 0, after = 0, now = new Date(), apply = false } = {}) {
  const L = [];
  L.push(`# 答疑库治理报告 ${now.toISOString().slice(0, 10)}`);
  L.push('');
  L.push(`> 模式：${apply ? '**已应用**（归档可恢复）' : 'dry-run（未改库）'} ｜ ${before} → ${after} 条`);
  L.push('');
  const junk = (scanned.hits || []).filter((h) => h.layer === 'junk');
  const noise = (scanned.hits || []).filter((h) => h.layer === 'noise');
  L.push('| 类别 | 条数 | 规则 |');
  L.push('|---|---|---|');
  L.push(`| junk（求码/加好友/广告） | ${junk.length} | 命中即剔 |`);
  L.push(`| noise（无信息标题） | ${noise.length} | 引用>0 豁免（本次豁免 ${scanned.exempted || 0}） |`);
  L.push(`| 近重复合并组 | ${groups.length} | 阈值 0.94 + 数字否决 |`);
  L.push('');
  if (junk.length) {
    L.push('## junk 剔除');
    L.push('');
    for (const h of junk) L.push(`- 《${h.question}》 ← ${h.pattern}`);
    L.push('');
  }
  if (noise.length) {
    L.push('## 噪声剔除');
    L.push('');
    for (const h of noise) L.push(`- 《${h.question}》 ← ${h.pattern}`);
    L.push('');
  }
  if (groups.length) {
    L.push('## 近重复合并');
    L.push('');
    for (const g of groups) {
      L.push(`- 保留《${g.keep.question}》（相似度 ${g.similarity}）← ${g.drop.map((d) => `《${d.question}》`).join('、')}`);
    }
    L.push('');
  }
  if (!junk.length && !noise.length && !groups.length) L.push('_库干净，无需治理_');
  return L.join('\n');
}