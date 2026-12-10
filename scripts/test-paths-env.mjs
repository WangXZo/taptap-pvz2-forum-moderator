#!/usr/bin/env node
// 路径配置注入环境变量（2026-12-10 大哥口径）
//
// 「外部工具/skill 的路径统一在 config.paths 里配，**不用去代码里改**」。
// 下游适配层读的是环境变量，所以在配置加载时把 config.paths.* 注入成环境变量。
//
// 覆盖：
//   ① 目录 → 自动拼入口文件（baidu/识图/taptap-ai）
//   ② 已经是 .mjs 就原样用
//   ③ 环境变量已存在 → **不覆盖**（env 优先，便于测试打桩）
//   ④ 留空 → 不注入（走自动探测）
//   ⑤ {{SKILL}} 展开
//   ⑥ opencliMain / npmGlobalRoot 直接注入（不拼入口文件）
//   ⑦ resolveConfig 里真的被调用（集成）
//   ⑧ config.json 与 schema 不脱节
//
// 注意：本文件受 test-collect-scope.mjs 的作用域检查约束 ——
//   **不要用裸 `{ }` 块分组，也不要在不同处复用同名循环变量**，否则会被判「跨块引用」。
//   所以这里每个 case 写成独立函数、循环变量各自唯一命名。
//
// 纯离线。跑：node scripts/test-paths-env.mjs

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPathsToEnv, resolveConfig } from './lib/config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = resolve(HERE, '..');

let ok = 0;
let fail = 0;
function t(name, cond, extra = '') {
  if (cond) ok++;
  else {
    fail++;
    console.log(`  ✗ ${name}${extra ? `  → ${extra}` : ''}`);
  }
}

const ENV_KEYS = [
  'OPENCLI_MAIN',
  'NPM_GLOBAL_ROOT',
  'DSH_BAIDU_WEBSEARCH',
  'DSH_IMAGE_RECOGNITION',
  'DSH_TAPTAP_AI',
];

/** 干净的环境对象（避免被真实环境干扰） */
function freshEnv() {
  const blank = {};
  for (const envKey of ENV_KEYS) delete blank[envKey];
  return blank;
}

// ─────────────────────────── ① 目录 → 自动拼入口文件
function caseDirToEntry() {
  console.log('\n== ① 目录 → 自动拼入口文件 ==');
  const envA = freshEnv();
  const appliedA = applyPathsToEnv(
    {
      paths: {
        baiduWebsearchSkill: '/opt/skills/baidu-websearch',
        imageRecognitionSkill: '/opt/skills/image-recognition-ai-ocr',
        taptapAiSkill: '/opt/skills/taptap-ai',
      },
    },
    envA
  );
  t('注入 3 项', appliedA.length === 3, String(appliedA.length));
  t(
    'baidu → .../scripts/websearch.mjs',
    envA.DSH_BAIDU_WEBSEARCH === resolve('/opt/skills/baidu-websearch', 'scripts/websearch.mjs'),
    envA.DSH_BAIDU_WEBSEARCH
  );
  t(
    '识图 → .../scripts/index.mjs',
    envA.DSH_IMAGE_RECOGNITION === resolve('/opt/skills/image-recognition-ai-ocr', 'scripts/index.mjs'),
    envA.DSH_IMAGE_RECOGNITION
  );
  t(
    'taptap-ai → .../scripts/client.mjs',
    envA.DSH_TAPTAP_AI === resolve('/opt/skills/taptap-ai', 'scripts/client.mjs'),
    envA.DSH_TAPTAP_AI
  );
}

// ─────────────────────────── ② 已经是入口文件 → 原样用
function caseKeepEntryFile() {
  console.log('\n== ② 已经是入口文件 → 原样用 ==');
  const envB = freshEnv();
  applyPathsToEnv({ paths: { taptapAiSkill: '/x/taptap-ai/scripts/client.mjs' } }, envB);
  t('不重复拼接', envB.DSH_TAPTAP_AI === '/x/taptap-ai/scripts/client.mjs', envB.DSH_TAPTAP_AI);
}

// ─────────────────────────── ③ 环境变量优先 → 不覆盖
function caseEnvWins() {
  console.log('\n== ③ 环境变量优先 → 不覆盖 ==');
  const envC = { DSH_TAPTAP_AI: '/already/set/client.mjs' };
  const appliedC = applyPathsToEnv({ paths: { taptapAiSkill: '/other/taptap-ai' } }, envC);
  t('不覆盖已有 env', envC.DSH_TAPTAP_AI === '/already/set/client.mjs', envC.DSH_TAPTAP_AI);
  t(
    '该键不计入 applied',
    !appliedC.some((item) => item.key === 'taptapAiSkill'),
    JSON.stringify(appliedC)
  );
}

