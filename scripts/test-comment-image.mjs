// 回归：评论级精准识图（2026-12-09 · 大哥口径）
//
// ## 大哥原话
//
// > 「精准识图(短文本+有图、或长文本判断需要回复+有图)，即：短文本判断不准，需要加识图。
// >   长文本，判断需要回答后（长文本只识别需要回答或者回复的图片）」
//
// ## 为什么这条规则必须精确
//
// 错一边都要出事：
//   · **判太松**（长文本一律读图）→ 每条热帖几十张图 → 识图调用量爆炸、变慢、烧钱
//   · **判太严**（只读短文本）→ 「这个怎么打？[报错截图]」这类**最需要答疑**的场景漏掉
//
// ⚠️ 有个现成的坑：`looksLikeQuestion()`（lib/qa.mjs）第 5 步是「**模糊 → 默认当提问**」
//    —— 对任何 ≥6 字、无疑问词的陈述都返回 true。拿它当「该不该读图」的闸，
//    等于「长文本一律读图」。所以本测试**专门锁住**：长文本判据必须是 `looksExplicitQuestion`。
//
// 跑：node scripts/test-comment-image.mjs

import { readFileSync } from 'node:fs';
import { commentImageRelevance, judgeCommentNeedReply, extractCommentImages } from './lib/image-recognition.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const cfg = {
  image: { comment: { enabled: true, shortTextLen: 10, maxPerRound: 6 } },
  summon: { aliases: ['小鲸鱼'] },
  reply: { signature: '「版主助手-小鲸鱼」' },
};
const IMG = [{ url: 'https://img3.tapimg.com/x.jpg' }];
const rel = (text, images = IMG, c = cfg) => commentImageRelevance({ text, images }, c);

// ── 1. 无图 → none ────────────────────────────────────────
console.log('\n== 1. 无图 ==');
{
  t('无图 → none', rel('这个怎么打？', []) === 'none');
  t('images 缺失 → none', commentImageRelevance({ text: '？' }, cfg) === 'none');
  t('images 非数组 → none', commentImageRelevance({ text: '？', images: 'x' }, cfg) === 'none');
}

// ── 2. 短文本 + 有图 → 读（判不准）────────────────────────
console.log('\n== 2. 短文本（判不准 → 读图）==');
{
  t('★「？？」→ relevant', rel('？？') === 'relevant');
  t('★「这咋打」→ relevant', rel('这咋打') === 'relevant');
  t('★ 纯图无字（空文本）→ relevant', rel('') === 'relevant');
  t('表情占位不算字（剥掉后为空）→ relevant', rel('[表情_委屈]') === 'relevant');
  t('刚好 10 字 → relevant', rel('一二三四五六七八九十'.slice(0, 10)) === 'relevant');
}

// ── 2b. 🔴 三档判定（大哥第二次口径的核心修正）─────────────
//
// 「其实都是先判断文本需不需要回，需要才识图（但是短文本，判断回不回准不准，
//   置信度很有问题。原则是：先判断，发现判断不了，才识图）」
//
// ⇒ 不是「短文本一律读图」，而是三档：need / not_need / unknown。
//   关键差别：**「谢谢」这类短客套判得出来不用回 → 不该读图**。
console.log('\n== 2b. 三档判定 judgeCommentNeedReply ==');
{
  const need = (x) => judgeCommentNeedReply(x, cfg);

  // ① 判得出来要回
  t('★「这个戴夫杯怎么玩啊」→ need', need('这个戴夫杯怎么玩啊') === 'need');
  t('★「双人对决打不了？」→ need', need('双人对决打不了？') === 'need');
  t('★「小鲸鱼在吗」→ need', need('小鲸鱼在吗') === 'need');

  // ② 判得出来不用回 —— **这批是本次修正的重点**
  t('★★「谢谢」→ not_need（不是 unknown！）', need('谢谢') === 'not_need', need('谢谢'));
  t('★★「感谢大佬」→ not_need', need('感谢大佬') === 'not_need');
  t('★★「哈哈」→ not_need', need('哈哈') === 'not_need');
  t('★★「好的」→ not_need', need('好的') === 'not_need');
  t('长文本纯感慨 → not_need', need('不知不觉植物大战僵尸2已经陪我们走过整整十二年了') === 'not_need');
  t('长文本陈述事实 → not_need', need('应用商店更新了最新版才能进游戏') === 'not_need');

  // ③ 判不了 → unknown
  t('★「？？」→ unknown', need('？？') === 'unknown');
  t('★ 空文本（纯图）→ unknown', need('') === 'unknown');
  t('★ 纯表情 → unknown', need('[表情_委屈]') === 'unknown');
  t('短且无信号（「也就」）→ unknown', need('也就') === 'unknown');

  // ④ 三档 → 读不读图的映射
  t('★★ 谢谢 → 不读图（这是本次修正省下的钱）', rel('谢谢') === 'decorative', rel('谢谢'));
  t('★★ 哈哈 → 不读图', rel('哈哈') === 'decorative');
  t('感谢大佬 → 不读图', rel('感谢大佬') === 'decorative');
  t('★ need → 读图', rel('这个戴夫杯怎么玩啊') === 'relevant');
  t('★ unknown → 读图（图可能就是判据）', rel('？？') === 'relevant');
}
{
  t('★ 明确疑问 → relevant', rel('这个戴夫杯到底怎么玩啊有人知道吗') === 'relevant');
  t('★ 带问号 → relevant', rel('双人对决一直打不了是怎么回事？') === 'relevant');
  t('★ 在喊我们 → relevant', rel('小鲸鱼在吗，想问你个事儿') === 'relevant');
  t('疑问词不靠问号也认（"值不值得练"）', rel('这套植物值不值得练下去啊我纠结很久了') === 'relevant');
}

