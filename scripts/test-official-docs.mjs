// 官方公告 → 资料库 通道回归测试（2026-12-10）
//
// 覆盖大哥的三条口径：
//   ① 官方号「大部分是整活」→ 只收「像公告」的（不能见帖就收）
//   ② **不做更新** → 同名资料已存在就跳过，内容不被覆盖
//   ③ **不标前瞻状态** → 生成的文件里不出现 status/前瞻 字段
//
// 全程离线：文件操作走临时目录，detailFn 注入。
//
// 跑法：node scripts/test-official-docs.mjs
import {
  isOfficialAuthor,
  looksLikeAnnouncement,
  docIdOf,
  textOfItem,
  buildDocMarkdown,
  ingestOfficialDocs,
  DEFAULT_OFFICIAL_UIDS,
} from './lib/official-docs.mjs';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
const t = (name, ok, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}${detail ? ' → ' + detail : ''}`);
  }
};

console.log('\n== ① 官方账号识别 ==');
{
  t('默认 uid 等于大哥指定的官方号', DEFAULT_OFFICIAL_UIDS.join(',') === '742642281');
  t('是官方', isOfficialAuthor('742642281') === true);
  t('数字/字符串都认', isOfficialAuthor(742642281) === true);
  t('普通玩家不是官方', isOfficialAuthor('900001') === false);
  t('空值不是官方', isOfficialAuthor('') === false);
  t('可覆盖 uid 列表', isOfficialAuthor('123', ['123']) === true);
}

const OFFICIAL_POST = {
  moment: {
    id_str: '876072321247346692',
    author: { id: 742642281, name: '植物大战僵尸2' },
    topic: {
      title: '【前瞻】新手狂欢季，免费领超装！',
      summary:
        '“新手狂欢季”活动将在新版本开启！豌豆射手超级装扮签到免费领！活动一：每天登录签到，签满 7 天即可领取。活动三：完成日常任务获取抽奖机会，12 次保底出大奖。',
    },
    contents: { json: [{ children: [{ text: '新手狂欢季活动共 7 天 + 2 天领奖期，签到提供补签功能。' }] }] },
  },
};

console.log('\n== ② 「像不像公告」的闸（整活要挡掉）==');
{
  const { title, text } = textOfItem(OFFICIAL_POST);
  t('正文抽取到摘要+正文', text.length > 60, String(text.length));
  t('真公告 → 收', looksLikeAnnouncement({ title, text }) === true);

  t(
    '整活帖（标题带整活）→ 不收',
    looksLikeAnnouncement({ title: '【整活】策划又在搞事', text: '今天我们来做一个活动整活视频'.repeat(10) }) === false
  );
  t(
    '整活帖（正文像段子）→ 不收',
    looksLikeAnnouncement({ title: '【公告】随便说说', text: '整活一下，大家笑死'.repeat(20) }) === false
  );
  // 🔴 2026-12-10（大哥）：「为什么有字数？用 CLI 读全文」——字数不再是判据。
  //   只要内容像公告就收，哪怕很短（短公告有，且列表截断也看不出来）。
  t(
    '短公告也收（不再看字数）',
    looksLikeAnnouncement({ title: '【公告】活动开启', text: '活动已开启，签到 7 天领奖励。' }) === true
  );
  t(
    '空正文 → 不收（没有内容可判）',
    looksLikeAnnouncement({ title: '【公告】活动', text: '' }) === false
  );
  t(
    '标题不带栏目/公告词 → 不收',
    looksLikeAnnouncement({ title: '今天打了把无尽', text: '活动奖励拿到了，签到 7 天很有用'.repeat(8) }) === false
  );
  t(
    '有栏目但正文无活动要素 → 不收',
    looksLikeAnnouncement({ title: '【前瞻】随便发发', text: '今天心情不错来聊聊，随便说几句吧'.repeat(8) }) === false
  );
  t('空标题 → 不收', looksLikeAnnouncement({ title: '', text: 'x'.repeat(300) }) === false);
}

console.log('\n== ③ 文件命名与内容（不标前瞻）==');
{
  const id = docIdOf('876072321247346692');
  t('id 用 momentId，唯一稳定', id === 'doc-official-876072321247346692', id);
  const md = buildDocMarkdown({
    title: '【前瞻】新手狂欢季，免费领超装！',
    text: '活动将在新版本开启。\n\n签满 7 天领豌豆射手超级装扮。',
    momentId: '876072321247346692',
    url: 'https://www.taptap.cn/moment/876072321247346692',
    updated: '2026-12-10',
  });
  t('有 frontmatter', md.startsWith('---\nid: doc-official-'), md.slice(0, 40));
  t('写 source', md.includes('source: https://www.taptap.cn/moment/876072321247346692'));
  t('confidence 95（官方）', /confidence: 95/.test(md));
  t('🔴 不出现 status 字段（不标前瞻）', !/^status:/m.test(md));
  t('🔴 不出现「前瞻」状态标注', !/前瞻:/.test(md));
  t('keywords 非空', /keywords: \[.+\]/.test(md));
}

console.log('\n== ④ 落盘：收一次、幂等、绝不覆盖 ==');
{
  const tmp = mkdtempSync(join(tmpdir(), 'official-docs-'));
  const docDir = join(tmp, '资料');
  const doneFile = join(tmp, 'official-docs.json');

  const run = (items, cfg = { official: { enabled: true, uids: ['742642281'] } }) =>
    ingestOfficialDocs({
      items,
      config: cfg,
      docDir,
      doneFile,
      today: '2026-12-10',
      log: () => {},
      detailFn: async (mid) => ({
        fullText: true, // 模拟 CLI 全文档
        moment: {
          id_str: mid,
          author: { id: 742642281 },
          topic: { title: '【前瞻】新手狂欢季，免费领超装！', summary: '' },
          contents: { json: [{ children: [{ text: '活动共 7 天 + 2 天领奖期，签到可补签，最高累返 22320 钻石。'.repeat(2) }] }] },
        },
      }),
    });

  const r1 = await run([OFFICIAL_POST]);
  t('收录 1 份', r1.created === 1, JSON.stringify(r1));
  const f = join(docDir, 'doc-official-876072321247346692.md');
  t('文件已生成', existsSync(f));

  const r2 = await run([OFFICIAL_POST]);
  t('再跑一次 → 幂等跳过', r2.created === 0, JSON.stringify(r2));

  // 大哥口径②：不做更新 —— 已有文件内容不能被改
  mkdirSync(docDir, { recursive: true });
  writeFileSync(f, '---\nid: 手写版本\n---\n\n人写的，不许覆盖\n', 'utf8');
  const r3 = await run([
    {
      moment: {
        id_str: '876072321247346692',
        author: { id: 742642281 },
        topic: { title: '【公告】同名但内容不同', summary: '活动奖励调整，签到 7 天奖励白萝卜装扮。'.repeat(5) },
      },
    },
  ]);
  const body = readFileSync(f, 'utf8');
  t('同名已存在 → 不覆盖（内容保留手写版）', body.includes('人写的，不许覆盖'), body.slice(0, 40));
  t('不算新建', r3.created === 0, JSON.stringify(r3));

  // 整活官方帖不收
  const tmp2 = mkdtempSync(join(tmpdir(), 'official-docs2-'));
  const r4 = await ingestOfficialDocs({
    items: [
      {
        moment: {
          id_str: '111',
          author: { id: 742642281 },
          topic: { title: '【整活】策划日常', summary: '整活一下，纯属娱乐，大家笑死'.repeat(10) },
        },
      },
    ],
    config: { official: { enabled: true, uids: ['742642281'] } },
    docDir: join(tmp2, '资料'),
    doneFile: join(tmp2, 'done.json'),
    today: '2026-12-10',
    log: () => {},
    detailFn: async (mid) => ({
      fullText: true,
      moment: { id_str: mid, author: { id: 742642281 }, topic: { title: '【整活】策划日常', summary: '整活一下，纯属娱乐'.repeat(10) } },
    }),
  });
  t('整活帖不收', r4.created === 0, JSON.stringify(r4));

  // 普通玩家不收
  const r5 = await run([
    {
      moment: {
        id_str: '222',
        author: { id: 555},
        topic: { title: '【公告】我也发个公告', summary: '活动奖励很好签到 7 天领装扮'.repeat(8) },
      },
    },
  ]);
  t('非官方账号不收', r5.created === 0, JSON.stringify(r5));
}

console.log('\n== ④b 拿不到全文 → 跳过（绝不拿截断文本下判断）==');
{
  const tmp3 = mkdtempSync(join(tmpdir(), 'official-docs3-'));
  const r = await ingestOfficialDocs({
    items: [OFFICIAL_POST],
    config: { official: { enabled: true, uids: ['742642281'] } },
    docDir: join(tmp3, '资料'),
    doneFile: join(tmp3, 'done.json'),
    today: '2026-12-10',
    log: () => {},
    detailFn: async () => ({ fullText: false, moment: { stat: {} } }),
  });
  t('只拿到摘要 → 不建档', r.created === 0, JSON.stringify(r));
  t('跳过而不是误收', r.skipped >= 1, JSON.stringify(r));
  t('没有生成文件', !existsSync(join(tmp3, '资料', 'doc-official-876072321247346692.md')));
}

console.log('\n== ⑤ 静态锁：不做改写（不调 LLM）==');
{
  const src = readFileSync(new URL('./lib/official-docs.mjs', import.meta.url), 'utf8');
  const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  t('不 import llm.mjs', !code.includes("from './llm.mjs'"));
  t('不 import summarize 的 buildQaEntry（不改写）', !code.includes('buildQaEntry'));
  t('只复用 extractKeywords', code.includes('extractKeywords'));
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;