// 回归：父链上下文（大哥口径 C 全用）2026-12-09
//
// ## 大哥原话
// 「机器判断时，帖子上下文，需要按照帖子层级。**补充父内容作为上下文**
//  （这个在答疑有类似的，可以参考。）」
//
// ## 三个用途（C 全用）
//   A. **进样本** —— 标注人要看到「父评论是谁说的、说了什么」
//   B. **说错判定** —— 判「玩家是不是在纠正我们」必须能看到**我们上一句说了什么**
//   C. **需不需要回** —— 父评论是**别的玩家** → 这是玩家间对话 → 投诉词不算「冲我们来」
//
// ⚠️ C 最容易被忽略：A 玩家骂 B 玩家「你回的是什么鬼东西」→ 那是他们吵架，
//    不是投诉我们。没有父链就会当成投诉 → 乱道歉。
//
// 跑：node scripts/test-thread-parents.mjs

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { findMissedReplies, inspectPost } from './lib/self-heal.mjs';
import { openDb } from './lib/db.mjs';
import { upsertDelta } from './lib/post-delta.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const cfg = {
  myUserId: 'ME',
  reply: { signature: '「版主助手-小鲸鱼」' },
  summon: { aliases: ['小鲸鱼', '大肥鱼'], matchRoles: true },
  watch: { interact: { stopAllChannels: false } },
};
const TEAM = ['ME'];

/** 造评论（顶层或楼中楼） */
const mk = (id, text, sec, { authorId = 'P1', authorName = '玩家', kids = [] } = {}) => {
  const c = {
    id_str: id,
    author: { id: authorId, name: authorName },
    __text: text,
    created_time: sec,
  };
  if (kids.length) c.child_posts = kids;
  return c;
};

const dir = await mkdtemp(join(tmpdir(), 'parents-'));

// ════════════════════════════════════════════════════════════
console.log('\n== 1. A：父链进结果（findMissedReplies 输出带 parentText/parentAuthor/parentIsOurs）==');
{
  const db = openDb(join(dir, 'a.sqlite'));
  // TapTap 只有三层：帖子（不在 comments 里）→ 一级回复 → 楼中楼
  //   所以：我们的回复 = 一级回复 R1；玩家回我们 = R1 的楼中楼 C1
  const playerBack = mk('C1', '小鲸鱼在吗', 200, { kids: [] });
  const ourReply = mk('R1', '这个要 5 阶才行 「版主助手-小鲸鱼」', 100, { authorId: 'ME', authorName: '小鲸鱼' });
  ourReply.child_posts = [playerBack];
  const comments = [ourReply];

  upsertDelta(db, 'P1', [
    { id: 'R1', authorId: 'ME', createdAt: 100 * 1000 },
    { id: 'C1', authorId: 'P1', createdAt: 200 * 1000 },
  ], {});

  const out = findMissedReplies({
    db,
    postId: 'P1',
    comments,
    config: cfg,
    teamIds: TEAM,
    post: { title: '戴夫杯怎么玩', text: '戴夫杯怎么玩' },
  });
  const hit = out.find((x) => x.commentId === 'C1');
  t('★ 找到 C1', Boolean(hit), JSON.stringify(out.map((x) => x.commentId)));
  t('★ 带 parentId', hit?.parentId === 'R1', String(hit?.parentId));
  t('★ 带 parentText（父评论原文）', String(hit?.parentText || '').includes('5 阶'), String(hit?.parentText || '').slice(0, 30));
  t('★ parentIsOurs = true（父评论是我们说的）', hit?.parentIsOurs === true, String(hit?.parentIsOurs));
  t('带 parentAuthor', String(hit?.parentAuthor || '').length > 0, String(hit?.parentAuthor || ''));
  db.close();
}

