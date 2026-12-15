// TapTap 官方 CLI 封装（读 + 写，2026-11-20 起，写通道 2026-12-03 补齐参数）
//
// 为什么上官方 CLI：
//   旧通道（浏览器页面内 fetch `/webapiv2/moment/v3/detail`）有两个**平台级硬截断**：
//     ① `topic.summary` 只给 200 字（实测 5 种参数组合都一样，无全文字段）
//        → 我们曾经自己都说「正文断在这儿了？」，玩家还反问「是不是有读取字数限制」
//     ② `child_posts` 只返前 2 条，且 `by-comment` 400 / `child`、`by-parent` 404
//        → 我们自己发出去的子回复都读不到，幂等门一直在盲判
//   官方 CLI 的 `get-community-moment` / `list-community-moment-child-replies` 给全量。
//
// 实测事实（2026-11-20，详见 output/PVZ2-官方CLI调查结论-20261120.md）：
//   · `developer_id` 是**必填整数**，但读接口服务端**不校验归属** → 填 1 就能读
//   · 写接口（create-reply / create-reply-child）要「论坛主管理员」，普通版主 403
//   · `--data` **必须传文件**（UTF-8 无 BOM）：PowerShell 管道/引号/Set-Content utf8 都会坏
//   · 输出里可能混进 node 的 stderr 告警 → 只取第一个 `{` 到最后一个 `}`
//
// 通道优先级（2026-11-27 大哥定，2026-12-03 重申维持）：**CLI → 接口 → 浏览器**。
//   CLI 失败照常降级，不因「预期失败」就跳过尝试。
//
// ★ 2026-12-03 修的两个写通道缺陷（都在这文件里）：
//   ① **写命令漏传 `--yes`** → CLI 一律返回 `confirmation_required`（exit 10），请求根本没发出去。
//      日志里那条「create-community-moment-reply 返回 10」就是这么来的。
//   ② **`developer_id` 放错了位置** → CLI 只认 `--dev-id` flag，`--data` 里的一律不采纳。
//   两个都补齐后，写命令才能真正走到「权限够不够」这一层，而不是卡在参数校验。
//
// ★ 同批修的 DEP0190：原来用 `shell: true` 找 `.ps1/.cmd` 包装，
//   Node 24 会警告「参数不转义、只拼接」。改成顺着包装找到 entry js 直接跑 node（见 resolveCliEntry），
//   无 shell、零转义；找不到才回退老办法。

