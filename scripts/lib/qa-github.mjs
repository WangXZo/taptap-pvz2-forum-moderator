// GitHub 远端适配器（2026-11-25 多协作改造 P4.5）
//
// ## 为什么要有这层
//
// ① **每个人的 GitHub 渠道不一样** —— 账号、仓库、网络通路、代理都不同。
//    本机实测：git/curl 到 github.com 的 TLS 握手被重置（Connection was reset），
//    但 `gh` CLI 能通。所以访问方式必须可插拔，不能写死。
//
// ② **远端读写不能只靠 git** —— 合并要同时读 main、contrib/* 多个分支，
//    用 GitHub API 按分支读更直接；写回时 contents API 的 sha 就是乐观锁，
//    天然防「两人同时写同一个文件」。
//
// ## 三种访问方式
//
//   gh-cli    → 调 `gh api`（本机可用；不需要自己管 token，gh 从 keyring 取）
//   api-token → 直连 api.github.com，token 从环境变量读（适合装了 gh 但想绕开它的）
//   git       → 常规 fetch/push（网络通畅的机器）
//
// ## 统一接口
//
//   listEntries(ref, opts)              → [{path, sha, size}]
//   readEntry(path, ref)                → {content, sha}
//   writeEntry(path, text, opts)        → {ok, sha}（sha 不匹配 → 409 → skipped）
//   listBranches(prefixFilter)          → ['contrib/a', ...]
//   createBranch(name, commitSha)       → {ok}
//   getRefSha(ref)                      → sha
//
// ## 测试友好
//
// fetch 与 gh 调用都可注入（opts.fetch / opts.runner），所以能离线测。

import { execFileSync } from 'node:child_process';

const API = 'https://api.github.com';

/** 读环境变量（tokenEnv） */
function readToken(env) {
  const name = env?.tokenEnv || 'GH_TOKEN';
  return process.env[name] || process.env.GITHUB_TOKEN || '';
}

/** 调 gh api，返回 JSON（注入 runner 便于测试） */
function ghApi(args, { runner = null, input = null } = {}) {
  const run =
    runner ||
    ((a, opts) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(opts || {}) }));
  const out = run(['api', ...args], input ? { input } : {});
  return JSON.parse(String(out).trim());
}

/**
 * 建一个 GitHub 远端
 * @param {object} cfg {owner, repo, access, tokenEnv, defaultBranch, name}
 * @param {object} [opts] {fetch, runner, env}
 */
