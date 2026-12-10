// CLI 适配器的**实机形状**回归测试（2026-11-30）
//
// 为什么要有这个：之前适配器是照着「猜的形状」写的，实机跑一次才发现：
//   · CLI 的 list 返回 `{list,page,page_size,total}`，条目字段是
//     `author/moment_id/title/summary/publish_time/stat/...`（**没有 footer_images**）
//   · CLI 的 detail 返回 `{content, images, moment, video}`，
//     其中 `moment.summary` **仍是 200 字截断**，**全文在顶层 content**，
//     **配图在顶层 images**
//   → 原适配器只取 `r.moment`，把 content 和 images 都丢了
//     → 正文还是截断的（白折腾）→ **配图丢失 → 识图完全失效**
//
// 本测试用**实机抓到的真实形状**做断言，防止再退化。
import { strict as assert } from 'node:assert';
import { adaptCliFeed, adaptCliMoment, adaptCliMomentDetail, normalizeFooterImages } from './lib/feed-cli.mjs';
import { extractImages } from './lib/http.mjs';

let pass = 0;
let fail = 0;
const fails = [];
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    fails.push(`${name}: ${e.message}`);
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

// ── 实机抓到的 list 条目（2026-11-30 09:5x，app_id=54031）──
const REAL_LIST_ITEM = {
  author: {
    avatar: 'https://img3-tc.tapimg.com/default_avatars/x.jpg',
    name: 'hgjbnm',
    url: 'https://www.taptap.cn/user/545900462',
    user_id: '545900462',
  },
  commented_time: 1796002607,
  group_label: null,
  group_label_id: null,
  has_video: false,
  moment_id: '876398373626710092',
  publish_time: 1796002454,
  stat: { comments: 1, favorites: 0, pv_total: 0, reposts: 0, ups: 0 },
  status: { is_down: false, is_elite: false, is_focus: false },
  summary: '加好友互赞安卓',
  title: '加好友互赞安卓',
  url: 'https://www.taptap.cn/moment/876398373626710092',
};

// ── 实机抓到的 detail（真实形状）──
const REAL_DETAIL = {
  // 全文（实测 409 字）—— 用一个明确 >200 字的串，保证能区分「全文」和「200 字截断」
  content: '近期，《植物大战僵尸2》国服完成了一次体量惊人的包体瘦身。'.repeat(8),
  images: [
    'https://img2-tc.tapimg.com/moment/etag/a.png',
    'https://img2-tc.tapimg.com/moment/etag/b.jpg',
    'https://img2-tc.tapimg.com/moment/etag/c.png',
  ],
  moment: {
    ...REAL_LIST_ITEM,
    summary: '近期，《植物大战僵尸2》国服完成了一次体量惊人的包体瘦身，游戏存储占用直接从近8G暴砍至2G左右，引发玩家热议。据技术流玩家分析，官方将文件压缩方式更换为zstd，并取消了原先单独解压出来的步骤，改为直接从安装包读取。\n \n这波底层优化确实解决了长期以来的手机存储痛点。文件直接从包内加载，不仅省去了漫长的解压时间，还意外起到了防作弊的效果。由于外部修改文件开挂的门槛被大幅拉高，双人模式的违规现象有',
    stat: { comments: 0, favorites: 0, pv_total: 0, reposts: 0, ups: 1 },
  },
  video: {},
};

console.log('\n【① list 适配（实机形状）】');
t('list 顶层 {list,page,page_size,total} 能认出', () => {
  const a = adaptCliFeed({ list: [REAL_LIST_ITEM], page: 1, page_size: 20, total: 1 });
  assert.equal(a.ok, true, a.why);
  assert.equal(a.list.length, 1);
});

t('★ 字段翻译：id / 标题 / 作者 / 评论数 / 发布时间都对', () => {
  const a = adaptCliFeed({ list: [REAL_LIST_ITEM] });
  const it = a.list[0];
  assert.equal(it.moment.id_str, '876398373626710092');
  assert.equal(it.moment.topic.title, '加好友互赞安卓');
  assert.equal(it.moment.author.user.name, 'hgjbnm');
  assert.equal(it.moment.author.user.id, '545900462');
  assert.equal(it.comment_count, 1);
  assert.equal(it.moment.publish_time, 1796002454);
  assert.equal(it.__source, 'cli');
});

