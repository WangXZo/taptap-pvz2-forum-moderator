// 回复执行器：通过 opencli 驱动已登录的 Chrome，打开帖子 → 填正文 → 点选表情 → 发送
//
// 关键实现说明：
//  1) 用 `node <opencli main.js>` 直接调 opencli，而不是走 opencli.ps1/.cmd。
//     原因：Windows 下 .ps1 wrapper 会把带空格/引号的 JS 参数重新拆开，
//     用 execPath + 数组参数传递才能稳定携带复杂 JS。
//  2) 表情必须「点选」：直接输入 [表情_开心] 只会变成纯文本（已实测）。
//  3) fill / type 对编辑器是整体替换 → 先填全文，再**按位置插表情**（`applyEmojis` 从后往前插）。
//     ⚠️ 别再写「表情只能放结尾」：`applyEmojis` 本来就支持**句中**插入
//     （2026-11-10 用户明确「表情位置不要求。可以放中间。」），旧注释是它之前的说法。

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { parseEmojiSegments, applyEmojis } from './emoji.mjs';
import { getTapApi, momentIdFromUrl, stripEmojiMarks } from './taptap-api.mjs';
import { clampReply } from './limits.mjs';
// ★ 2026-11-27：统一通道降级层（CLI → 接口 → 浏览器）
import { withTierFallback } from './channel.mjs';
// ★ 2026-11-27：CLI 优先通道的 contents 构造器（与楼中楼共用一份实现，避免两处漂移）
import { buildContentsWithMentionsForCli, extractIdFromCli } from './reply-nested.mjs';
// ★ 2026-12-03：无 shell 定位 npm/opencli 的入口 js（消除 DEP0190）
import { resolveEntryJs, ENTRY_SUBPATHS } from './cli-entry.mjs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 自动探测 opencli 的 JS 入口 */
export function resolveOpencliMain(explicit) {
  const cands = [];
  if (explicit) cands.push(explicit);
  if (process.env.OPENCLI_MAIN) cands.push(process.env.OPENCLI_MAIN);

  const rel = 'node_modules/@jackwener/opencli/dist/src/main.js';
  const roots = [];
  // 常见全局安装位置
  if (process.env.APPDATA) roots.push(resolve(process.env.APPDATA, 'npm'));
  roots.push(resolve(homedir(), 'AppData/Roaming/npm'));
  // ★★ 2026-12-10（大哥）：「别人路径一定不一样」——**绝对不要硬编码盘符**。
  //   原来这里**写死了两个盘符目录**当作本机自定义 npm 前缀，
  //   对别人毫无用处，还暴露本机结构。改为**环境变量**声明，且下面的 `npm root -g` 会自动兜底，
  //   绝大多数情况**根本不需要配**。
  if (process.env.NPM_GLOBAL_ROOT) roots.push(process.env.NPM_GLOBAL_ROOT);
  // npm prefix 邻近目录
  const execDir = resolve(process.execPath, '..');
  roots.push(execDir, resolve(execDir, '..'));

  // npm root -g 的结果（可能被沙盒拦，忽略失败）
  // ★ 走 entry js（无 shell）—— 避免每次都打 DEP0190 警告
  try {
    const npmEntry = resolveEntryJs({ cmd: 'npm', subpaths: ENTRY_SUBPATHS.npm, envKey: 'NPM_CLI_ENTRY' });
    const r = npmEntry
      ? spawnSync(process.execPath, [npmEntry, 'root', '-g'], { encoding: 'utf8', timeout: 15000 })
      : spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 15000, shell: true });
    const out = (r.stdout || '').trim();
    if (out) roots.push(out);
    else if (r?.stderr) {
      // ★ 失败也留痕迹：原来 catch 吞掉，什么都看不到
      console.error(`  [查找] npm root -g 无输出（stderr: ${String(r.stderr).trim().slice(0, 120)}）`);
    }
  } catch (e) {
    console.error(`  [查找] npm root -g 异常：${e?.message || e}`);
  }

  for (const root of roots) cands.push(resolve(root, rel));

  for (const c of cands) {
    try {
      if (c && existsSync(c)) return c;
    } catch {}
  }
  return null;
}

/**
 * opencli 的 `browser` 子命令把 session 放哪里？
 *   · 1.x → 位置参数：`browser <session> <cmd>`
 *   · 2.x → 旗标：`browser --session <name> <cmd>`（2.0.3 实测；旧写法报 unknown command）
 * 缓存一次，避免每次调用都探版本。
 * @returns {'flag'|'positional'}
 */
