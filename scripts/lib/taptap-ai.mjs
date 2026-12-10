// TapTap-AI 取数适配层（薄壳）—— v8 K12 / V8-7，2026-12-08
//
// ## 为什么是「薄壳」
//
// 和 `lib/websearch.mjs` 同一套思路：**不复制实现**。
//   · 读接口 + 发问的协议都在独立 skill `taptap-ai` 里（`scripts/client.mjs`）；
//   · 这里只负责「找到它、调它、失败静默降级」。
// 找不到 skill（别人只拷了这个项目）→ 返回 `null`，调用方按「没有第二源」处理。
//
// ## 大哥 2026-12-08 定的口径
//
//   · **只读 + ask 都接**（草案原意）
//   · 「taptap-ai 如果收任务就调用，**没登录就返回提示引导登录**」
//     → **完全由调用方决定是否调用**；开关在 moderator 的配置里（`taptapAi.enabled`）
//   · ★ **限频归调用方，skill 本体不限制**（大哥 2026-12-08 定）：
//       本文件这一层也**不做**限频/去重 —— 它只是「找 skill + 调 + 降级」。
//       「每帖 1 次 / 每轮 2 次」写在 `collect.mjs`（真正的调用方）里。
//
// ## ⚠️ 与 v8 草案的一处差异（已记录在报告 §一之三 D）
//
// 草案写「`abstract` / `list`+`detail` / `ask` 三类全部走接口」。实核实：
//   · `listConversations` **没有关键词搜索参数**（只有 page/limit/conv_types）
//     → 「翻别人的会话找同题」这条路走不通（要全量扫，不现实）
//   · `getMomentAbstracts(ids)` 取的是**帖子摘要** —— 我们自己就有帖子正文，增量价值很低
//   ⇒ 真正有增量的是 **`ask`（直接问答案）**；只读那一路按草案保留，但别指望它答问题。

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 找 taptap-ai 的 client 入口
 *   ① 环境变量覆盖（多项目共用 / 测试）→ 指向具体文件；设 'none' 明确禁用
 *   ② DSH skills 目录（本机常态）
 *   ③ 旧目录名 openclaw
 *   ④ 同级兄弟目录（有人把两个 skill 放同一父目录）
 */
export function resolveTaptapAiEntry() {
  const override = process.env.DSH_TAPTAP_AI;
  if (override === 'none') return null;
  const candidates = [
    ...(override ? [override] : []),
    resolve(homedir(), '.dsh', 'skills', 'taptap-ai', 'scripts', 'client.mjs'),
    resolve(homedir(), '.openclaw', 'skills', 'taptap-ai', 'scripts', 'client.mjs'),
    resolve(process.cwd(), '..', 'taptap-ai', 'scripts', 'client.mjs'),
  ];
  return candidates.find((p) => p && existsSync(p)) || null;
}

let mod = null;
let loadTried = false;

/** 仅供测试：清缓存，让下次重新解析入口 */
export function _resetForTest() {
  mod = null;
  loadTried = false;
  authTried = false;
  authInfo = null;
}

async function loadMod(log = () => {}) {
  if (!loadTried) {
    loadTried = true;
    const entry = resolveTaptapAiEntry();
    if (!entry) {
      log('  [TapTap-AI] 没找到 taptap-ai skill → 跳过第二取数源');
      return null;
    }
    try {
      mod = await import(pathToFileURL(entry).href);
      log(`  [TapTap-AI] 已加载（${entry}）`);
    } catch (e) {
      log(`  [TapTap-AI] 加载失败（${e.message}）→ 跳过第二取数源`);
      return null;
    }
  }
  return mod;
}

let authTried = false;
let authInfo = null;

/**
 * 探一下：装了没 / 登录了没
 *
 * ★ 大哥口径：「没登录就返回提示引导登录」——
 *   所以这里**不抛错、不阻断**，只把「缺什么」讲清楚，让调用方决定要不要提示。
 *
 * @returns {Promise<{installed:boolean, entry:string|null, authed:boolean,
 *   missing:string[], hint:string}>}
 */
export async function taptapAiStatus({ log = () => {} } = {}) {
  const m = await loadMod(log);
  if (!m) {
    return {
      installed: false,
      entry: null,
      authed: false,
      missing: [],
      hint: '没装 taptap-ai skill（DSH_TAPTAP_AI=/path/to/taptap-ai/scripts/client.mjs 可显式指定）',
    };
  }
  if (!authTried) {
    authTried = true;
    try {
      authInfo = m.loadAuth();
    } catch (e) {
      authInfo = { ok: false, auth: null, missing: ['loadAuth 失败'], error: e?.message };
    }
  }
  const authed = Boolean(authInfo?.ok);
  return {
    installed: true,
    entry: resolveTaptapAiEntry(),
    authed,
    missing: authInfo?.missing || [],
    hint: authed
      ? ''
      : `未登录 TapTap-AI（缺 ${(authInfo?.missing || []).join('/')}）→ ` +
        '请在 taptap-ai skill 里用 OpenCLI 从已登录浏览器取一次登录信息（写入 data/taptap-ai-auth.json 或设 TAPTAP_AI_* 环境变量）',
  };
}