t('★ list 的条目没有 footer_images → 适配后 images 为空（这是真事实）', () => {
  const a = adaptCliFeed({ list: [REAL_LIST_ITEM] });
  const imgs = a.list[0].moment.topic.footer_images;
  assert.ok(Array.isArray(imgs), '必须是数组');
  assert.equal(imgs.length, 0, 'CLI 的 list 确实不带配图 —— 所以后面要按需补详情');
});

console.log('\n【② detail 适配（★ 这次修的就是这里）】');
t('★ detail 能认出（r.moment）', () => {
  const d = adaptCliMomentDetail(REAL_DETAIL);
  assert.equal(d.ok, true, d.why);
  assert.equal(d.item.moment.id_str, '876398373626710092');
});

t('★ ★ 全文必须灌进 topic.summary（不是 200 字截断）', () => {
  const d = adaptCliMomentDetail(REAL_DETAIL);
  const summary = d.item.moment.topic.summary;
  assert.ok(summary.length > 200, `summary 应该 >200 字（全文），实际 ${summary.length}`);
  assert.ok(
    summary.startsWith('近期，《植物大战僵尸2》国服'),
    'summary 应该是 CLI 的 content 全文'
  );
});

t('★ ★ 配图必须灌进 topic.footer_images（识图靠它）', () => {
  const d = adaptCliMomentDetail(REAL_DETAIL);
  const imgs = d.item.moment.topic.footer_images;
  assert.equal(imgs.length, 3, `应有 3 张图，实际 ${imgs.length}`);
  assert.ok(imgs[0].original_url.includes('a.png'));
  // 下游 extractImages 读的就是 original_url
  const got = extractImages(d.item);
  assert.equal(got.length, 3, `下游 extractImages 应拿到 3 张，实际 ${got.length}`);
});

t('★ contents 也补上全文（有些下游只读 contents）', () => {
  const d = adaptCliMomentDetail(REAL_DETAIL);
  assert.ok(Array.isArray(d.item.moment.contents.json));
  assert.ok(d.item.moment.contents.json.length > 0, 'contents 不能是空数组');
});

t('★ detail 里的 summary 截断值不会覆盖全文', () => {
  const d = adaptCliMomentDetail(REAL_DETAIL);
  const realMomentSummary = REAL_DETAIL.moment.summary.length;
  assert.equal(
    d.item.moment.topic.summary.length,
    REAL_DETAIL.content.length,
    '必须是 content 的长度，不是 moment.summary 的长度'
  );
  assert.ok(realMomentSummary === 200, `实机 moment.summary 恰为 200 字截断，实际 ${realMomentSummary}`);
});

t('★ 详情没有 content/images 时不崩（老形状也能用）', () => {
  const d = adaptCliMomentDetail({ moment: REAL_LIST_ITEM });
  assert.equal(d.ok, true, d.why);
  assert.equal(d.item.moment.topic.summary, '加好友互赞安卓');
});

t('★ 完全不认的形状 → ok:false（调用方据此降级）', () => {
  assert.equal(adaptCliMomentDetail({ foo: 'bar' }).ok, false);
  assert.equal(adaptCliMoment({ foo: 'bar' }), null);
});

console.log('\n【③ 回归护栏】');
t('CLI 列表 0 条 + 开了意图过滤 → emptyByIntent 的前置条件（无 moment_id）', () => {
  const a = adaptCliFeed({ list: [] });
  assert.equal(a.ok, false);
  assert.equal(a.why, 'no_moment_id');
});

t('normalizeFooterImages 对字符串数组也能兜（防御）', () => {
  const out = normalizeFooterImages(['https://x/y.png']);
  assert.equal(out.length, 0, '字符串数组不是 footer_images 形状，应被过滤掉');
});


console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`);
if (fail) {
  console.log('\n失败明细：');
  for (const f of fails) console.log(`  - ${f}`);
  process.exit(1);
}
