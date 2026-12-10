// 图片识别 · 识图 skill 适配层（薄壳 + 本项目的业务用法）
//
// 分工（2026-11-24 设计）：
//   · 独立 skill `image-recognition-ai-ocr` —— 通用识图：给图片和任务，返回结构化 JSON
//   · 本文件（taptap 主 skill 侧）—— 论坛业务：
//       ① 业务意图门控（求码/加好友帖不读图）
//       ② 相关性启发式（正文长且明确 → 装饰配图，不值得读）
//       ③ 把识别结果**回灌**成帖子文本（下游 QA/搜索/组答自动受益）
//       ④ 注入本项目专用的看图 prompt 与模板库
//
// 找不到识图 skill → 跳过图片识别，主流程照跑（skipped='no-image-skill'）。

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { extractImages } from './http.mjs';
import { looksLikeCodeAsk } from './code-guard.mjs';
import { detectFriendRequest } from './mod-task.mjs';
import { looksLikeQuestion } from './qa.mjs';
import { isSummonText } from './signature.mjs';
// ★ 评论级判「需不需要回」必须用**显式**判据，不能用 `looksLikeQuestion`
//   —— 后者第 5 步是「模糊 → 默认当提问（原则：尽量回答）」，
//   对任何 ≥6 字、无疑问词的陈述都返回 true。用它当「该不该读图」的闸，
//   等于「长文本一律读图」，直接违背大哥「长文本只识别需要回答的图」的口径（会烧钱）。
import { looksExplicitQuestion } from './self-heal.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = resolve(HERE, '..', '..'); // scripts/lib → skill 根

/** PVZ2 专用看图提示词（识图 skill 内置的是通用版，这里覆盖成领域版） */
const PVZ2_PROMPT = `你是《植物大战僵尸2》论坛的看图助手。仔细看这张/这些游戏截图，用简洁中文输出要点（只描述图里真实可见的内容，看不清的不要猜，不要编造）：
- 场景类型：错误弹窗 / 关卡进度 / 植物阵容 / 活动页面 / 植物图鉴 / 其他
- 植物名称（若可见）
- 活动页面：活动名称、奖励物品及数量、参与条件、剩余时间
- 植物图鉴：植物名称、属性数值、技能/说明文本摘要
- 错误弹窗：错误文案、错误码
- 玩家可能在问什么
直接输出要点文本，不要用 markdown 标题。`;

/** 找识图 skill 入口：环境变量 → 独立安装目录 → 同父目录 → 本 skill 自带 skills/ */
export function resolveImageEntry() {
  const override = process.env.DSH_IMAGE_RECOGNITION;
  if (override === 'none') return null;
  const candidates = [
    ...(override ? [override] : []),
    resolve(homedir(), '.dsh', 'skills', 'image-recognition-ai-ocr', 'scripts', 'index.mjs'),
    resolve(homedir(), '.openclaw', 'skills', 'image-recognition-ai-ocr', 'scripts', 'index.mjs'),
    resolve(process.cwd(), '..', 'image-recognition-ai-ocr', 'scripts', 'index.mjs'),
    resolve(SKILL_ROOT, 'skills', 'image-recognition-ai-ocr', 'scripts', 'index.mjs'),
    resolve(process.cwd(), 'skills', 'image-recognition-ai-ocr', 'scripts', 'index.mjs'),
  ];
  return candidates.find((p) => p && existsSync(p)) || null;
}

let mod = null;
let loadTried = false;

export async function loadImageMod(log = () => {}) {
  if (!loadTried) {
    loadTried = true;
    const entry = resolveImageEntry();
    if (!entry) {
      log('  [图片] 没找到 image-recognition-ai-ocr 识图 skill → 跳过图片识别');
      return null;
    }
    try {
      mod = await import(pathToFileURL(entry).href);
      log(`  [图片] 已加载 image-recognition-ai-ocr（${entry}）`);
    } catch (e) {
      log(`  [图片] 识图 skill 加载失败（${e.message}）→ 跳过图片识别`);
      return null;
    }
  }
  return mod;
}

/** 仅供测试：清空模块缓存，让下次调用重新解析入口 */
export function _resetForTest() {
  mod = null;
  loadTried = false;
}

// ───────────────────────── 业务逻辑（留在主 skill） ─────────────────────────

