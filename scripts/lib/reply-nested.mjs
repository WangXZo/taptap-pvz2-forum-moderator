// 楼中楼回复执行器：在**某条评论下面**回复（用于「夸答题玩家」）
//
// 与 replier.mjs 的 replyOne 区别：
//   replyOne        → 帖子底部顶层评论框
//   replyToComment  → 某条评论的楼中楼（条内的第二个 TapEditor 实例）
//
// ===== 实测结论（2026-10-27，改之前先读，全是踩过的坑）=====
// 1) 「回复」入口是评论 footer 里的图标 `.moment-post__tool-reply`，页面上**没有文字**，只能按 class 找。
// 2) 它是 **toggle**：已经展开时再点一次会关掉。必须先查「条内有没有可见编辑器」，
//    已开就别点；否则会出现点了打不开（其实是关掉）的假象。
// 3) 真实鼠标点击该图标无效（坐标被 SVG 遮住），必须 JS `.click()`。
//    而「是否展开」也不能看 `.moment-post__reply` 高度 —— 新组件关着也有 32px 高。
//    ✅ 唯一可靠信号：条内存在 offsetHeight/getBoundingClientRect 高度 > 0 的 contenteditable。
// 4) 表情面板 `.tap-editor-emoji__popover` 是**页面级 portal，不在评论项内**。
//    → 可见性、表情图片查找都必须全页找，不能 scope 到评论项（否则永远 false）。
// 5) 表情按钮的触发元素是 `span.tap-popover__trigger-wrap`（不是 label！）。
//    Vue 的 popover 监听 mousedown，必须派发 mousedown→mouseup→click 序列，纯 `.click()` 不开。
// 6) 这三个工具栏按钮里哪个是表情按钮**不能靠下标猜**（新旧组件顺序不同），
//    只能逐个试：派发点击后看页面级面板是否出现。
// 7) `fill` 对**多行文本**（含 \n\n）在这个编辑器上会失败（内容变空）。单行正常。
//    → 夸奖文案保持单行。

import { parseEmojiSegments } from './emoji.mjs';
import { getTapApi, momentIdFromUrl, stripEmojiMarks } from './taptap-api.mjs';
import { clampReply } from './limits.mjs';
import { withTierFallback } from './channel.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const itemSel = (commentId) => `.moment-post-item[data-comment-id="${commentId}"]`;
const edSel = (commentId) => `${itemSel(commentId)} .tap-editor-compact__content`;

function unwrap(raw) {
  const t = String(raw || '').trim();
  if (!t) return '';
  try {
    let j = JSON.parse(t);
    // 🔧 opencli 2.x（2026-11-13）：`browser eval` 输出变成 {ok, data} 信封，真值在 data 里
    //    （通常是 JSON 字符串，要再 parse 一次）。不拆包会把整个信封当成返回值。
    if (j && typeof j === 'object' && !Array.isArray(j) && 'ok' in j && 'data' in j) {
      let d = j.data;
      if (typeof d === 'string') {
        try { d = JSON.parse(d); } catch { /* 不是 JSON 就保持字符串 */ }
      }
      j = d;
    }
    if (typeof j === 'string') return j;
    if (j === null || j === undefined) return '';
    return typeof j === 'object' ? JSON.stringify(j) : String(j);
  } catch {
    return t.replace(/^"|"$/g, '');
  }
}

/**
 * 给 CLI 构造 contents JSON（支持 mention 节点；表情降级为纯文本）
 *
 * ⚠️ 为什么表情不在这里构造：
 *   CLI 的 tap_emoji 需要 `info.id`（取自 data/emoji-map.json），
 *   而表情名的解析/校验在 emoji.mjs 里。这里保持简单：**mention 用真节点，表情留文本**，
 *   由 CLI 侧按需再处理。表情丢失不影响「把话传达给玩家」这个主目标。
 */