// ════════════════════════════════════════════════════════════
console.log('\n== 2. C：父评论是**别的玩家** → 投诉词不算「冲我们来」==');
{
  const db = openDb(join(dir, 'c.sqlite'));
  // 玩家 A 说一句话；玩家 B 在其楼下骂「你回的是什么鬼东西」（吵 A，不是吵我们）
  const aTop = mk('A1', '这个宝箱能开出好东西', 100, { authorId: 'PA', authorName: '玩家A' });
  const bBack = mk('B1', '你回的是什么鬼东西，乱回', 200, { authorId: 'PB', authorName: '玩家B' });
  aTop.child_posts = [bBack];
  upsertDelta(db, 'P1', [
    { id: 'A1', authorId: 'PA', createdAt: 100 * 1000 },
    { id: 'B1', authorId: 'PB', createdAt: 200 * 1000 },
  ], {});

  const out = findMissedReplies({
    db,
    postId: 'P1',
    comments: [aTop],
    config: cfg,
    teamIds: TEAM,
    post: { title: '宝箱讨论', text: '这个宝箱能开出好东西' },
  });
  t(
    '★★ 玩家 B 骂玩家 A「你回的是什么鬼东西」→ **不算冲我们来**（父评论是别人）',
    !out.some((x) => x.commentId === 'B1'),
    JSON.stringify(out.map((x) => ({ id: x.commentId, reason: x.reason })))
  );

  // 对照：同样的话若挂在**我们**下面 → 那就是投诉我们
  const ourTop = mk('R9', '随便说说 「版主助手-小鲸鱼」', 100, { authorId: 'ME', authorName: '小鲸鱼' });
  const bBack2 = mk('B2', '你回的是什么鬼东西，乱回', 300, { authorId: 'PB', authorName: '玩家B' });
  ourTop.child_posts = [bBack2];
  upsertDelta(db, 'P2', [
    { id: 'R9', authorId: 'ME', createdAt: 100 * 1000 },
    { id: 'B2', authorId: 'PB', createdAt: 300 * 1000 },
  ], {});
  const out2 = findMissedReplies({
    db,
    postId: 'P2',
    comments: [ourTop],
    config: cfg,
    teamIds: TEAM,
    post: { title: '随便说说', text: '随便说说' },
  });
  t(
    '★ 对照：同一句话挂在我们下面 → **算冲我们来**',
    out2.some((x) => x.commentId === 'B2'),
    JSON.stringify(out2.map((x) => x.commentId))
  );
  db.close();
}

// ════════════════════════════════════════════════════════════
console.log('\n== 3. B：说错判定带 ourText（我们被纠正的那句）==');
{
  const db = openDb(join(dir, 'b.sqlite'));
  // 我们的回复 = 一级 R1；玩家纠正在 R1 的楼中楼
  const correction = mk('C1', '不对吧，3 阶就够了', 200, { authorId: 'P1', authorName: '玩家' });
  const ourClaim = mk('R1', '这个植物需要 5 阶才能用 「版主助手-小鲸鱼」', 100, { authorId: 'ME', authorName: '小鲸鱼' });
  ourClaim.child_posts = [correction];

  const insp = inspectPost({
    db,
    postId: 'P1',
    comments: [ourClaim],
    state: { posts: {} },
    config: cfg,
    teamIds: TEAM,
    post: { title: '植物怎么用', text: '这个植物需要几阶' },
    lookupLib: () => ({ libHasData: false }),
  });
  const w = (insp.wrong || []).find((x) => x.commentId === 'C1');
  const wg = (insp.wrongIgnored || []).find((x) => x.commentId === 'C1');
  const anyWrong = w || wg;
  t('★ 判出「说错」（wrong 或 wrongIgnored 之一）', Boolean(anyWrong), JSON.stringify({ wrong: (insp.wrong || []).length, ignored: (insp.wrongIgnored || []).length }));
  t('★★ 带 ourText（我们被纠正的原话）', String(anyWrong?.ourText || '').includes('5 阶'), String(anyWrong?.ourText || '').slice(0, 40));
  db.close();
}

// ════════════════════════════════════════════════════════════
console.log('\n== 4. A：样本记录带父链字段 ==');
{
  const src = readFileSync(new URL('./lib/inspect-samples.mjs', import.meta.url), 'utf8');
  t('★ missed 行带 parentText', /parentText: String\(m\.parentText/.test(src));
  t('★ missed 行带 parentIsOurs', /parentIsOurs: Boolean\(m\.parentIsOurs\)/.test(src));
  t('★ candidates 行带 parentText', /parentText: String\(s\.parentText/.test(src));
  t('★ wrong 行带 ourText', /ourText: String\(w\.ourText/.test(src));
}

await rm(dir, { recursive: true, force: true });

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);