/** 纯客套/纯回应（精确匹配，宁可漏判成 unknown 也不能把真问题判掉） */
const PURE_CHATTER_RE =
  /^(谢谢|感谢|多谢|谢了|辛苦了|支持|爱了|牛|牛逼|棒|顶|赞|哈+|嘿+|喂|好的?|行|行吧|收到|了解|明白|懂了|知道了|马住|码住|收藏了|同感|同意|同上|加一|\+1)(了|的|啊|呀|哈|嘿|哥|姐|大佬|吧|呢|啦|哦|喔|嘛|喔|谢){0,3}$/;

/**
 * 判断「这条评论需不需要回」—— **三档**（2026-12-09 大哥口径的核心）
 *
 * 大哥原话：「其实都是先判断文本需不需要回，需要才识图（但是短文本，判断回不回准不准，
 *          置信度很有问题。原则是：**先判断，发现判断不了，才识图**）」
 *
 * 三档的含义：
 *   · `need`     —— 判得出来要回（明确提问 / 在喊我们）→ 读图（图是回复的依据）
 *   · `not_need` —— 判得出来不用回（纯客套 / 长文本纯陈述感慨）→ **不读**（读了也用不上）
 *   · `unknown`  —— **判不了**（纯图无字、太短又没信号）→ **读图**（图可能正是判据）
 *
 * ⚠️ 顺序有讲究：**先判 need**（提问/喊我们最确定），**再判 not_need**，**最后才 unknown**。
 *   反过来会把「这咋打？」这种短问题先归到 unknown（虽然结论都是读图，但理由不同，统计会误导）。
 *
 * @param {string} text
 * @param {object} [config]
 * @returns {'need'|'not_need'|'unknown'}
 */
export function judgeCommentNeedReply(text = '', config = {}) {
  const body = String(text || '')
    .replace(/\[(?:表情_[^\]]+|TapTap×[^\]_]+_[^\]]+)\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 纯图 / 纯表情 / 纯标点 → 判不了
  if (!body.replace(/[。，、！？!?,.;；:：~～…\-—_]+/g, '').trim()) return 'unknown';

  // ① 判得出来要回
  if (looksExplicitQuestion(body)) return 'need';
  try {
    if (isSummonText(body, config)?.summon) return 'need';
  } catch {
    /* 签名配置缺失不影响判定 */
  }

  // ② 判得出来不用回 —— 纯客套/纯回应
  const core = body.replace(/[。，、！？!?,.;；:：~～…]+/g, '').trim();
  if (PURE_CHATTER_RE.test(core)) return 'not_need';

  // ③ 判不了 —— 太短且没有任何信号（置信度不足）
  const shortLen = Number(config?.image?.comment?.shortTextLen ?? 10);
  const compact = core.replace(/\s+/g, '');
  if (compact.length <= shortLen) return 'unknown';

  // ④ 长文本、既不是提问也不是喊我们 → 陈述/感慨/吐槽 → 不需要回
  return 'not_need';
}

/**
 * 评论级图片相关性 —— **大哥 2026-12-09 定的口径**
 *
 * 原话（两次，第二次是关键修正）：
 *   ① 「精准识图(短文本+有图、或长文本判断需要回复+有图)」
 *   ② 「其实都是**先判断文本需不需要回，需要才识图**（但是短文本，判断回不回准不准，
 *      置信度很有问题。原则是：**先判断，发现判断不了，才识图**）」
 *
 * ⇒ 所以这不是「短文本一律读图」，而是 **三档判定**（见 `judgeCommentNeedReply`）：
 *     · 判得出来要回     → 读图（图是回复依据）
 *     · 判得出来不用回   → **不读**
 *     · 判不了           → 读图（图可能就是判据）
 *
 * 为什么单独一个函数（不复用帖级 `imageRelevance`）：
 *   帖级判的是「这张配图是不是装饰」→ 长正文一律当装饰**不读**；
 *   评论级判的是「这段文字判不判得出来要不要回」→ 长文本**只要需要回就得读**。
 *   方向不同，混用会把「长文本 + 截图提问」直接判成装饰（正是当前的漏判形态）。
 *
 * @param {{text?:string, images?:Array}} o
 * @param {object} [config]
 * @returns {'none'|'relevant'|'decorative'}
 */
export function commentImageRelevance({ text = '', images = [] } = {}, config = {}) {
  if (!Array.isArray(images) || !images.length) return 'none';
  return judgeCommentNeedReply(text, config) === 'not_need' ? 'decorative' : 'relevant';
}

