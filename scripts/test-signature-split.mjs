/**
 * test-signature-split.mjs —— N14 回归：**签名标签 ≠ 召唤别名**
 *
 * ## 事故（2026-12-01，独立质检 P0 发现）
 *
 * `tagsFromConfig()` 把 `summon.aliases`（大肥鱼 / 肥鱼 / 吃白米饭的）混进了「签名标签」，
 * 而 `isOurReplyText()` 用同一集合判断「这条是不是我们自己发的」。
 *
 * 这两件事**语义相反**：
 *   · `summon.aliases` = **玩家喊我们**的说法 → 应该让我们醒过来
 *   · 签名标签       = **我们发出去**的标记 → 用来排除「自己接自己」
 *
 * 混在一起的后果（实测）：
 *   `isOurReplyText('好活跃的大肥鱼') = true` → 玩家评论被当成我们自己的
 *   → `pickInteractions` 直接 continue → **这条玩家永远接不到回复**
 *   → `latestReplyState` 判 ours → **整帖静默**
 *
 * 实机证据：live `watch.log` 里
 *   `[互动] 跳过：最新回复是我们/队友（奖学金大家：好活跃的大肥鱼）→ 等人接话`
 * 而「奖学金大家」是真实玩家，且不在 teamUserIds 里。
 *
 * ## 修法
 * 拆成两个集合：
 *   · `signatureTagsFromConfig()` / `squashedSignatureTags()` —— 只含签名，给 `isOurReplyText` 用
 *   · `tagsFromConfig()` —— 含 aliases，**只给 `findTag`（玩家是否在喊我们）用**
 */
import { readFileSync } from 'node:fs';
import { isOurReplyText, isOurComment, findTag, signatureTagsFromConfig, tagsFromConfig } from './lib/signature.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fails.push(`${name}${extra !== undefined ? ` → ${extra}` : ''}`);
    console.log(`  ✗ ${name}${extra !== undefined ? ` → ${extra}` : ''}`);
  }
};

const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));

// ★ 2026-12-03：作者 id 相关的断言**不能直接用 config.json 的 myUserId / teamUserIds**。
//
//   原因：发布产物里这两个字段会被**脱敏**（`myUserId` → '63****64'，`teamUserIds` → []），
//   而 `teamUserIdsOf()` **刻意排除含 `*` 的脱敏占位**（`signature.mjs:229`，
//   免得脱敏配置被当成真实 id 匹配）→ 于是「我的 user_id → 是」这条在发布产物里必然红。
//
//   实证：发布产物跑 `npm test` → 99 通过 / 1 失败（本文件），别人 clone 下来就是红的。
//
//   正解：**身份类断言用测试自带的 fixture**，与发布产物无关；
//   签名/别名类断言仍读 config.json（那两个字段不脱敏，受影响的是内容不是身份）。
const FIXTURE_ME = '999000001';
const FIXTURE_TEAM = '999000002';
const idConfig = { ...config, myUserId: FIXTURE_ME, teamUserIds: [FIXTURE_TEAM] };

console.log('\n=== ① 签名标签不得含召唤别名 ===');
{
  const sigTags = signatureTagsFromConfig(config);
  const allTags = tagsFromConfig(config);
  t('签名标签含正式签名', sigTags.some((x) => /小鲸鱼/.test(x)), JSON.stringify(sigTags));
  t('签名标签**不含**「大肥鱼」', !sigTags.some((x) => x.includes('大肥鱼')), JSON.stringify(sigTags));
  t('签名标签**不含**「吃白米饭的」', !sigTags.some((x) => x.includes('白米饭')), JSON.stringify(sigTags));
  t('含别名的集合仍保留别名（给 findTag 用）', allTags.some((x) => x.includes('大肥鱼')), JSON.stringify(allTags));
}

