// 回归：TapTap-AI 第二取数源（v8 K12 / V8-7，2026-12-08）
//
// ## 锁住的口径
//
//   1. 与 baidu-websearch **并行**（任一拿到答案都进参考资料）
//   2. **去重键按源区分**（`web:<postId>` / `tap:<postId>`）—— 否则两个源互相挡住
//   3. 🔴 **`ask` 有副作用**（TapTap 侧真实建会话、本 skill 无删除接口）
//      → 每帖 1 次（24h 去重）+ **每轮 askMaxPerRound**（默认 2）
//   4. 没装 skill → 静默跳过（返回 null，不阻塞主流程）
//   5. 没登录 → 返回**引导登录提示**，不当错误
//   6. 冲突不聚合：两个源都有答案 → 都进参考资料，交 LLM 综合（K15）
//
// ## 本测试不发任何真实请求
//
//   `lib/taptap-ai.mjs` 的入口解析可用 `DSH_TAPTAP_AI` 指向临时桩文件；
//   `ask` 的流式解析用「假 fetch」单测（不联网）。
//
// 跑：node scripts/test-taptap-ai.mjs

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const dir = await mkdtemp(join(tmpdir(), 'tapai-'));

// ── 1. 入口解析：没装 → null（静默降级）────────────────────
console.log('\n== 1. 没装 skill → 静默降级 ==');
{
  process.env.DSH_TAPTAP_AI = 'none';
  const m = await import(`./lib/taptap-ai.mjs?case=none`);
  t('禁用时 resolve 返回 null', m.resolveTaptapAiEntry() === null);
  const st = await m.taptapAiStatus();
  t('status.installed=false', st.installed === false, JSON.stringify(st));
  t('给出去哪配的提示', /DSH_TAPTAP_AI/.test(st.hint), st.hint);
  const a = await m.taptapAiAsk({ question: 'x' });
  t('★ 没装时 ask 返回 null（调用方按「没有第二源」处理）', a === null, String(a));
  const ab = await m.taptapAiAbstract({ ids: ['1'] });
  t('没装时 abstract 也返回 null', ab === null, String(ab));
}

// ── 2. 装了但没登录 → 引导提示，不算错 ─────────────────────
console.log('\n== 2. 没登录 → 引导登录 ==');
{
  // 桩：loadAuth 缺 4 项；ask 不该被调用到
  const stubPath = join(dir, 'client-noauth.mjs');
  await writeFile(
    stubPath,
    `export function loadAuth(){return {ok:false, auth:null, missing:['session','xsrf','userId','appUuid']}}\n` +
      `export function getMomentAbstracts(){throw new Error('不该被调用')}\n` +
      `export async function ask(){throw new Error('不该被调用')}\n`,
    'utf8'
  );
  process.env.DSH_TAPTAP_AI = stubPath;
  const m = await import(`./lib/taptap-ai.mjs?case=noauth`);
  const st = await m.taptapAiStatus();
  t('installed=true / authed=false', st.installed === true && st.authed === false, JSON.stringify(st));
  t('缺项列出来', ['session', 'xsrf', 'userId', 'appUuid'].every((x) => st.missing.includes(x)), JSON.stringify(st.missing));
  t('★ 提示里教怎么登录（OpenCLI / auth.json / 环境变量）', /OpenCLI|taptap-ai-auth\.json|TAPTAP_AI_/.test(st.hint), st.hint);

  const a = await m.taptapAiAsk({ question: '这关怎么过' });
  t('★ 没登录时 ask 返回 no_auth（不是抛错）', a?.ok === false && a?.reason === 'no_auth', JSON.stringify(a));
  t('★ 返回里带 hint（可直接打日志给用户看）', typeof a?.hint === 'string' && a.hint.length > 10, String(a?.hint));
  t('没登录时不真的发请求（桩里 throw 没被触发）', a?.reason === 'no_auth');
}

// ── 3. 有登录态：拿答案（桩返回）────────────────────────────
console.log('\n== 3. 登录后能取到答案 ==');
{
  const stubPath = join(dir, 'client-ok.mjs');
  await writeFile(
    stubPath,
    `export function loadAuth(){return {ok:true, auth:{session:'s',xsrf:'x',userId:'u',appUuid:'a'}, missing:[]}}\n` +
      `export function getMomentAbstracts(){return {ok:true, json:{data:[{abstract:'帖子摘要内容'}]}}}\n` +
      `export async function ask({question}){return {ok:true, text:'答案是先种向日葵'+question.length+'字', events:3, conversationId:'cid-1', timedOut:false}}\n`,
    'utf8'
  );
  process.env.DSH_TAPTAP_AI = stubPath;
  const m = await import(`./lib/taptap-ai.mjs?case=ok`);
  const st = await m.taptapAiStatus();
  t('authed=true', st.authed === true, JSON.stringify(st));

  const a = await m.taptapAiAsk({ question: '这关怎么过' });
  t('ask 拿到答案', a?.ok === true && a.mode === 'answer', JSON.stringify({ ok: a?.ok, mode: a?.mode }));
  t('带回 conversationId（可追溯）', a?.convId === 'cid-1', String(a?.convId));
  t('文本非空', String(a?.text || '').length > 5, String(a?.text));

  const ab = await m.taptapAiAbstract({ ids: ['123'] });
  t('abstract 能抠出文本', ab?.ok === true && /帖子摘要/.test(ab.text), JSON.stringify(ab?.text));
}