/** 从一条评论里取图片（CLI/旧接口的评论对象直接把 images 放在自己身上） */
export function extractCommentImages(c = {}) {
  const arr = Array.isArray(c?.images) ? c.images : [];
  return arr
    .filter((im) => im && (im.original_url || im.url || im.small_url))
    .map((im) => ({
      url: im.original_url || im.url || im.small_url,
      mediumUrl: im.medium_url || '',
      smallUrl: im.small_url || '',
      width: Number(im.width || 0),
      height: Number(im.height || 0),
      format: im.original_format || '',
      size: Number(im.original_size || 0),
    }));
}

/**
 * 评论级图片增强：给「有图且判定值得读」的评论补上 `[图片内容]`
 *
 * 与 `enrichPostImages` 的差别：
 *   · 帖级：一条帖 → 一次识别（多图一起）
 *   · 评论级：**N 条评论各自识别** → 必须限流（`image.comment.maxPerRound`），否则一条热帖能打爆调用量
 *
 * 回灌约定（与帖级一致）：把 `[图片内容] …` 并进 `c.__text`，
 * 这样 `findMissedReplies` / `looksExplicitQuestion` / 样本记录**都不用改**就能看到图里的内容。
 *
 * @returns {Promise<{checked:number, read:number, skipped:number, results:Array}>}
 */
export async function enrichCommentImages(
  comments = [],
  { config = {}, log = () => {}, recognize = null, cache = null, postId = '' } = {}
) {
  const cc = config?.image?.comment || {};
  const out = { checked: 0, read: 0, skipped: 0, results: [] };
  if (config?.image?.enabled === false || cc.enabled === false) return out;
  if (!Array.isArray(comments) || !comments.length) return out;

  const maxPerRound = Math.max(0, Number(cc.maxPerRound ?? 6));
  if (!maxPerRound) return out;

  // 摊平（一级 + 子级），只留有图的
  const flat = [];
  const walk = (c) => {
    if (!c) return;
    flat.push(c);
    // ⚠️ 两个字段都可能是空数组（truthy），必须合并去重
    const kids = [...(c.child_posts || []), ...(c.child_replies || [])];
    const uniq = new Map();
    for (const k of kids) uniq.set(String(k.comment_id || k.id_str || ''), k);
    for (const k of uniq.values()) walk(k);
  };
  for (const c of comments) walk(c);

  const cands = [];
  for (const c of flat) {
    const imgs = extractCommentImages(c);
    if (!imgs.length) continue;
    const rel = commentImageRelevance({ text: c.__text || '', images: imgs }, config);
    out.checked++;
    if (rel !== 'relevant') {
      out.skipped++;
      continue;
    }
    cands.push({ c, imgs });
  }
  if (!cands.length) return out;

  // 每轮上限（按评论条数，不是图片张数）
  const picked = cands.slice(0, maxPerRound);
  if (cands.length > picked.length) {
    log(`  [识图·评论] 本轮该读 ${cands.length} 条，上限 ${maxPerRound} → 只读前 ${picked.length} 条（其余下轮）`);
  }

  let rec = recognize;
  if (!rec) {
    const m = await loadImageMod(log);
    if (!m?.recognize) {
      log('  [识图·评论] 识图 skill 不可用 → 跳过');
      return out;
    }
    rec = m.recognize;
  }

  for (const { c, imgs } of picked) {
    const cid = String(c.comment_id || c.id_str || '');
    try {
      // 复用帖级的 extractor 形态：识图 skill 从 item 里取图
      const item = { moment: { topic: { footer_images: imgs } } };
      const r = await rec({
        tasks: ['text'],
        images: [item],
        extractor: extractImages,
        hint: '读出图里的文字，并指出可见的植物/奖励/界面元素',
        context: '植物大战僵尸2 论坛玩家在评论里发的截图',
        prompt: PVZ2_PROMPT,
        options: {
          ocr: { enabled: config?.image?.ocr?.enabled !== false, server: config?.image?.ocr?.server, timeoutMs: config?.image?.ocr?.timeoutMs },
          features: { enabled: false },
          vision: {
            enabled: config?.image?.vision?.enabled !== false,
            temperature: config?.image?.vision?.temperature,
            maxTokens: config?.image?.vision?.maxTokens,
            timeoutMs: config?.image?.vision?.timeoutMs,
          },
          prefilter: { quality: config?.image?.prefilter?.quality !== false, vlmBinary: config?.image?.prefilter?.vlmBinary !== false },
          cache,
          log,
        },
      });
      const parts = [];
      for (const t of r?.texts || []) if (t?.text) parts.push(t.text);
      if (r?.description) parts.push(r.description);
      const imageText = parts.join('\n').trim();
      if (!imageText) {
        out.skipped++;
        continue;
      }
      c.__imageText = imageText;
      c.__text = `${c.__text || ''}\n[图片内容] ${imageText}`.trim();
      out.read++;
      out.results.push({ postId, commentId: cid, imageText: imageText.slice(0, 200) });
      log(`  [识图·评论] ${cid} 已读图（${imgs.length} 张）：${imageText.slice(0, 60).replace(/\s+/g, ' ')}`);
    } catch (e) {
      out.skipped++;
      log(`  [识图·评论] ${cid} 识别失败（${e?.message || e}）→ 跳过`);
    }
  }
  return out;
}

