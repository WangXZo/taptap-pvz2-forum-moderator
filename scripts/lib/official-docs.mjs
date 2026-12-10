// 官方公告/前瞻 → 资料库（qa/资料/doc-*.md）
//
// ## 为什么要这条通道（2026-12-10，大哥指出的缺口）
//
// 官方【前瞻】公布的活动信息（例：新手狂欢季）是「活动上线前唯一权威口径」，
// 但此前**完全没有自动通道**：
//   · `collect.mjs` 的沉淀只处理「他人已回复」的**提问帖** → 公告帖根本不走那条路；
//   · `config.ingest` 的 official 源只吃**手填 url 列表**，产出是 facts 不是 doc；
//   · `qa/资料/` 全是人写的。
// 于是每条官方公告都得大哥贴链接、我手工整理 —— 又是「每次都要人提醒」。
//
// ## 大哥 2026-12-10 的三条口径（改代码前先读）
//
// 1. **官方账号主页 <https://www.taptap.cn/user/742642281> 大部分是整活** ——
//    所以必须有一道「像不像公告」的闸，**不能见帖就收**。见 `looksLikeAnnouncement()`。
// 2. **不做更新**：同名 doc 已存在就跳过，绝不覆盖别人手写的资料。
// 3. **不标「前瞻」状态**：只把活动本身说明白，不加 status/前瞻字段。
//
// ## 数据从哪来
//
// 官方帖本来就会进论坛 feed（`/feed/v7/by-group`）→ 复用现有抓取，**不新增接口、不新增风险**。
// 命中后若正文被截断（列表里只有 200 字），用 `getMomentDetail` 补全文。

import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { dirname } from 'node:path';
import { extractKeywords } from './summarize.mjs';

/** 官方版主账号（大哥指定） */
export const DEFAULT_OFFICIAL_UIDS = ['742642281'];

/** 官方号里「整活」类帖的特征 —— 命中就不当公告 */
const JOKE_RE = /整活|玩梗|搞笑|沙雕|段子|表情包|二创|同人|抽奖送礼|水一|闲聊/;

/** 标题要像公告：带书名号栏目，或明确是公告/前瞻/更新说明 */
const TITLE_HINT_RE = /【[^】]{1,10}】|公告|前瞻|更新说明|版本更新|活动预告|活动规则/;

/** 正文里得有「活动要素」，否则只是普通发言 */
const BODY_HINT_RE = /活动|奖励|签到|返场|领取|参与|上线|更新|兑换|礼包|掉落/;

/** 这条帖子是不是官方账号发的 */
export function isOfficialAuthor(authorId, uids = DEFAULT_OFFICIAL_UIDS) {
  const id = String(authorId || '');
  return Boolean(id) && uids.map(String).includes(id);
}

/**
 * 像不像「活动公告」—— 整活的官方帖要挡掉
 *
 * 判据是**可解释的三条**（不做模型判断，零成本）：
 *   ① 标题带栏目/公告词  ② 正文里有活动要素  ③ 不含整活特征
 *
 * 🔴 2026-12-10（大哥）：「为什么有字数？用 CLI 读全文」——
 *   原来用「正文 ≥N 字」当判据，是拿**列表截断的 200 字**当替身：既漏短公告、又误收长整活。
 *   现在**不再看字数**：调用方先读全文（getMomentDetail 的 CLI 档 `fullText:true`），
 *   本文只对全文做内容判断；读不到全文时调用方直接跳过。
 */
export function looksLikeAnnouncement({ title = '', text = '' } = {}) {
  const t = String(title || '').trim();
  const b = String(text || '').trim();
  if (!t) return false;
  if (JOKE_RE.test(t) || JOKE_RE.test(b.slice(0, 120))) return false;
  if (!TITLE_HINT_RE.test(t)) return false;
  if (!BODY_HINT_RE.test(b)) return false;
  return true;
}

/** 资料库文件名：用 momentId 保证唯一（中文标题不做 slug，避免路径问题） */
export function docIdOf(momentId) {
  return `doc-official-${String(momentId).replace(/\D/g, '')}`;
}

/** 从 feed item 里取标题/正文（列表里的正文可能被截断） */
export function textOfItem(it = {}) {
  const m = it.moment || it;
  const topic = m.topic || {};
  const title = String(topic.title || '').trim();
  const summary = String(topic.summary || '').trim();
  const blocks = m.contents?.json || [];
  const parts = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (typeof n.text === 'string' && n.text) parts.push(n.text);
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  blocks.forEach(walk);
  const body = parts.join('').trim();
  return { title, text: [summary, body].filter(Boolean).join('\n').trim() };
}