let _sessionStyle = null;
/**
 * @param {string} mainJs opencli 入口
 * @param {object} [opts]
 * @param {Function} [opts.spawnImpl] 注入 spawn（测试用 stub；沙盒下 piped spawn 会被 EPERM）
 * @param {boolean} [opts.useCache=true] 是否用/写全局缓存（测试传 false 避免互相影响）
 */
export function detectSessionStyle(mainJs, { spawnImpl = null, useCache = true } = {}) {
  if (useCache && _sessionStyle) return _sessionStyle;
  try {
    const spawner = spawnImpl || ((cmd, args, opts) => spawnSync(cmd, args, opts));
    const r = spawner(process.execPath, [mainJs, '--version'], { encoding: 'utf8', timeout: 15000 });
    const out = `${r?.stdout || ''}${r?.stderr || ''}`;
    const m = out.match(/(\d+)\.(\d+)\.(\d+)/);
    const style = m && Number(m[1]) >= 2 ? 'flag' : 'positional';
    if (useCache) _sessionStyle = style;
    return style;
  } catch {
    // 探不到就按旧写法（不会更糟）；沙盒 EPERM 也走这里
    return 'positional';
  }
}

/**
 * 把「旧写法参数」转成目标版本的写法（纯函数，便于回归测试）
 *   toOpencliArgs(['browser','tap','open','https://x'], 'flag')
 *     → ['browser','--session','tap','open','https://x']
 *   toOpencliArgs(['browser','tap','open','https://x'], 'positional')
 *     → 原样返回
 */
export function toOpencliArgs(args, style) {
  if (!Array.isArray(args)) return args;
  if (style !== 'flag') return args;
  // 只处理 `browser <session> <cmd...>`：至少 3 段、第 2 段不是旗标、第 3 段是命令名
  if (args[0] !== 'browser' || args.length < 3) return args;
  if (String(args[1] || '').startsWith('-')) return args; // 已是 --session / --help 形式
  if (String(args[2] || '').startsWith('-')) return args; // 形如 browser <session> --flag（罕见）
  return ['browser', '--session', args[1], ...args.slice(2)];
}

export function makeRunner({ opencliMain, session = 'tap' } = {}) {
  const MAIN = resolveOpencliMain(opencliMain);
  if (!MAIN) {
    return {
      available: false,
      reason:
        '找不到 opencli 入口。请安装：npm i -g @jackwener/opencli，或在 config.json 里配置 reply.opencliMain 指向 dist/src/main.js',
    };
  }
  const oc = (args, { timeout = 60000 } = {}) => {
    // 🔧 兼容 opencli 2.x（2026-11-13 实测）：`browser` 子命令的 session 从**位置参数**改成了 **--session 旗标**。
    //    · 旧（1.x）：`opencli browser <session> <cmd> ...`
    //    · 新（2.0.3）：`opencli browser --session <name> <cmd> ...`
    //    2.x 下用旧写法会报 `unknown command '<session>'` → 所有浏览器操作（打开/填表/点表情/发评论）
    //    全部失败，日志只显示 `[FAIL] 失败（open）`，很容易被误判成「扩展没连」。
    //    41 处调用点都走这个 oc → **在这里统一转换**，调用方保持原样。
    const argv = toOpencliArgs(args, detectSessionStyle(MAIN));
    const r = spawnSync(process.execPath, [MAIN, ...argv], { encoding: 'utf8', timeout });
    const out = `${r.stdout || ''}`;
    const err = `${r.stderr || ''}`;
    let json = null;
    const m = out.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (m) {
      try {
        json = JSON.parse(m[0]);
      } catch {}
    }
    return { code: r.status, out, err, text: out + err, json, spawnError: r.error?.message };
  };
  return { available: true, main: MAIN, oc, session };
}

/**
 * opencli 是否可用（**回复通道的前置闸门**）
 *
 * ⚠️ doctor 输出格式变过（2026-11-12，DSH 0.2.2-rc.2 / opencli 2.0.3）：
 *   · 旧版：纯文本，含 `Extension: connected`
 *   · 新版：**JSON** `{"ok":true,"data":{"extensionConnected":true,...,"issues":[]}}`
 *   只认旧正则 → 新版永远判成「不可用」→ **所有浏览器通道操作被静默跳过**
 *   （回复/夸码/撮合/版主任务全废，日志只显示 `[FAIL] opencli 不可用`）。
 *   → 现在两种格式都认：优先解析 JSON，解析不了再退回旧正则。
 */