export function createGithubRemote(cfg = {}, opts = {}) {
  const owner = cfg.owner || '';
  const repo = cfg.repo || '';
  const access = cfg.access || 'gh-cli';
  const mainBranch = cfg.defaultBranch || 'main';
  const name = cfg.name || `github:${owner}/${repo}`;
  const fetchImpl = opts.fetch || globalThis.fetch;
  const runner = opts.runner || null;
  const env = opts.env || process.env;
  const token = readToken({ ...cfg, ...env });

  if (!owner || !repo) {
    return {
      name,
      available: false,
      reason: 'remote.owner / remote.repo 没配',
      listEntries: async () => [],
      readEntry: async () => null,
      writeEntry: async () => ({ ok: false, error: 'remote not configured' }),
      listBranches: async () => [],
      createBranch: async () => ({ ok: false, error: 'remote not configured' }),
      getRefSha: async () => null,
    };
  }

  const apiPath = (p) => `repos/${owner}/${repo}/${p}`;

  // ── HTTP 通路（api-token） ──
  async function httpApi(method, path, body = null) {
    const headers = {
      accept: 'application/vnd.github+json',
      'user-agent': 'dsh-qa-collab',
      'x-github-api-version': '2022-11-28',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const r = await fetchImpl(`${API}/${apiPath(path)}`, {
      method,
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const rawBody = await r.text();
    let json = null;
    try {
      json = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      /* 非 JSON */
    }
    if (!r.ok) {
      const err = new Error(json?.message || `HTTP ${r.status}`);
      err.status = r.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  // ── gh CLI 通路 ──
  //   ★ 2026-12-01 修（N11）：原写法把 `GET ${path}` / `--method ${method} ${path}`
  //     拼成**一个 argv 元素**，execFileSync 原样交给 gh →
  //       读 → gh 把 "GET repos/..." 当成 endpoint → **404 Not Found**
  //       写 → gh 把 "--method PUT contents/..." 当成 flag → **unknown flag**
  //     ⇒ GET 全 404、PUT 全报错 ⇒ **跨设备协作线从未真正通过**
  //       （表现就是合并永远「写回 github-main：新增 0，跳过 N」）。
  //   正确形态：`gh api <endpoint> [--method METHOD] [--input -]`
  //     三级通道里 `gh api` 默认就是 GET，不需要写 GET。
  //
  // ★ 2026-12-04 修（阶段 4 核实抓到）：**endpoint 少了 `repos/{owner}/{repo}` 前缀**。
  //   N11 那次只把 argv 拼对了，**没发现 endpoint 本身就不完整** ——
  //   `gh api git/ref/heads/main` → 404（gh 把它当成仓库内路径）
  //   `gh api repos/{owner}/{repo}/git/ref/heads/main` → 200 ✅
  //   而 httpApi 走的是 `apiPath(path)`（有前缀）→ **只有 api-token 通路是对的**，
  //   配置里用的却是 `access:'gh-cli'` ⇒ 协作线**至今从未真正通过**。
  //   实测（2026-12-04）：带前缀拿到 sha `86da2b94…`、远端 qa/entries 实有 189 条；
  //   不带前缀一律 404。
  //
  //   ⚠️ 连带的坑：**probe() 也走这里** → 少了前缀它就必然 404 →
  //   永远判「远端不可比」。所以修 endpoint 才能让探针真的会探。
  function ghCall(method, path, body = null) {
    // ★ 必须补 `repos/{owner}/{repo}` 前缀 —— 与 httpApi 保持一致
    const args = [apiPath(path)];
    if (method && String(method).toUpperCase() !== 'GET') args.push('--method', String(method).toUpperCase());
    if (body) args.push('--input', '-');
    return ghApi(args, { runner, input: body ? JSON.stringify(body) : null });
  }

  const useHttp = access === 'api-token';
  const call = useHttp
    ? (method, path, body) => httpApi(method, path, body)
    : (method, path, body) => ghCall(method, path, body);

  return {
    name,
    access,
    owner,
    repo,
    defaultBranch: mainBranch,
    available: true,

    /** 列某分支下的条目文件（qa/entries/*.md） */
    async listEntries(ref = '', opts = {}) {
      const { prefix: dirPrefix = 'qa/entries/' } = opts || {};
      const target = ref || this.defaultBranch;
      try {
        const sha = await this.getRefSha(target);
        if (!sha) return [];
        const tree = await call('GET', `git/trees/${sha}?recursive=1`);
        return (tree.tree || [])
          .filter((t) => t.type === 'blob' && t.path.startsWith(dirPrefix) && t.path.endsWith('.md'))
          .map((t) => ({ path: t.path, sha: t.sha, size: t.size }));
      } catch {
        return [];
      }
    },

    /** 读某分支的某个文件 */
    async readEntry(path, ref = '') {
      const target = ref || this.defaultBranch;
      try {
        const j = await call('GET', `contents/${encodeURI(path)}?ref=${encodeURIComponent(target)}`);
        const content = j.content ? Buffer.from(j.content, 'base64').toString('utf8') : '';
        return { content, sha: j.sha, path: j.path };
      } catch {
        return null;
      }
    },

    /**
     * 写条目（新增或更新）
     * sha 不匹配 → GitHub 返回 409 → 返回 {ok:false, conflict:true}（调用方跳过，不覆盖）
     * @param {string} text 条目正文
     */
    async writeEntry(path, text, opts = {}) {
      const { branch: target = this.defaultBranch, sha: prevSha = null, message = 'chore: update qa entry' } = opts || {};
      // ★ 2026-12-11（大哥）：**机器人写回 GitHub 前必须先脱敏**。
      //   原来直接把原始条目推上去 → 远端（含提交历史）出现真实昵称：
      //     `author: 天魔` / `signature: 天魔`（对比 publish 版是 `author: 天******魔`）
      //   这正是「对外一律脱敏」要防的情况，而且写进历史后很难收回。
      //   注意：只脱**推给远端的这一份**；本地 live 仍保留真实昵称（内部要用）。
      let safeText = String(text || '');
      try {
        const { maskQa } = await import('../publish-repo.mjs');
        if (typeof maskQa !== 'function') throw new Error('maskQa 不可用');
        const masked = maskQa(safeText);
        safeText = typeof masked === 'string' ? masked : String(masked?.text || '');
        if (!safeText) throw new Error('maskQa 返回空');
        // `signature:` 是本 skill 的内部字段（publish 从不发它），
        // 但机器人序列化时会带出来、且值是真实昵称 → 写到远端前整行去掉。
        safeText = safeText.replace(/^signature:.*\n?/gm, '');
      } catch (e) {
        // 脱敏失败 → **fail-closed**：宁可不写，也不把未脱敏内容推到远端
        return { ok: false, error: `mask_failed: ${e.message}`, masked: false };
      }
      const body = {
        message,
        content: Buffer.from(safeText, 'utf8').toString('base64'),
        branch: target,
      };
      if (prevSha) body.sha = prevSha;
      try {
        const j = await call('PUT', `contents/${encodeURI(path)}`, body);
        return { ok: true, sha: j?.content?.sha || null, path: j?.content?.path || path };
      } catch (e) {
        if (e.status === 409 || e.status === 422) {
          return { ok: false, conflict: true, error: e.message, status: e.status };
        }
        return { ok: false, error: e.message, status: e.status };
      }
    },

    /** 列分支（按前缀过滤） */
    async listBranches(prefixFilter = '') {
      try {
        const j = await call('GET', 'branches?per_page=100');
        return (j || []).map((b) => b.name).filter((n) => !prefixFilter || n.startsWith(prefixFilter));
      } catch {
        return [];
      }
    },

    /** 取分支当前 sha */
    async getRefSha(ref = '') {
      const target = ref || this.defaultBranch;
      try {
        const j = await call('GET', `git/ref/heads/${encodeURIComponent(target)}`);
        return j?.object?.sha || null;
      } catch {
        return null;
      }
    },

    /**
     * 连通性探针：**区分「远端真的没有」和「通道坏了」**
     *
     * ★ 2026-12-01：`getRefSha` / `listEntries` 都会把错误吞成 null / []，
     *   于是「404 / EPERM / token 过期」与「远端确实空」在调用方**完全同形**。
     *   后果（实测）：合并时远端读空 → 全部本地条目被算成「新增 189」，
     *   日志看着像正常合并。qa-merge 用本方法先探一次，失败就明确说「远端不可比」。
     *
     * @returns {Promise<{ok:boolean, sha:string|null, error:string|null, status:number|null}>}
     */
    async probe() {
      try {
        const j = await call('GET', `git/ref/heads/${encodeURIComponent(this.defaultBranch)}`);
        const sha = j?.object?.sha || null;
        return { ok: Boolean(sha), sha, error: sha ? null : 'ref 存在但取不到 sha', status: null };
      } catch (e) {
        return { ok: false, sha: null, error: String(e?.message || e), status: e?.status ?? null };
      }
    },

    /** 建分支（从给定 sha 拉出） */
    async createBranch(branchName, commitSha) {
      try {
        await call('POST', 'git/refs', { ref: `refs/heads/${branchName}`, sha: commitSha });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },
  };
}

/**
 * 按配置建一组远端（可多个）
 * @param {object} collab config.collab
 * @param {object} [opts]
 */
export function createRemotes(collab = {}, opts = {}) {
  const list = [];
  const r = collab.remote || {};
  if (r.owner && r.repo) {
    list.push(createGithubRemote({ ...r, name: r.name || `github:${r.owner}/${r.repo}` }, opts));
  }
  return list;
}
