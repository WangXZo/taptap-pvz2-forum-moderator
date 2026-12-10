// TapTap 社区只读接口封装（匿名可读，已实测）
// 写操作不在这里 —— 官方没有写接口，见 lib/replier.mjs（opencli 驱动真实浏览器）

import { writeFileSync, readFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptCliFeed, adaptCliMomentDetail } from './feed-cli.mjs';

const X_UA =
  'V=1&PN=WebApp&LANG=zh_CN&VN_CODE=102&VN=3.62.0&LOC=CN&PLT=PC&DS=Android&OS=Windows&OSV=10&DT=PC&CH=chrome';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const BASE = 'https://www.taptap.cn/webapiv2';

const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export class WafBlocked extends Error {}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------
// 操作最短间隔（用户 2026-11-06：「设置操作最短间隔（0.3s）」）
//
// 所有**匿名接口**请求（feed / 评论）统一在这里排队间隔，
// 比在各调用点手写 sleep 更可靠 —— 不会漏，也不会因为新增脚本而失控。
// 注意：已登录接口（taptap-api.mjs）自己另有 1s 节流，不走这里。
// ------------------------------------------------------------
const MIN_OP_GAP_MS = 300;
let lastReqAt = 0;

async function throttle(fnName = '') {
  const wait = MIN_OP_GAP_MS - (Date.now() - lastReqAt);
  if (wait > 0) await sleep(wait);
  lastReqAt = Date.now();
  void fnName;
}

// ------------------------------------------------------------
// 页面上下文兜底（用户 2026-11-06：WAF 需人工验证，匿名通道随时可能被拦）
//
// 匿名 fetch（本文件的 ttGet）用的是固定 UA、**不带 Cookie** —— 一旦 IP 被 WAF 策略标记，
// 即使人在浏览器里验证过了，匿名请求仍可能继续被拦。
// 而「页面内 fetch」带登录 Cookie + 浏览器指纹，走的是另一条通道。
//
// 所以：由守护进程/采集器在启动时注入一个 pageFetcher，
//      下面的 listFeed / listComments **优先走页面**，失败再退回匿名。
// 这样不用把 opencli 依赖硬塞进 http.mjs。
// ------------------------------------------------------------
let pageFetcher = null;

/** 注入页面上下文 fetcher：(path, params) => Promise<data|null> */
export function setPageFetcher(fn) {
  pageFetcher = typeof fn === 'function' ? fn : null;
}