export function buildContentsWithMentionsForCli(text, mentions = []) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!lines.length) return JSON.stringify([{ type: 'paragraph', children: [{ text: '' }] }]);
  const ms = (mentions || [])
    .filter((m) => m && m.name && m.id)
    .map((m) => ({
      id: String(m.id),
      name: String(m.name),
      re: new RegExp(`@${String(m.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    }))
    .sort((a, b) => b.name.length - a.name.length);

  const nodes = lines.map((line) => {
    const children = [];
    if (!ms.length) {
      children.push({ text: line });
    } else {
      let rest = line;
      let guard = 0;
      const used = new Set();
      while (rest && guard++ < 20) {
        let best = null;
        for (const m of ms) {
          const hit = m.re.exec(rest);
          if (hit && (!best || hit.index < best.hit.index)) best = { m, hit };
        }
        if (!best) break;
        const { m, hit } = best;
        if (hit.index > 0) children.push({ text: rest.slice(0, hit.index) });
        if (!used.has(m.id)) {
          used.add(m.id);
          children.push({ type: 'mention', children: [{ text: `@${m.name}` }], info: { id: m.id, name: m.name } });
        } else {
          children.push({ text: `@${m.name}` });
        }
        rest = rest.slice(hit.index + hit[0].length);
      }
      if (rest) children.push({ text: rest });
    }
    if (!children.length) children.push({ text: '' });
    return { type: 'paragraph', children };
  });
  return JSON.stringify(nodes);
}

/** 从 CLI 写命令响应里抠出新评论 id（结构不确定，多处兜底） */
export function extractIdFromCli(r) {
  const d = r?.result ?? r;
  if (!d || typeof d !== 'object') return '';
  const cand =
    d.comment_id || d.commentId || d.id_str || d.id ||
    d.comment?.comment_id || d.comment?.id_str || d.comment?.id ||
    d.reply?.comment_id || d.reply?.id;
  return cand ? String(cand) : '';
}

/** 页面级表情面板 / 表情图片的可见性快照 */
const PANEL_PROBE = `(()=>{
  const ok = e => { const r=e.getBoundingClientRect(); return r.width>0 && r.height>0; };
  return JSON.stringify({
    pop: [...document.querySelectorAll('.tap-editor-emoji__popover')].filter(ok).length,
    imgs: [...document.querySelectorAll('img[data-tap-editor-emoji-id]')].filter(ok).length
  });
})()`;

/**
 * 在某条评论下回复（含 1 个句尾表情）
 * @returns {{ok:boolean, stage:string, detail?:any}}
 */
export async function replyToComment({
  runner,
  url,
  commentId,
  text,
  dryRun = false,
  via = 'auto',
  config = {},
  log = () => {},
  /** T29：[{id,name}] —— 用官方 mention 节点表达 @（真 @，触发对方通知） */
  mentions = [],
  /**
   * ★ 2026-12-15：被回复的那条评论 ID ——「回复 @某人」的真实表达方式。
   *
   *   为什么不是正文写 `@名字`：平台把归属记在 `reply_to` 字段里，
   *   正文是纯说话内容（玩家自己的回复正文里也没有 @，见帖 881881558045165473）。
   *   同层楼中楼不传这个 id → `reply_to` 为 null → 对方收不到「回复了你」的通知。
   */
  replyToId = '',
  /** 2026-11-27：可选注入 CLI 实例（走三级降级时用） */
  cli = null,
}) {
  const { plainText, marks } = parseEmojiSegments(text);
  const emojiName = marks.length ? marks[marks.length - 1].name : null;

  if (dryRun) {
    return {
      ok: true,
      stage: 'dry_run',
      detail: { url, commentId, replyToId: replyToId ? String(replyToId) : '', body: plainText, emoji: emojiName },
    };
  }
  if (!commentId) return { ok: false, stage: 'no_comment_id' };

  // ⚠️ 2026-11-27 大哥定：**CLI → 接口 → 浏览器**（`via='auto'` 走这条）
  //   以前默认 `via='ui'` → 等于「浏览器优先」，与定论相反。
  //   现在：auto = 三级降级；显式 via='ui' / 'api' 仍保留（测试与特殊场景用）。
  const mode = String(via).toLowerCase();
  const wantAuto = mode === 'auto' || mode === '' || mode === 'cli';

  // ★ 2026-11-27：① CLI 与 ② 接口收拢到**统一降级层**（lib/channel.mjs）
  //   之前这两级是各写各的内联分支 → 降级率进不了统计，也没法统一改顺序。
  //   ★ 关键修正：**opencli_missing 的早退必须挪到浏览器层之前**。
  //     原来它在最前面 → 只要 opencli 不可用，**即使 CLI 能用也直接失败**
  //     —— CLI 写通道等于不存在（质检报 P0-3 的根因之一）。
  const tier = await withTierFallback({
    op: '楼中楼回复',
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
          const payload = buildContentsWithMentionsForCli(cappedCli, mentions);
          const cr = await cli.createChildReply({
            appId,
            momentId,
            parentReplyId: String(commentId),
            contents: payload,
            // ★ 2026-12-15：带上「在回哪条」，否则平台 reply_to=null（不显示 @、不通知）
            replyToReplyId: replyToId ? String(replyToId) : '',
          });
          if (!cr?.ok) {
            // ★ 同上：把原因带出去，便于日志定位
            return {
              ok: false,
              error: cr?.error || cr?.status || 'cli_failed',
              message: cr?.message || cr?.hint || (cr?.exitCode ? `exit=${cr.exitCode}` : ''),
            };
          }
          const newId = extractIdFromCli(cr);
          log(`      [CLI] 楼中楼已发送${newId ? `（id=${newId}）` : ''}`);
          return {
            ok: true,
            stage: 'cli_sent',
            // ★ S1（2026-12-07）：**新发 id 与被回复 id 必须分键**。
            //   `newCommentId` = 我们刚发出去的那条（落 sentCommentId 用）；
            //   `parentCommentId` = 入参（玩家那条）。两者混用会把玩家的评论
            //   记成「我们自己发的」→ ourSentCommentIds 认错人 → 玩家回信被误丢。
            detail: {
              emoji: emojiName,
              verified: Boolean(newId),
              newCommentId: newId,
              parentCommentId: String(commentId),
              replyToId: replyToId ? String(replyToId) : '',
              body: stripEmojiMarks(cappedCli).trim(),
            },
          };
        }),

      // ---- ② 接口 ----
      // ✅ 2026-11-02 拿到真实 cURL，参数名校准完毕：
      //    POST /webapiv2/moment-comment/v1/create-child
      //      moment_id=<帖子id>   parent_id=<被回复的一级评论id>   reply_to_id=''
      //      contents=<富文本 JSON，和一级评论同格式>
      //    （之前猜的 `parent_post_id` 是错的 —— 服务端会忽略未知参数，
      //    那样回复会变成顶层评论，所以一直默认走 UI。现在可以放心用接口了。）
      api: async () => {
        const api = getTapApi({ runner, log });
        const momentId = momentIdFromUrl(url);
        if (!momentId) return { ok: false, error: 'no_moment_id' };
        const ensured = api.ensureOrigin();
        if (!ensured?.ok) return { ok: false, error: ensured?.error || 'origin_failed' };
        // 平台限制：楼中楼回复同样 ≤1000 字符 → 发送前裁一次
        const capped = clampReply(text, { signature: config?.reply?.signature || '' });
        const ar = await api.childComment({
          momentId,
          parentId: String(commentId),
          text: capped,
          mentions,
          replyToId,
        });
        if (ar?.replyToDropped) log('      [接口] reply_to_id 被拒 → 已退回「不指定人」重发');
        if (!ar?.ok) return { ok: false, error: `${ar?.status || ''} ${ar?.error || ''}`.trim() || 'api_failed' };
        log(`      [接口] 楼中楼已发送（表情 ${ar.emojiHit || 0} 个${ar.commentId ? `，id=${ar.commentId}` : ''}）`);
        return {
          ok: true,
          stage: 'api_sent',
          detail: {
            emoji: emojiName,
            emojiHit: ar.emojiHit,
            verified: Boolean(ar.commentId),
            // ★ S1（2026-12-07）：新发 id 与被回复 id 分键（理由见 CLI 分支注释）
            newCommentId: ar.commentId || '',
            parentCommentId: String(commentId),
            replyToId: replyToId ? String(replyToId) : '',
            body: stripEmojiMarks(capped).trim(),
          },
        };
      },
      // ---- ③ 浏览器（OpenCLI）----
      // ★★ 2026-12-08（P2-6，大哥定的「B：重构统一层」）：浏览器级**正式成为第三档**，
      //   交给 `withTierFallback` 统一调度。原来它整段写在层外 → `attempts` 里没有
      //   browser 项、`skip` 管不到它、日志格式也不一致。
      //   用**函数声明**（sendViaBrowser，见本函数末尾）—— 声明会提升，所以这里能引用；
      //   浏览器段的代码**一行都没重写**。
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
  log(`      [通道] 楼中楼三级全失败（${tier.error || 'unknown'}）`);
  return { ok: false, stage: tier.error || 'all_failed', attempts: tier.attempts };

  // ---- ③ 浏览器（OpenCLI）本体：原样搬进独立函数（零重写）----
  async function sendViaBrowser() {
    // 成败由 withTierFallback 记进 attempts，这里只做透传（同一件事不记两次）
    const doneBrowser = (r) => r;
  //   ★ opencli 不可用的判定挪到这里 —— CLI 通道不依赖 opencli。
  if (!runner?.available) return doneBrowser({ ok: false, stage: 'opencli_missing', detail: runner?.reason });
  if (/\n/.test(plainText.trim())) {
    return doneBrowser({ ok: false, stage: 'multiline_unsupported', detail: '楼中楼 fill 不支持多行，请用单行文案' });
  }

  const S = runner.session;
  const oc = runner.oc;
  // 只取 stdout：oc().text 混着 opencli「Update available」和 node 警告，会污染 Number()/JSON.parse()
  const ev = (js, timeout = 30000) => unwrap(oc(['browser', S, 'eval', js], { timeout }).out);

  const ITEM = JSON.stringify(itemSel(commentId));
  const ED = JSON.stringify(edSel(commentId));

  const editorText = () => ev(`(()=>{const d=document.querySelector(${ED});return d?d.innerText:''})()`);
  const editorEmojis = () =>
    ev(`(()=>{const d=document.querySelector(${ED});if(!d)return '[]';return JSON.stringify([...d.querySelectorAll('[data-type=tapEmoji]')].map(e=>e.getAttribute('data-identifier')||'?'))})()`);
  // 「楼中楼是否已展开」的唯一可靠信号 = 条内有没有「发送」按钮。
  // ⚠️ 不能用「条内有没有高度>0 的 contenteditable」—— 编辑器为空时 contenteditable 高度是 0
  //    （有高度的是占位符 P），会把「已展开但空」误判成「没展开」，
  //    然后再点一次「回复」反而把它关掉（toggle），于是永远打不开。
  const boxReady = () =>
    ev(`(()=>{
      const it=document.querySelector(${ITEM});
      if(!it) return 'NO';
      const b=[...it.querySelectorAll('button')].find(x=>(x.textContent||'').trim()==='发送');
      return b?'YES':'NO';
    })()`) === 'YES';

  // ---- 1. 打开帖子 ---
  const open = oc(['browser', S, 'open', url], { timeout: 90000 });
  if (open.code !== 0) return doneBrowser({ ok: false, stage: 'open', detail: String(open.out || '').slice(0, 160) });
  await sleep(5200);
  ev('(()=>{window.scrollTo(0,document.body.scrollHeight);return 1})()');
  await sleep(2400);

  if (!/YES/.test(ev(`(()=>document.querySelector(${ITEM})?'YES':'NO')()`))) {
    return doneBrowser({ ok: false, stage: 'comment_not_found', detail: commentId });
  }

  // ---- 2. 展开楼中楼（toggle 感知：已开就不点）----
  if (!boxReady()) {
    // 用户真实操作点是图标里的 svg/path（实测点外层 div 无效），所以按 path→svg→div 逐级尝试
    const clickReplyIcon = (target) =>
      ev(`(()=>{
      const it=document.querySelector(${ITEM});
      const icon=it&&it.querySelector('.moment-post__tool-reply, [class*="tool-reply"]');
      if(!icon) return 'NO_ICON';
      const t=${target};
      if(!t) return 'NO_TARGET';
      t.scrollIntoView({block:'center'});
      ['mousedown','mouseup','click'].forEach(ty=>t.dispatchEvent(new MouseEvent(ty,{bubbles:true,cancelable:true,view:window})));
      return 'ok';
    })()`);

    for (const target of [
      `icon.querySelector('path')||icon.querySelector('svg')||icon`,
      `icon`,
    ]) {
      clickReplyIcon(target);
      for (let i = 0; i < 8 && !boxReady(); i++) await sleep(700);
      if (boxReady()) break;
    }
  }
  if (!boxReady()) return doneBrowser({ ok: false, stage: 'no_reply_box', detail: '楼中楼输入框未展开' });

  // ---- 3. 填入文案（单行；这个编辑器多行 fill 会变空）----
  const f = oc(['browser', S, 'find', '--css', `${itemSel(commentId)} [contenteditable=true]`]);
  const eds = f.json?.entries || [];
  // 空编辑器时 opencli 可能把 visible 标成 false，所以不按 visible 过滤，取第一个即可（条内只有楼中楼这一个）
  const ed = eds.find((e) => e.visible !== false) || eds[0];
  if (!ed) return doneBrowser({ ok: false, stage: 'no_input', detail: '楼中楼里找不到编辑器' });

  oc(['browser', S, 'fill', String(ed.ref), plainText], { timeout: 60000 });
  await sleep(900);

  const norm = (s) => String(s || '').replace(/\s+/g, '');
  let got = editorText();
  if (!norm(got).includes(norm(plainText))) {
    // 兜底：fill 失效时再填一次
    oc(['browser', S, 'fill', String(ed.ref), plainText], { timeout: 60000 });
    await sleep(900);
    got = editorText();
  }
  if (!norm(got).includes(norm(plainText))) {
    return doneBrowser({ ok: false, stage: 'fill', detail: { expect: plainText, actual: got.slice(0, 200) } });
  }

  // ---- 4. 句尾插 1 个表情 ----
  if (emojiName) {
    // 4a. 光标移到末尾
    const caret = ev(`(()=>{
      const ed=document.querySelector(${ED});
      if(!ed) return 'NO_EDITOR';
      ed.focus();
      const r=document.createRange(); r.selectNodeContents(ed); r.collapse(false);
      const s=window.getSelection(); s.removeAllRanges(); s.addRange(r);
      return 'CARET_END';
    })()`);
    if (!/CARET_END/.test(caret)) {
      return doneBrowser({ ok: false, stage: 'caret', detail: caret.slice(0, 80) });
    }
    await sleep(450);

    // 4b. 定位并打开表情面板
    //    楼中楼工具栏 3 个按钮 = @ 提及 / 表情 / 图片（实测 SVG path 特征）
    //    ⚠️ **绝不点 @ 按钮** —— 会弹出提及框，可能在文案里插入 @，用户明确要求不出现 @
    //    表情按钮的特征：唯一带 `.tap-popover__trigger-wrap` 的那一个
    const wrapInfo = JSON.parse(
      ev(`(()=>{
      const it=document.querySelector(${ITEM});
      const wraps=[...it.querySelectorAll('.tap-editor-toolbar-item__wrap')].filter(w=>w.getBoundingClientRect().width>0);
      return JSON.stringify(wraps.map((w,i)=>({
        i,
        hasTrigger: !!w.querySelector('.tap-popover__trigger-wrap'),
        isAt: /M7\\.771 2\\.499/.test((w.querySelector('svg path')?.getAttribute('d')||'')),
        isImg: /M8 6\\.1a1\\.9/.test((w.querySelector('svg path')?.getAttribute('d')||''))
      })));
    })()`) || '[]'
    );
    const order = [
      ...wrapInfo.filter((w) => w.hasTrigger && !w.isAt), // 表情按钮优先
      ...wrapInfo.filter((w) => !w.hasTrigger && !w.isAt && !w.isImg),
    ].map((w) => w.i);
    log(`      工具栏候选（已排除 @ / 图片按钮）：${order.join(',') || '无'}`);

    const clickTrigger = (idx) =>
      ev(`(()=>{
      const it=document.querySelector(${ITEM});
      const wraps=[...it.querySelectorAll('.tap-editor-toolbar-item__wrap')].filter(w=>w.getBoundingClientRect().width>0);
      const w=wraps[${idx}]; if(!w) return 'NO_WRAP';
      const t=w.querySelector('.tap-popover__trigger-wrap')||w.querySelector('label')||w;
      ['mousedown','mouseup','click'].forEach(ty=>t.dispatchEvent(new MouseEvent(ty,{bubbles:true,cancelable:true,view:window})));
      return 'ok';
    })()`);
    const panelState = () => {
      try {
        return JSON.parse(ev(PANEL_PROBE) || '{}');
      } catch {
        return {};
      }
    };

    let opened = false;
    let winner = -1;
    for (const idx of order) {
      clickTrigger(idx);
      await sleep(1700);
      const st = panelState();
      if (st.imgs > 0) {
        opened = true;
        winner = idx;
        break;
      }
    }
    if (!opened) return doneBrowser({ ok: false, stage: 'emoji_panel', detail: '楼中楼表情面板打不开' });
    log(`      表情面板已打开（工具栏项 #${winner}）`);

    // 4c. 点选表情（页面级查找 + 真实点击，失败再兜底 JS 点击）
    const beforeCount = JSON.parse(editorEmojis() || '[]').length;
    let clicked = false;
    for (const useParent of [false, true]) {
      const findRes = oc(['browser', S, 'find', '--css', 'img[data-tap-editor-emoji-id]']);
      const hit = (findRes.json?.entries || []).find(
        (e) => e.visible !== false && String(e.attrs?.alt || '').trim() === emojiName
      );
      if (hit) {
        oc(['browser', S, 'click', String(hit.ref)], { timeout: 30000 });
      } else {
        ev(`(()=>{
          const ok=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
          const imgs=[...document.querySelectorAll('img[data-tap-editor-emoji-id]')].filter(ok);
          const hit=imgs.find(e=>(e.getAttribute('alt')||'')===${JSON.stringify(emojiName)});
          if(!hit) return 'NOT_FOUND';
          const t=${useParent ? '(hit.parentElement||hit)' : 'hit'};
          t.click(); return 'CLICKED';
        })()`);
      }
      await sleep(1000);
      const cnt = JSON.parse(editorEmojis() || '[]').length;
      if (cnt > beforeCount) {
        clicked = true;
        break;
      }
    }
    if (!clicked) {
      return doneBrowser({ ok: false, stage: 'emoji_insert', detail: { want: emojiName, actual: JSON.parse(editorEmojis() || '[]') } });
    }

    // 4d. 关面板（点回编辑器）并终检
    ev(`(()=>{const d=document.querySelector(${ED});if(d)d.click();return 1})()`);
    await sleep(600);

    const emo = JSON.parse(editorEmojis() || '[]');
    if (emo.length !== 1 || emo[0] !== `[表情_${emojiName}]`) {
      return doneBrowser({ ok: false, stage: 'verify_emoji', detail: { emojis: emo, want: `[表情_${emojiName}]` } });
    }
    const txt = editorText();
    if (!norm(txt).includes(norm(plainText))) {
      return doneBrowser({ ok: false, stage: 'verify_text', detail: { actual: txt.slice(0, 200) } });
    }
    log(`      表情已插入并校验通过：${emo[0]}`);
  }

  // ---- 5. 点楼中楼里的「发送」----
  const findBtn = oc(['browser', S, 'find', '--css', `${itemSel(commentId)} button`]);
  const sendBtn = (findBtn.json?.entries || [])
    .filter((e) => e.visible !== false)
    .find((e) => (e.text || '').trim() === '发送');
  if (!sendBtn) return doneBrowser({ ok: false, stage: 'no_send_button', detail: '楼中楼找不到发送按钮，已中止' });

  // 草稿是否还在编辑器里（还在 = 没发出去）
  const draftLeft = () => {
    const t = editorText();
    return !!t && norm(t).includes(norm(plainText));
  };

  oc(['browser', S, 'click', String(sendBtn.ref)], { timeout: 30000 });
  await sleep(3200);

  // 兜底：ref 点击没生效时，按用户真实操作方式派发事件到按钮上
  if (draftLeft()) {
    ev(`(()=>{
      const it=document.querySelector(${ITEM});
      const b=[...(it?it.querySelectorAll('button'):[])].find(x=>(x.textContent||'').trim()==='发送');
      if(!b) return 'NO_BTN';
      ['mousedown','mouseup','click'].forEach(ty=>b.dispatchEvent(new MouseEvent(ty,{bubbles:true,cancelable:true,view:window})));
      return 'CLICKED';
    })()`);
    await sleep(3200);
  }

  if (draftLeft()) {
    return doneBrowser({ ok: false, stage: 'send_failed', detail: '点击发送后草稿仍在输入框里，未发出' });
  }

  // ---- 6. 校验 ----
  // ⚠️ 两条重要教训：
  //  a) 不能拿整条评论的 innerText 当证据 —— 里面包含输入框的草稿，会造成「假核验」
  //     （实测：没发出去却报「已核验内容」）。
  //  b) 楼中楼对话默认是折叠的（「展开剩余 N 条回复」），新发的回复可能藏在折叠区，
  //     所以要先展开再查文字。
  ev(`(()=>{
    const bs=[...document.querySelectorAll('button')].filter(b=>/展开剩余/.test(b.textContent||''));
    let n=0; bs.slice(0,3).forEach(b=>{ try{ b.click(); n++; }catch{} });
    return n;
  })()`);
  await sleep(1800);

  const after = ev(`(()=>{
    const it=document.querySelector(${ITEM});
    const closed = !it || ![...it.querySelectorAll('button')].some(x=>(x.textContent||'').trim()==='发送');
    return JSON.stringify({ closed, txt: it?it.innerText.slice(0,1200):'' });
  })()`);
  let parsed = {};
  try {
    parsed = JSON.parse(after);
  } catch {}
  const probe = norm(plainText).slice(0, 6);
  const verified = parsed.txt ? norm(parsed.txt).includes(probe) : false;

  oc(['browser', S, 'close']);
  return doneBrowser({
    ok: true,
    stage: 'sent',
    // ★ S1（2026-12-07）**关键修正**：浏览器层拿不到「我们新发的那条 id」，
    //   原来这里回的是 `commentId`（= 入参，玩家那条）—— 一旦被 send-layer
    //   当成 sentCommentId 落库，就会把**玩家的评论**记成我们自己发的。
    //   ⇒ 改名为 `parentCommentId`，并显式给 `newCommentId: ''`（拿不到就空，
    //   宁可 A2 这道判据不命中，也不能认错人）。
    detail: { parentCommentId: String(commentId), newCommentId: '', verified, closed: parsed.closed, emoji: emojiName },
  });
  }
}
