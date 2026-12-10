// 按大哥口径验证「识别自己」：三道判据、或关系、**只能用严格判据**
//
// 严格判据（任一命中即算我们）：
//   ① 严格签名 = reply.signature + reply.teamSignatures[]
//   ② 作者 id  = myUserId + teamUserIds[]
//   ③ 数据库记录（调用方传 ourCommentIds，这里只验前两道）
//
// ⚠️ **宽松判据（summon.aliases）绝不能参与识别自己**
//   —— 否则玩家说「大肥鱼出来玩呀」会被判成我们自己发的 → 永不回复（N14 教训）

import { isOurComment, isOurReplyText, commentText } from './lib/signature.mjs';

let pass = 0;
const fails = [];
const t = (n, c, e = '') => (c ? pass++ : fails.push(`${n}${e ? ` → ${e}` : ''}`));

const cfg = {
  myUserId: '1000001',
  teamUserIds: ['1000002'],
  reply: { signature: '「版主助手-小鲸鱼」', teamSignatures: ['「队友-小海豚」'] },
  // ↓ 宽松别名：**只用于「玩家怎么喊我们」，绝不能用来识别自己**
  summon: { aliases: ['大肥鱼', '肥鱼', '鲸鱼'] },
};
const teamIds = ['1000001', '1000002'];

// ── ① 严格签名（第一判据）─────────────────────────────
console.log('\n== ① 严格签名（第一判据，或关系）==');
{
  const cases = [
    ['带「」的我们的签名', '正文 「版主助手-小鲸鱼」', true],
    ['带「」的队友签名', '正文 「队友-小海豚」', true],
    ['签名在中间', '前半 「版主助手-小鲸鱼」 后半', true],
    ['签名后跟表情', '正文 「版主助手-小鲸鱼」[表情_可爱]', true],
    ['签名独占一行', '正文\n\n「版主助手-小鲸鱼」', true],
    ['无签名', '这个怎么打？', false],
  ];
  for (const [label, text, expect] of cases) {
    const c = { content: text, author: { user_id: '9000009' } }; // 作者 id 故意不匹配
    t(`签名①：${label} → ${expect ? '我们' : '玩家'}`, isOurComment(c, { config: cfg, teamIds }) === expect);
  }
}

// ── ② 宽松别名**不能**算识别自己 ─────────────────────────
console.log('\n== ② 宽松别名绝不能算（N14 教训）==');
{
  const cases = [
    ['玩家说「大肥鱼出来玩呀！」（无签名）', '大肥鱼出来玩呀！'],
    ['玩家说「好活跃的大肥鱼」', '好活跃的大肥鱼'],
    ['玩家提问「肥鱼这关怎么过」', '肥鱼这关怎么过'],
    ['玩家说「鲸鱼在吗」', '鲸鱼在吗'],
  ];
  for (const [label, text] of cases) {
    const c = { content: text, author: { user_id: '9000009' } };
    t(`② ${label} → 玩家（不是我们）`, isOurComment(c, { config: cfg, teamIds }) === false, '被误判成我们了');
  }
}

// ── ③ 作者 id（第二判据，或关系）──────────────────────────
console.log('\n== ③ 作者 id（第二判据）==');
{
  t('③ 我的 id + 无签名 → 我们', isOurComment({ content: '随便说一句', author: { user_id: '1000001' } }, { config: cfg, teamIds }) === true);
  t('③ 队友 id + 无签名 → 我们', isOurComment({ content: '随便说一句', author: { user_id: '1000002' } }, { config: cfg, teamIds }) === true);
  t('③ 陌生 id + 无签名 → 玩家', isOurComment({ content: '随便说一句', author: { user_id: '9000003' } }, { config: cfg, teamIds }) === false);
  // 适配后形态（author.id）
  t('③ 适配后 author.id 也认', isOurComment({ contents: { json: [{ children: [{ text: '无签名正文' }] }] }, author: { id: '1000001' } }, { config: cfg, teamIds }) === true);
}

