// 官方 CLI 帖子列表 → 内部 feed 形状适配（2026-11-27 · 准绳 §六「帖子列表 feed：CLI → 接口 → 浏览器」）
//
// ## 为什么需要这层
//
// 内部代码一直吃**旧接口的 feed 形状**（`scripts/collect.mjs:645-690`）：
//
//   item.moment.id_str                     帖子 id
//   item.moment.topic.{title,summary}      标题 / 摘要（**旧接口 summary 硬截 200 字**）
//   item.moment.topic.footer_images[]      配图
//   item.moment.contents.json              富文本正文
//   item.moment.author.user.{name,id}      作者
//   item.moment.stat.comments              评论数
//   item.comment_count                     评论数（顶层）
//
// 官方 CLI 的 `list-community-moments` 给的是**另一套字段名**，但 `content` 是**全文**
// （官方调查结论 §5：「正文 200 字拿不到全文 → 已解，官方 content」）。
// 所以这层适配有两个目的：
//   ① 字段名翻译（CLI → 内部），调用方**零改动**
//   ② 把 CLI 的全文灌进 `topic.summary` —— 因为 `extractText()` 的逻辑是
//      「有 title 或 summary 就只取它们，没有才去 flatten(contents)」
//      （`scripts/lib/http.mjs:218-228`）→ 灌 summary 才能让下游拿到全文。
//
// ## ⚠️ 形状未在本机 live 验证
//
// 原因有二（都是环境问题，不是代码问题）：
//   ① DSH 沙盒里 Node spawn 子进程捕获 stdio → `spawnSync cmd.exe EPERM`
//      → `createTapCli()` 在沙盒内永远失败（这一档会自动降级，行为与今天一致）
//   ② `~/.taptap-cli/taptap.lock` 是 0 字节僵死锁（2026-11-20）→ CLI 自己报
//      `failed to lock TapTap config`（官方调查结论 §7 记过同一个坑：删掉即恢复）
//
// 所以适配器按「**宽松取字段 + 严格校验**」写：
//   · 字段名多路兜底（moment_id / id / topic.title / title …）
//   · 缺 id 或 0 条 → 判定 CLI 这一档「不可用」→ 调用方降级到接口
//   宁可永远降级，也不能把半截数据喂给 collect.mjs。

/** 取第一个非空字符串 */
function firstStr(...vals) {
  for (const v of vals) {
    const s = String(v ?? '').trim();
    if (s) return s;
  }
  return '';
}

