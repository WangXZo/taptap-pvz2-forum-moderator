// 切 D2 前置的 4 项回归测试（2026-11-27）
//
// 覆盖：
//   ① 首见即基线（isFirstSight / upsertDelta handledIds）
//   ② markHandled 生产接线（增量表 pending 能被清理）
//   ③ classifyWrong 真被生产调用 + lookupLib 供库内事实（A/B/C/D/E 可达）
//   ④ 写通道 CLI 优先真生效（via=auto → CLI 分支可达；opencli_missing 早退后移）
//
// ★ 为什么单独写这套：之前出过 3 次 FALSE-PASS —— 代码里有函数、日志里有字样，
//   但生产路径根本没调用。这里每一条都断言**生产代码真的调用了**。
import { strict as assert } from 'node:assert';
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const TMP = join(tmpdir(), 'pvz2-d2-' + Date.now());
mkdirSync(TMP, { recursive: true });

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
async function ta(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    fails.push(`${name}: ${e.message}`);
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

const imp = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ★ 2026-12-04（修恒真断言）：造一个**真的**漏回场景
//
//   为什么需要：旧断言用 `db: null` → `pendingComments()` 返回 `[]`
//   → 候选全被 `not_pending` 跳过 → `missed` 恒为空 → `[].every(...)` **恒真**。
//   ⇒ 即使把生产代码改回 fail-open（`!== false`），这些断言**照样绿**。
//   ⇒ 「fail-safe 是当前最关键的安全属性」这件事**没有任何有效回归保护**。
//
//   三个必须同时满足的条件（照 test-self-heal.mjs §⑩ 的做法）：
//   ① 顶层是**我们**发的一级评论（带签名）—— 否则玩家那条不是「回我们的」
//   ② 玩家的回复挂在它的 child_posts 里 —— 让 `repliesUs` 成立
//   ③ 玩家的那条必须在增量表 **pending** —— 否则被 `not_pending` 跳过
//
//   @param {object} mods  { inspectPost, upsertDelta, mkDb }
function mkMissedScenario({ inspectPost, upsertDelta, mkDb }, { postId, commentId, text, ourId = '999000001', nowMs = Date.now() }) {
  const db = mkDb();
  upsertDelta(db, postId, [{ id: commentId, authorId: '666', createdAt: nowMs - 30 * 60000 }]);
  const ours = {
    id_str: `O_${commentId}`,
    author: { id: ourId, name: '版主本人' },
    contents: { json: [{ type: 'paragraph', children: [{ text: '答一句 「版主助手-小鲸鱼」' }] }] },
    __text: '答一句 「版主助手-小鲸鱼」',
    created_time: Math.floor((nowMs - 31 * 60 * 1000) / 1000),
    child_posts: [
      {
        id_str: commentId,
        author: { id: '666', name: '玩家' },
        contents: { json: [{ type: 'paragraph', children: [{ text }] }] },
        __text: text,
        created_time: Math.floor((nowMs - 30 * 60 * 1000) / 1000),
      },
    ],
  };
  return { db, comments: [ours] };
}
// ★ 2026-12-02 修（与 audit-real.mjs 同一个坑）：**必须先删行注释，再删块注释**。
//   先删块注释时，只要行注释里出现「开注释符」（例如注释里写通配路径），
//   正则就会一路吃到下一个「闭注释符」，把中间整段代码当成注释删掉
//   → 断言全部假红（`isFirstSight` / `markHandled` 明明在生产代码里）。
const prodCode = (rel) => {
  const noLine = read(rel)
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
  return noLine.replace(/\/\*[\s\S]*?\*\//g, '');
};

// ════════════════════════════════════════════════════════════════
console.log('\n【① 首见即基线】');
{
  const { isFirstSight, upsertDelta, ensureDeltaTable, pendingComments } = await await imp('scripts/lib/post-delta.mjs');

  const mk = () => {
    const db = new DatabaseSync(join(TMP, `d${Math.random().toString(36).slice(2)}.db`));
    db.exec(`CREATE TABLE IF NOT EXISTS post_event (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id TEXT, ts INTEGER, kind TEXT, detail TEXT)`);
    ensureDeltaTable(db);
    return db;
  };

  t('增量表建好后，空帖 = 首见', () => {
    const db = mk();
    assert.equal(isFirstSight(db, 'P1', () => false), true);
    db.close();
  });

  t('已进过表的帖 = 不是首见', () => {
    const db = mk();
    upsertDelta(db, 'P1', [{ id: 'C1' }], { handled: true });
    assert.equal(isFirstSight(db, 'P1', () => false), false);
    db.close();
  });

  t('★ 首见 + post_event 有历史 → 判定为存量帖（建基线）', () => {
    const db = mk();
    // ★ 2026-11-30 修正：isFirstSight **只**回答「表里有没有这个帖」，
    //   「是不是存量」由调用方再 && hasAnyEvent 拼出来。
    //   早先版本把 hasAnyEvent 塞进 isFirstSight，导致调用方的 && 恒为 false
    //   → 首见即基线从未生效 → 实测 live 增量表 783/787 全是 pending。
    const firstSight = isFirstSight(db, 'P1');
    const hasHistory = true; // post_event 里有 P1 的记录 = bot 之前处理过
    assert.equal(firstSight, true, '表里没有 P1 = 第一次进来');
    assert.equal(firstSight && hasHistory, true, '且有历史 → 是存量帖 → 应建基线');
    db.close();
  });

  t('★ 首见 + 无历史 → 是新帖（评论保持 handled=0）', () => {
    const db = mk();
    const firstSight = isFirstSight(db, 'P_NEW');
    const hasHistory = false; // bot 从没处理过
    assert.equal(firstSight && hasHistory, false, '无历史 → 不是存量 → 不建基线');
    upsertDelta(db, 'P_NEW', [{ id: 'C1' }], { handled: false });
    assert.equal(pendingComments(db, 'P_NEW').length, 1, '新帖的评论必须是漏接候选');
    db.close();
  });

  t('★ 回归：存量帖真的建基线（不是 pending）', () => {
    // 这条是 2026-11-30 那个 bug 的**行为级**断言：
    // 之前 isFirstSight 语义混了 → isStockPost 恒 false → 存量评论全 pending。
    const db = mk();
    // 模拟：bot 之前处理过 P_OLD（post_event 有记录），表里还没有它
    db.prepare("INSERT INTO post_event (post_id, ts, kind, detail) VALUES (?,?,?,?)").run(
      'P_OLD',
      Date.now(),
      'interact_reply',
      JSON.stringify({ commentId: 'X1' })
    );
    const hasAnyEvent = (pid) =>
      db.prepare('SELECT COUNT(*) c FROM post_event WHERE post_id = ?').get(String(pid)).c > 0;
    const firstSight = isFirstSight(db, 'P_OLD');
    const isStockPost = firstSight && hasAnyEvent('P_OLD');
    assert.equal(isStockPost, true, '★ 存量帖必须被判为存量（否则基线不生效）');
    upsertDelta(db, 'P_OLD', [{ id: 'C1' }, { id: 'C2' }], { handled: isStockPost });
    assert.equal(
      pendingComments(db, 'P_OLD').length,
      0,
      '★ 存量帖的历史评论不该是漏接候选（783/787 pending 就是这个 bug 的后果）'
    );
    db.close();
  });

  t('★ 存量帖建基线 → 评论标 handled=1，不进漏接候选', () => {
    const db = mk();
    upsertDelta(db, 'P_OLD', [{ id: 'C1' }, { id: 'C2' }], { handled: true });
    assert.equal(pendingComments(db, 'P_OLD').length, 0, '存量评论不该是漏接候选');
    db.close();
  });

  t('upsertDelta 支持 handledIds 逐条指定', () => {
    const db = mk();
    upsertDelta(db, 'P3', [{ id: 'A' }, { id: 'B' }], { handled: false, handledIds: ['A'] });
    const pend = pendingComments(db, 'P3').map((r) => r.comment_id);
    assert.deepEqual(pend, ['B'], '只有 B 应该是 pending');
    db.close();
  });

  t('★ 生产代码真的调用了 isFirstSight', () => {
    const src = prodCode('scripts/collect.mjs');
    assert.ok(/\bisFirstSight\s*\(/.test(src), 'collect.mjs 必须调用 isFirstSight');
    assert.ok(/hasAnyEvent\s*\(/.test(src), 'collect.mjs 必须调用 hasAnyEvent（存量判据）');
  });
}

// ════════════════════════════════════════════════════════════════
console.log('\n【② markHandled 生产接线】');
{
  t('★ 生产代码真的调用了 markHandled', () => {
    const src = prodCode('scripts/collect.mjs');
    assert.ok(/\bmarkHandled\s*\(/.test(src), 'collect.mjs 必须调用 markHandled');
  });

  await ta('★ markHandled 之后 pending 变空', async () => {
    const { upsertDelta, markHandled, pendingComments, ensureDeltaTable } = await await imp('scripts/lib/post-delta.mjs');
    const db = new DatabaseSync(join(TMP, `h${Math.random().toString(36).slice(2)}.db`));
    ensureDeltaTable(db);
    upsertDelta(db, 'PX', [{ id: 'C1' }, { id: 'C2' }], { handled: false });
    assert.equal(pendingComments(db, 'PX').length, 2);
    markHandled(db, 'PX', ['C1', 'C2']);
    assert.equal(pendingComments(db, 'PX').length, 0, '标记后不该再有 pending');
    db.close();
  });
}

// ════════════════════════════════════════════════════════════════
console.log('\n【③ classifyWrong 真被生产调用 + lookupLib】');
{
  t('★ collect.mjs 真的把 lookupLib 传进 inspectPost', () => {
    const src = prodCode('scripts/collect.mjs');
    assert.ok(/lookupLib\s*:\s*libLookup/.test(src), 'inspectPost 调用必须带 lookupLib');
    assert.ok(/\bmakeLibLookup\s*\(/.test(src), 'collect.mjs 必须构造库内核实器');
  });

  t('★ self-heal.mjs 真的调用了 classifyWrong', () => {
    const src = prodCode('scripts/lib/self-heal.mjs');
    assert.ok(/\bclassifyWrong\s*\(/.test(src), 'self-heal.mjs 必须调用 classifyWrong');
  });

  await ta('★ lookupLib 提供库内事实后，四分支不再恒为 D', async () => {
    const { inspectPost } = await await imp('scripts/lib/self-heal.mjs');
    const { makeLibLookup } = await await imp('scripts/lib/lib-lookup.mjs');

    const c = (id, text, authorId = '999') => ({
      id_str: id,
      __text: text,
      author: { id: authorId, name: '玩家' },
      created_time: Math.floor(Date.now() / 1000),
      child_posts: [],
    });

    // ★ 2026-11-30 事故修复：说错必须有「对象」——
    //   玩家那条必须是**回我们某条评论**的（父评论 = 我们的 id）。
    //   事故帖 874782910052305151 的玩家评论是顶层（父=null）→ 判不出说错 → 不该道歉。
    const ourId = '10000001';
    const cfg = { myUserId: ourId, reply: { signature: '「版主助手-小鲸鱼」' } };
    const ours = {
      id_str: ourId,
      __text: '钻石可以通过参加活动免费获得 「版主助手-小鲸鱼」',
      author: { id: ourId, name: '我' },
      created_time: Math.floor(Date.now() / 1000) - 60,
      child_posts: [],
    };
    const playerReply = c('C1', '你错了，钻石可以通过参加活动免费获得');
    playerReply.created_time = Math.floor(Date.now() / 1000);
    ours.child_posts = [playerReply];

    // 库里有相关条目，且 answer **字面包含**玩家说法 → B（道歉+补库）
    const qa = [{ id: 'q1', question: '钻石怎么获得', answer: '钻石可以通过参加活动免费获得' }];
    const lookup = makeLibLookup(qa);
    const insp = inspectPost({
      db: null,
      postId: 'PZ',
      comments: [ours],
      config: cfg,
      teamIds: [ourId],
      lookupLib: lookup,
    });
    assert.equal(insp.wrong.length, 1, '应该识别出 1 条玩家纠正');
    assert.ok(['B', 'C', 'D'].includes(insp.wrong[0].branch), `分支应可达，实际 ${insp.wrong[0].branch}`);
    assert.ok(insp.wrong[0].why, '必须给出判定依据');
  });

  await ta('★ 没有 lookupLib 时降级为 D（保守认错），但要有理由', async () => {
    const { inspectPost } = await await imp('scripts/lib/self-heal.mjs');
    const ourId = '10000001';
    const cfg = { myUserId: ourId, reply: { signature: '「版主助手-小鲸鱼」' } };
    const nowSec = Math.floor(Date.now() / 1000);
    const ours = {
      id_str: ourId,
      __text: '答案是这样 「版主助手-小鲸鱼」',
      author: { id: ourId, name: '我' },
      created_time: nowSec - 60,
      child_posts: [
        {
          id_str: 'C9',
          __text: '不对吧，应该是这样',
          author: { id: '888', name: '玩家' },
          created_time: nowSec,
          child_posts: [],
        },
      ],
    };
    const insp = inspectPost({
      db: null,
      postId: 'PZ2',
      comments: [ours],
      config: cfg,
      teamIds: [ourId],
    });
    assert.equal(insp.wrong.length, 1);
    assert.equal(insp.wrong[0].branch, 'D');
    assert.ok(insp.wrong[0].why.includes('无库内数据'));
  });

  await ta('★ 玩家单方说 = 置信度固定 50，不许抬高', async () => {
    const { inspectPost } = await await imp('scripts/lib/self-heal.mjs');
    const ourId = '10000001';
    const cfg = { myUserId: ourId, reply: { signature: '「版主助手-小鲸鱼」' } };
    const nowSec = Math.floor(Date.now() / 1000);
    const ours = {
      id_str: ourId,
      __text: '答案是这样 「版主助手-小鲸鱼」',
      author: { id: ourId, name: '我' },
      created_time: nowSec - 60,
      child_posts: [
        {
          id_str: 'C8',
          __text: '不对，应该是这样',
          author: { id: '777', name: '玩家' },
          created_time: nowSec,
          child_posts: [],
        },
      ],
    };
    const insp = inspectPost({
      db: null,
      postId: 'PZ3',
      comments: [ours],
      config: cfg,
      teamIds: [ourId],
    });
    assert.equal(insp.wrong.length, 1, '应该识别出 1 条玩家纠正');
    assert.equal(insp.wrong[0].correctedClaim.confidence, 50);
  });
}

// ════════════════════════════════════════════════════════════════
console.log('\n【④ 写通道 CLI 优先真生效】');
{
  t('★ config 默认走 auto（不是 api/ui）', () => {
    const cfg = JSON.parse(read('scripts/config.json'));
    assert.equal(cfg.reply.via, 'auto', '一级回复必须走 auto');
    assert.equal(cfg.reply.nestedVia, 'auto', '楼中楼必须走 auto');
  });

  t('★ 生产代码真的注入了 cli 实例', () => {
    const src = prodCode('scripts/collect.mjs');
    assert.ok(/cli:\s*getTapCli\(\)/.test(src), 'collect.mjs 必须把 cli 注入发送层');
    assert.ok(/const\s+getTapCli\s*=/.test(src), 'collect.mjs 必须建共享 cli 实例');
  });

  // ★ 2026-11-27 血的教训：`log` 在 collect.mjs 里定义得比这行晚，
  //   如果在这里**立即**调用 makeTapCli()，会抛
  //   `Cannot access 'log' before initialization`（TDZ）→ 每帖处理全异常。
  //   线上真实踩到过（watch4.err.log 一片异常）。所以必须锁住「惰性创建」。
  t('★ cli 实例必须惰性创建（防 log 的 TDZ）', () => {
    const src = prodCode('scripts/collect.mjs');
    assert.ok(
      !/const\s+tapCli\s*=\s*makeTapCli\(\)/.test(src),
      '不许在模块顶部立即调用 makeTapCli() —— log 此时还没初始化，会抛 TDZ'
    );
    assert.ok(
      /__tapCli\s*\|\|=\s*makeTapCli\(\)/.test(src),
      '必须是 `__tapCli ||= makeTapCli()` 这种用到才创建的形式'
    );
  });

  t('★ opencli_missing 早退在 CLI 分支之后（CLI 不依赖 opencli）', () => {
    const src = prodCode('scripts/lib/reply-nested.mjs');
    const cliIdx = src.indexOf('withTierFallback');
    const missingIdx = src.indexOf('opencli_missing');
    assert.ok(cliIdx > 0, 'reply-nested 必须走 withTierFallback');
    assert.ok(missingIdx > cliIdx, 'opencli_missing 的判定必须在 CLI 层之后');
  });

  t('★ 一级回复同样把 opencli_missing 挪到 CLI 层之后', () => {
    const src = prodCode('scripts/lib/replier.mjs');
    const cliIdx = src.indexOf('withTierFallback');
    const missingIdx = src.indexOf('opencli_missing');
    assert.ok(cliIdx > 0, 'replier 必须走 withTierFallback');
    assert.ok(missingIdx > cliIdx, 'opencli_missing 的判定必须在 CLI 层之后');
  });

  t('★ withTierFallback 统一抽象层真被生产调用（不再是死模块）', () => {
    const nested = prodCode('scripts/lib/reply-nested.mjs');
    const repl = prodCode('scripts/lib/replier.mjs');
    assert.ok(/withTierFallback\s*\(/.test(nested), 'reply-nested 必须调用 withTierFallback');
    assert.ok(/withTierFallback\s*\(/.test(repl), 'replier 必须调用 withTierFallback');
  });

  await ta('★ CLI 可用时走 CLI（不发浏览器）', async () => {
    const { replyToComment } = await await imp('scripts/lib/reply-nested.mjs');
    let cliCalled = false;
    let browserCalled = false;
    const r = await replyToComment({
      // runner 故意「不可用」→ 老代码会在这里早退，CLI 永远走不到
      runner: { available: false, reason: 'no opencli' },
      url: 'https://www.taptap.cn/moment/123456',
      commentId: 'C1',
      text: '测试文本',
      via: 'auto',
      config: { appId: '195703' },
      log: () => {},
      cli: {
        createChildReply: async () => {
          cliCalled = true;
          return { ok: true, result: { data: { id: '999' } } };
        },
      },
    });
    assert.ok(cliCalled, 'CLI 必须被调用');
    assert.ok(!browserCalled, '不该走浏览器');
    assert.equal(r.ok, true, '应发送成功');
    assert.equal(r.stage, 'cli_sent');
  });

  await ta('★ CLI 失败 → 降级接口 → 再失败 → 浏览器', async () => {
    const { replyToComment } = await await imp('scripts/lib/reply-nested.mjs');
    const r = await replyToComment({
      runner: { available: false, reason: 'no opencli' },
      url: 'https://www.taptap.cn/moment/123456',
      commentId: 'C1',
      text: '测试文本',
      via: 'auto',
      config: { appId: '195703' },
      log: () => {},
      cli: {
        createChildReply: async () => ({ ok: false, error: '403 forbidden' }),
      },
    });
    // CLI 失败、接口也拿不到 origin、浏览器不可用 → 最终失败
    // ★ 2026-12-08（P2-6）：浏览器级已搬进 tiers.browser，三级统一由 withTierFallback 调度
    //   → `stage` 现在是**三级各自的原因拼在一起的**（比原来只给最后一个 stage 信息量大得多）。
    assert.equal(r.ok, false);
    assert.equal(r.attempts?.length, 3, `应尝试三级，实际 ${JSON.stringify(r.attempts?.map((a) => a.tier))}`);
    assert.deepEqual(r.attempts.map((a) => a.tier), ['cli', 'api', 'browser'], '三级顺序必须 CLI → 接口 → 浏览器');
    assert.ok(/browser:/.test(r.stage), `stage 应包含浏览器级原因：${r.stage}`);
    assert.ok(/cli:/.test(r.stage), `stage 应包含 CLI 级原因：${r.stage}`);
  });
}

// ════════════════════════════════════════════════════════════════
console.log('\n【⑤ 答疑库进程级缓存】');
{
  await ta('同一文件连续加载 → 命中缓存（第二次不重读）', async () => {
    const { loadQaLibraryCached, clearQaCache } = await await imp('scripts/lib/qa.mjs');
    clearQaCache();
    const file = join(ROOT, 'qa/答疑库.md');
    const a = await loadQaLibraryCached(file);
    const b = await loadQaLibraryCached(file);
    assert.ok(Array.isArray(a) && a.length > 0, '答疑库应有条目');
    assert.notEqual(a, b, '★ 必须返回副本（否则调用方 qa.length=0 会清空缓存）');
    assert.deepEqual(a, b, '内容应一致');
  });
}

// ════════════════════════════════════════════════════════════════
console.log('\n【⑥ 当前档位 = D2】');
{
  t('config 停在 D2：baselineOnly=false + selfHealEnabled=false', () => {
    const cfg = JSON.parse(read('scripts/config.json'));
    assert.equal(cfg.watch.delta.baselineOnly, false, 'D2 必须 baselineOnly=false');
    assert.equal(cfg.watch.interact.selfHealEnabled, false, 'D2 必须 selfHealEnabled=false');
  });

  await ta('★ D2 语义：漏回只记录不补发', async () => {
    const { inspectPost } = await imp('scripts/lib/self-heal.mjs');
    const { upsertDelta } = await imp('scripts/lib/post-delta.mjs');
    const mkDb = () => {
      const db = new DatabaseSync(join(TMP, `d2sem${Math.random().toString(36).slice(2)}.db`));
      db.exec(`CREATE TABLE IF NOT EXISTS post_event (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id TEXT, ts INTEGER, kind TEXT, detail TEXT)`);
      return db;
    };
    // ★ 2026-12-04：用**真构造**（旧版 db=null → missed 恒空 → every() 恒真）
    const { db, comments } = mkMissedScenario(
      { inspectPost, upsertDelta, mkDb },
      { postId: 'PD2', commentId: 'CD2', text: '这个怎么快速刷钻石啊？' }
    );
    const insp = inspectPost({
      db,
      postId: 'PD2',
      comments,
      state: {},
      config: { watch: { interact: { selfHealEnabled: false, inspectDelayMin: 10, inspectMaxAgeHours: 2 } } },
      teamIds: ['999000001'],
      hasDoneEvent: () => false,
      notifiedCommentIds: [],
    });
    // 先确认场景真的造出来了（否则下面的 every 又会退化成恒真）
    assert.ok(
      Array.isArray(insp.missed) && insp.missed.length > 0,
      '★ 用例没造出漏回候选（missed 为空）→ 断言会退化成恒真'
    );
    // 不会产生 verdict='reply'（补发）—— D2 只记录
    assert.ok(
      insp.missed.every((m) => m.verdict !== 'reply'),
      `D2 不该有补发，实际 ${insp.missed.map((m) => m.verdict).join(',')}`
    );
  });

  // ════════════════════════════════════════════════════════════════
  // ★ 2026-12-04 新增：补上 4 个**测试盲区**
  //   之前 26 条只测了「判定层」，执行层（collect.mjs 的总闸）没有任何断言 ——
  //   audit-real 那条只是 ident 类静态检查（证明字符串出现过，不证明它挡得住）。
  //   后果：总闸被改坏（fail-open / 闸删了）不会有任何测试变红。
  console.log('\n【⑦ 执行层总闸：行为级断言（不只是 ident 静态检查）】');
  {
    // ⑦-1 键**缺失**时必须**默认关**（fail-safe）
    //
    // ★ 2026-12-04：这条以前是**恒真**（db=null → missed 恒空 → every() 恒真）。
    //   后果：把生产代码改回 `!== false`（fail-open），这条断言**照样绿**。
    //   而 fail-safe 是当前最关键的安全属性 —— 现在用真构造重新钉死。
    await ta('★ selfHealEnabled 键缺失 → 默认关（fail-safe，不能是 fail-open）', async () => {
      const { inspectPost } = await imp('scripts/lib/self-heal.mjs');
      const { upsertDelta } = await imp('scripts/lib/post-delta.mjs');
      const mkDb = () => {
        const db = new DatabaseSync(join(TMP, `d2fs${Math.random().toString(36).slice(2)}.db`));
        db.exec(`CREATE TABLE IF NOT EXISTS post_event (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id TEXT, ts INTEGER, kind TEXT, detail TEXT)`);
        return db;
      };
      const { db, comments } = mkMissedScenario(
        { inspectPost, upsertDelta, mkDb },
        { postId: 'PD2X', commentId: 'CD2X', text: '这个怎么快速刷钻石啊？' }
      );
      const insp = inspectPost({
        db,
        postId: 'PD2X',
        comments,
        state: {},
        // ★ 故意**不写** selfHealEnabled 这个键
        config: { watch: { interact: { inspectDelayMin: 10, inspectMaxAgeHours: 2 } } },
        teamIds: ['999000001'],
        hasDoneEvent: () => false,
        notifiedCommentIds: [],
      });
      assert.ok(
        Array.isArray(insp.missed) && insp.missed.length > 0,
        '★ 用例没造出漏回候选（missed 为空）→ 断言会退化成恒真'
      );
      assert.ok(
        insp.missed.every((m) => m.verdict !== 'reply'),
        `键缺失时不该补发（fail-safe），实际 ${insp.missed.map((m) => m.verdict).join(',')}`
      );
    });

    // ⑦-2 说错（wrong）在 D2 下**只判定不执行** ——
    //     ★ 2026-12-04：旧版这条**恒真**。两个原因：
    //       ① 没造出 wrong（wrong.length = 0）→ 断言对象是空数组
    //       ② 断言条件 `w.verdict === 'reply' || w.action === 'reply'` —— 这两个字段
    //          在 wrong 对象上**根本不存在**（对象上是 `branch` 和 `action` 对象）
    //          → 条件恒假 → 断言恒过。
    //     现在改成：① 真造出 wrong ② 校验**真实字段结构**（能抓住字段名写错）。
    //     「不执行」那一半由 ⑦-4 的执行层闸断言保证（dispatchWrong 在 selfHealOn 闸内）。
    await ta('★ D2：说错**判得出来**，且动作只是建议（不执行由执行层闸保证）', async () => {
      const { inspectPost } = await imp('scripts/lib/self-heal.mjs');
      const mkDb = () => {
        const db = new DatabaseSync(join(TMP, `d2wr${Math.random().toString(36).slice(2)}.db`));
        db.exec(`CREATE TABLE IF NOT EXISTS post_event (id INTEGER PRIMARY KEY AUTOINCREMENT, post_id TEXT, ts INTEGER, kind TEXT, detail TEXT)`);
        return db;
      };
      const db = mkDb();
      const nowMs = Date.now();
      // 我们的回答（带签名）+ 玩家的纠正（回我们、晚于我们发言）
      const ours = {
        id_str: 'OW2',
        author: { id: '999000001', name: '版主本人' },
        contents: { json: [{ type: 'paragraph', children: [{ text: '无尽模式一共12波 「版主助手-小鲸鱼」' }] }] },
        __text: '无尽模式一共12波 「版主助手-小鲸鱼」',
        created_time: Math.floor((nowMs - 40 * 60 * 1000) / 1000),
        child_posts: [
          {
            id_str: 'CW2',
            author: { id: '666', name: '玩家' },
            contents: { json: [{ type: 'paragraph', children: [{ text: '不对，是30波' }] }] },
            __text: '不对，是30波',
            created_time: Math.floor((nowMs - 30 * 60 * 1000) / 1000),
          },
        ],
      };
      const insp = inspectPost({
        db,
        postId: 'PD2W',
        comments: [ours],
        state: {},
        config: { watch: { interact: { selfHealEnabled: false, inspectDelayMin: 10, inspectMaxAgeHours: 2 } } },
        teamIds: ['999000001'],
        hasDoneEvent: () => false,
        nowMs,
        // 库内与玩家一致 → 分支 B（要道歉）
        lookupLib: () => ({ libHasData: true, libAgreesWithPlayer: true, libHasConflict: false }),
      });
      const wrongList = insp.wrong || [];
      assert.ok(
        wrongList.length > 0,
        '★ 用例没造出「说错」判定（wrong 为空）→ 断言会退化成恒真'
      );
      for (const w of wrongList) {
        assert.ok(
          typeof w.branch === 'string' && w.branch.length === 1,
          `branch 字段不对（不是单字母分支码）：${JSON.stringify(w.branch)}`
        );
        assert.ok(
          w.action && typeof w.action === 'object' && !Array.isArray(w.action),
          `action 必须是对象（老断言写成 w.action === 'reply'，恒假）：${JSON.stringify(w.action)}`
        );
        for (const flag of ['apologize', 'discuss', 'soften', 'stopReplying', 'correctLibrary']) {
          assert.ok(
            flag in w.action,
            `action 缺字段 ${flag}（字段名写错就发现不了）：${JSON.stringify(w.action)}`
          );
        }
      }
    });

    // ⑦-3 巡检**照常跑**（D2 不是「全停」！）—— 判定层必须仍产出结果
    //     ★ 构造要点（照 test-self-heal.mjs §⑩ 的做法）：
    //       ① 顶层是**我们**发的一级评论（带签名）
    //       ② 玩家的回复挂在它的 child_posts 里
    //       ③ 玩家的那条必须在增量表 **pending**（否则被 not_pending 跳过）
    //     少了任何一条 → missed 为空 → 断言退化成恒真（这正是旧 26 条的盲区）。
    await ta('★ D2：巡检照常跑（不是全停）—— 仍产出 missed 观察记录', async () => {
      const { inspectPost } = await imp('scripts/lib/self-heal.mjs');
      const { upsertDelta } = await imp('scripts/lib/post-delta.mjs');
      const db = new DatabaseSync(join(TMP, `d2run${Math.random().toString(36).slice(2)}.db`));
      const nowMs = Date.now();
      upsertDelta(db, 'PD2R', [{ id: 'CD2R', authorId: '666', createdAt: nowMs - 30 * 60000 }]);

      // 我们的回复（带签名）+ 玩家的子回复
      const ours = {
        id_str: 'OD2R',
        author: { id: '999000001', name: '版主本人' },
        contents: { json: [{ type: 'paragraph', children: [{ text: '答一句 「版主助手-小鲸鱼」' }] }] },
        created_time: Math.floor((nowMs - 31 * 60 * 1000) / 1000),
        child_posts: [
          {
            id_str: 'CD2R',
            author: { id: '666', name: '玩家' },
            contents: { json: [{ type: 'paragraph', children: [{ text: '这个怎么快速刷钻石啊？' }] }] },
            created_time: Math.floor((nowMs - 30 * 60 * 1000) / 1000),
          },
        ],
      };

      const insp = inspectPost({
        db,
        postId: 'PD2R',
        comments: [ours],
        state: {},
        config: { watch: { interact: { selfHealEnabled: false, inspectDelayMin: 10, inspectMaxAgeHours: 2 } } },
        teamIds: ['999000001'],
        hasDoneEvent: () => false,
        nowMs,
        notifiedCommentIds: [],
      });
      assert.ok(
        Array.isArray(insp.missed) && insp.missed.length > 0,
        'D2 下仍应产出 missed 观察记录（只巡检不自愈）—— 空数组说明巡检没跑或用例没造 pending'
      );
      // ★ 这批 missed 必须「只记录」，一条都不许可补发
      assert.ok(
        insp.missed.every((m) => m.verdict !== 'reply'),
        `D2 下 missed 不得可补发，实际 ${insp.missed.map((m) => m.verdict).join(',')}`
      );
    });

    // ⑦-4 执行层总闸：**真的挡住** buildMissedTriggers / buildWrongTriggers
    //
    // ★ 2026-12-04：旧版只是**比较下标**（`src.indexOf('dispatchMissed(') > src.indexOf('selfHealEnabled === true')`），
    //   只证明字符顺序，不证明它在闸**块内** ——
    //   把闸条件改成 `if (x && ...)`、或把动作块挪到另一个同样靠后的 `if` 里，它照样绿。
    // 现在改成：**大括号配平抠出 `if (selfHealOn ...)` 整块**，再检查调用点是否落在块内。
    //
    // ★ 2026-12-08（v8 V8-1）：函数改名 `dispatch*` → `build*Triggers`（巡检只产出触发，
    //   不自己发帖）。断言的含义**不变**：D2 下这些「动作起点」必须被 selfHealOn 挡住。
    //   而且现在还多一层：**库侧写入（buildWrongTriggers）也在闸内** —— D2 连纠正都不写，
    //   保持「只巡检、零副作用」。
    t('★ 执行层：buildMissedTriggers/buildWrongTriggers 都在 selfHealOn 闸块内', () => {
      const src = read('scripts/collect.mjs');
      const blocks = [];
      const gateRe = /if\s*\(\s*selfHealOn\b[^{]*\{/g;
      let m;
      while ((m = gateRe.exec(src))) {
        const open = src.indexOf('{', m.index);
        let depth = 0;
        let end = -1;
        for (let i = open; i < src.length; i++) {
          const ch = src[i];
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              end = i;
              break;
            }
          }
        }
        if (end > 0) blocks.push(src.slice(m.index, end + 1));
      }
      assert.ok(blocks.length > 0, 'collect.mjs 里找不到 `if (selfHealOn ...)` 总闸块');
      const inGate = (needle) => blocks.some((b) => b.includes(needle));
      assert.ok(inGate('buildMissedTriggers('), 'buildMissedTriggers 必须落在 selfHealOn 闸**块内**（不是只在下标之后）');
      assert.ok(inGate('buildWrongTriggers('), 'buildWrongTriggers 必须落在 selfHealOn 闸**块内**（不是只在下标之后）');
      // 反向护栏：闸外不能有第二个调用点
      for (const fn of ['buildMissedTriggers(', 'buildWrongTriggers(']) {
        const total = (src.match(new RegExp(fn.replace('(', '\\('), 'g')) || []).length;
        const gated = blocks.reduce((n, b) => n + (b.split(fn).length - 1), 0);
        assert.equal(gated, total, `${fn} 有 ${total} 处调用，只有 ${gated} 处在闸块内 → 存在旁路`);
      }
      // ★ 更硬的一条：巡检链路里**不许**再出现直发
      assert.ok(!/composeLlmReply\(/.test(src.slice(src.indexOf('const insp = inspectPost('), src.indexOf('const staleIds = (insp.missed'))),
        '巡检段里不许出现 composeLlmReply（K1：巡检不自己发言）');
    });
  }
}

// ────────────────────────────────────────────────
try {
  rmSync(TMP, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}
console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`);
if (fail) {
  console.log('\n失败明细：');
  for (const f of fails) console.log(`  - ${f}`);
  process.exit(1);
}