/**
 * 「无害提示」类 issue —— 不算故障
 *
 * ★ 2026-12-11（大哥）：原来要求 `issues` 必须**为空**才算可用。
 *   但 opencli 只要发一个新版扩展，issues 里就会出现
 *   `Extension update available: v1.0.27 → v1.0.28` —— 这是**提示**，不是故障，
 *   却被判成「opencli 不可用」→ 回复/夸码/撮合/版主任务**整条浏览器通道静默全废**，
 *   而 opencli 自己那份 JSON 里明明写着 `ok: true`（实测卡了半天才发现）。
 *   现在：这类提示忽略，只有真有故障类 issue 时才判不可用。
 */
const HARMLESS_ISSUE = /update available|outdated|newer version|upgrade (is )?available|please update/i;

export function doctorOk(runner) {
  if (!runner.available) return { ok: false, text: runner.reason };
  const d = runner.oc(['doctor'], { timeout: 45000 });
  const text = d.text || '';
  // 新版：JSON
  //
  // ★ 2026-12-11（实测）：opencli 的 doctor 输出**不是纯 JSON** —— 后面还跟着两行人话。
  //   实测 799 字、9 行，形如 `{"ok":true,...}\n  Download: https://...\n\n`，
  //   于是 `JSON.parse(text)` 整段解析必然抛错 → 退回旧正则 → 旧正则也匹配不到 →
  //   **判成「opencli 不可用」**（mod-watch / review-watch 每次启动都退不出去）。
  //   所以：先整段试，失败再用正则抠出第一段 `{...}` 再解析。
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {
    const mm = String(text).match(/\{[\s\S]*\}/);
    if (mm) {
      try {
        j = JSON.parse(mm[0]);
      } catch {
        j = null;
      }
    }
  }
  try {
    if (!j) throw new Error('not json');
    const data = j?.data || j;
    const connected =
      data?.extensionConnected === true ||
      (Array.isArray(data?.profiles) && data.profiles.some((p) => p?.extensionConnected === true));
    const issues = (data?.issues || []).map(String);
    const blocking = issues.filter((x) => !HARMLESS_ISSUE.test(x));
    if (j?.ok === true && connected && blocking.length === 0) {
      // 提示类 issue（有新版可用）不阻塞，但带回去让调用方可以打一行 warn
      return issues.length ? { ok: true, text, warned: issues } : { ok: true, text };
    }
    // JSON 但不通 → 直接判不可用（别再退回正则，避免误判）
    return {
      ok: false,
      text,
      reason: blocking.length
        ? `doctor 报故障：${blocking.join(' | ')}`
        : 'doctor JSON 报扩展未连接',
    };
  } catch {
    /* 不是 JSON → 走旧文本格式 */
  }
  // 旧版：文本
  const ok = /Extension:\s*connected/i.test(text);
  return { ok, text };
}

/** 找可见的编辑器输入框 */
function findEditor(runner) {
  const r = runner.oc(['browser', runner.session, 'find', '--css', '[contenteditable=true]']);
  const ents = (r.json?.entries || []).filter((e) => e.visible === true);
  return ents[0] || null;
}

/** 找发送按钮 */
function findSendButton(runner) {
  for (const sel of ['button', '[class*=send]', '[class*=submit]']) {
    const r = runner.oc(['browser', runner.session, 'find', '--css', sel]);
    const list = (r.json?.entries || []).filter((e) => e.visible !== false);
    const hit = list.find(
      (e) => (e.text || '').trim() === '发送' || (e.attrs?.class || '').toLowerCase().includes('send')
    );
    if (hit) return hit;
  }
  const r = runner.oc(['browser', runner.session, 'find', '--role', 'button', '--name', '发送']);
  return (r.json?.entries || []).find((e) => e.visible !== false) || null;
}

/** 读编辑器当前纯文本 */
function readEditorText(runner) {
  const js = `(()=>{const d=document.querySelector('.tap-editor-compact__content');return d?d.innerText:''})()`;
  const r = runner.oc(['browser', runner.session, 'eval', js], { timeout: 30000 });
  const m = r.text.match(/'((?:[^'\\]|\\.)*)'/);
  if (m) {
    try {
      return JSON.parse(`"${m[1]}"`);
    } catch {}
  }
  return r.text;
}

/**
 * 校验正文是否真的写进去了。
 * 不用 opencli 的 verified：多行文本时它会把段落换行算进差异，误判 false
 * （实测内容其实完全正确，是 <p>a</p><p><br></p><p>b</p> 三段结构）。
 * 改为读编辑器 innerText，逐行比对关键片段。
 */