// ── 4. skill 太旧（没有 ask）→ 明确说版本旧 ────────────────
console.log('\n== 4. skill 版本过旧 ==');
{
  const stubPath = join(dir, 'client-old.mjs');
  await writeFile(
    stubPath,
    `export function loadAuth(){return {ok:true, auth:{session:'s',xsrf:'x',userId:'u',appUuid:'a'}, missing:[]}}\n`,
    'utf8'
  );
  process.env.DSH_TAPTAP_AI = stubPath;
  const m = await import(`./lib/taptap-ai.mjs?case=old`);
  const a = await m.taptapAiAsk({ question: 'x' });
  t('★ 没有 ask → reason=skill_too_old', a?.ok === false && a?.reason === 'skill_too_old', JSON.stringify(a));
  t('提示让更新 skill', /更新/.test(a?.detail || ''), a?.detail);
}

// ── 5. postSse 的 SSE 解析（假 fetch，不联网）──────────────
console.log('\n== 5. postSse 流式解析（假 fetch）==');
{
  const realFetch = globalThis.fetch;
  const frames = [
    'data: {"event_type":1,"input":[]}\n\n',
    'data: {"event_type":2,"input":[{"text":"先种"}]}\n\n',
    'data: {"event_type":2,"input":[{"text":"向日葵"}]}\n\n',
    'data: not-json\n\n',
    'data: {"event_type":3}\n\n',
  ];
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        let i = 0;
        return {
          read: async () =>
            i < frames.length ? { done: false, value: new TextEncoder().encode(frames[i++]) } : { done: true, value: undefined },
        };
      },
    },
  });
  try {
    const client = await import(new URL('../../taptap-ai/scripts/client.mjs', import.meta.url).href).catch(() => null);
    // ★ 2026-12-16：兄弟 skill 不存在时不算失败（发布产物 / CI 里本来就没有）
    if (!client) console.log('  （跳过：兄弟 skill `taptap-ai` 不在当前目录层级）');
    else t('找得到 work/taptap-ai 镜像', true);
    if (client) {
      const auth = { session: 's', xsrf: 'x', userId: 'u', appUuid: 'a' };
      const r = await client.postSse({ auth, path: '/sight/search/v1/conversation', form: { question: 'q' } });
      t('HTTP ok', r.ok === true, JSON.stringify({ ok: r.ok, status: r.status }));
      t('★ 只拼 event_type=2 的正文', r.text === '先种向日葵', JSON.stringify(r.text));
      t('坏帧被跳过、不炸', r.events === 4, String(r.events));
      t('自动生成 conversationId（uuid）', /^[0-9a-f-]{30,}$/.test(r.conversationId), r.conversationId);
      t('自动生成 messageId', /^[0-9a-f-]{30,}$/.test(r.messageId), r.messageId);

      // ★ 2026-12-10：完整性判据 —— 服务器用 `event:end` 收尾。
      //   上面这批假帧**没有** event:end，所以必须标 incomplete（有正文仍算 ok，但不完整）。
      t('★ 无 event:end → ended=false', r.ended === false, String(r.ended));
      t('★ 无 event:end → incomplete=true', r.incomplete === true, String(r.incomplete));
      t('不完整也保留已收正文', r.text === '先种向日葵', r.text);

      // ★ 2026-12-10：实测见过「HTTP 200 但流被提前掐断（1 个事件就关）」，
      //   此前无条件 ok=true → **空答案被当成功**。空流必须 ok=false。
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        body: {
          getReader() {
            let i = 0;
            const one = ['data: {"event_type":5,"input":[]}\n\n'];
            return {
              read: async () =>
                i < one.length
                  ? { done: false, value: new TextEncoder().encode(one[i++]) }
                  : { done: true, value: undefined },
            };
          },
        },
      });
      const rEmpty = await client.postSse({ auth, path: '/y', form: {} });
      t('★ 空流 → ok=false（不再假装成功）', rEmpty.ok === false, JSON.stringify({ ok: rEmpty.ok }));
      t('★ 空流 error 里带 incomplete_stream', /incomplete_stream/.test(rEmpty.error), rEmpty.error);
      t('空流不抛异常', rEmpty.events === 1, String(rEmpty.events));

      // HTTP 失败：如实带状态与片段
      globalThis.fetch = async () => ({ ok: false, status: 401, text: async () => 'unauthorized' });
      const r2 = await client.postSse({ auth, path: '/x', form: {} });
      t('★ 401 → ok=false 且带状态码', r2.ok === false && /401/.test(r2.error), r2.error);
      t('401 不抛异常', r2.status === 401, String(r2.status));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ── 6. 生产接线：并行 + 去重键按源 + ask 限频 ──────────────