/** 生成 doc markdown（frontmatter 与 qa/资料 现有格式一致） */
export function buildDocMarkdown({ title, text, momentId, url, updated, confidence = 95 } = {}) {
  const id = docIdOf(momentId);
  const kws = extractKeywords(title, text).slice(0, 24);
  const body = String(text || '')
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/^/s, ''))
    .join('\n\n');
  return `---
id: ${id}
title: ${title}
type: announcement
keywords: [${kws.join(', ')}]
tags: [官方, 公告]
scope: 官方帖原文（自动收录，不做改写）
updated: ${updated}
confidence: ${confidence}
source: ${url}
---

## 官方原文

${body}

## 边界

- 本文件是**官方帖原文的自动收录**，不是二次解读；有疑问以游戏内为准
- 自动通道**不覆盖/不更新**已存在的资料文件（同名即跳过）
`;
}

const exists = async (p) => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * 把 feed 里的官方公告落成资料文件
 *
 * @param {object} o
 * @param {Array}  o.items           feed 原始条目（会在这里筛官方 + 像不像公告）
 * @param {object} o.config
 * @param {Function} [o.detailFn]    补全文： (momentId) => detail（默认不补，用列表里的文本）
 * @param {string} o.docDir          qa/资料 目录
 * @param {string} o.doneFile        data/official-docs.json（幂等记录）
 * @param {Function} [o.log]
 * @param {string} [o.today]         updated 日期（测试注入）
 */
export async function ingestOfficialDocs({
  items = [],
  config = {},
  detailFn = null,
  docDir,
  doneFile,
  log = () => {},
  today = null,
} = {}) {
  const st = { candidates: 0, created: 0, skipped: 0, ids: [] };
  if (!docDir || !doneFile) throw new Error('need docDir/doneFile');
  const uids = config.official?.uids?.length ? config.official.uids : DEFAULT_OFFICIAL_UIDS;

  let done = {};
  try {
    done = JSON.parse(await readFile(doneFile, 'utf8'))?.done || {};
  } catch {
    done = {};
  }

  const updated = today || new Date().toISOString().slice(0, 10);
  let changed = false;

  for (const it of items) {
    const m = it.moment || it;
    const momentId = String(m.id_str || m.id || '');
    if (!momentId) continue;
    if (!isOfficialAuthor(m.author?.id, uids)) continue;
    if (done[momentId]) continue;

    let { title, text } = textOfItem(it);

    // ★ 2026-12-10（大哥）：「为什么有字数？用 CLI 读全文」
    //   列表里的正文是 **200 字截断**（feed 侧硬截），拿它当判断依据是拿替身当真相。
    //   所以官方帖**一律先读全文**：getMomentDetail 走 CLI 档时标 `fullText: true`，
    //   判据只用全文；拿不到全文就跳过，**绝不拿截断文本下结论**。
    let fullText = false;
    if (!detailFn) {
      log('  [官方资料] 没有配置全文读取（detailFn）→ 跳过');
      st.skipped++;
      continue;
    }
    try {
      const det = await detailFn(momentId);
      fullText = det?.fullText === true || det?.__source === 'cli';
      const full = textOfItem(det?.moment ? { moment: det.moment } : det || {});
      if (full.text) text = full.text;
      if (!title && full.title) title = full.title;
    } catch (e) {
      log(`  [官方资料] 读全文失败（${e?.message || e}）→ 跳过`);
      st.skipped++;
      continue;
    }
    if (!fullText) {
      log('  [官方资料] 只拿到列表摘要（CLI 全文不可用）→ 跳过，不拿截断文本下判断');
      st.skipped++;
      continue;
    }
    if (!looksLikeAnnouncement({ title, text })) {
      st.skipped++;
      continue;
    }
    st.candidates++;

    const id = docIdOf(momentId);
    const file = `${docDir}/${id}.md`;
    // ✅ 大哥口径②：不做更新 —— 已存在就跳过
    if (await exists(file)) {
      done[momentId] = id;
      changed = true;
      st.skipped++;
      log(`  [官方资料] ${id} 已存在 → 跳过（不覆盖）`);
      continue;
    }

    const url = `https://www.taptap.cn/moment/${momentId}`;
    const md = buildDocMarkdown({ title, text, momentId, url, updated });
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, md, 'utf8');
      done[momentId] = id;
      changed = true;
      st.created++;
      st.ids.push(id);
      log(`  [官方资料] 收录《${title}》 → qa/资料/${id}.md`);
    } catch (e) {
      log(`  [官方资料] 写入失败（${e?.message || e}）→ 下轮重试`);
    }
  }

  if (changed) {
    try {
      await mkdir(dirname(doneFile), { recursive: true });
      await writeFile(doneFile, JSON.stringify({ done }, null, 2), 'utf8');
    } catch {
      /* 幂等文件写失败不致命：下次可能重复判断，但有 exists 兜底 */
    }
  }
  return st;
}