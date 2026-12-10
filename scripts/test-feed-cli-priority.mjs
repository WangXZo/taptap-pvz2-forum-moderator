// 准绳 §六「通道优先级：CLI → 接口 → 浏览器」的回归（2026-11-27 · P0-2 / P2-11）
//
// 锁住三件事：
//   ① 帖子列表**CLI 优先**：CLI 能用时走 CLI，拿到的是**全文**（旧接口 summary 截 200 字）
//   ② CLI 失败**不重试**（没开发者 scope 是确定性失败）→ 直接降级到页面上下文 → 再降级到匿名接口
//   ③ **完整性标记**：旧接口的楼中楼只给 2 条 → 必须标 `complete:false`（增量守卫据此退回全量）
//
// 跑：node scripts/test-feed-cli-priority.mjs
//
// ⚠️ 为什么用注入的假 CLI 而不是真调 taptap-cli：
//   DSH 沙盒里 Node spawn 子进程捕获 stdio → `spawnSync cmd.exe EPERM`；
//   且 `~/.taptap-cli/taptap.lock` 是 0 字节僵死锁 → CLI 自己报 failed to lock config。
//   所以这里用**注入桩**验逻辑；真实连通性要在沙盒外单独验一次。

import { readFileSync } from 'node:fs';
import { setTapCliProvider, resetTapCli, setPageFetcher, listFeed, listComments } from './lib/http.mjs';
import { createThreadSource } from './lib/thread-source.mjs';
import { adaptCliFeed, adaptCliMoment } from './lib/feed-cli.mjs';

