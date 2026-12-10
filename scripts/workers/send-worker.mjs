// worker 线程：只做「发送」，**不写任何库/文件**（B4-9b，2026-11-19）
//
// 为什么单独成线程：`opencli` 调用是 `spawnSync`（阻塞事件循环）。
// worker_threads 每线程独立事件循环 → 线程内阻塞不影响主线程与其他线程 → N 线程 = N 条真并行。
// 记账（state/SQLite/trace/usage）全部由父进程做，避免多线程并发写库互相覆盖。
//
// ★★ 2026-12-08（v8 K5 / V8-5）：**线程内自己建 CLI 实例**。
//   原来 worker 只建 runner（opencli），不建 CLI → 发送层 `cli` 恒为 null
//   → 三级降级链（CLI → 接口 → 浏览器）**退化两级**，插件四通道全都摸不到 CLI 级。
//   为什么不能由父进程把 CLI 实例传进来：worker_threads 不共享 JS 对象，
//   而 CLI 实例本质是「配置 + spawn」，所以**按配置在每线程内各建一个**（便宜、无状态）。
import { parentPort, workerData } from 'node:worker_threads';

const { config = {}, session = 'tap' } = workerData || {};

// 线程内把接口节流关到最小（节流由父进程的队列令牌桶统一控制）
const cfg = {
  ...config,
  reply: { ...(config.reply || {}), apiIntervalMs: 0 },
};

const [{ createSendLayer }, { makeRunner, }, { createTapCli }, { SKILL_ROOT }] = await Promise.all([
  import('../lib/send-layer.mjs'),
  import('../lib/replier.mjs'),
  import('../lib/taptap-cli.mjs'),
  import('../lib/paths.mjs'),
]);

const runner = makeRunner({ opencliMain: cfg.reply?.opencliMain, session });

/**
 * 线程内的 CLI 实例（★ V8-5）。
 * 建不出来（未装 taptap-cli / 配置坏）→ 返回 null，发送层自动跳过 CLI 级，
 * **不会**因此让发送失败（降级链本来就是「能降就降」）。
 */
const cli = (() => {
  try {
    return createTapCli({
      binary: cfg.taptapCli?.binary || 'taptap-cli',
      root: SKILL_ROOT,
      developerId: Number(cfg.taptapCli?.developerId ?? 1),
      timeoutMs: Number(cfg.taptapCli?.timeoutMs ?? 30000),
      log: () => {},
    });
  } catch {
    return null;
  }
})();

const layer = createSendLayer();

parentPort.on('message', async (msg) => {
  if (!msg || msg.type !== 'send') {
    if (msg?.type === 'shutdown') process.exit(0);
    return;
  }
  const { id, plan } = msg;
  try {
    const r = await layer.send(plan, {
      config: cfg,
      runner,
      // ★ V8-5：把 CLI 注入发送层 —— 这是「四通道接 CLI」的那一跳
      cli,
      log: () => {},
      persist: false, // 只发送：不碰 state/db/usage/trace
    });
    parentPort.postMessage({ type: 'result', id, ok: Boolean(r?.ok), stage: r?.stage, detail: r?.detail, reason: r?.reason, skipped: r?.skipped });
  } catch (e) {
    parentPort.postMessage({ type: 'result', id, ok: false, stage: 'worker_error', error: String(e?.message || e) });
  }
});

parentPort.postMessage({ type: 'ready', hasCli: Boolean(cli) });