console.log('\n=== ② 玩家评论不能被误判成「我们发的」===');
{
  // 这些全是**玩家**说的话（结尾带我们的小名/称呼，但前面是玩家自己的内容）
  // ⚠️ 「好活跃的小鲸鱼」这条是我第一版**漏测**的 —— 当时只测了「大肥鱼」，
  //    结果 FALLBACK_TAGS 里的「小鲸鱼」照样把玩家判成我们自己，缺陷逃了整整一轮。
  const playerTexts = [
    '好活跃的大肥鱼',
    '好活跃的小鲸鱼',
    '这波操作可以吃白米饭的',
    '谢谢你的解答，好活跃的小鲸鱼',
    '大佬们，萌新才入坑这个游戏，有什么需要注意的吗',
  ];
  for (const txt of playerTexts) {
    t(`玩家「${txt.slice(0, 18)}」→ 不是我们发的`, isOurReplyText(txt, config) === false, String(isOurReplyText(txt, config)));
  }
}

console.log('\n=== ②b 严格 / 宽松两个集合必须分开（各管一件事）===');
{
  const strict = signatureTagsFromConfig(config);
  const loose = tagsFromConfig(config);
  t('严格集合不含称呼「小鲸鱼」（单独成词）', !strict.includes('小鲸鱼'), JSON.stringify(strict));
  t('严格集合不含别名「大肥鱼」', !strict.some((x) => x.includes('大肥鱼')), JSON.stringify(strict));
  t('宽松集合含称呼「小鲸鱼」', loose.includes('小鲸鱼'), JSON.stringify(loose));
  t('宽松集合含别名「大肥鱼」', loose.some((x) => x.includes('大肥鱼')), JSON.stringify(loose));
  // 宽松那一路必须仍分得出「玩家在喊我们」
  for (const txt of ['谢谢小鲸鱼', '小鲸鱼在吗', '大肥鱼在吗']) {
    t(`宽松判据认得出「${txt}」`, Boolean(findTag(txt, config)), JSON.stringify(findTag(txt, config)));
  }
}

console.log('\n=== ②c 队友签名（reply.teamSignatures，可多个，来自配置）===');
{
  // 大哥 2026-12-01 口径：队友用别的签名（如「戴夫的大肥鱼」）→ 加到队友列表，
  // 与自己的签名一起构成「我们方」；**不在其中的一律视为玩家**。
  const withTeam = JSON.parse(JSON.stringify(config));
  withTeam.reply.teamSignatures = ['「戴夫的大肥鱼」', '「版主助手-老戴夫」'];

  const strict = signatureTagsFromConfig(withTeam);
  t('队友签名 1 进了严格集合', strict.some((x) => x.includes('戴夫的大肥鱼')), JSON.stringify(strict));
  t('队友签名 2 进了严格集合', strict.some((x) => x.includes('老戴夫')), JSON.stringify(strict));

  t('队友签名结尾 → 判为我们方', isOurReplyText('这波打得漂亮 「戴夫的大肥鱼」', withTeam) === true, 'false');
  // 对照：没配这个队友时，同一句话必须当成玩家
  t('未配置该队友签名时 → 判为玩家', isOurReplyText('这波打得漂亮 「戴夫的大肥鱼」', config) === false, 'true');
}

console.log('\n=== ②d 没配签名时必须降级为「认不出」（其他均视为玩家）===');
{
  const noSig = JSON.parse(JSON.stringify(config));
  delete noSig.reply.signature;
  delete noSig.reply.teamSignatures;
  t('没配签名 → 严格集合为空', signatureTagsFromConfig(noSig).length === 0, JSON.stringify(signatureTagsFromConfig(noSig)));
  t('没配签名 → 带签名的回复也判为玩家（靠 author 名单兜底）', isOurReplyText('大佬牛逼 「版主助手-小鲸鱼」', noSig) === false, 'true');
}