let passed = 0;
let failed = 0;
function t(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${extra ? `  ${extra}` : ''}`);
  }
}

/** 一条 CLI 形态的帖子（字段名按官方 CLI 的口径写） */
const cliMoment = {
  moment_id: '874370548564495081',
  title: '标题',
  content: '这是一段**很长很长的正文**，官方 CLI 给的是全文，旧接口这里只给前 200 字。',
  author: { name: '玩家甲', user_id: '10001' },
  publish_time: 1795580000,
  comment_count: 7,
  footer_images: [{ original_url: 'https://img/x.jpg', width: 800, height: 600, original_format: 'jpg' }],
};

console.log('\n== ① 适配器：CLI 帖子 → 内部 feed 形状 ==');
{
  const one = adaptCliMoment(cliMoment);
  t('id → moment.id_str', one?.moment?.id_str === '874370548564495081');
  t('作者 → moment.author.user.{name,id}', one?.moment?.author?.user?.name === '玩家甲' && one?.moment?.author?.user?.id === '10001');
  t('标题 → moment.topic.title', one?.moment?.topic?.title === '标题');
  t('全文 → moment.topic.summary（治旧接口 200 字截断）', String(one?.moment?.topic?.summary || '').length > 30);
  t('评论数 → moment.stat.comments + 顶层 comment_count', one?.moment?.stat?.comments === 7 && one?.comment_count === 7);
  t('配图 → moment.topic.footer_images[].original_url', one?.moment?.topic?.footer_images?.[0]?.original_url === 'https://img/x.jpg');

  const feed = adaptCliFeed({ moments: [cliMoment], total: 1 });
  t('列表形状 {moments:[]} 认得', feed.ok === true && feed.list.length === 1 && feed.total === 1);
  const alt = adaptCliFeed({ list: [cliMoment] });
  t('列表形状 {list:[]} 也认得', alt.ok === true && alt.list.length === 1);
  t('形状不认 → ok:false（调用方据此降级）', adaptCliFeed({ foo: 1 }).ok === false);
  t('缺 id 的条目被丢掉', adaptCliFeed({ moments: [{ title: 'x' }] }).ok === false);
}

console.log('\n== ② 帖子列表：CLI 优先 ==');
{
  let calls = 0;
  setTapCliProvider(() => ({
    appId: '54031',
    cli: {
      async listMoments({ order, page, pageSize }) {
        calls++;
        return { ok: true, result: { moments: [cliMoment], total: 1, order, page, pageSize } };
      },
    },
  }));
  const r = await listFeed({ groupId: 40173, limit: 10, sort: 'created' });
  t('走了 CLI（__source=cli）', r.__source === 'cli', `实际 ${r.__source}`);
  t('拿到内部形状的帖子', r.list?.[0]?.moment?.id_str === '874370548564495081');
  t('CLI 只调了 1 次', calls === 1, `实际 ${calls}`);
  resetTapCli();
}

console.log('\n== ③ CLI 失败 → 降级到页面上下文，且**不重试** ==');
{
  let cliCalls = 0;
  let pageCalls = 0;
  setTapCliProvider(() => ({
    appId: '54031',
    cli: {
      async listMoments() {
        cliCalls++;
        return { ok: false, error: 'forbidden' }; // 没 scope = 确定性失败
      },
    },
  }));
  setPageFetcher(async (path) => {
    pageCalls++;
    return { list: [{ moment: { id_str: 'P_PAGE', topic: { title: '页面拿到的' } } }] };
  });
  const r = await listFeed({ groupId: 40173, limit: 10, sort: 'created' });
  t('降级到页面上下文（__source=page）', r.__source === 'page', `实际 ${r.__source}`);
  t('CLI 只调了 1 次（不重试）', cliCalls === 1, `实际 ${cliCalls}`);
  t('页面通道只调了 1 次', pageCalls === 1, `实际 ${pageCalls}`);
  setPageFetcher(null);
  resetTapCli();
}

console.log('\n== ④ CLI 形状不认 → 降级（宁可走接口，也不能喂半截数据）==');
{
  setTapCliProvider(() => ({
    appId: '54031',
    cli: { async listMoments() { return { ok: true, result: { foo: 'bar' } }; } },
  }));
  setPageFetcher(async () => ({ list: [{ moment: { id_str: 'P_PAGE2' } }] }));
  const r = await listFeed({ groupId: 40173, limit: 10, sort: 'created' });
  t('形状不认 → 降级到页面（__source=page）', r.__source === 'page', `实际 ${r.__source}`);
  setPageFetcher(null);
  resetTapCli();
}

console.log('\n== ⑤ 完整性标记：旧接口的楼中楼不完整 → complete:false ==');
{
  setPageFetcher(async () => ({ list: [{ id_str: 'C1', child_posts: [{ id_str: 'K1' }, { id_str: 'K2' }] }] }));
  const c = await listComments({ momentId: 'P1' });
  t('旧接口 listComments → complete:false', c.complete === false, `实际 ${c.complete}`);
  setPageFetcher(null);

  const srcCli = createThreadSource({
    cli: { async listThread() { return { ok: true, replies: [{ comment_id: 'R1', child_replies: [] }], total: 1, childTotal: 0 }; } },
    config: { appId: 54031, taptapCli: { enabled: true } },
    log: () => {},
  });
  const r1 = await srcCli.load({ momentId: 'P1' });
  t('CLI 通道 → complete:true', r1.complete === true, `实际 ${r1.complete}`);

  const srcLegacy = createThreadSource({
    cli: null,
    config: { appId: 54031, taptapCli: { enabled: false } },
    log: () => {},
    legacyList: async () => ({ list: [{ id_str: 'R1', child_posts: [{ id_str: 'K1' }] }] }),
  });
  const r2 = await srcLegacy.load({ momentId: 'P1' });
  t('旧接口通道 → complete:false', r2.complete === false, `实际 ${r2.complete}`);
}

console.log('\n== ⑥ 源码顺序：listFeed 里 CLI 那一档在最前面 ==');
{
  const src = readFileSync(new URL('./lib/http.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export async function listFeed'));
  const end = body.indexOf('export async function getMomentDetail');
  const seg = end > 0 ? body.slice(0, end) : body;
  const iCli = seg.indexOf('listMoments');
  const iPage = seg.indexOf('tryPage');
  const iApi = seg.indexOf('ttGet');
  t('listFeed 里 CLI 调用出现在页面通道之前', iCli > 0 && iCli < iPage, `cli=${iCli} page=${iPage}`);
  t('listFeed 里页面通道出现在匿名接口之前', iPage > 0 && iPage < iApi, `page=${iPage} api=${iApi}`);
}

console.log('\n== ⑦ 意图过滤（moment_intent）：只拉问答帖 / 0 条是合法结果 ==');
{
  let seen = null;
  setTapCliProvider(() => ({
    appId: '54031',
    cli: {
      async listMoments(args) {
        seen = args;
        return { ok: true, result: { moments: [cliMoment], total: 1 } };
      },
    },
  }));
  const r = await listFeed({ groupId: 40173, limit: 10, sort: 'created', intent: [1] });
  t('intent 透传到 CLI（moment_intent=1）', JSON.stringify(seen?.intent) === '[1]', `实际 ${JSON.stringify(seen?.intent)}`);
  t('返回值里带上 intent（便于排查「这次过滤没过滤」）', JSON.stringify(r.intent) === '[1]', `实际 ${JSON.stringify(r.intent)}`);
  resetTapCli();

  // 数字写法也要能传（1 → [1]）
  setTapCliProvider(() => ({
    appId: '54031',
    cli: {
      async listMoments(args) {
        seen = args;
        return { ok: true, result: { moments: [], total: 0 } };
      },
    },
  }));
  const empty = await listFeed({ groupId: 40173, limit: 10, intent: 1 });
  t('CLI 返回 0 条 + 开了意图过滤 → 仍是 CLI 档（不降级）', empty.__source === 'cli' && empty.list.length === 0, `实际 ${empty.__source}/${empty.list.length}`);
  t('0 条标了 emptyByIntent（区分「真没有」和「渠道挂了」）', empty.emptyByIntent === true);
  resetTapCli();

  // 不开过滤时，0 条仍按「形状不认」降级（行为与改造前一致）
  setTapCliProvider(() => ({
    appId: '54031',
    cli: { async listMoments() { return { ok: true, result: { moments: [], total: 0 } }; } },
  }));
  setPageFetcher(async () => ({ list: [{ moment: { id_str: 'P_PAGE3' } }] }));
  const noFilter = await listFeed({ groupId: 40173, limit: 10, intent: null });
  t('没开过滤时 0 条 → 照旧降级到页面', noFilter.__source === 'page', `实际 ${noFilter.__source}`);
  setPageFetcher(null);
  resetTapCli();
}

console.log('\n== ⑧ 降级时意图过滤不可用 → 明确标记 intentDropped ==');
{
  setTapCliProvider(() => ({ appId: '54031', cli: { async listMoments() { return { ok: false, error: 'forbidden' }; } } }));
  setPageFetcher(async () => ({ list: [{ moment: { id_str: 'P_PAGE4' } }] }));
  const r = await listFeed({ groupId: 40173, limit: 10, intent: [1] });
  t('降级到页面（__source=page）', r.__source === 'page', `实际 ${r.__source}`);
  t('标了 intentDropped=true（接口没有这个能力）', r.intentDropped === true);
  t('intent 置 null（别让人误以为过滤生效了）', r.intent === null, `实际 ${JSON.stringify(r.intent)}`);
  setPageFetcher(null);
  resetTapCli();
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed) process.exitCode = 1;