function verifyTextWritten(runner, expect) {
  const got = readEditorText(runner) || '';
  const norm = (s) => String(s).replace(/\s+/g, '');
  const g = norm(got);
  const chunks = String(expect)
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!chunks.length) return { ok: true, got };
  const missing = chunks.filter((c) => !g.includes(norm(c)));
  return { ok: missing.length === 0, got, missing };
}

/**
 * 回复一条帖子
 * @returns {{ok:boolean, stage:string, detail?:any}}
 */
export async function replyOne({
  runner,
  url,
  text,
  config,
  dryRun = false,
  log = () => {},
  /** 2026-11-27：可选注入 CLI 实例（走三级降级时用） */
  cli = null,
}) {
  const { plainText, marks } = parseEmojiSegments(text);

  if (dryRun) {
    return { ok: true, stage: 'dry_run', detail: { url, body: plainText, marks } };
  }
  // ⚠️ 2026-11-27 大哥定：**CLI → 接口 → 浏览器**。
  //   以前这里只有「接口 → UI」两级，CLI 读通道虽然通了，写通道却从没接上。
  //   ★ CLI 写实测 403（需论坛主管理员），所以**不能只走 CLI** ——
  //     正确形态是「先试 CLI，失败自动降级接口，再失败才回 UI」。
  //   ★ 关键修正：opencli_missing 的早退必须挪到浏览器层之前 ——
  //     否则 opencli 不可用时**连 CLI 都不试**（CLI 通道不需要 opencli）。
  const via = String(config?.reply?.via || 'auto').toLowerCase();
  const wantAuto = via === 'auto' || via === '' || via === 'cli';

  const tier = await withTierFallback({
    op: '一级回复',
    log,
    skip: wantAuto ? [] : ['cli', 'api'],
    tiers: {
      // ---- ① CLI（最优先）----
      cli:
        cli &&
        (async () => {
          const momentId = momentIdFromUrl(url);
          const appId = String(config?.appId || '');
          if (!momentId || !appId) return { ok: false, error: 'no_moment_or_app' };
          const cappedCli = clampReply(text, { signature: config?.reply?.signature || '' });
          const payload = buildContentsWithMentionsForCli(cappedCli, []);
          const cr = await cli.createReply({ appId, momentId, contents: payload });
          if (!cr?.ok) {
            // ★ 把原因带出去（withTierFallback 会打进降级日志）
            //   原来只传 error 代号，日志里看不出是 403 权限、参数错还是网络问题。
            return {
              ok: false,
              error: cr?.error || cr?.status || 'cli_failed',
              message: cr?.message || cr?.hint || (cr?.exitCode ? `exit=${cr.exitCode}` : ''),
            };
          }
          const newId = extractIdFromCli(cr);
          log(`      [CLI] 一级回复已发送${newId ? `（id=${newId}）` : ''}`);
          return {
            ok: true,
            stage: 'cli_sent',
            // ★ S1（2026-12-07）：新发 id 统一走 `newCommentId`（落 sentCommentId 用）
            detail: { verified: Boolean(newId), newCommentId: newId, body: stripEmojiMarks(cappedCli).trim(), marks, emoji: 0 },
          };
        }),
      // ---- ② 接口 ----
      //   比点 UI 快得多、不受 DOM 改版影响；失败自动退回浏览器流程。
      //   文案原样传进去：接口层会把 [表情_xx] 转成 tap_emoji 节点（查表 data/emoji-map.json）
      api: async () => {
        const api = getTapApi({ runner, log, intervalMs: Number(config?.reply?.apiIntervalMs ?? 0) });
        const momentId = momentIdFromUrl(url);
        if (!momentId) return { ok: false, error: 'no_moment_id' };
        const ensured = api.ensureOrigin();
        if (!ensured?.ok) return { ok: false, error: ensured?.error || 'origin_failed' };
        // ⚠️ 平台限制：回复 ≤1000 字符（超了会被拒）→ 发送前统一裁一次，签名和表情保住
        const capped = clampReply(text, { signature: config?.reply?.signature || '' });
        const ar = await api.reply({ momentId, text: capped });
        if (!ar?.ok) return { ok: false, error: `${ar?.status || ''} ${ar?.error || ''}`.trim() || 'api_failed' };
        const plain = stripEmojiMarks(capped).trim();
        // 有 comment_id 就直接算落库，**不再多跑一次 hasReplyText**（那是额外一次 spawn ≈900ms）。
        // 只有响应里没 id 时才退回文本搜索（折叠的子回复本来就搜不到，只能当参考）。
        let verified = Boolean(ar.commentId);
        if (!verified) {
          const v = await api.hasReplyText({ momentId, text: plain });
          verified = v.found;
          log(`      [接口] 已回复（表情 ${ar.emojiHit || 0} 个）` + (verified ? '（已校验落库）' : '（未校验到，按成功处理）'));
        } else {
          log(`      [接口] 已回复（表情 ${ar.emojiHit || 0} 个，id=${ar.commentId} 直接确认）`);
        }
        return {
          ok: true,
          stage: 'api_sent',
          // ★ S1（2026-12-07）：新发 id 统一走 `newCommentId`
          detail: { verified, newCommentId: ar.commentId || '', body: plain, marks, emoji: ar.emojiHit },
        };
      },
      // ---- ③ 浏览器（OpenCLI）----
      // ★★ 2026-12-08（P2-6，大哥定的「B：重构统一层」）：浏览器级**正式成为第三档**。
      //   用函数声明 sendViaBrowser（见本函数末尾，声明提升可直接引用），代码零重写。
      browser: async () => sendViaBrowser(),
    },
  });

  if (tier.ok) {
    return {
      ok: true,
      stage: tier.result?.stage || `${tier.tier}_sent`,
      detail: tier.result?.detail,
      attempts: tier.attempts,
    };
  }
  // 三级全失败（CLI / 接口 / 浏览器都试过了）
  log(`      [通道] 一级回复三级全失败（${tier.error || 'unknown'}）`);
  return { ok: false, stage: tier.error || 'all_failed', attempts: tier.attempts };

  // ---- ③ 浏览器（OpenCLI）本体：原样搬进独立函数（零重写）----
  async function sendViaBrowser() {
    const doneBrowser = (r) => r;
  if (!runner?.available) {
    return doneBrowser({ ok: false, stage: 'opencli_missing', detail: runner?.reason });
  }

  const S = runner.session;

  // 1. 打开帖子
  const open = runner.oc(['browser', S, 'open', url], { timeout: 90000 });
  if (open.code !== 0) return doneBrowser({ ok: false, stage: 'open', detail: open.text.slice(0, 200) });
  await sleep(4500);

  // 2. 填正文（一次性填完整纯文字，表情标记已剥离）
  const ed = findEditor(runner);
  if (!ed) return doneBrowser({ ok: false, stage: 'no_input', detail: '未找到回复输入框' });

  if (plainText) {
    const f = runner.oc(['browser', S, 'fill', String(ed.ref), plainText]);
    await sleep(700);
    const v = verifyTextWritten(runner, plainText);
    if (!v.ok) {
      return {
        ok: false,
        stage: 'fill',
        detail: { missing: v.missing, actual: (v.got || '').slice(0, 200) },
      };
    }
  }

  // 3. 按位置插入表情（fill 全文 → 光标定位 → 点选，从后往前）
  let emojiResult = null;
  if (marks.length) {
    emojiResult = await applyEmojis(runner.oc, S, ed.ref, marks, { sleep, log });
    log(
      `      表情：成功 ${emojiResult.done.length}/${marks.length}` +
        (emojiResult.missed.length ? `，失败 ${emojiResult.missed.map((x) => x.name).join(',')}` : '')
    );
    // 安全阀：表情没插全就不发，转人工，避免发出错误内容
    if (emojiResult.missed.length) {
      return {
        ok: false,
        stage: 'emoji',
        detail: { missed: emojiResult.missed, done: emojiResult.done },
      };
    }
    await sleep(800);
  }

  // 4. 发送
  const send = findSendButton(runner);
  if (!send) return doneBrowser({ ok: false, stage: 'no_send_button', detail: '找不到发送按钮，已中止（不盲点）' });

  const c = runner.oc(['browser', S, 'click', String(send.ref)], { timeout: 30000 });
  if (c.code !== 0) return doneBrowser({ ok: false, stage: 'send_click', detail: c.text.slice(0, 200) });
  await sleep(3500);

  // 5. 校验：发完编辑器应清空
  const html = runner.oc([
    'browser',
    S,
    'eval',
    `(()=>{const d=document.querySelector('.tap-editor-compact__content');return d?d.innerHTML.slice(0,200):'NONE'})()`,
  ]);
  const cleared = /is-empty|is-editor-empty/.test(html.text);

  runner.oc(['browser', S, 'close']);
  return doneBrowser({
    ok: true,
    stage: 'sent',
    detail: {
      cleared,
      emojis: emojiResult?.done || [],
      emojiMissed: emojiResult?.missed || [],
      // ★ S1（2026-12-07）：浏览器层拿不到新发 id → 显式给空，不让调用方瞎猜
      newCommentId: '',
    },
  });
  }
}