/** 有页面通道就先用它 */
async function tryPage(path, params) {
  if (!pageFetcher) return null;
  try {
    return await pageFetcher(path, params);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------
// 官方 CLI 通道（2026-11-27 · 准绳 §六「CLI → 接口 → 浏览器」的第一档）
//
// 为什么放在 http.mjs 里惰性初始化：
//   · 调用方（collect.mjs / watch.mjs）**零改动**就能吃到 CLI 优先 —— 不用给每个
//     调用点各写一遍降级（准绳 §六 实现要求 #1 的意图）
//   · CLI 依赖开发者 scope + 本机安装，缺一 → 这一档直接不可用 → 自动落到接口
//
// ⚠️ 两条已知的环境限制（都不是代码问题）：
//   ① DSH 沙盒内 Node spawn 子进程捕获 stdio → `spawnSync cmd.exe EPERM`
//      → 沙盒里 CLI 这一档永远失败 → 自动降级（行为与改造前一致，不会更差）
//   ② `~/.taptap-cli/taptap.lock` 僵死锁 → CLI 自己报 failed to lock config
//      （官方调查结论 §7：删掉那个 0 字节文件即恢复）
// ------------------------------------------------------------
let _cliProvider = null; // 测试注入
let _cliPromise = null; // 惰性创建，进程内只建一次
let _cfgPromise = null; // 配置也只要读一次（CLI 开关 / feed 意图过滤）

/** 读一次配置（进程内缓存；失败返回 null，调用方按「没配置」处理） */
async function getCfg() {
  if (_cfgPromise) return _cfgPromise;
  _cfgPromise = (async () => {
    try {
      const { loadConfig } = await import('./paths.mjs');
      return await loadConfig();
    } catch {
      return null;
    }
  })();
  return _cfgPromise;
}

/** 测试/调用方注入 CLI 实例（传 null 恢复默认） */
export function setTapCliProvider(fn) {
  _cliProvider = typeof fn === 'function' ? fn : null;
}

/** 清掉缓存的 CLI 实例（配置热改 / 测试用） */
export function resetTapCli() {
  _cliPromise = null;
  _cliProvider = null;
  _cfgPromise = null;
}

/** 拿到可用的 CLI 实例；拿不到就返回 null（调用方降级） */
async function getTapCli() {
  // 注入的 provider 是**函数**（每次调用可给不同的桩）→ 要调用它
  if (_cliProvider) {
    try {
      return await _cliProvider();
    } catch {
      return null;
    }
  }
  if (_cliPromise) return _cliPromise;
  _cliPromise = (async () => {
    try {
      const cfg = await getCfg();
      if (!cfg) return null;
      if (cfg?.taptapCli?.enabled === false) return null;
      const appId = String(cfg.appId || '');
      if (!appId) return null;
      const { createTapCli } = await import('./taptap-cli.mjs');
      const cli = createTapCli({
        binary: cfg.taptapCli?.binary || 'taptap-cli',
        root: SKILL_ROOT,
        developerId: Number(cfg.taptapCli?.developerId ?? 1),
        timeoutMs: Number(cfg.taptapCli?.timeoutMs ?? 30000),
        log: (m) => console.log(m),
      });
      return { cli, appId };
    } catch (e) {
      console.warn(`  [CLI] 初始化失败（${e?.message || e}）→ 帖子列表走接口`);
      return null;
    }
  })();
  return _cliPromise;
}

// ------------------------------------------------------------
// WAF 熔断标记（用户 2026-11-06 明确）：
//   「WAF 拦截，无时间限制，需要人工验证解除」
//
// 所以这里**不做自动解封**，也**不重试**（重试只会继续撞、可能加重封禁）：
//   一旦被拦 → 立刻落下 data/waf-blocked.json → 守护进程整体熔断（只留通知源）
//   → 人工到浏览器完成人机验证 → `node scripts/waf.mjs clear` 解除
// ------------------------------------------------------------

export function wafFlagPath() {
  return resolve(SKILL_ROOT, 'data/waf-blocked.json');
}

/** WAF 拦截时落标记（幂等：已经有就不覆盖首次时间） */
export function markWafBlocked(path = '') {
  try {
    const p = wafFlagPath();
    mkdirSync(dirname(p), { recursive: true });
    const old = readWafFlag();
    const body = {
      at: old?.at || new Date().toISOString(),
      lastAt: new Date().toISOString(),
      path: path || old?.path || '',
      hint:
        '到浏览器打开 https://www.taptap.cn 完成人机验证（可能需要滑动/点击），' +
        '验证通过后运行：node scripts/waf.mjs clear',
    };
    writeFileSync(p, JSON.stringify(body, null, 2), 'utf8');
  } catch {
    /* 落标记失败不影响主流程 */
  }
}

/** 读熔断标记（没有返回 null） */
export function readWafFlag() {
  try {
    return JSON.parse(readFileSync(wafFlagPath(), 'utf8'));
  } catch {
    return null;
  }
}

/** 人工确认已解除后清标记 */
export function clearWafFlag() {
  try {
    unlinkSync(wafFlagPath());
    return true;
  } catch {
    return false;
  }
}

export async function ttGet(path, params = {}, { retries = 3, backoff = 5000 } = {}) {
  const qs = new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => [k, String(v)])
  ).toString();
  const url = `${BASE}${path}${qs ? '?' + qs : ''}`;

  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      await throttle(path); // 每次出站请求前先满足 0.3s 最短间隔
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'X-UA': X_UA,
          Accept: 'application/json',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
      });
      const text = await res.text();
      // 阿里云 WAF 拦截会返回 HTML（HTTP 200），不是 JSON
      if (text.trimStart().startsWith('<')) {
        // ⚠️ 不重试：WAF 无自动解封时间，必须人工验证（见本文件顶部说明）
        markWafBlocked(path);
        throw new WafBlocked(`${path} 被 WAF 拦截（HTTP ${res.status}）—— 需人工验证`);
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`${path} 返回非 JSON：${text.slice(0, 120)}`);
      }
      if (!json.success) {
        throw new Error(`API ${path} 失败: ${json.data?.msg || json.data?.error || 'unknown'}`);
      }
      return json.data;
    } catch (e) {
      lastErr = e;
      if (e instanceof WafBlocked) throw e; // WAF → 直接抛，绝不重试
      if (i < retries) {
        const wait = backoff * (i + 1) * 0.4;
        console.warn(`  [退避] ${Math.round(wait / 1000)}s 后重试：${e.message}`);
        await sleep(wait);
      }
    }
  }
  throw lastErr;
}