/**
 * 业务意图门控：求码帖 / 加好友帖 → 不读图。
 * 这是论坛业务规则，不属于通用识图能力。
 */
export function isCodeIntent({ title = '', text = '' } = {}, config = {}) {
  const blob = `${title || ''}\n${text || ''}`;
  if (looksLikeCodeAsk(blob)) return { skip: true, reason: '求码帖' };
  const fr = detectFriendRequest({
    title,
    text,
    bareCodeIsIntent: config?.image?.bareCodeIsIntent ?? true,
  });
  if (fr?.hit) return { skip: true, reason: `好友意图(${fr.confidence || 'hit'})` };
  return { skip: false };
}

/**
 * 相关性启发式：正文长且明确 → 配图多半是装饰，不值得花钱读。
 * （通用「图有没有信息」由识图 skill 的预筛负责；这里判的是**业务上值不值得**。）
 */
export function imageRelevance({ title = '', text = '', images = [] } = {}, config = {}) {
  if (!images.length) return 'none';
  const cfg = config?.image?.relevanceGate || {};
  const body = `${title || ''} ${text || ''}`.replace(/\s+/g, ' ').trim();
  const len = body.length;
  const shortText = Number(cfg.shortTextLen ?? 30);
  const longText = Number(cfg.longTextLen ?? 120);
  const unknownAsRelevant = cfg.unknownAsRelevant !== false;
  if (looksLikeQuestion(body)) return 'relevant';
  if (len <= shortText) return 'relevant';
  if (len >= longText) return 'decorative';
  return unknownAsRelevant ? 'relevant' : 'unknown';
}

// ───────────────────────── 模板库（PVZ2 专用，留在主 skill） ─────────────────────────

/**
 * 模板库缓存 —— 为什么需要：
 *   5 张模板图约 450KB，转 base64 后 ~600KB；每帖每图都要作为请求体发给识图服务。
 *   不缓存的话，一个 13 图的帖要重复读盘 + 重复上传 13 次（≈8MB）。
 *   模板是静态资产（换模板要重启），所以按目录缓存一次即可。
 */
let TPL_CACHE = null; // { dir, templates, defs }

/** 读 PVZ2 特征模板库 → 识图 skill 要的 templates 格式（默认用进程内缓存） */
export function loadTemplates(config = {}, { refresh = false } = {}) {
  const raw = config?.image?.features?.dir;
  const dir = raw
    ? resolve(String(raw).replace(/\{\{SKILL\}\}/g, SKILL_ROOT))
    : resolve(SKILL_ROOT, 'assets', 'game-features');

  if (!refresh && TPL_CACHE && TPL_CACHE.dir === dir) return TPL_CACHE;

  const { templates, defs } = readTemplates(dir);
  TPL_CACHE = { dir, templates, defs };
  return TPL_CACHE;
}

/** 仅供测试：清掉模板缓存，让下次重新读盘 */
export function _resetTemplateCache() {
  TPL_CACHE = null;
}

/** 真正读盘（不缓存） */
function readTemplates(dir) {
  let defs = [];
  try {
    defs = JSON.parse(readFileSync(resolve(dir, 'features.json'), 'utf8')).features || [];
  } catch {
    return { templates: [], defs: [] };
  }
  const templates = [];
  for (const d of defs) {
    if (d.method !== 'template' || !d.template) continue;
    const p = resolve(dir, d.template);
    if (!existsSync(p)) continue;
    try {
      templates.push({
        id: d.id,
        name: d.name,
        image: readFileSync(p).toString('base64'),
        threshold: Number(d.threshold ?? 0.85),
      });
    } catch {
      /* 单张模板读失败跳过 */
    }
  }
  return { templates, defs };
}