// ─────────────────────────── ④ 留空 → 不注入
function caseEmptyMeansAuto() {
  console.log('\n== ④ 留空 → 不注入（走自动探测）==');
  const envD = freshEnv();
  const appliedD = applyPathsToEnv(
    { paths: { opencliMain: '', npmGlobalRoot: '', taptapAiSkill: '   ' } },
    envD
  );
  t('不注入任何项', appliedD.length === 0, JSON.stringify(appliedD));
  t('env 仍为空', !envD.OPENCLI_MAIN && !envD.NPM_GLOBAL_ROOT && !envD.DSH_TAPTAP_AI);
}

// ─────────────────────────── ⑤ {{SKILL}} 展开
function caseSkillToken() {
  console.log('\n== ⑤ {{SKILL}} 展开 ==');
  const envE = freshEnv();
  applyPathsToEnv({ paths: { taptapAiSkill: '{{SKILL}}/skills/taptap-ai' } }, envE);
  t(
    '展开成 skill 根下的路径',
    envE.DSH_TAPTAP_AI === resolve(SKILL_ROOT, 'skills/taptap-ai', 'scripts/client.mjs'),
    envE.DSH_TAPTAP_AI
  );
  t('不再含 {{SKILL}}', !String(envE.DSH_TAPTAP_AI).includes('{{SKILL}}'), envE.DSH_TAPTAP_AI);
}

// ─────────────────────────── ⑥ 直接注入（不拼）
function caseDirectInject() {
  console.log('\n== ⑥ opencliMain / npmGlobalRoot 直接注入（不拼）==');
  const envF = freshEnv();
  applyPathsToEnv(
    { paths: { opencliMain: '/g/opencli/dist/src/main.js', npmGlobalRoot: '/g/npm' } },
    envF
  );
  t('opencliMain 原样', envF.OPENCLI_MAIN === '/g/opencli/dist/src/main.js', envF.OPENCLI_MAIN);
  t('npmGlobalRoot 原样（目录不拼）', envF.NPM_GLOBAL_ROOT === '/g/npm', envF.NPM_GLOBAL_ROOT);
}

// ─────────────────────────── ⑦ resolveConfig 集成
function caseResolveConfigIntegrates() {
  console.log('\n== ⑦ resolveConfig 里真的调用（集成）==');
  const rawG = JSON.parse(readFileSync(resolve(HERE, 'config.json'), 'utf8'));
  const savedG = {};
  for (const keySave of ENV_KEYS) {
    savedG[keySave] = process.env[keySave];
    delete process.env[keySave];
  }
  rawG.paths = { ...(rawG.paths || {}), taptapAiSkill: '{{SKILL}}/tmp-taptap-ai' };
  const cfgG = resolveConfig(rawG, { quiet: true });
  t(
    'meta.pathsInjected 有记录',
    Array.isArray(cfgG.__configMeta.pathsInjected) && cfgG.__configMeta.pathsInjected.length > 0,
    JSON.stringify(cfgG.__configMeta.pathsInjected)
  );
  t('process.env 真的被注入', Boolean(process.env.DSH_TAPTAP_AI), String(process.env.DSH_TAPTAP_AI));
  for (const keyRestore of ENV_KEYS) {
    if (savedG[keyRestore] === undefined) delete process.env[keyRestore];
    else process.env[keyRestore] = savedG[keyRestore];
  }
}

// ─────────────────────────── ⑧ config 与 schema 不脱节
function caseConfigSchemaInSync() {
  console.log('\n== ⑧ config.json 与 schema 不脱节 ==');
  const rawH = JSON.parse(readFileSync(resolve(HERE, 'config.json'), 'utf8'));
  const schH = JSON.parse(readFileSync(resolve(HERE, 'config/schema.json'), 'utf8'));
  const wantedKeys = ['opencliMain', 'npmGlobalRoot', 'baiduWebsearchSkill', 'imageRecognitionSkill', 'taptapAiSkill'];
  for (const oneKey of wantedKeys) {
    t(`config.paths 有 ${oneKey}`, Object.prototype.hasOwnProperty.call(rawH.paths || {}, oneKey));
    t(`schema.paths.fields 有 ${oneKey}`, Boolean(schH.groups?.paths?.fields?.[oneKey]));
  }
}

caseDirToEntry();
caseKeepEntryFile();
caseEnvWins();
caseEmptyMeansAuto();
caseSkillToken();
caseDirectInject();
caseResolveConfigIntegrates();
caseConfigSchemaInSync();

console.log(`\n结果：${ok} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);