/**
 * 论坛帖子流。
 * 实测约束：limit 最大 10；sort = created（发布时间降序）/ commented（回复时间）/ default（推荐）。
 *
 * **通道优先级（准绳 §六，2026-11-27）**：① 官方 CLI → ② 页面上下文 → ③ 匿名接口
 *   · CLI 的 `content` 是**全文**（旧接口 summary 硬截 200 字）→ 适配时灌进 topic.summary
 *   · CLI 失败**不重试**（没开发者 scope 是确定性失败）→ 直接降级
 *   · `__source` 标这一条走的是哪一档（CLI / page / api），便于统计降级率
 *   · **WAF 敏感 → 保持串行**（准绳 §九「feed 不变」）：本函数不含任何并发，别在这里加并行
 *
 * @param {object} o
 * @param {Array<number>|number|null} [o.intent] 只拉这些意图的帖子（CLI 的 `moment_intent`：1=问答 / 2=反馈）
 *   · 不传 → 用配置 `taptapCli.feedIntent`（默认 null = 不过滤，行为与改造前一致）
 *   · ⚠️ 只在 CLI 那一档生效；降级到接口时**没有**这个能力（接口无对应参数）→ 看 `__source`
 */
export async function listFeed({ groupId, from = 0, limit = 10, sort = 'default', type = 'feed', intent = undefined }) {
  const cfg = await getCfg();
  // 配置里的 feedIntent：[] / 缺省 = 不过滤（默认）；[1] = 只要问答帖；[1,2] = 问答+反馈
  const cfgIntent = cfg?.taptapCli?.feedIntent;
  const cfgFilter = Array.isArray(cfgIntent) && cfgIntent.length ? cfgIntent : null;
  const wantIntent = intent !== undefined && intent !== null ? intent : cfgFilter;

  // ---- ① 官方 CLI ----
  const cli = await getTapCli();
  if (cli) {
    try {
      // sort 映射：旧接口 created/commented/default ↔ CLI published/commented
      const order = sort === 'commented' ? 'commented' : 'published';
      const page = Math.floor(from / Math.max(1, limit)) + 1;
      const r = await cli.cli.listMoments({ appId: cli.appId, order, page, pageSize: limit, intent: wantIntent });
      if (r?.ok) {
        const adapted = adaptCliFeed(r.result);
        if (adapted.ok) {
          return { list: adapted.list, total: adapted.total, __source: 'cli', fullText: true, intent: wantIntent ?? null };
        }
        // ★ 开了意图过滤时，「0 条」是**合法结果**（今天真没有问答帖），不是「CLI 挂了」
        //   如果这里降级到接口，过滤就白开了 —— 拿回来的是一整页未过滤的帖子。
        if (wantIntent && adapted.why === 'no_moment_id') {
          return { list: [], total: 0, __source: 'cli', fullText: true, intent: wantIntent, emptyByIntent: true };
        }
        console.warn(`  [CLI] 帖子列表形状不认（${adapted.why}）→ 降级到接口`);
      } else {
        console.warn(`  [CLI] 帖子列表失败（${r?.error || 'unknown'}）→ 降级到接口`);
      }
    } catch (e) {
      console.warn(`  [CLI] 帖子列表异常（${e?.message || e}）→ 降级到接口`);
    }
  }

  // ---- ② 页面上下文 ----
  const params = {
    group_id: groupId,
    from,
    limit,
    sort,
    status: 0,
    type,
    with_hot_comment: 'true',
  };
  const viaPage = await tryPage('/webapiv2/feed/v7/by-group', params);
  if (viaPage && Array.isArray(viaPage.list)) {
    return { ...viaPage, __source: 'page', fullText: false, intent: null, intentDropped: Boolean(wantIntent) };
  }

  // ---- ③ 匿名接口 ----
  const viaApi = await ttGet('/feed/v7/by-group', params);
  return { ...viaApi, __source: 'api', fullText: false, intent: null, intentDropped: Boolean(wantIntent) };
}

/**
 * 帖子详情（准绳 §六：详情也应 CLI 优先）
 *
 * 为什么需要：旧接口的 `topic.summary` 硬截 200 字（官方调查结论 §5），
 * 官方 CLI 的 `content` 是全文 —— 详情这一档拿到的是**完整正文**。
 *
 * ⚠️ 当前调用方（collect.mjs）正文走 feed 的 summary；CLI 的 feed 已经给全文，
 *    所以详情请求目前是**按需调用**（谁要全文谁调），不做每帖都拉一遍。
 */