/** 特征 id → 是否触发「庆祝」意图 */
function celebrateIds(defs) {
  const s = new Set();
  for (const d of defs || []) if (d.trigger === 'celebrate') s.add(d.id);
  return s;
}

// ───────────────────────── 主入口：识别 + 回灌 ─────────────────────────

/** 把 method（可能是 `ocr+vlm` 这种组合）拆成单通道来源，去重后并入 sources */
function addSources(sources, method) {
  for (const m of String(method || '').split('+')) {
    const k = m.trim();
    if (k && k !== 'none' && !sources.includes(k)) sources.push(k);
  }
}

/**
 * 帖级图片增强（本项目业务封装）：取图 → 业务门控 → 调识图 skill → 回灌文本
 *
 * 这是**调用方的用法**，不是识图 skill 的接口 —— 识图 skill 只提供通用的 recognize()。
 *
 * @returns {Promise<{text, imageText, images, relevance, skipped, sources, celebrate, entities}>}
 */
export async function enrichPostImages(
  item,
  { config = {}, log = () => {}, title = '', text: textIn = '', cache = null, recognize = null } = {}
) {
  const ic = config?.image || {};
  let images = extractImages(item);
  // 正文可能被「补详情」加长（CLI 列表的 summary 硬截 200 字）→ 用内部可变变量承接
  let text = String(textIn || '');

  // ★ 2026-11-30：**CLI 的帖子列表不带配图**（实测 list 的字段里没有 footer_images，
  //   只有 `getMoment` 的 `images` 有）→ feed 走 CLI 优先后，这里会拿到空图 → 识图完全失效。
  //   而「带图提问」恰恰是最需要答疑的场景（截图报错、道具搭配）。
  //
  //   修法：**按需补一次详情**（只对真正进入处理流程的帖调，不是给整页 20 条都调），
  //   顺带把 detail 的**全文**也灌进来（CLI 的 list 的 summary 硬截 200 字）。
  //   降级链：CLI → 页面 → 匿名，由 lib/http.mjs 的 getMomentDetail 负责。
  if (!images.length && item?.__source === 'cli' && item?.moment?.id_str) {
    try {
      const { getMomentDetail } = await import('./http.mjs');
      const det = await getMomentDetail(item.moment.id_str, { config });
      if (det?.ok && det?.moment) {
        const detImgs = extractImages(det);
        if (detImgs.length) {
          images = detImgs;
          // ★ 必须**写回 item** —— 下面识图 skill 用的是 `extractor: extractImages`，
          //   它从 item 里取图；不写回的话补到的图在局部变量里，识图照样拿不到。
          if (!item.moment.topic) item.moment.topic = {};
          item.moment.topic.footer_images = det?.moment?.topic?.footer_images || [];
          log(`  [识图] CLI 列表无配图 → 补详情拿到 ${images.length} 张`);
        }
        // 全文优先（CLI 详情给的是完整正文）
        const full = String(det?.moment?.topic?.summary || '');
        if (full.length > String(text || '').length) {
          text = full;
          log(`  [识图] 正文补全 ${String(text).length} 字（列表里只有 200 字截断）`);
        }
      }
    } catch (e) {
      log(`  [识图] 补详情失败（${e?.message || e}）→ 按无图处理`);
    }
  }

  const base = {
    images,
    imageText: '',
    relevance: 'none',
    skipped: '',
    sources: [],
    celebrate: false,
    entities: [],
  };

  if (ic.enabled === false) return { ...base, text: text, skipped: 'disabled' };
  if (!images.length) return { ...base, text: text, skipped: 'no-image' };

  // ① 业务意图门控（求码/加好友 → 不读图）
  const intent = isCodeIntent({ title, text: text }, config);
  if (intent.skip) return { ...base, text: text, skipped: `code-intent:${intent.reason}` };

  // ② 业务相关性（装饰配图不值得读）
  const relevance = imageRelevance({ title, text: text, images }, config);
  if (relevance === 'decorative') return { ...base, text: text, relevance, skipped: 'decorative' };
  if (relevance === 'unknown') return { ...base, text: text, relevance, skipped: 'unknown' };

  // ③ 调识图 skill
  let rec = recognize;
  if (!rec) {
    const m = await loadImageMod(log);
    if (!m?.recognize) return { ...base, text, relevance, skipped: 'no-image-skill' };
    rec = m.recognize;
  }

  const useFeatures = ic.features?.enabled !== false;
  const { templates, defs } = useFeatures ? loadTemplates(config) : { templates: [], defs: [] };
  const taskList = useFeatures ? ['text', 'feature'] : ['text'];

  let r;
  try {
    r = await rec({
      tasks: taskList,
      images: [item],
      extractor: extractImages,
      hint: '读出图里的文字，并指出可见的植物/奖励/界面元素',
      context: '植物大战僵尸2 论坛玩家发的截图',
      prompt: PVZ2_PROMPT,
      templates: templates.length ? templates : undefined,
      options: {
        ocr: { enabled: ic.ocr?.enabled !== false, server: ic.ocr?.server, timeoutMs: ic.ocr?.timeoutMs },
        features: { enabled: useFeatures, server: ic.features?.server, timeoutMs: ic.features?.timeoutMs },
        // ⚠️ 只管"要不要跑 / 多少钱"，**不碰模型选择**：
        //    识图 skill 自己解析看图渠道（它的 KEY 环境变量 → DSH 模型路由），
        //    本 skill 不注入 chatVision —— 选哪个模型是宿主与识图 skill 的事
        vision: {
          enabled: ic.vision?.enabled !== false,
          temperature: ic.vision?.temperature,
          maxTokens: ic.vision?.maxTokens,
          timeoutMs: ic.vision?.timeoutMs,
        },
        prefilter: {
          quality: ic.prefilter?.quality !== false,
          vlmBinary: ic.prefilter?.vlmBinary !== false,
        },
        cache,
        log,
      },
    });
  } catch (e) {
    log(`  [图片] 识别异常：${e.message} → 跳过`);
    return { ...base, text, relevance, skipped: `error:${e.message}` };
  }

  if (!r?.ok) {
    return { ...base, text, relevance, skipped: `error:${r?.error || 'unknown'}` };
  }

  // ④ 汇总：文字 + 特征 + 庆祝标记
  //    识图 skill 2026-11-25 起统一「一图一条」：text / description / features 都在同一条里，
  //    不再有 byTask 分组（auto 模式下每张图跑的任务可以不同）。
  const rows = Array.isArray(r.results) ? r.results : [];
  const textRes = rows.filter((x) => x.text);
  const featRes = rows.filter((x) => x.features?.length || x.description);
  const parts = [];
  const sources = [];

  for (const t of textRes) {
    parts.push(t.text);
    addSources(sources, t.method);
  }
  const celIds = celebrateIds(defs);
  let celebrate = false;
  const entities = [];
  for (const f of featRes) {
    if (f.features?.length) {
      const names = f.features.map((x) => x.name).filter(Boolean);
      if (names.length) parts.push(`图中识别到：${names.join('、')}`);
      for (const x of f.features) {
        if (x.name) entities.push(x.name);
        if (x.id && celIds.has(x.id)) celebrate = true;
      }
      if (!sources.includes('template')) sources.push('template');
    }
    if (f.description) {
      parts.push(f.description);
      if (!sources.includes('vlm')) sources.push('vlm');
    }
  }

  const imageText = parts.join('\n').trim();
  if (!imageText) {
    const why = (r.meta?.degraded || []).slice(0, 2).join(',') || 'empty';
    return { ...base, text, relevance, skipped: `empty-recognition(${why})`, sources };
  }

  // ⑤ 回灌（识别内容并入帖子文本，下游自动受益）
  const merged = `${text || ''}\n[图片内容] ${imageText}`.trim();
  return {
    text: merged,
    imageText,
    images,
    relevance: 'relevant',
    skipped: '',
    sources,
    celebrate,
    entities: [...new Set(entities)],
  };
}

/** OCR/模板服务是否在线（体检用） */
export async function imageServiceHealth(config = {}) {
  const m = await loadImageMod();
  if (!m?.ocrHealth) return { ok: false, reason: 'no-image-skill' };
  return m.ocrHealth({ server: config?.image?.ocr?.server });
}

/** 空缓存（识图 skill 未装时不识别，也就不需要缓存） */
function nullCache() {
  return {
    get() {
      return undefined;
    },
    set() {},
    save() {},
    get size() {
      return 0;
    },
  };
}

/**
 * 取识别结果缓存（识图 skill 未装 → 空缓存）
 * 缓存在识图 skill 里实现（按图 hash + 任务签名 + TTL），这里只是转手。
 */
export async function getImageCache(file, opts = {}) {
  const m = await loadImageMod();
  if (m?.loadCache) return m.loadCache(file, opts);
  return nullCache();
}

export { PVZ2_PROMPT };