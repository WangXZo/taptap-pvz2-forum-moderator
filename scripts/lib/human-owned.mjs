// 人工接管标记（2026-11-27）
//
// ## 为什么单独一个文件
//
// 「人工版主已接手」和「bot 自己判定该收手」是**两件不同的事**：
//
// | 标记 | 谁做的决定 | 对 bot 的效果 |
// |------|-----------|--------------|
// | `humanOwned` | **人**（版主明确接手） | **完全让开**（连答疑都不发） |
// | `chatterStop` | **bot**（回超 N 条 + 玩家不满） | 只停凑热闹，答疑照常 |
//
// 混在一个文件里容易被当成同一件事，进而用错语义（比如人接手了但 bot 还去答疑）。
// 所以拆开：本文件只管 `humanOwned`，`chatterStop` 留在 `post-stop.mjs`。
//
// ## 大哥的定论
//
// > 「人工版主明确接手的帖，bot 让开。」（准绳 §三 铁律 5）
//
// 那个出事的帖（874370548564495081）就是人工已接手 → bot 一个字都不该再说。
//
// ## 标记存哪
//
// `state.posts[id].humanOwned = { at, by, why, note }`（state.json，**不进公开仓库**）
// 命令：`node scripts/post-admin.mjs human-own <id>` / `human-release <id>`

/**
 * 这一帖是不是「人工已接手」
 * @param {object} state
 * @param {string} postId
 * @returns {boolean}
 */
export function isHumanOwned(state, postId) {
  return Boolean(state?.posts?.[String(postId)]?.humanOwned);
}

/** 取标记详情（没有就 null） */
export function humanOwnedOf(state, postId) {
  return state?.posts?.[String(postId)]?.humanOwned || null;
}

/**
 * 标记「人工版主已接手」
 * @returns {{ok:boolean, why:string}}
 */
export function markHumanOwned(state, postId, info = {}) {
  const id = String(postId);
  state.posts = state.posts || {};
  state.posts[id] = state.posts[id] || {};
  if (state.posts[id].humanOwned) {
    return { ok: false, why: '已经标记过了' };
  }
  state.posts[id].humanOwned = {
    at: new Date().toISOString(),
    by: String(info.by || ''),
    why: String(info.why || '人工版主已接手'),
    note: String(info.note || '').slice(0, 200),
  };
  return { ok: true, why: state.posts[id].humanOwned.why };
}

/**
 * 解除「人工已接手」标记
 * @returns {{ok:boolean, why:string}}
 */
export function releaseHumanOwned(state, postId) {
  const id = String(postId);
  const p = state?.posts?.[id];
  if (!p?.humanOwned) return { ok: false, why: '本来就没有标记' };
  delete p.humanOwned;
  return { ok: true, why: '已解除人工接管标记' };
}

/**
 * 这一帖该不该让开（供 watch / collect / 巡检统一调用）
 *
 * 为什么要这个包装：调用方只关心「让不让开」，不该自己判断开关与标记细节。
 * `config.watch.humanOwnedSkip === false` 时整体关掉这个机制（调试用）。
 *
 * @param {object} state
 * @param {string} postId
 * @param {object} [config]
 * @returns {{skip:boolean, why:string, info:object|null}}
 */
export function shouldSkipByHuman(state, postId, config = {}) {
  if (config?.watch?.humanOwnedSkip === false) {
    return { skip: false, why: '机制已关闭（watch.humanOwnedSkip=false）', info: null };
  }
  const info = humanOwnedOf(state, postId);
  if (!info) return { skip: false, why: '', info: null };
  return {
    skip: true,
    why: `人工版主已接手（${info.by || '人'}：${info.note || info.why || '已标记'}）`,
    info,
  };
}