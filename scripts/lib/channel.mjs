// 统一通道降级层（2026-11-27 大哥定稿的全局约束）
//
// > 「所有各个操作流程中，应优先使用 taptap CLI，其次使用接口，
// >  最后兜底使用通过 OpenCLI 使用浏览器。」
//
// ## 为什么需要一层统一抽象
//
// 之前每个操作各自硬编码走哪条通道：
//   · 拉评论：lib/thread-source.mjs（CLI 优先 → 旧接口降级）—— 做对了
//   · 拉 feed：lib/http.mjs（纯接口，**没有 CLI**）—— 没做
//   · 发楼中楼：lib/reply-nested.mjs（via='ui' 默认，接口要显式传 api）—— **反了**
//   · 发一级回复：lib/replier.mjs（UI 为主）
//   · 通知：只能走页面上下文（CLI 没这个命令）—— 天然 ②→③
//
// 散落各处的坏处：
//   ① 有的地方 CLI 优先、有的地方没接 CLI → 行为不一致
//   ② 降级没记录 → 不知道「是不是一直靠最慢那条通道」
//   ③ 新加操作容易忘记接 CLI
//
// 所以收拢到这里：**每个操作声明三级，自动降级、自动记录**。
//
// ## 三级顺序（不可颠倒）
//
//   ① cli      —— taptap-cli community-management（数据最全：全文 / total 准确 / 子回复全量）
//   ② api      —— 直接 fetch（匿名 或 页面上下文带 Cookie）
//   ③ browser  —— OpenCLI 驱动已登录 Chrome（最慢但最通用，写操作的兜底）
//
// ## 降级规则
//
//   · CLI 失败**不重试**（没开发者 scope 是确定性失败，重试没意义）→ 直接降级
//   · 每级失败原因都记进 `attempts`，进 trace / doctor
//   · 全失败 → 返回 { ok:false, attempts }（调用方自己决定转人工还是跳过）

/**
 * 依次尝试三级通道
 *
 * @param {object} o
 * @param {string} o.op 操作名（日志/统计用，如 'sendChildReply'）
 * @param {object} [o.tiers] 三级实现，缺哪级就跳过
 * @param {Function} [o.tiers.cli]     () => Promise<Result>
 * @param {Function} [o.tiers.api]     () => Promise<Result>
 * @param {Function} [o.tiers.browser] () => Promise<Result>
 * @param {Function} [o.log]
 * @param {string[]} [o.skip] 跳过的级别（如已知 CLI 没这个命令）
 * @returns {Promise<{ok:boolean, tier:string, result:any, attempts:Array, error?:string}>}
 */
export async function withTierFallback({ op = 'op', tiers = {}, log = () => {}, skip = [] } = {}) {
  const order = [
    ['cli', 'CLI'],
    ['api', '接口'],
    ['browser', '浏览器'],
  ];
  const attempts = [];

  for (const [key, label] of order) {
    if (skip.includes(key)) {
      attempts.push({ tier: key, ok: false, skipped: true, error: 'skip' });
      continue;
    }
    const fn = tiers[key];
    if (typeof fn !== 'function') {
      attempts.push({ tier: key, ok: false, skipped: true, error: 'not_implemented' });
      continue;
    }
    try {
      const r = await fn();
      // 约定：实现返回 { ok:false, error } 表示这一级失败 → 降级
      if (r && r.ok === false) {
        const why = r.error || r.stage || 'failed';
        attempts.push({ tier: key, ok: false, error: why, message: r.message || '' });
        // ★ 2026-12-03：降级时把**原因**也打出来。
        //   原来只有 `（cli_failed）` 这种代号，看不出到底为什么失败；
        //   现在带 message，排查时不用复跑就能判断是权限、参数还是网络。
        log(`    [通道] ${op} 走${label}失败（${why}）→ 降级${r.message ? `：${String(r.message).slice(0, 160)}` : ''}`);
        continue;
      }
      attempts.push({ tier: key, ok: true });
      if (key !== 'cli') {
        // 非首选通道成功 → 记一笔，方便统计「降级率」
        log(`    [通道] ${op} 用${label}成功（CLI 不可用/失败）`);
      }
      return { ok: true, tier: key, result: r, attempts };
    } catch (e) {
      attempts.push({ tier: key, ok: false, error: String(e?.message || e) });
      log(`    [通道] ${op} 走${label}异常（${e?.message || e}）→ 降级`);
    }
  }

  return { ok: false, tier: '', result: null, attempts, error: attempts.map((a) => `${a.tier}:${a.error}`).join(' | ') };
}

/**
 * 通道统计（doctor 用）：最近 N 次操作里各通道的成功次数
 *
 * 为什么要：如果 CLI 一直失败、天天靠浏览器，那是「有 CLI 却没用上」的信号，
 * 应该在 doctor 里看得见，而不是等出问题才发现。
 *
 * @param {Array<{op:string, tier:string}>} history
 */
export function tierStats(history = []) {
  const out = { cli: 0, api: 0, browser: 0, failed: 0 };
  for (const h of history) {
    if (!h?.tier) out.failed++;
    else out[h.tier] = (out[h.tier] || 0) + 1;
  }
  return out;
}

/** 通道优先级说明（写进文档 / doctor 输出，避免以后再搞反） */
export const TIER_PRIORITY_NOTE =
  '通道优先级（大哥 2026-11-27 定）：① taptap CLI（数据最全）→ ② 接口（匿名 / 页面上下文）→ ③ OpenCLI 浏览器（最慢，写操作兜底）。CLI 失败不重试，直接降级，并记录降级原因。';