/** 只取「帖子摘要」（只读，无副作用） */
export async function taptapAiAbstract({ ids = [], timeoutMs = 20000, log = () => {} } = {}) {
  const m = await loadMod(log);
  if (!m) return null;
  const st = await taptapAiStatus({ log });
  if (!st.authed) return { ok: false, reason: 'no_auth', mode: 'none', text: '', detail: st.hint, hint: st.hint, ms: 0, refs: [], titles: [] };
  const t0 = Date.now();
  try {
    const r = await m.getMomentAbstracts({ auth: authInfo.auth, ids, timeoutMs });
    if (!r?.ok) {
      return { ok: false, reason: 'http', mode: 'none', text: '', detail: r?.error || '请求失败', ms: Date.now() - t0, refs: [], titles: [] };
    }
    // 摘要内容形状未文档化 → 只做保守提取（拿到什么就返回什么，不猜结构）
    const text = extractAbstractText(r.json);
    if (!text) {
      return { ok: false, reason: 'empty', mode: 'none', text: '', detail: '摘要为空', ms: Date.now() - t0, refs: [], titles: [] };
    }
    return { ok: true, mode: 'abstract', text, detail: `摘要 ${text.length} 字`, ms: Date.now() - t0, refs: [], titles: [], raw: r.json };
  } catch (e) {
    return { ok: false, reason: 'exception', mode: 'none', text: '', detail: String(e?.message || e), ms: Date.now() - t0, refs: [], titles: [] };
  }
}

/** 从 abstract 响应里稳妥地抠出文本（结构未文档化，逐层兜底） */
function extractAbstractText(json) {
  const out = [];
  const walk = (n, depth) => {
    if (!n || depth > 6) return;
    if (typeof n === 'string') return;
    if (Array.isArray(n)) {
      for (const x of n) walk(x, depth + 1);
      return;
    }
    if (typeof n === 'object') {
      for (const k of ['abstract', 'summary', 'text', 'content', 'desc']) {
        const v = n[k];
        if (typeof v === 'string' && v.trim()) out.push(v.trim());
      }
      for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(json, 0);
  // 去重 + 拼接（同一段可能被多个键带出来）
  return [...new Set(out)].join('\n').slice(0, 4000);
}

/**
 * 向 TapTap AI **发问**（🔴 有副作用：真实新建一条会话）
 *
 * @param {object} o
 * @param {string} o.question
 * @param {number} [o.timeoutMs=90000] 流式读多久；到点保留已收到的部分
 * @param {Function} [o.log]
 * @returns {Promise<null|{ok:boolean, mode:'answer'|'none', reason:string, text:string,
 *   detail:string, ms:number, convId?:string, timedOut?:boolean, refs:string[], titles:string[], hint?:string}>}
 *   null = 没装 skill
 */
export async function taptapAiAsk({ question = '', timeoutMs = 90000, log = () => {} } = {}) {
  const m = await loadMod(log);
  if (!m) return null;
  const q = String(question || '').trim();
  if (!q) return { ok: false, mode: 'none', reason: 'no_question', text: '', detail: '', ms: 0, refs: [], titles: [] };
  const st = await taptapAiStatus({ log });
  if (!st.authed) {
    return { ok: false, mode: 'none', reason: 'no_auth', text: '', detail: st.hint, hint: st.hint, ms: 0, refs: [], titles: [] };
  }
  if (typeof m.ask !== 'function') {
    return {
      ok: false,
      mode: 'none',
      reason: 'skill_too_old',
      text: '',
      detail: 'taptap-ai 版本过旧（缺 ask/postSse）→ 请更新 skill',
      ms: 0,
      refs: [],
      titles: [],
    };
  }
  const t0 = Date.now();
  try {
    const r = await m.ask({ auth: authInfo.auth, question: q, timeoutMs });
    const ms = Date.now() - t0;
    if (!r?.ok) {
      return {
        ok: false,
        mode: 'none',
        reason: r?.timedOut ? 'timeout' : 'failed',
        text: String(r?.text || ''),
        detail: r?.error || '发问失败',
        ms,
        convId: r?.conversationId || '',
        timedOut: Boolean(r?.timedOut),
        refs: [],
        titles: [],
      };
    }
    log(`  [TapTap-AI] 发问命中：${r.text.length} 字 / ${ms}ms${r.timedOut ? '（超时截断）' : ''}`);
    return {
      ok: true,
      mode: 'answer',
      reason: '',
      text: String(r.text || ''),
      detail: `${r.text.length} 字`,
      ms,
      convId: r.conversationId || '',
      timedOut: Boolean(r.timedOut),
      refs: [],
      titles: [],
    };
  } catch (e) {
    return { ok: false, mode: 'none', reason: 'exception', text: '', detail: String(e?.message || e), ms: Date.now() - t0, refs: [], titles: [] };
  }
}