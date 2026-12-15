// TapTap 写接口直连（替代「点 UI」）
//
// 为什么不落盘任何凭据：
//   写接口要登录 Cookie，其中 TAPTAP_SESSION 是 HttpOnly，JS 读不到、Node 也拿不到。
//   做法是**在已登录的页面上下文里发 fetch** —— 浏览器自动带上全部 Cookie（含 HttpOnly），
//   我们只需要从 document.cookie 里补一个 XSRF-TOKEN 到请求头。
//   好处：零凭据落盘、零凭据进 git、和真人操作走同一条通道（WAF 友好）。
//
// 已实测可用（2026-10，与浏览器 cURL 对照）：
//   发回复  POST /webapiv2/moment-comment/v1/create      form: moment_id, contents
//   移除    POST /webapiv2/moment/v3/unlink-group        form: id, group_id
//   两者都是 multipart/form-data + x-xsrf-token 头 + X-UA query 参数。
//
// ⚠️ 「移除」= 从板块解除关联（unlink-group），不是删帖：帖子详情页仍可访问。

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripEmojiMarks } from './text.mjs';
import { makeReviewApi } from './review.mjs';

const ORIGIN = 'https://www.taptap.cn';

// 表情标记剥离现在住在 text.mjs（2026-11-13 拆出，避免与 review.mjs 循环依赖）。
// 这里再导出一次，老引用（replier / reply-nested / test-api-contents）不用改。
export { stripEmojiMarks };

// 表情名 → {id,url}（由 scripts/emoji-map.mjs 采集；没有表就自动退化成纯文本）
const EMOJI_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../data/emoji-map.json');
let emojiCache = null;
export function loadEmojiMap() {
  if (emojiCache) return emojiCache;
  try {
    emojiCache = JSON.parse(readFileSync(EMOJI_FILE, 'utf8'));
  } catch {
    emojiCache = {};
  }
  return emojiCache;
}

// X-UA 里的固定段（VID/UID 是动态的，从 Cookie 取）
const XUA_HEAD = 'V=1&PN=WebApp&LANG=zh_CN&VN_CODE=100000000&LOC=CN&PLT=PC&DS=Android';
const XUA_TAIL = 'OS=Windows&OSV=10&DT=PC';

/** 把 eval 的原始输出解析成 JSON（opencli 会混进别的行） */
function pickJson(out) {
  const s = String(out || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {}
  const m = s.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (m) {
    try {
      return JSON.parse(m[0]);
    } catch {}
  }
  return null;
}

/**
 * 文案 → TapTap 富文本 contents 数组的 JSON 字符串
 * ⚠️ 换行不会自动生效：一个 paragraph 节点里的 \n 在时间线上不会断行。
 *    所以按行拆成多个 paragraph 节点（正文一行、空行由前端间距表现、签名一行）。
 */
export function buildContents(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.length) return JSON.stringify([{ type: 'paragraph', children: [{ text: '' }] }]);
  return JSON.stringify(lines.map((t) => ({ type: 'paragraph', children: [{ text: t }] })));
}

/** 带表情节点的 contents（name→{id,url} 由 scripts/emoji-map.mjs 采集；表里没有的表情直接丢掉） */
export function buildContentsWithEmoji(text, emojiMap = {}) {
  const re = /\[表情_([^\]]+)\]/g;
  let hit = 0;

  // 一行一段（与 buildContents 一致），行内再做表情节点替换
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const nodes = lines.map((line) => {
    const children = [];
    let last = 0;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(line)) !== null) {
      const before = line.slice(last, m.index);
      if (before) children.push({ text: before });
      const name = m[1].trim();
      const info = emojiMap[name];
      if (info && info.id) {
        children.push({
          type: 'tap_emoji',
          children: [{ text: `[表情_${name}]` }],
          info: { id: Number(info.id), url: info.url || undefined },
        });
        hit++;
      }
      // 表里没有的表情：直接丢掉（绝不能把 [表情_xx] 当字面文本发出去）
      last = m.index + m[0].length;
    }
    const tail = line.slice(last);
    if (tail) children.push({ text: tail });
    if (!children.length) children.push({ text: '' });
    return { type: 'paragraph', children };
  });

  if (!nodes.length) nodes.push({ type: 'paragraph', children: [{ text: '' }] });
  return { json: JSON.stringify(nodes), emojiHit: hit };
}