console.log('\n== 6. 生产接线（静态锁）==');
{
  const src = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('★ 两个源并行（Promise.all）', /const \[wr, tr\] = await Promise\.all\(/.test(src));
  t('★ 去重键按源区分：web:<id>', /const wkey = `web:\$\{String\(post\.id\)\}`/.test(src));
  t('★ 去重键按源区分：tap:<id>', /const tkey = `tap:\$\{String\(post\.id\)\}`/.test(src));
  t('兼容老的单键（不丢历史去重）', /state\.webSearched\?\.\[String\(post\.id\)\]/.test(src));
  t('★ ask 每轮上限来自配置', /tapAiAskCap = Number\(config\.taptapAi\?\.askMaxPerRound \?\? 2\)/.test(src));
  t('★ 每轮计数归零', /__tapAskRound = 0;/.test(src));
  t('★ 超额度时不发问（只记日志）', /发问额度用完/.test(src));
  t('★ 两个源的答案都进参考资料（不聚合）', /notes\.push\(tr\.text\)/.test(src) && /notes\.join\('\\n\\n---\\n\\n'\)/.test(src));
  t('第二源单独记账（可排查）', /post\.taptapAi = \{/.test(src));
  t('配置默认开（enabled === true）', /config\.taptapAi\?\.enabled === true/.test(src));

  const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
  t('config.json 有 taptapAi 且默认开', cfg.taptapAi?.enabled === true, JSON.stringify(cfg.taptapAi));
  t('每轮上限默认 2', Number(cfg.taptapAi?.askMaxPerRound) === 2, String(cfg.taptapAi?.askMaxPerRound));

  const schema = JSON.parse(readFileSync(new URL('./config/schema.json', import.meta.url), 'utf8'));
  // ⚠️ schema 用的是 `groups`（不是 JSON-Schema 的 `properties`）
  t('schema 有 taptapAi 分组', Boolean(schema.groups?.taptapAi), Object.keys(schema.groups || {}).slice(0, 5).join(','));
  for (const k of ['enabled', 'allowAsk', 'askMaxPerRound', 'timeoutMs']) {
    t(`schema 字段 ${k}`, Boolean(schema.groups?.taptapAi?.fields?.[k]));
  }
}

// ── 7. 🔴 限频归调用方：skill 本体与适配层都不许有限流 ──────────
console.log('\n== 7. 限频只在调用方（skill 本体不限制）==');
{
  // ★ 2026-12-16：**兄弟 skill 不在时跳过这一组**。
  //   这里要检查的是另一个 skill（`taptap-ai`）的源码，路径是 `../../taptap-ai/`。
  //   本仓库是**发布产物**，别人 clone 下来 / CI 跑的时候根本没有那个目录
  //   → 原来直接 readFileSync 会 ENOENT 把整套测试带崩（CI 一直红）。 
  //   「跨仓库的纪律检查」只在同工作区开发环境才有意义，缺目录就跳过，不算失败。
  let clientSrc = '';
  try {
    clientSrc = readFileSync(new URL('../../taptap-ai/scripts/client.mjs', import.meta.url), 'utf8');
  } catch {
    clientSrc = '';
  }
  if (!clientSrc) console.log('  （跳过：兄弟 skill `taptap-ai` 不在当前目录层级 —— 这组检查只在本工作区开发时生效）');
  // 去掉注释再看，避免「说明文字里提到 rateLimit」误判
  const code = (s) => s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const clientCode = code(clientSrc);
  if (clientSrc) {
    t('🔴 taptap-ai 本体无 rateLimit', !/rateLimit|rate_limit/i.test(clientCode));
    t('🔴 taptap-ai 本体无 quota/配额计数', !/quota|配额|maxPerRound/i.test(clientCode));
    t('🔴 taptap-ai 本体无最小间隔', !/minInterval|minGapMs|sleep\(/i.test(clientCode));
    t('ask 只有 timeout（超时不是限流）', /timeoutMs/.test(clientCode));
  }

  const adapterSrc = readFileSync(new URL('./lib/taptap-ai.mjs', import.meta.url), 'utf8');
  const adapterCode = code(adapterSrc);
  t('🔴 适配层也不做限频', !/rateLimit|quota|maxPerRound|minInterval/i.test(adapterCode));

  // 限频只在真正的调用方 collect.mjs
  const collectSrc = readFileSync(new URL('./collect.mjs', import.meta.url), 'utf8');
  t('★ 每轮上限在 collect（调用方）', /askMaxPerRound/.test(collectSrc));
  t('★ 每帖 1 次靠调用方的 24h 去重', /const tkey = `tap:/.test(collectSrc) && /24 \* 3600 \* 1000/.test(collectSrc));
  t('★ 超额度时**不调用** ask（日志说明）', /发问额度用完/.test(collectSrc));
}

delete process.env.DSH_TAPTAP_AI;
await rm(dir, { recursive: true, force: true });

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);