// ── ④ CLI 原始对象 vs 适配后形态（今天加固的点）───────────
console.log('\n== ④ 两种形态都要认（加固后的兼容）==');
{
  const cliRaw = {
    comment_id: '406967966',
    content: '…你一窝蜂主要打啥关？ 「版主助手-小鲸鱼」[tapemoji=113][/tapemoji]',
    author: { name: '枫之****Zo', user_id: '1000001' }, // CLI 原始：user_id 而非 id
  };
  t('④ CLI 原始对象 → 认出（靠签名）', isOurComment(cliRaw, { config: cfg, teamIds }) === true);
  t('④ commentText 读得出 content', commentText(cliRaw).includes('一窝蜂主要打啥关'));

  const adapted = {
    id_str: '406967966',
    contents: { json: [{ children: [{ text: '…你一窝蜂主要打啥关？ 「版主助手-小鲸鱼」' }] }] },
    author: { name: '枫之****Zo', id: '1000001' },
  };
  t('④ 适配后对象 → 认出', isOurComment(adapted, { config: cfg, teamIds }) === true);

  // 关键：只有 id、没有签名、id 也不匹配 → 两边都不该认
  const nobody = { content: '玩家的话', author: { user_id: '999' } };
  t('④ 陌生人 + 无签名（原始形态）→ 玩家', isOurComment(nobody, { config: cfg, teamIds }) === false);
}

// ── ⑤ isOurReplyText 只用严格集合 ────────────────────────
console.log('\n== ⑤ isOurReplyText 只用严格签名集合 ==');
{
  t('⑤ 严格签名 → true', isOurReplyText('正文 「版主助手-小鲸鱼」', cfg) === true);
  t('⑤ 队友严格签名 → true', isOurReplyText('正文 「队友-小海豚」', cfg) === true);
  t('⑤ 只有宽松别名「大肥鱼」→ false', isOurReplyText('大肥鱼出来玩呀！', cfg) === false);
  t('⑤ 只有宽松别名「鲸鱼」→ false', isOurReplyText('鲸鱼在吗', cfg) === false);
}

// ── ⑥ 没 config 时：不许用宽松词兜底（大哥口径：只用严格判据）──
console.log('\n== ⑥ 没 config → 不能用宽松词认自己 ==');
{
  // 宽松别名「大肥鱼」—— 有 config 时也不该认自己（已在 ② 验过）；
  // 没 config 时更不能认（原来会用 FALLBACK_TAGS 兜底 → 违反「只用严格判据」）
  t('⑥ 没 config + 「大肥鱼出来玩呀」→ 玩家（不再兜底）',
    isOurComment({ content: '大肥鱼出来玩呀！', author: { user_id: '999' } }, { teamIds }) === false);
  t('⑥ 没 config + 「版主助手」字样（无「」签名）→ 玩家',
    isOurComment({ content: '版主助手是不是很忙', author: { user_id: '999' } }, { teamIds }) === false);
  // 但第二判据（作者 id）不依赖 config，仍要能认
  t('⑥ 没 config + 我的 id → 仍认得（第二判据不依赖 config）',
    isOurComment({ content: '随便说一句', author: { user_id: '1000001' } }, { teamIds }) === true);
}

// ── ⑦ 锁住：所有生产调用点都必须传 config ────────────────
console.log('\n== ⑦ 所有 isOurComment 调用点都传 config ==');
{
  const { readFileSync, readdirSync } = await import('node:fs');
  const dirs = ['scripts', 'scripts/lib', 'scripts/plugins'];
  const bad = [];
  for (const d of dirs) {
    for (const f of readdirSync(new URL(`../${d}/`, import.meta.url)).filter((x) => x.endsWith('.mjs') && !x.startsWith('test-'))) {
      const src = readFileSync(new URL(`../${d}/${f}`, import.meta.url), 'utf8');
      for (const m of src.matchAll(/isOurComment\([^)]*\)/g)) {
        const call = m[0];
        if (!/\bconfig\b/.test(call)) bad.push(`${d}/${f}: ${call.slice(0, 70)}`);
      }
    }
  }
  t('⑦ 没有「不传 config」的调用点', bad.length === 0, bad.join(' | '));
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);