console.log('\n=== ③ 我们自己的回复仍要认得出（不能修过头）===');
{
  // 我们的答疑回复形态：正文在前、签名独占尾行
  const ours = [
    '这个问题是因为版本没更新，去应用商店更新到最新版就能进了\n\n「版主助手-小鲸鱼」',
    '大佬牛逼 「版主助手-小鲸鱼」',
  ];
  for (const txt of ours) {
    t(`我们的「${txt.split('\n')[0].slice(0, 16)}…」→ 认得出`, isOurReplyText(txt, config) === true, String(isOurReplyText(txt, config)));
  }
}

console.log('\n=== ④ 反例：玩家喊我们 ≠ 我们发的 ===');
{
  // 「大肥鱼在吗」是玩家在叫我们 → findTag 要认出（否则该醒不醒）
  const tag = findTag('大肥鱼在吗', config);
  t('findTag 认得出玩家在喊「大肥鱼」', Boolean(tag) && /大肥鱼/.test(tag.tag), JSON.stringify(tag));
  // 但它**不能**被判成我们的回复（否则就是 N14）
  t('「大肥鱼在吗」不是我们发的', isOurReplyText('大肥鱼在吗', config) === false, String(isOurReplyText('大肥鱼在吗', config)));
}

console.log('\n=== ⑤ 影响面回归：调用方漏传 config 不能静默失效 ===');
{
  // 2026-12-01 真实回归：`cold-store.mjs` 调 `isOurComment(c)` **没传 config**。
  // 改造后严格集合只从配置读 → 缺 config 就为空 → isOurComment 恒 false
  // → 我们自己的评论被判成「玩家回复我」→ 冷库误唤醒。
  // （改造前 `tagsFromConfig` 有 FALLBACK_TAGS 兜底，所以不传也能蒙对。）
  const mk = (uid, txt) => ({ author: { id: uid }, contents: { json: [{ type: 'paragraph', children: [{ text: txt }] }] } });

  t('传 config：我们发的（签名结尾）→ 是', isOurComment(mk('999', '答案正文\n\n「版主助手-小鲸鱼」'), { config }) === true, 'false');
  t('传 config：玩家说小鲸鱼 → 否', isOurComment(mk('999', '好活跃的小鲸鱼'), { config }) === false, 'true');
  // ★ 身份两条用 fixture（发布产物里 config 的身份字段会被脱敏，不能依赖）
  t('传 config：我的 user_id → 是', isOurComment(mk(FIXTURE_ME, '随便说句'), { config: idConfig }) === true, 'false');
  t('传 config：队友 user_id → 是', isOurComment(mk(FIXTURE_TEAM, '随便说句'), { config: idConfig }) === true, 'false');

  // ★ 发布产物视角：config 的身份字段被脱敏后，**不能**把占位当真实 id 匹配
  //   （否则「谁都能冒充我方」—— 这是脱敏设计的本意，别改坏）
  t(
    '★ 脱敏占位不参与匹配（发布产物视角）',
    isOurComment(mk('63****64', '随便说句'), { config: { ...config, myUserId: '63****64' } }) === false,
    'true'
  );

  // ★★ 2026-12-09 口径变更（大哥）：
  //   「配置中的签名是**第一识别判据**（或关系）…**只有命中任一严格判据（或关系），识别自己**」
  //   ⇒ 漏传 config 时**不再用宽松词兜底**（原来 FALLBACK_TAGS 会拿 `summon.aliases` 认自己
  //     → 玩家说「大肥鱼出来玩呀」被当成我们发的 → 永不回复，N14 教训）。
  //   现在：漏传 config → 跳过签名这一道（打一次警告），**仍走第二道（作者 id）**。
  t(
    '★★ 漏传 config：**不再用宽松词兜底**（宁可漏认，不误认玩家）',
    isOurComment(mk('999', '答案正文\n\n「版主助手-小鲸鱼」')) === false,
    'true'
  );
  t(
    '★ 漏传 config：作者 id 仍能认（第二道不依赖 config）',
    isOurComment({ content: '随便说一句', author: { id: '1000001' } }, { teamIds: ['1000001'] }) === true,
    'false'
  );
}

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');