// ── 4. 长文本 + 不需要回 → 不读（省成本）──────────────────
console.log('\n== 4. 长文本（不需要回 → 不读图）==');
{
  t('★★ 纯感慨 → decorative', rel('不知不觉植物大战僵尸2已经陪我们走过整整十二年了真的很感慨') === 'decorative');
  t('★★ 陈述事实 → decorative', rel('应用商店更新了最新版才能进游戏这确实是个办法') === 'decorative');
  t('玩家纠正别人（不是问我们）→ decorative', rel('有的哦大哥也能开出来的你去视频评论刷刷就知道了') === 'decorative');
  t('纯吐槽 → decorative', rel('这游戏匹配机制真的越来越离谱了每次都超时重排') === 'decorative');
}

// ── 5. 🔴 锁死「不能用 looksLikeQuestion」这个坑 ────────────
console.log('\n== 5. 判据必须显式（防长文本一律读图）==');
{
  // 这一句在 looksLikeQuestion 下是 true（模糊默认当提问），但 looksExplicitQuestion 下是 false
  const statement = '不知不觉植物大战僵尸2已经陪我们走过整整十二年了真的很感慨';
  t('★ 该陈述在显式判据下 = 不读图', rel(statement) === 'decorative', rel(statement));
  // 源码级：确认 import 的是 looksExplicitQuestion
  const src = readFileSync(new URL('./lib/image-recognition.mjs', import.meta.url), 'utf8');
  t('★ 从 self-heal 导入 looksExplicitQuestion', /import \{ looksExplicitQuestion \} from '\.\/self-heal\.mjs'/.test(src));
  t('★ 评论 gate 里用的是 looksExplicitQuestion', /looksExplicitQuestion\(body\)/.test(src));
  // 注释里必须写清为什么不用 looksLikeQuestion（防止后人"优化"回去）
  t('注释解释了为何不用 looksLikeQuestion', /不是\*\*「?`looksLikeQuestion`|looksLikeQuestion`?[\s\S]{0,80}默认/.test(src));
}

// ── 6. 阈值可配 ───────────────────────────────────────────
console.log('\n== 6. 阈值可配 ==');
{
  const loose = { ...cfg, image: { comment: { shortTextLen: 30 } } };
  t('阈值 30 → 30 字内的都读', rel('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十', IMG, loose) === 'relevant');
  const tight = { ...cfg, image: { comment: { shortTextLen: 2 } } };
  t('阈值 2 → 3 字陈述不读（无问句）', rel('这游戏真离谱', IMG, tight) === 'decorative');
}

// ── 7. 图片提取 ───────────────────────────────────────────
console.log('\n== 7. extractCommentImages ==');
{
  const got = extractCommentImages({
    images: [
      { original_url: 'https://a/1.jpg', width: 100, height: 50, original_format: 'jpg' },
      { url: 'https://a/2.jpg' },
      { small_url: 'https://a/3.jpg' },
      { nothing: 1 }, // 无 url → 丢掉
    ],
  });
  t('取了 3 张（丢无 url 的）', got.length === 3, String(got.length));
  t('original_url 优先', got[0].url === 'https://a/1.jpg');
  t('url 兜底', got[1].url === 'https://a/2.jpg');
  t('small_url 兜底', got[2].url === 'https://a/3.jpg');
  t('宽高/格式带上', got[0].width === 100 && got[0].format === 'jpg');
  t('无 images → 空数组', extractCommentImages({}).length === 0);
}

// ── 8. 接线：collect 真的调了 ──────────────────────────────
console.log('\n== 8. collect 接线 ==');
{
  const src = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('★ collect 导入了 enrichCommentImages', /import \{[^}]*enrichCommentImages[^}]*\} from '\.\/lib\/image-recognition\.mjs'/.test(src));
  t('★ 在 comments 上调用（不是 post）', /enrichCommentImages\(comments,\s*\{/.test(src));
  t('★ 在 buildThreadTree 之前（树要用到图内容）',
    src.indexOf('enrichCommentImages(comments') < src.indexOf('threadTree = buildThreadTree'));
  t('识图异常不影响主链路（try/catch）', /识图\] 评论读图异常[\s\S]{0,80}按无图继续/.test(src));
  // 配置开关真的被读
  const cfgsrc = readFileSync(new URL('./config.json', import.meta.url), 'utf8');
  t('config 有 image.comment.enabled', /"comment":\s*\{[\s\S]{0,120}"enabled":\s*true/.test(cfgsrc));
  t('config 有 maxPerRound', /"maxPerRound":\s*6/.test(cfgsrc));
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);