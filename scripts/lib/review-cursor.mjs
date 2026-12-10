// 评价守护的「本轮扫哪些页」规划（2026-11-30 抽出，为可单测）
//
// ## 为什么单独成文件
//   review-watch.mjs 是**可执行脚本**（import 就会跑主流程），
//   逻辑藏在里面永远只能靠「看日志猜」。抽出来以后这个决策可以被断言。
//
// ## 修的是什么 bug
//   原来只有 `page = cursor.page + i`：游标推到 172 时，
//   每轮看的都是第 1720 条**以前**的旧评价。
//   而接口 `sort: 'new'` → **第 0 页才是最新评价**。
//   于是「评价守护」实际上退化成「只巡检历史，不看守当下」：
//   新评价要等游标绕一整圈（≈500 页 ≈ 8 小时）才会被扫到。
//
//   实测证据（2026-11-30 live 日志，连续 8 轮）：
//     [采集] from=1580 页 158：10 条（新入队 0）
//     [采集] from=1600 页 160：10 条（新入队 0）
//     …
//     [采集] from=1710 页 171：10 条（新入队 0）
//   第 0 页从没出现在本轮计划里。
//
// ## 契约
//   `planScanPages(cursor, scanPages)` 返回的本轮页号数组
//   **永远以 0 开头**（最新优先），后面才是游标区的历史覆盖。
//   scanPages=1 时只扫第 0 页 —— 这是「宁可不补历史，也不漏当下」的取舍。
//
// @param {number|string} cursorPage 上次停在哪一页
// @param {number} scanPages 每轮最多扫几页
// @returns {number[]} 去重、升序（0 在最前）的页号数组
export function planScanPages(cursorPage, scanPages) {
  const total = Math.max(1, Number(scanPages) || 1);
  const cur = Math.max(0, Number(cursorPage) || 0);
  const out = [0];
  // 历史覆盖只用剩下的名额（scanPages - 1）；
  // 起点 `max(1, cur)`：游标为 0 时历史从第 1 页起（第 0 页已占首位，别浪费名额）
  for (let i = 0; i < total - 1; i++) {
    const p = Math.max(1, cur) + i;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 扫完之后游标该停在哪
 *
 * @param {number[]} planned 本轮实际计划扫的页
 * @param {boolean} reachedEnd 是否已翻到底（400/空页/无 next_page）
 * @returns {number}
 */
export function nextCursorPage(planned, reachedEnd) {
  if (reachedEnd) return 0; // 到底 → 回卷，从头重扫
  const max = Math.max(0, ...(planned || [0]).map((n) => Number(n) || 0));
  return max + 1;
}