import { spawnSync, spawn as spawnChild } from 'node:child_process';
import { writeFileSync, mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { join, resolve, dirname, delimiter as pathDelimiter } from 'node:path';
import { resolveEntryJs, ENTRY_SUBPATHS } from './cli-entry.mjs';

/** 从 CLI 输出里抠出 JSON 信封（stdout 可能混入 stderr 告警） */
export function pickEnvelope(raw) {
  const s = String(raw || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

/**
 * 统一解包：{ok:true, data:{result}} → result；失败 → {ok:false, ...}
 *
 * ★ 2026-12-03 改：**保留诊断字段**。
 *   原来只取 `subtype/type`（当 error 名）、`code`（当 status）、`message`，
 *   把 CLI 真正用来定位问题的 `hint` / `param` / `params` / `catalog.source_version` 全丢了。
 *   结果日志里只有一句「返回 10：confirmation_required」——
 *   看不出是参数错、权限错、还是校验错，得手工复跑才能查。
 *
 *   修错误不能只是把提示消掉：**出错时日志必须能定位问题**。
 *   所以这里把这些字段原样带回，由调用方按需打印。
 */
export function unwrap(env) {
  if (!env) return { ok: false, error: 'no_output', detail: 'CLI 无输出或输出非 JSON' };
  if (env.ok === false) {
    const e = env.error || {};
    return {
      ok: false,
      error: e.subtype || e.type || 'cli_error',
      type: e.type,
      subtype: e.subtype,
      status: e.code,
      message: e.message || '',
      // 定位用：CLI 会指明哪个字段错、怎么改、schema 版本
      hint: e.hint,
      param: e.param,
      params: e.params,
      catalogVersion: e.catalog?.source_version,
    };
  }
  const d = env.data;
  if (!d) return { ok: false, error: 'no_data' };
  // 读接口统一是 {result:{...}}，兼容裸 result
  return { ok: true, result: d.result ?? d, status: d.status };
}

/**
 * 定位官方 CLI 的**入口 js**，用于绕开 shell
 *
 * ## 为什么要这么绕
 *
 * Windows 上 `taptap-cli` 是 `.ps1` / `.cmd` 包装，`spawn` 不经过 shell 找不到它。
 * 但开了 `shell: true` 会触发 Node 的 **DEP0190** 弃用警告：
 *   「Passing args to a child process with shell option true can lead to
 *     security vulnerabilities, as the arguments are not escaped, only concatenated.」
 * 因为 shell 模式下参数**不转义、只拼接**，含 `&` `|` `>` 会被当 shell 语法 —— 这是真的注入面。
 *
 * 解法：像对 opencli 那样，顺着包装脚本找到真正的 entry js，直接用 node 执行：
 *   spawn(process.execPath, [entryJs, ...args])
 * → 无 shell、参数零转义、也不再有 DEP0190。
 *
 * ## 找不到怎么办
 *
 * 回退到原来的 `spawn(binary, args, { shell: true })` —— 宁可留个警告，也不能因为
 * 环境差异把整条 CLI 通道废掉（它是一级回复的第一优先级）。
 *
 * 公共实现见 `lib/cli-entry.mjs`（`install.mjs` / `replier.mjs` 也用）。
 *
 * @param {string} binary 命令名或绝对路径
 * @param {string[]} pathDirs 用于在 PATH 里查找的目录列表
 * @returns {string|null} entry js 绝对路径；找不到返回 null
 */
function resolveCliEntry(binary, pathDirs) {
  return resolveEntryJs({
    cmd: binary,
    subpaths: ENTRY_SUBPATHS['taptap-cli'],
    envKey: 'TAPTAP_CLI_ENTRY',
    pathDirs,
  });
}

/**
 * @param {object} o
 * @param {string} [o.binary='taptap-cli']
 * @param {string} o.root           skill 根目录（临时文件放这里，因为 --data @path 必须在 cwd 内）
 * @param {number} [o.developerId=1] 官方 CLI 必填整数；读接口不校验归属，写接口需真实管理员
 * @param {number} [o.timeoutMs=30000]
 * @param {Function} [o.log]
 * @param {Function} [o.spawn]      注入 spawnSync（测试用）
 */
export function createTapCli({
  binary = 'taptap-cli',
  root,
  developerId = 1,
  timeoutMs = 30000,
  log = () => {},
  spawn = spawnSync,
  /** 异步 spawn 注入点（测试用）；默认 node:child_process.spawn */
  spawnChild: spawnChildImpl = spawnChild,
  /** entry js 解析注入点（测试用）；默认走 PATH 查找 */
  resolveEntry: resolveEntryImpl = resolveCliEntry,
} = {}) {
  const base = resolve(root || '.');
  const tmpDir = join(base, 'data', 'tmp');
  let seq = 0;

  // 入口 js 只解析一次（结果缓存）
  let entryCache;
  const cliEntry = () => {
    if (entryCache !== undefined) return entryCache;
    const dirs = (process.env.PATH || '').split(pathDelimiter).filter(Boolean);
    entryCache = resolveEntryImpl(binary, dirs);
    if (entryCache) log(`  [CLI] 走 entry js（无 shell）：${entryCache}`);
    else log('  [CLI] 未找到 entry js → 回退 shell 调用（会有 DEP0190 警告）');
    return entryCache;
  };

  /**
   * 打印一次 CLI 失败的**完整诊断**
   *
   * 原则（大哥 2026-12-03 明确）：**出错必须在日志里输出对应信息，方便定位问题**，
   * 不能为了「让日志好看」把提示抹掉。所以这里把能定位问题的东西全打出来：
   *   · 哪个操作（op）、退出码
   *   · CLI 给的错误分类（type/subtype）与原文 message
   *   · CLI 的 hint（它会直接告诉你该怎么改）
   *   · 定位到具体字段（param / params）
   *   · 本次实际传的关键参数（app_id / dev_id / 是否带 --yes）
   *   · stderr 尾部（spawn 层的问题只在这里看得到）
   *
   * 日志分两行：第一行给人扫，第二行是诊断细节。宁可啰嗦，不可缺失。
   */
  function logFailure(op, r, extra = {}) {
    const exit = r?.status;
    const env = pickEnvelope(`${r?.stdout || ''}\n${r?.stderr || ''}`);
    const u = env ? unwrap(env) : { ok: false, error: 'no_envelope' };

    // 第一行：一眼看出「哪个操作、什么错」
    const kind = u.type || u.subtype ? `${u.type || ''}${u.type && u.subtype ? '/' : ''}${u.subtype || ''}` : u.error;
    log(`  [CLI] ${op} 失败 exit=${exit ?? '?'}：${kind}${u.message ? ` — ${String(u.message).slice(0, 200)}` : ''}`);

    // 第二行：诊断细节（只打有值的）
    const bits = [];
    if (u.hint) bits.push(`hint=${String(u.hint).slice(0, 240)}`);
    if (u.param) bits.push(`param=${u.param}`);
    if (Array.isArray(u.params) && u.params.length) {
      bits.push(`params=${u.params.map((p) => `${p.name}(${p.reason})`).join(', ')}`);
    }
    if (u.catalogVersion) bits.push(`schema=${u.catalogVersion}`);
    if (extra.appId) bits.push(`app_id=${extra.appId}`);
    if (extra.devId !== undefined) bits.push(`dev_id=${extra.devId}`);
    bits.push(`--yes=${extra.write ? '已带' : '未带'}`);
    if (extra.tmpRel) bits.push(`data=${extra.tmpRel}`);
    if (extra.stderrTail) bits.push(`stderr=${extra.stderrTail}`);
    log(`        ↳ ${bits.join('  ')}`);

    return u;
  }

  /**
   * 组装调用参数
   *
   * ## 两个必须放在 **flag** 里、不能塞进 `--data` 的字段
   *
   * CLI 的帮助里写着：
   *   「Input contract: only --dev-id and --app-id are exposed as scope flags.
   *     Put every other operation input in --data JSON.」
   *
   * 实测（2026-12-03）：写命令只传 `--app-id` 时，`--data` 里的 `developer_id`
   * **不被采纳**，直接报 `required field "developer_id" is missing`。
   * 必须用 `--dev-id` 传。
   *
   * ## 写命令必须显式 `--yes`
   *
   * CLI 给写操作加了**风险闸门**（risk: write）：不带 `--yes` 一律返回
   * `confirmation_required`（exit 10），请求根本不会发出去。
   * 这就是 2026-12-03 日志里那条「返回 10：confirmation_required」的真因 —— 我们漏传了。
   *
   * ⚠️ `--yes` **只给写命令加**：读命令带它有可能被判未知 flag。
   */
  function buildArgs(op, payload, rel, { write }) {
    const args = ['community-management', op];
    // scope：必须走 flag
    args.push('--dev-id', String(payload.developer_id ?? developerId ?? 1));
    args.push('--app-id', String(payload.app_id ?? ''));
    args.push('--data', `@${rel}`, '--json');
    if (write) args.push('--yes');
    return args;
  }

  /** 统一执行：优先 entry js（无 shell），回退 shell */
  function runSync(op, args, timeout, opts) {
    const entry = cliEntry();
    if (entry) {
      // 直接跑 entry js —— 无 shell，参数零转义
      const r = spawn(process.execPath, [entry, ...args], {
        cwd: base,
        encoding: 'utf8',
        timeout,
      });
      // 沙盒里 spawn node 也可能被拦，直接冒泡成 spawn_failed 由上层降级
      return r;
    }
    // 回退：老办法（会有 DEP0190 警告，但功能正常）
    return spawn(binary, args, { cwd: base, encoding: 'utf8', timeout, shell: true, ...opts });
  }

  /** 调用一次官方 CLI 操作 */
  function call(op, payload, { timeout = timeoutMs, write = false } = {}) {
    if (!existsSync(tmpDir)) {
      try { mkdirSync(tmpDir, { recursive: true }); } catch { /* 并发下可能已被建好 */ }
    }
    const name = `tt-${process.pid}-${Date.now()}-${(seq++).toString(36)}.json`;
    const rel = `data/tmp/${name}`;
    const abs = join(base, rel);
    // ⚠️ UTF-8 无 BOM：writeFileSync 默认就是这个，别用 PowerShell 的 Set-Content utf8（会带 BOM）
    writeFileSync(abs, JSON.stringify(payload), 'utf8');
    try {
      const args = buildArgs(op, payload, rel, { write });
      const r = runSync(op, args, timeout);
      if (r?.error) {
        // spawn 层失败（找不到命令 / 被沙盒拦 / 超时）—— 这里的错误只有 r.error 能说明
        const msg = String(r.error.message || r.error);
        const code = r.error.code || '';
        log(`  [CLI] ${op} 调用失败：${code ? `${code} ` : ''}${msg}`);
        log(
          `        ↳ app_id=${payload.app_id ?? '?'}  dev_id=${payload.developer_id ?? developerId}  ` +
            `--yes=${write ? '已带' : '未带'}  entry=${cliEntry() ? 'js' : 'shell 回退'}  data=${rel}`,
        );
        return { ok: false, error: 'spawn_failed', code, message: msg };
      }
      if (r?.status !== 0) {
        // CLI 自己返回非 0：把完整诊断打出来（含 hint / param / params / --yes 状态）
        const u = logFailure(op, r, {
          appId: payload.app_id,
          devId: payload.developer_id ?? developerId,
          write,
          tmpRel: rel,
          stderrTail: String(r?.stderr || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 200),
        });
        return u.ok ? u : { ...u, exitCode: r?.status };
      }
      return unwrap(pickEnvelope(r?.stdout));
    } catch (e) {
      log(`  [CLI] ${op} 异常：${e?.message || e}`);
      return { ok: false, error: 'exception', message: String(e?.message || e) };
    } finally {
      try { unlinkSync(abs); } catch { /* 临时文件清不掉无所谓 */ }
    }
  }

  const scope = (appId) => ({ app_id: String(appId), developer_id: Number(developerId) });

  /**
   * 异步调用（可并行）
   *
   * 为什么需要：`listThread` 要给每个一级回复补子回复，串行 spawnSync 时
   * 一帖 5 个回复就是 5 × ~1.5s = 7.5 秒（实测 fetch_comments 平均 1880ms 就是这么来的）。
   * 改成异步 spawn 后可以并发，N 个回复 ≈ 1.5s。
   *
   * 与同步 call 的关系：逻辑等价，只是不阻塞事件循环。失败语义一致。
   */
  function callAsync(op, payload, { timeout = timeoutMs, write = false } = {}) {
    return new Promise((resolvePromise) => {
      if (!existsSync(tmpDir)) {
        try { mkdirSync(tmpDir, { recursive: true }); } catch { /* 并发下可能已被建好 */ }
      }
      const name = `tt-${process.pid}-${Date.now()}-${(seq++).toString(36)}.json`;
      const rel = `data/tmp/${name}`;
      const abs = join(base, rel);
      try {
        writeFileSync(abs, JSON.stringify(payload), 'utf8');
      } catch (e) {
        return resolvePromise({ ok: false, error: 'tmp_write_failed', message: String(e?.message || e) });
      }
      // ★ 与 call() 共用 buildArgs → --dev-id / --yes 不会有一条通道漏掉
      const args = buildArgs(op, payload, rel, { write });
      const entry = cliEntry();
      let child;
      try {
        // 有 entry js 就直连 node（无 shell、无 DEP0190）；否则回退 shell
        child = entry
          ? spawnChildImpl(process.execPath, [entry, ...args], { cwd: base })
          : spawnChildImpl(binary, args, { cwd: base, shell: true });
      } catch (e) {
        try { unlinkSync(abs); } catch {}
        log(`  [CLI] ${op} 启动失败：${e?.message || e}`);
        return resolvePromise({ ok: false, error: 'spawn_failed', message: String(e?.message || e) });
      }
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (out) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { unlinkSync(abs); } catch {}
        resolvePromise(out);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        log(`  [CLI] ${op} 超时 ${timeout}ms（已 kill）`);
        log(`        ↳ app_id=${payload.app_id ?? '?'}  dev_id=${payload.developer_id ?? developerId}  --yes=${write ? '已带' : '未带'}  data=${rel}`);
        finish({ ok: false, error: 'timeout', message: `超过 ${timeout}ms` });
      }, timeout);
      child.stdout?.on('data', (d) => { stdout += d; });
      child.stderr?.on('data', (d) => { stderr += d; });
      child.on('error', (e) => {
        log(`  [CLI] ${op} 进程错误：${e?.message || e}`);
        finish({ ok: false, error: 'spawn_failed', message: String(e?.message || e) });
      });
      child.on('close', (code) => {
        if (code !== 0) {
          // ★ 失败必留诊断（与同步通道同一套 logFailure）
          const u = logFailure(op, { status: code, stdout, stderr }, {
            appId: payload.app_id,
            devId: payload.developer_id ?? developerId,
            write,
            tmpRel: rel,
            stderrTail: String(stderr || '').trim().split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 200),
          });
          return finish({ ...u, exitCode: code });
        }
        finish(unwrap(pickEnvelope(stdout)));
      });
    });
  }

  return {
    raw: call,

    /** 论坛发现：按 app 精确查（不需要 dev_id 校验） */
    searchForums({ appId }) {
      return call('search-community-forums', { app_id: String(appId) });
    },

    /** 帖子列表：order=published|commented，intent=1 问答 / 2 反馈 */
    listMoments({ appId, order = 'published', page = 1, pageSize = 20, intent = null, groupLabelId = null }) {
      const p = { ...scope(appId), order, page, page_size: pageSize };
      if (intent) p.moment_intent = Array.isArray(intent) ? intent.map(Number) : [Number(intent)];
      if (groupLabelId) p.group_label_id = String(groupLabelId);
      return call('list-community-moments', p);
    },

    /**
     * 帖子详情：**`content` 是全文**（旧接口 summary 只有 200 字）
     * @returns {{ok, result:{content, summary, moment}}}
     */
    getMoment({ appId, momentId }) {
      return call('get-community-moment', { ...scope(appId), moment_id: String(momentId) });
    },

    /** 一级回复列表（total 准确，支持分页） */
    listReplies({ appId, momentId, page = 1, pageSize = 50 }) {
      return call('list-community-moment-replies', {
        ...scope(appId), moment_id: String(momentId), page, page_size: pageSize,
      });
    },

    /**
     * 子回复列表：**total 全量**（旧接口 child_posts 只给 2 条）
     * @param {string} parentReplyId 一级回复的 comment_id
     */
    listChildReplies({ appId, momentId, parentReplyId, page = 1, pageSize = 50 }) {
      return call('list-community-moment-child-replies', {
        ...scope(appId), moment_id: String(momentId),
        parent_reply_id: String(parentReplyId), page, page_size: pageSize,
      });
    },

    /** 子版块列表 */
    listGroupLabels({ appId }) {
      return call('list-community-group-labels', scope(appId));
    },

    /**
     * 拉全一帖的「一级回复 + 全部子回复」
     * 为什么要这个：旧通道子回复只给 2 条，导致 ①我们缺席 ②幂等门盲判 ③漏读关键答案
     * @returns {{ok, replies:Array, total, childTotal}}
     */
    async listThread({ appId, momentId, pageSize = 50, maxPages = 8, childConcurrency = 4 }) {
      const all = [];
      let total = 0;
      for (let page = 1; page <= maxPages; page++) {
        const r = this.listReplies({ appId, momentId, page, pageSize });
        if (!r.ok) return { ok: false, error: r.error, message: r.message, replies: all };
        const list = r.result?.list || [];
        total = Number(r.result?.total ?? total);
        all.push(...list);
        if (!list.length || all.length >= total) break;
      }
      // 逐条补齐子回复
      //   ⚠️ 这里过去是**串行 spawnSync**：一帖 5 个一级回复 = 5 × ~1.5s = 7.5 秒。
      //   实测 fetch_comments 平均 1880ms 主要就是这个。改成并发（默认 4）后 N 个回复 ≈ 1.5s。
      let childTotal = 0;
      const parents = all.filter((c) => c && c.comment_id);
      if (parents.length) {
        const CONCURRENCY = Math.max(1, Number(childConcurrency) || 4);
        let cursor = 0;
        const worker = async () => {
          while (cursor < parents.length) {
            const c = parents[cursor++];
            const cid = String(c.comment_id);
            const kids = [];
            for (let page = 1; page <= maxPages; page++) {
              const r = await callAsync('list-community-moment-child-replies', {
                ...scope(appId),
                moment_id: String(momentId),
                parent_reply_id: cid,
                page,
                page_size: pageSize,
              });
              if (!r.ok) break;
              const list = r.result?.list || [];
              kids.push(...list);
              const t = Number(r.result?.total ?? 0);
              if (!list.length || kids.length >= t) break;
            }
            c.child_replies = kids;
            // ★★ 2026-12-08：**同时**挂到 `child_posts`（别名）。
            //   CLI 的字段是 `child_replies`，而项目里绝大多数地方读的是 `child_posts`
            //   （旧接口 / 富文本 / 摊平逻辑全用它）。只给一个名字时，任何**绕开
            //   `adaptCliReply` 直接读**的调用方都会静默读到空 —— 静默表现为
            //   「这帖没有楼中楼」，比报错难查得多（我自己写诊断脚本时就踩了）。
            c.child_posts = kids;
            childTotal += kids.length;
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, parents.length) }, worker));
      }
      return { ok: true, replies: all, total, childTotal };
    },

    /** CLI 是否可用（安装 + 登录），供 readiness / doctor 用 */
    available() {
      // 同样走 entry js（无 shell）—— 否则每次健康检查都会打一条 DEP0190
      const entry = cliEntry();
      const args = ['auth', 'status'];
      const r = entry
        ? spawn(process.execPath, [entry, ...args], { encoding: 'utf8', timeout: 20000 })
        : spawn(binary, args, { encoding: 'utf8', timeout: 20000, shell: true });
      if (r?.error || r?.status !== 0) {
        return {
          ok: false,
          error: 'cli_unavailable',
          detail: String(r?.error?.message || r?.stderr || '').slice(0, 200),
          // ★ 带上定位信息：进不去时能看出是「没装」还是「没登录」
          hint: r?.error
            ? `spawn 失败（${r.error.code || ''} ${r.error.message || ''}）entry=${entry || '未找到'}`
            : `exit=${r?.status} stderr=${String(r?.stderr || '').trim().slice(0, 160)}`,
        };
      }
      const txt = String(r?.stdout || '');
      const logged = /Bearer:\s*有效|有效（|authenticated":\s*true/i.test(txt);
      return {
        ok: Boolean(logged),
        error: logged ? undefined : 'not_logged_in',
        detail: txt.slice(0, 200),
        hint: logged ? undefined : 'CLI 已安装但未登录（Bearer 无效）',
      };
    },

    // ---------- 写命令（2026-11-27：按大哥「CLI 优先」原则接入） ----------
    //
    // ⚠️ 现状：当前账号**没有开发者 scope**（实测 overview → developers.count = 0），
    //    所以这些写命令大概率返回 validation / failed_precondition。
    //    但**必须实现** —— 拿到 scope 后自动就能用，不用改调用方；
    //    没 scope 时由 `withTierFallback` 自动降级到接口/浏览器（行为与现在一致）。

    /**
     * 发一级回复
     * @param {object} o {appId, momentId, contents}  contents = 富文本 JSON **字符串**
     *
     * ★ 2026-12-03：加 `write: true` → 拼上 `--yes`。
     *   缺它的时候 CLI 直接返回 `confirmation_required`（exit 10），请求根本没发出去，
     *   日志里那条「返回 10」就是它。
     */
    createReply({ appId, momentId, contents }) {
      return call(
        'create-community-moment-reply',
        {
          ...scope(appId),
          moment_id: String(momentId),
          contents: String(contents),
        },
        { write: true },
      );
    },

    /**
     * 发楼中楼（在某一级回复下）
     *
     * ★ 2026-12-15：「回复 @某人」在平台侧由 `reply_to_reply_id` 表达 ——
     *   不传 → 返回的 `reply_to` 是 `null` → 界面上不显示 @、对方收不到
     *   「回复了你」的通知。实测帖 881881558045165473 子回复列表：
     *   玩家的 3 条都带 `reply_to`，我们的 3 条全是 `null`。
     *
     *   两参数的分工（CLI 帮助原文）：
     *     `parent_reply_id`    父回复 ID，**必须是该帖的一级回复**（挂载点）
     *     `reply_to_reply_id`  被回复的回复 ID，**可为任意层级但需同帖**（@ 谁）
     *
     * @param {object} o {appId, momentId, parentReplyId, contents, replyToReplyId}
     * @param {string} [o.replyToReplyId] 被回复的那条评论 ID（不传 = 不指定）
     */
    createChildReply({ appId, momentId, parentReplyId, contents, replyToReplyId = '' }) {
      const payload = {
        ...scope(appId),
        moment_id: String(momentId),
        parent_reply_id: String(parentReplyId),
        contents: String(contents),
      };
      if (replyToReplyId) payload.reply_to_reply_id = String(replyToReplyId);
      return call('create-community-moment-reply-child', payload, { write: true });
    },
  };
}