export async function getMomentDetail(momentId, { limit = 30, config = null } = {}) {
  const id = String(momentId || '');
  if (!id) return { ok: false, error: 'no_moment_id' };
  const cli = await getTapCli();
  if (cli) {
    try {
      const r = await cli.cli.getMoment({ appId: cli.appId, momentId: id });
      if (r?.ok) {
        const adapted = adaptCliMomentDetail(r.result);
        if (adapted.ok) return { ok: true, ...adapted.item, __source: 'cli', fullText: true };
        console.warn(`  [CLI] 详情形状不认（${adapted.why}）→ 降级到接口`);
      } else {
        console.warn(`  [CLI] 详情失败（${r?.error || 'unknown'}）→ 降级到接口`);
      }
    } catch (e) {
      console.warn(`  [CLI] 详情异常（${e?.message || e}）→ 降级到接口`);
    }
  }
  // ★ 2026-12-02 修（N17）：参数名是 **`id`**，不是 `moment_id`。
  //   实测日志：`[识图] 补详情失败（API /moment/v3/detail 失败: 「id」必填）`
  //   —— 因为 CLI 一失败（not_found 等）就降级到这里，而这里传 `moment_id` →
  //   接口认不出 → **降级链必挂**，配图/全文都拿不到（识图直接失效）。
  //   对照：`collect.mjs` 里同一接口用的是 `{ id: String(id) }`，那才是对的。
  const params = { id };
  const viaPage = await tryPage('/webapiv2/moment/v3/detail', params);
  if (viaPage && (viaPage.moment || viaPage.topic)) return { ...viaPage, ok: true, __source: 'page', fullText: false };
  const viaApi = await ttGet('/moment/v3/detail', params);
  return { ...viaApi, ok: true, __source: 'api', fullText: false };
}

/**
 * 某帖的一级回复列表（含楼中楼 child_posts）
 * limit 上限：实测 30 可用；50 会报 `ByMomentRequest.limit failed on the 'max' tag`
 *
 * 同样**优先页面上下文**，拿不到再退回匿名。
 *
 * ⚠️ `complete: false` 是**硬信号**（准绳 §六 实现要求 #4）：
 *   旧接口的 `child_posts` **只给前 2 条** → 楼中楼不完整。
 *   调用方（lib/thread-source.mjs、lib/collect.mjs）据此退回「全量模式」，
 *   否则增量表只记「看到的 2 条」→ 其余评论永远接不到（比自增殖更隐蔽的漏接）。
 */
export async function listComments({ momentId, from = 0, limit = 30 }) {
  const params = { moment_id: momentId, from, limit };
  const viaPage = await tryPage('/webapiv2/moment-comment/v1/by-moment', params);
  if (viaPage && Array.isArray(viaPage.list)) return { ...viaPage, complete: false };
  const viaApi = await ttGet('/moment-comment/v1/by-moment', params);
  return { ...viaApi, complete: false };
}

/** 摊平 TapTap 富文本 contents.json 为纯文本 */
export function flattenContents(contents) {
  const blocks = contents?.json;
  if (!Array.isArray(blocks)) return '';
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string' && node.text) out.push(node.text);
    if (Array.isArray(node.children)) node.children.forEach(walk);
  };
  blocks.forEach(walk);
  return out.join('').replace(/\s+/g, ' ').trim();
}

/** 从帖子条目里取标题 + 正文 */
export function extractText(item) {
  const m = item.moment || {};
  const topic = m.topic || {};
  const title = (topic.title || '').trim();
  const summary = (topic.summary || '').trim();
  const body = title || summary ? '' : flattenContents(m.contents);
  return {
    title,
    summary,
    body,
    text: [title, summary, body].filter(Boolean).join('\n'),
  };
}

/**
 * 取帖子配图（实测 2026-11-16，evidence/06）：
 *   图在 `moment.topic.footer_images[]`，**不在 contents.json**（topic 帖 type=2 无 contents.json）。
 *   feed 层 list item 已带 footer_images → 取图无需额外 detail 请求。
 *   匿名 + X-UA 即可读；CDN img2-tc.tapimg.com 无防盗链，裸 GET original_url 即 200。
 * 返回 [{url(原图 original_url), mediumUrl, smallUrl, width, height, format, size}]。OCR/VLM 用 url。
 */
export function extractImages(item) {
  const t = item?.moment?.topic || {};
  const arr = Array.isArray(t.footer_images) ? t.footer_images : [];
  return arr
    .filter((im) => im && (im.original_url || im.url))
    .map((im) => ({
      url: im.original_url || im.url,
      mediumUrl: im.medium_url || '',
      smallUrl: im.small_url || '',
      width: Number(im.width || 0),
      height: Number(im.height || 0),
      format: im.original_format || '',
      size: Number(im.original_size || 0),
    }));
}

/** 取帖子的「活动时间」：优先最后回复时间，其次发布时间 */
export function activityTime(item) {
  const m = item.moment || {};
  return Number(m.commented_time || m.publish_time || m.created_time || 0);
}

export const publishTime = (item) => Number(item?.moment?.publish_time || item?.moment?.created_time || 0);

export const MOMENT_URL = (id) => `https://www.taptap.cn/moment/${id}`;
