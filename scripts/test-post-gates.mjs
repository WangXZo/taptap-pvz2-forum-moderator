// 回归：旧内核块必须过全闸 + 无「只写不读」字段 + 无未使用导入
// （P2-9 / P2-11，2026-12-08）
//
// ## P2-11 为什么是**安全**问题
//
// 三处旧内核块（praise / code_praise / interact）都靠 `pluginOwns()` 守卫决定「跑不跑」。
// 可一旦把对应插件关掉（`plugins.praise=false` 或 `praise.enabled=false`），**旧块会复活** ——
// 而它原来只查 `chatterOk`（凑热闹刹车），**不查 `canPostIn`**。
// 后果具体是：一个「人工版主已接手」的帖，bot 照样会去夸 / 去接话
// —— 直接违反「人接手 → bot 完全让开」。
//
// 「反正插件默认开着，所以暂时不会发生」不是理由：**配置是最容易被改的东西**。
//
// ## P2-9 为什么值得管
//
// `post.deltaMode` 写了却没人读 = 排错时看不到「这帖为什么被判成有新增」；
// 而未使用的 import 会让读者以为这里有额外副作用（实际没有）。
//
// 跑：node scripts/test-post-gates.mjs

import { readFileSync } from 'node:fs';
import { canPostIn, markHumanOwned } from './lib/post-stop.mjs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const collectSrc = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
// ⚠️ 不能对 collect.mjs 用「整段正则剥注释」：文件里有 `/*` 字面量（正则/字符串），
//    贪婪匹配会吞掉几十 KB 真实代码（实测 raw 118603 → 剥完只有 67240，`post.deltaMode =` 被吃掉）。
//    改成**按行过滤**：跳过 trim 后以 // 或 * 或 /* 开头的行。注释里的说明文字不算代码。
const stripComments = (s) =>
  s
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');

// ── 1. 行为：人工接手的帖，任何 kind 都不许发 ─────────────
console.log('\n== 1. canPostIn 对人工接手帖一律拦（旧块依赖它）==');
{
  const state = { posts: {} };
  markHumanOwned(state, 'P1', { by: '人工版主', why: '人工版主已接手' });
  for (const kind of ['praise', 'share', 'comfort', 'proactive', 'chat', 'interact', 'summon', 'answer', 'refuse']) {
    const g = canPostIn(state, 'P1', { kind });
    t(`人工接手 → ${kind} 被拦`, g.ok === false, JSON.stringify(g));
  }
  t('拦截原因带出 scope=human', canPostIn(state, 'P1', { kind: 'praise' }).scope === 'human');
}

// ── 2. P2-11：三处旧块都接了 canPostIn ────────────────────
console.log('\n== 2. 旧内核块都过全闸（P2-11）==');
{
  const code = stripComments(collectSrc);
  t('★ 定义了统一闸 postGateOk', /const postGateOk\s*=/.test(code));
  t('postGateOk 内部用 canPostIn', /const postGateOk[\s\S]{0,300}?canPostIn\(/.test(code));

  // 三个旧块的关键过滤行必须带 postGateOk
  t('★ 夸奖旧块（praisables）带闸', /praisables[\s\S]{0,300}?postGateOk\(r,\s*'praise'\)/.test(code));
  t('★ 夸码旧块（codeShares）带闸', /codeShares[\s\S]{0,600}?postGateOk\(r,\s*'praise'\)/.test(code));
  t('★ 互动旧块（interactAll）带闸', /interactAll[\s\S]{0,400}?postGateOk\(r,\s*'interact'\)/.test(code));

  // TDZ 护栏：postGateOk 必须在第一个使用点之前定义
  const iDef = code.indexOf('const postGateOk');
  const iFirstUse = code.indexOf('postGateOk(r,');
  t('🔴 postGateOk 定义在使用之前（const 有 TDZ，否则 ReferenceError）', iDef > 0 && iDef < iFirstUse,
    `def=${iDef} use=${iFirstUse}`);

  // 导入确实存在
  t('collect 导入了 canPostIn', /import \{ canPostIn \} from '\.\/lib\/post-stop\.mjs'/.test(code));
}

// ── 3. P2-9：deltaMode 不再「只写不读」────────────────────
console.log('\n== 3. deltaMode 有人读了（P2-9）==');
{
  const code = stripComments(collectSrc);
  t('仍然写入 post.deltaMode', /post\.deltaMode\s*=/.test(code));
  t('★ 带进逐帖结果 rec（所以有消费者）', /deltaMode:\s*post\.deltaMode/.test(code));
  // newPlayerComments 同理：别只写不读
  t('newPlayerComments 也带进 rec', /newPlayerComments:\s*Number\.isFinite\(post\.newPlayerComments\)/.test(code));
}

// ── 4. P2-9：self-heal 无未使用导入 ───────────────────────
console.log('\n== 4. self-heal 无未使用导入（P2-9）==');
{
  const src = readFileSync(new URL('./lib/self-heal.mjs', import.meta.url), 'utf8');
  const body = stripComments(src);
  // 抽出所有 import 的具名符号
  const names = new Set();
  for (const m of body.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
    for (const part of m[1].split(',')) {
      const n = part.trim().split(/\s+as\s+/).pop().trim();
      if (n) names.add(n);
    }
  }
  t('抽到了导入符号', names.size > 5, String(names.size));
  const unused = [];
  for (const n of names) {
    // 出现次数 > 1 = 除了 import 行还有使用
    const cnt = (body.match(new RegExp(`\\b${n}\\b`, 'g')) || []).length;
    if (cnt <= 1) unused.push(n);
  }
  t('★ 没有未使用的导入', unused.length === 0, unused.join(','));
  // 本轮删掉的那三个不许回来
  for (const n of ['markHandled', 'ensureDeltaTable', 'isHumanOwned']) {
    t(`已删除的未使用导入 ${n} 没回来`, !new RegExp(`import[^;]*\\b${n}\\b[^;]*from`).test(body));
  }
}

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);