/**
 * 带 **真 @ 节点** 的 contents（T29，2026-11-20）
 *
 * 为什么必须用节点而不是纯文本：
 *   纯文本 `@狐玖儿` 只是几个字 —— **不触发对方的 @ 通知**、不可点击、不会变蓝。
 *   官方 CLI 的接口规范明确支持：
 *     mention（行内）= { type:'mention', children:[{text:'@名字'}], info:{id, name} }
 *   其中 `info.id` = 对方的 user_id，`info.name` = 昵称。
 *
 * 行为：
 *   · 正文里的 `@名字` **被替换成 mention 节点**（不是并存，避免重复 @）
 *   · 找不到 id 的 @ 名字**降级成纯文本**（宁可 @ 不生效，也不要发坏结构被拒）
 *   · 与表情节点共存（同一行里可以有 @ + 文字 + 表情）
 *
 * @param {string} text
 * @param {Array} mentions [{id, name}] —— id 为空则该 @ 降级为纯文本
 * @param {object} emojiMap
 * @returns {{json:string, emojiHit:number, mentionHit:number}}
 */
export function buildContentsWithMentions(text, mentions = [], emojiMap = {}) {
  const emojiRe = /\[表情_([^\]]+)\]/g;
  let emojiHit = 0;
  let mentionHit = 0;

  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  // mention 列表按名字长度降序（避免「张三」先匹配掉「张三丰」）
  const ms = (mentions || [])
    .filter((m) => m && m.name)
    .map((m) => ({
      id: String(m.id || ''),
      name: String(m.name),
      re: new RegExp(`@${String(m.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    }))
    .sort((a, b) => b.name.length - a.name.length);

  const nodes = lines.map((line) => {
    const children = [];
    // T29：同一个人**只 @ 一次**（模型不听话写了两次、或脚本重复拼过）
    //   → 后面的重复 @ 降级成纯文本，不再生成第二个节点。
    const used = new Set();
    let last = 0;
    let m;
    emojiRe.lastIndex = 0;
    while ((m = emojiRe.exec(line)) !== null) {
      // ① 这段纯文本里先处理 @ 提及
      const before = line.slice(last, m.index);
      if (before) pushWithMentions(children, before, ms, used, () => { mentionHit++; });
      // ② 表情节点
      const name = m[1].trim();
      const info = emojiMap[name];
      if (info && info.id) {
        children.push({
          type: 'tap_emoji',
          children: [{ text: `[表情_${name}]` }],
          info: { id: Number(info.id), url: info.url || undefined },
        });
        emojiHit++;
      }
      last = m.index + m[0].length;
    }
    const tail = line.slice(last);
    if (tail) pushWithMentions(children, tail, ms, used, () => { mentionHit++; });
    if (!children.length) children.push({ text: '' });
    return { type: 'paragraph', children };
  });

  if (!nodes.length) nodes.push({ type: 'paragraph', children: [{ text: '' }] });
  return { json: JSON.stringify(nodes), emojiHit, mentionHit };
}

/**
 * 把一段纯文本按 @ 提及切开，mention 节点插进去
 * （抽成独立函数，供 buildContentsWithMentions 复用与单测）
 *
 * @param {Set} used 已 @ 过的人（按 id，没有 id 用名字）→ 同一个人只 @ 一次
 */
function pushWithMentions(children, text, ms, used, onHit) {
  if (!text) return;
  if (!ms.length) {
    children.push({ text });
    return;
  }
  let rest = text;
  let guard = 0;
  while (rest && guard++ < 20) {
    let best = null;
    for (const m of ms) {
      const hit = m.re.exec(rest);
      if (hit && (!best || hit.index < best.hit.index)) best = { m, hit };
    }
    if (!best) break;
    const { m, hit } = best;
    if (hit.index > 0) children.push({ text: rest.slice(0, hit.index) });
    const key = m.id || `name:${m.name}`;
    if (m.id && !used.has(key)) {
      // 有 id 且还没 @ 过 → 真 @ 节点（会触发对方通知）
      used.add(key);
      children.push({
        type: 'mention',
        children: [{ text: `@${m.name}` }],
        info: { id: m.id, name: m.name },
      });
      onHit?.();
    } else {
      // 重复 @ 同一个人 或 没有 id → 降级纯文本（@ 不生效但内容不丢）
      children.push({ text: `@${m.name}` });
    }
    rest = rest.slice(hit.index + hit[0].length);
  }
  if (rest) children.push({ text: rest });
}

/**
 * @param {object} [o]
 * @param {number} [o.intervalMs=0] 同一实例内两次调用的最小间隔。
 *   默认 **0（不节流）** —— 2026-11-20 起限速统一由 `exec.rateLimit` 管（mode=adaptive：默认全速，
 *   检出 WAF 才退避）。以前这里写死 1000，与队列限速叠加后把吞吐压到 6 秒/条。
 *   需要保守时由调用方显式传（如手动工具 emoji-map / api-write 仍传 1000）。
 */
/**
 * 从写接口响应里抠出新评论 id
 *
 * 为什么重要（2026-11-20）：以前拿不到 id，只能靠 `hasReplyText` 再读一遍评论列表来"模糊搜"，
 * 那是一次额外 spawn（≈900ms），而且子回复被折叠时根本搜不到（永远「未校验到」）。
 * 只要响应里带 id，就能直接确认"发出去了"，省掉这次往返。
 */
function extractReplyId(json) {
  if (!json || typeof json !== 'object') return '';
  const d = json.data ?? json;
  const cand =
    d?.id_str || d?.id || d?.comment_id || d?.commentId ||
    d?.comment?.id_str || d?.comment?.id ||
    d?.reply?.id_str || d?.reply?.id;
  return cand ? String(cand) : '';
}

export function makeTapApi({ runner, log = () => {}, intervalMs = 0 } = {}) {
  const S = runner.session;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** 同步 sleep（ensureOrigin 等同步函数里用；Atomics.wait 拿不到就用忙等兜底） */
  const sleepSync = (ms) => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        /* 忙等 */
      }
    }
  };
  let authCache = null;
  let lastCallAt = 0;

  const oc = (args, timeout = 60000) => runner.oc(args, { timeout });
  const ev = (js, timeout = 45000) => {
    const r = oc(['browser', S, 'eval', js], timeout);
    const raw = `${r.out || ''}`;
    let json = pickJson(r.out);
    // 🔧 opencli 2.x（2026-11-13）：`browser eval` 输出从**裸值**变成 **{ok, data} 信封**，
    //    真正的返回值在 data 里（通常是 JSON 字符串，要再 parse 一次）。
    //    不拆包 → auth() 读 v.xsrf 永远 undefined → 整个页面通道报「页面凭据不全」全废。
    if (json && typeof json === 'object' && !Array.isArray(json) && 'ok' in json && 'data' in json) {
      let d = json.data;
      if (typeof d === 'string') {
        try {
          d = JSON.parse(d);
        } catch {
          /* 不是 JSON 就保持字符串 */
        }
      }
      return { raw, json: d, code: r.code, err: r.err, envelope: json };
    }
    return { raw, json, code: r.code, err: r.err };
  };

  /**
   * 保证当前标签页在 taptap 站内（页面内 fetch 才带得上 Cookie）
   *
   * ⚠️ 2026-11-20：加 60 秒缓存。
   *   原来每次发送都调一次 `browser state`（一次 spawn ≈ 900ms），而一条回复要 2~3 次
   *   ensureOrigin → 光这一步就浪费近 2 秒。既然是我们自己在控制这个 session，
   *   页面不会被别人导航走，短时缓存是安全的；失败或超时才重新检查。
   */
  let originOkAt = 0;
  const ORIGIN_TTL_MS = 60000;

  function ensureOrigin(url = `${ORIGIN}/`) {
    if (originOkAt && Date.now() - originOkAt < ORIGIN_TTL_MS) {
      return { ok: true, navigated: false, cached: true, url };
    }
    const st = oc(['browser', S, 'state'], 30000);
    const host = String(st.out || '').match(/URL:\s*(\S+)/)?.[1] || '';
    let navigated = false;
    if (!host.includes('taptap.cn')) {
      const o = oc(['browser', S, 'open', url], 90000);
      if (o.code !== 0) {
        originOkAt = 0;
        return { ok: false, navigated: true, url };
      }
      navigated = true;
    }
    // ⚠️ `open` 只是**发起导航**，页面可能还没加载完 → 此刻 document.cookie 还是空的。
    //    必须等凭据就绪，否则 auth() 拿到空值（2026-11-13 实测：启动瞬间报「页面凭据不全」）。
    const ready = waitForCreds();
    if (ready) originOkAt = Date.now();
    else originOkAt = 0;
    return { ok: ready, navigated, url };
  }

  /** 同步等待页面凭据就绪（XSRF + uid）—— ensureOrigin 是同步函数，这里用同步 sleep */
  function waitForCreds(timeoutMs = 15000) {
    const js = `(()=>{const c=document.cookie||'';return JSON.stringify({x:/XSRF-TOKEN=/.test(c),u:/(?:ACCOUNTS_USER_ID|user_id)=/.test(c)});})()`;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = ev(js, 15000);
      const v = r.json || {};
      if (v.x && v.u) return true;
      if (Date.now() >= deadline) return false;
      sleepSync(600);
    }
  }

  /** 读页面凭据，拼 X-UA */
  function auth(refresh = false) {
    if (authCache && !refresh) return authCache;
    const js = `(()=>{
      const pick=(k)=>{const m=(document.cookie||'').match(new RegExp('(?:^|;\\\\s*)'+k+'=([^;]*)'));return m?decodeURIComponent(m[1]):'';};
      return JSON.stringify({
        xsrf: pick('XSRF-TOKEN'),
        uid: pick('ACCOUNTS_USER_ID')||pick('user_id'),
        uuid: pick('web_app_uuid'),
        href: location.href
      });
    })()`;
    const r = ev(js, 30000);
    const v = r.json || {};
    const xua = [XUA_HEAD, `UID=${v.uuid || ''}`, XUA_TAIL, `VID=${v.uid || ''}`].join('&');
    authCache = { ...v, xua, ok: Boolean(v.xsrf && v.uid) };
    if (!authCache.ok) {
      // ⚠️ **不缓存失败**（2026-11-13）：启动瞬间页面可能还没加载完 / Cookie 未就绪，
      //    若把失败结果缓存住，整个进程生命周期内页面通道永久失效（没有任何地方调 auth(true)）。
      //    → 失败返回不缓存，下次调用自动重试。
      log('  ! 页面凭据不全（xsrf/uid 缺失），请确认浏览器已登录 TapTap（下次调用会重试）');
      const miss = authCache;
      authCache = null;
      return miss;
    }
    return authCache;
  }

  /** 节流：保证接口之间至少 intervalMs（默认 1s） */
  async function throttle() {
    const wait = lastCallAt + intervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
  }

  /**
   * 页面内 POST（multipart/form-data，自动带 Cookie）
   *
   * @param {string} path
   * @param {object} form
   * @param {object} [opt]
   * @param {string} [opt.runtimeEnv]  x-tap-webapp-next-runtime-env 头
   *        默认 'release-gray'（论坛回复一直用它，实测可用）；
   *        评价回复用 'release' —— 与大哥给的真实 cURL 完全一致。
   * @param {string} [opt.referer]  仅作记录：**浏览器不允许脚本改 Referer 头**，
   *        实际由页面当前地址自动带，所以这里不设置。
   */
  async function post(path, form, { runtimeEnv = 'release-gray', referer } = {}) {
    await throttle();
    const a = auth();
    if (!a.ok) return { ok: false, stage: 'no_auth', status: 0, body: '' };
    const js = `(async()=>{
      try{
        const FORM=${JSON.stringify(form)};
        const XUA=${JSON.stringify(a.xua)};
        const p=${JSON.stringify(path)};
        const u=p+(p.includes('?')?'&':'?')+'X-UA='+encodeURIComponent(XUA);
        const fd=new FormData();
        for(const k of Object.keys(FORM)) fd.append(k, FORM[k]);
        const r=await fetch(u,{method:'POST',credentials:'include',
          headers:{'x-xsrf-token':${JSON.stringify(a.xsrf)},'x-requested-with':'XMLHttpRequest',
                   'x-tap-webapp-next-runtime-env':${JSON.stringify(runtimeEnv)}},
          body:fd});
        const t=await r.text();
        return JSON.stringify({status:r.status, ct:(r.headers.get('content-type')||''), body:t.slice(0,1500)});
      }catch(e){ return JSON.stringify({status:0, err:String(e&&e.message||e)}); }
    })()`;
    const r = ev(js, 60000);
    const v = r.json || {};
    const body = v.body || '';
    let json = null;
    try {
      json = JSON.parse(body);
    } catch {}
    // 阿里云 WAF：200 + HTML
    const waf = /aliyun_waf_aa/.test(body);
    const success = Boolean(json && (json.success === true || json.data));
    return {
      ok: Boolean(v.status >= 200 && v.status < 300) && !waf && (success || !json),
      status: v.status || 0,
      waf,
      json,
      body,
      error: json?.errors?.[0]?.msg || json?.error || (waf ? 'WAF_BLOCKED' : ''),
    };
  }

  /** 页面内 GET（返回已解析 JSON） */
  async function get(path, params = {}) {
    await throttle();
    const a = auth();
    if (!a.ok) return { ok: false, stage: 'no_auth' };
    const qs = Object.entries({ ...params, 'X-UA': a.xua })
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    const js = `(async()=>{
      try{
        const r=await fetch(${JSON.stringify(path)} + '?${qs}',{credentials:'include',headers:{'x-requested-with':'XMLHttpRequest'}});
        const t=await r.text();
        return JSON.stringify({status:r.status, body:t.slice(0,400000)});
      }catch(e){ return JSON.stringify({status:0, err:String(e&&e.message||e)}); }
    })()`;
    const r = ev(js, 60000);
    const v = r.json || {};
    let json = null;
    try {
      json = JSON.parse(v.body || '');
    } catch {}
    return { ok: Boolean(v.status >= 200 && v.status < 300 && json), status: v.status, json };
  }

  // ---------- 具体动作 ----------

  /**
   * 发一级回复
   * @param emoji 默认 true：文案里的 [表情_xx] 转成 tap_emoji 节点发出去；
   *              表里找不到的表情会被丢掉；带表情失败会自动退回纯文本再发一次。
   * @param mentions [{id,name}]：T29 —— 用官方 mention 节点表达 @（真 @，会触发对方通知）
   */
  async function reply({ momentId, text, contents, emoji = true, mentions = [] }) {
    let payload = contents;
    let emojiHit = 0;
    let mentionHit = 0;
    if (!payload) {
      if (mentions && mentions.length) {
        // 有 @ 目标 → 用带 mention 节点的构造（同时支持表情）
        const b = buildContentsWithMentions(text, mentions, loadEmojiMap());
        payload = b.json;
        emojiHit = b.emojiHit;
        mentionHit = b.mentionHit;
      } else if (emoji) {
        const b = buildContentsWithEmoji(text, loadEmojiMap());
        payload = b.json;
        emojiHit = b.emojiHit;
      } else {
        payload = buildContents(stripEmojiMarks(text));
      }
    }
    const res = await post('/webapiv2/moment-comment/v1/create', {
      moment_id: String(momentId),
      contents: payload,
    });
    if (!res.ok && (emojiHit || mentionHit)) {
      const plain = await post('/webapiv2/moment-comment/v1/create', {
        moment_id: String(momentId),
        contents: buildContents(stripEmojiMarks(text)),
      });
      plain.emojiFallback = true;
      plain.commentId = extractReplyId(plain.json);
      return plain;
    }
    res.emojiHit = emojiHit;
    res.mentionHit = mentionHit;
    res.commentId = extractReplyId(res.json);
    return res;
  }

  /**
   * 发楼中楼（夸奖/喊话用）：parentId 是被回复的一级评论 id
   * @param mentions [{id,name}]：T29 —— 官方 mention 节点（真 @）
   * @param replyToId 2026-12-15：被回复的那条评论 id → `reply_to_id`
   */
  async function childComment({ momentId, parentId, text, contents, emoji = true, mentions = [], replyToId = '' }) {
    let payload = contents;
    let emojiHit = 0;
    let mentionHit = 0;
    if (!payload) {
      if (mentions && mentions.length) {
        const b = buildContentsWithMentions(text, mentions, loadEmojiMap());
        payload = b.json;
        emojiHit = b.emojiHit;
        mentionHit = b.mentionHit;
      } else if (emoji) {
        const b = buildContentsWithEmoji(text, loadEmojiMap());
        payload = b.json;
        emojiHit = b.emojiHit;
      } else {
        payload = buildContents(stripEmojiMarks(text));
      }
    }
    // ⚠️ 参数名是 `parent_id`（2026-11-02 用真实 cURL 校准，之前猜的 `parent_post_id` 是错的）
    // ★ 2026-12-15：`reply_to_id` 不再恒空 —— 它就是「回复 @某人」的归属字段。
    //   平台靠它生成 `reply_to`（显示 + 通知）；空串 = 不指定人。
    const base = {
      moment_id: String(momentId),
      parent_id: String(parentId),
      reply_to_id: '',
      contents: payload,
    };
    const replyTo = replyToId ? String(replyToId) : '';
    let res = await post('/webapiv2/moment-comment/v1/create-child', { ...base, reply_to_id: replyTo });
    // 带 reply_to_id 被拒 → 退回不指定人再发一次（宁可少一个 @，也不能发不出去）
    if (!res.ok && replyTo) {
      res = await post('/webapiv2/moment-comment/v1/create-child', base);
      res.replyToDropped = true;
    }
    if (!res.ok && (emojiHit || mentionHit)) {
      // 表情/mention 节点可能不被这个接口接受 → 退回纯文本再试一次
      const plain = await post('/webapiv2/moment-comment/v1/create-child', {
        moment_id: String(momentId),
        parent_id: String(parentId),
        reply_to_id: replyTo,
        contents: buildContents(stripEmojiMarks(text)),
      });
      plain.emojiFallback = true;
      plain.commentId = extractReplyId(plain.json);
      return plain;
    }
    res.emojiHit = emojiHit;
    res.mentionHit = mentionHit;
    res.commentId = extractReplyId(res.json);
    return res;
  }

  /**
   * 通知列表：「回复和@我收到的」（2026-11-04 用真实 cURL 校准）
   *
   *   GET /webapiv2/notification/v2/by-me?type=7
   *   referer: https://www.taptap.cn/notifications?show_type=7&reply_type=gets
   *
   * ⚠️ **必须走页面上下文**（带 Cookie）—— 这个接口要鉴权，
   *    而 `lib/http.mjs` 的 `ttGet` 是**裸 fetch**（feed/评论是公开接口才没暴露这个问题）。
   *    用裸 fetch 调它会返回「未认证」。
   *
   * @param {object} o
   * @param {number} [o.type=7]  通知类型：7 = 回复和@我收到的
   * @returns {{ok:boolean, list:Array, total?:number, error?:string}}
   */
  async function notifications({ type = 7 } = {}) {
    const res = await get('/webapiv2/notification/v2/by-me', { type });
    if (!res.ok) return { ok: false, list: [], error: res.error || res.status };
    const d = res.json?.data || res.json || {};
    const list = d.list || d.items || (Array.isArray(d) ? d : []);
    return { ok: true, list, total: d.total, raw: d };
  }

  /** 移除（= 从板块 unlink，不删帖） */
  async function remove({ momentId, groupId }) {
    if (!groupId) return { ok: false, stage: 'no_group_id', body: '' };
    return post('/webapiv2/moment/v3/unlink-group', {
      id: String(momentId),
      group_id: String(groupId),
    });
  }

  /** 读评论（校验回复是否落库） */
  async function comments({ momentId, limit = 30, from = 0 }) {
    const r = await get('/webapiv2/moment-comment/v1/by-moment', {
      moment_id: String(momentId),
      limit,
      from,
    });
    return { ok: r.ok, list: r.json?.data?.list || [], json: r.json };
  }

  /**
   * 板块列表里是否还有这条帖子（校验「移除」是否生效）
   * @param untilTs 目标帖的发布时间（秒）。翻到比它更早的帖子就能确定「不在列表里」，
   *                否则像 17 小时前的旧帖，翻前几页根本翻不到，会误判成「已移除」。
   */
  async function feedHas({ groupId, momentId, type = 'feed', maxPages = 8, untilTs = 0 }) {
    for (let page = 0; page < maxPages; page++) {
      const r = await get('/webapiv2/feed/v7/by-group', {
        group_id: String(groupId),
        from: page * 10,
        limit: 10,
        sort: 'created',
        status: 0,
        type,
        with_hot_comment: 'true',
      });
      const list = r.json?.data?.list || [];
      if (!list.length) return { has: false, scanned: page * 10, end: true, conclusive: true };
      if (list.some((it) => String(it?.moment?.id_str || it?.moment?.id) === String(momentId))) {
        return { has: true, scanned: (page + 1) * 10, conclusive: true };
      }
      const oldest = Number(list[list.length - 1]?.moment?.publish_time || 0);
      // 已经翻过目标帖的发布时间 → 它确实不在列表里（确定）
      if (untilTs && oldest && oldest < untilTs) {
        return { has: false, scanned: (page + 1) * 10, conclusive: true };
      }
    }
    return { has: false, scanned: maxPages * 10, conclusive: false };
  }

  /** 校验某条回复文本是否已出现在帖子里（按纯文本包含匹配） */
  async function hasReplyText({ momentId, text, probe = 12 }) {
    const needle = String(text || '').replace(/\s+/g, '').slice(0, probe);
    if (!needle) return { found: false };
    const r = await comments({ momentId, limit: 30 });
    const flat = (c) => {
      const raw = c?.contents?.json ?? c?.contents ?? '';
      if (Array.isArray(raw)) {
        let s = '';
        const walk = (n) => {
          if (!n || typeof n !== 'object') return;
          if (typeof n.text === 'string') s += n.text;
          for (const k of ['children', 'content']) if (Array.isArray(n[k])) n[k].forEach(walk);
        };
        raw.forEach(walk);
        return s;
      }
      return String(raw || '');
    };
    for (const c of r.list) {
      if (flat(c).replace(/\s+/g, '').includes(needle)) return { found: true, id: c.id_str || c.id };
      for (const ch of c.child_posts || []) {
        if (flat(ch).replace(/\s+/g, '').includes(needle)) return { found: true, id: ch.id_str || ch.id };
      }
    }
    return { found: false, total: r.json?.data?.total };
  }

  // ---------- 游戏评价（2026-11-13 新增） ----------
  // 实现在 lib/review.mjs 的 makeReviewApi({get, post})：注入依赖 → 可离线单测。
  const reviewApi = makeReviewApi({ get, post });

  /** 探测页面表情 name→{id,url}（只在需要发带表情的接口回复时调） */
  function emojiMap() {
    const js = `(()=>{
      const out={};
      for(const img of document.querySelectorAll('img[data-tap-editor-emoji-id]')){
        const n=(img.getAttribute('alt')||'').trim();
        const id=img.getAttribute('data-tap-editor-emoji-id');
        if(n&&id&&!out[n]) out[n]={id, url:img.getAttribute('src')||''};
      }
      return JSON.stringify(out);
    })()`;
    return ev(js, 20000).json || {};
  }

  return {
    session: S,
    ensureOrigin,
    auth,
    post,
    get,
    reply,
    childComment,
    remove,
    comments,
    feedHas,
    hasReplyText,
    emojiMap,
    notifications,
    // 游戏评价（2026-11-13 新增，实现在 lib/review.mjs）
    ...reviewApi,
    sleep,
  };
}

/** 从帖子链接里取 momentId */
export function momentIdFromUrl(url) {
  const m = String(url || '').match(/\/moment\/(\d+)/);
  return m ? m[1] : '';
}

/** 去掉文案里的 [表情_xx] 标记 → 已搬到 lib/text.mjs，这里再导出一次保持老引用可用 */

// 每个 session 复用一个实例：鉴权信息、节流时间戳都跟着它，不必每次重建
const apiPool = new Map();
export function getTapApi({ runner, log = () => {}, intervalMs = 0 } = {}) {
  const key = runner?.session || '__default__';
  let api = apiPool.get(key);
  if (!api) {
    api = makeTapApi({ runner, log, intervalMs });
    apiPool.set(key, api);
  }
  return api;
}