/** 取第一个 >0 的数字 */
function firstNum(...vals) {
  for (const v of vals) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/**
 * 富文本归一：CLI 可能给 JSON 字符串 / 已解析数组 / 纯文本
 * @returns {Array} 富文本块数组（内部 contents.json 的形状）
 */
export function normalizeRichText(v) {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return [v];
  const s = String(v ?? '').trim();
  if (!s) return [];
  if (s.startsWith('[') || s.startsWith('{')) {
    try {
      const p = JSON.parse(s);
      if (Array.isArray(p)) return p;
      if (p && typeof p === 'object') return [p];
    } catch {
      /* 不是 JSON 当纯文本 */
    }
  }
  return [{ type: 'paragraph', children: [{ text: s }] }];
}

/** 配图归一 → 内部 footer_images 形状 */
export function normalizeFooterImages(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((im) => im && typeof im === 'object')
    .map((im) => ({
      original_url: firstStr(im.original_url, im.url, im.src),
      medium_url: firstStr(im.medium_url, im.url, im.src),
      small_url: firstStr(im.small_url, im.thumb_url, im.url, im.src),
      width: firstNum(im.width),
      height: firstNum(im.height),
      original_format: firstStr(im.original_format, im.format),
      original_size: firstNum(im.original_size, im.size),
    }))
    .filter((im) => im.original_url);
}

/**
 * CLI 的一条帖子 → 内部 feed item
 * @returns {object|null} 缺 id → null（调用方据此判定「这一档不可用」）
 */
export function adaptCliMoment(m) {
  if (!m || typeof m !== 'object') return null;
  const topic = m.topic && typeof m.topic === 'object' ? m.topic : {};
  const id = firstStr(m.moment_id, m.id, m.moment?.id_str, topic.moment_id);
  if (!id) return null;

  const title = firstStr(topic.title, m.title, m.topic_title);
  const full = firstStr(m.content, m.body, topic.content);
  // summary 优先取 CLI 的 summary；没有就用**全文**（治旧接口 200 字截断）
  const summary = firstStr(topic.summary, m.summary, m.topic_summary) || full;

  const authorRaw = m.author && typeof m.author === 'object' ? m.author : {};
  const authorName = firstStr(authorRaw.name, authorRaw.nickname, m.author_name);
  const authorId = firstStr(authorRaw.user_id, authorRaw.id, m.author_id);

  const publishTime = firstNum(m.publish_time, m.created_time, m.publish_timestamp, m.published_at);
  const commentCount = firstNum(m.comment_count, m.comments_count, m.reply_count, m.stat?.comments);
  const images = normalizeFooterImages(topic.footer_images ?? m.footer_images ?? m.images);

  return {
    moment: {
      id_str: String(id),
      author: { user: { name: authorName, id: authorId } },
      topic: { title, summary, footer_images: images },
      contents: { json: normalizeRichText(m.contents_json ?? m.contents ?? m.content) },
      stat: { comments: commentCount },
      publish_time: publishTime,
      created_time: publishTime,
      commented_time: firstNum(m.commented_time, m.last_comment_time, publishTime),
    },
    comment_count: commentCount,
    __source: 'cli',
  };
}

/**
 * CLI 的列表结果 → 内部 feed 形状（`{ list, total }`）
 * @param {object} result `createTapCli().listMoments()` 的 result
 * @returns {{list:Array, total:number, ok:boolean, why?:string}}
 */
export function adaptCliFeed(result) {
  const r = result && typeof result === 'object' ? result : {};
  const arr = Array.isArray(r)
    ? r
    : Array.isArray(r.moments)
      ? r.moments
      : Array.isArray(r.list)
        ? r.list
        : Array.isArray(r.items)
          ? r.items
          : Array.isArray(r.data)
            ? r.data
            : Array.isArray(r.data?.list)
              ? r.data.list
              : null;
  if (!arr) return { list: [], total: 0, ok: false, why: 'unrecognized_shape' };
  const list = arr.map(adaptCliMoment).filter(Boolean);
  if (!list.length) return { list: [], total: 0, ok: false, why: 'no_moment_id' };
  return { list, total: firstNum(r.total, r.count, r.data?.total, list.length), ok: true };
}

/**
 * CLI 的单帖详情 → 内部 feed item 形状
 *
 * ★ 2026-11-30 **实机验证后修正**（原实现漏了两样最关键的东西）：
 *
 *   实测 `getMoment` 的真实返回形状：
 *   ```json
 *   { "content": "<全文，409 字>", "images": ["<url1>", ...], "moment": {...}, "video": {...} }
 *   ```
 *   而 `moment` 里**只有 summary（200 字截断）**，没有配图。
 *
 *   → 原实现只取 `r.moment` 丢掉了 `r.content` 和 `r.images`，导致：
 *     · 正文仍是 200 字截断（**没拿到全文**，而全文正是 CLI 相对旧接口的核心优势）
 *     · 配图丢失 → 下游 `extractImages()` 读 `topic.footer_images` 为空 → **识图完全失效**
 *
 *   修法：把 `r.content` 灌进 `topic.summary`（下游 `extractText` 优先读 title/summary），
 *   把 `r.images` 灌进 `topic.footer_images`（下游 `extractImages` 就读这个字段）。
 *
 * @param {object} result `createTapCli().getMoment()` 的 result
 */
export function adaptCliMomentDetail(result) {
  const r = result && typeof result === 'object' ? result : {};
  const m = r.moment && typeof r.moment === 'object' ? r.moment : r;
  const adapted = adaptCliMoment(m);
  if (!adapted) return { ok: false, why: 'unrecognized_shape' };

  // ★ 全文：CLI 的 detail 才给完整正文（list 的 summary 硬截 200 字）
  const full = firstStr(r.content, m.content, r.full_text);
  if (full) {
    adapted.moment.topic.summary = full;
    // contents 也补上 —— 有些下游只读 contents
    adapted.moment.contents = { json: normalizeRichText(full) };
  }

  // ★ 配图：list 不带图，只有 detail 的 images 有 → 灌进下游真正读的那个字段
  const imgs = Array.isArray(r.images) ? r.images : [];
  if (imgs.length) {
    adapted.moment.topic.footer_images = imgs
      .map((u) => (typeof u === 'string' ? { original_url: u } : u))
      .filter((im) => im && firstStr(im.original_url, im.url, im.src))
      .map((im) => ({
        original_url: firstStr(im.original_url, im.url, im.src),
        medium_url: firstStr(im.medium_url, im.url, im.src),
        small_url: firstStr(im.small_url, im.thumb_url, im.url, im.src),
        width: firstNum(im.width),
        height: firstNum(im.height),
        original_format: firstStr(im.original_format, im.format),
        original_size: firstNum(im.original_size, im.size),
      }));
  }

  return { ok: true, item: adapted, total: firstNum(r.total, r.comment_count) };
}
