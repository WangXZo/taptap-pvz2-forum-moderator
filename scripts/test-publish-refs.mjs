/**
 * test-publish-refs.mjs —— 发布产物的**引用审计**
 *
 * ## 要解决什么
 *
 * `publish-repo --check` 只查两件事：
 *   ① 已发布文件的本地 import 都在清单里（`test-publish-deps.mjs`）
 *   ② 个人信息没泄漏（uid / 好友码）
 *
 * 但**「别人 clone 下来能不能用」**还有两类问题查不到：
 *
 *   A. **引用到未发布内容** —— 文档里链到某个文件，但那个文件没进发布清单
 *      （`test-dead-links.mjs` 查 md 相对链接；这里补**代码/命令里**的引用）
 *   B. **引用到非公共资源** —— 指向本机绝对路径、私有仓库、需登录的地址
 *      → 别人照抄必然失败，但「本机点开是通的」，肉眼查不出来
 *
 * ## 实证踩到的
 *
 * 2026-12-03 发布前检查发现：
 *   · `playbook/踩坑.md`、`docs/历史/方案-初版-20261026.md` 里写了本机工作区绝对路径
 *     `<盘符>:\work\AI\deepseek-workspace\...` —— 别人没有这个目录，照抄即失败
 *     （2026-12-10 补：这行原本写的是**真实盘符**，属于「示例里带真实本机路径」的自指泄露，
 *       与 publish-repo.mjs 注释里带真实昵称是同一类问题 —— 已收敛为占位符。）
 *   · `test-signature-split.mjs` 读 `config.json` 的 `myUserId`/`teamUserIds`，
 *     而这两个字段在**发布产物里会被脱敏** → 发布产物跑 `npm test` 99/1 失败
 *     （别人 clone 下来就是红的）
 *
 * 本脚本把这两类问题**变成可执行断言**，下次不会再漏。
 *
 * 跑：node scripts/test-publish-refs.mjs            # 扫当前目录（镜像/live 模式）
 *     node scripts/test-publish-refs.mjs --repo DIR # 扫指定发布产物（严格模式）
 *
 * ## 两种模式的区别（重要）
 *
 * | | 镜像 / live | 发布产物 |
 * |---|---|---|
 * | `scripts/config.json` | **未脱敏**（运行时真源，含真实 id） | 已脱敏（`63****64`、队友列表清空） |
 * | `docs/evidence/01-facts.md` | 未脱敏 | 已脱敏 |
 *
 * 所以：
 *   · **镜像模式**要把这两个文件排除 —— 它们在发布时会被 publish-repo 处理，
 *     在镜像里看到真值是**正常的**，不是泄漏。
 *   · **发布产物模式**（`--repo`）不排除，且更严格 —— 这才是「别人 clone 下来」的真相。
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { userInfo } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = resolve(HERE, '..');

/** --repo <dir>：改扫发布产物 */
const argv = process.argv.slice(2);
const repoIdx = argv.indexOf('--repo');
const ROOT = repoIdx >= 0 && argv[repoIdx + 1] ? resolve(argv[repoIdx + 1]) : SELF;

/** 发布时会脱敏的文件（镜像模式下不算问题，发布产物里已处理） */
const DESENSITIZED_ON_PUBLISH = new Set(['scripts/config.json', 'docs/evidence/01-facts.md']);

/**
 * 豁免：**发布/审计工具自身**
 *
 * 它们的正则与注释**必须**提到「本机路径长什么样」才能工作
 * （`publish-repo.mjs` 的脱敏规则、`test-publish-refs.mjs` 的判定模式）。
 * 这类文件自指属于必要成本，不是泄漏。
 */
const SELF_EXEMPT = new Set(['scripts/publish-repo.mjs', 'scripts/test-publish-refs.mjs']);

/** 属于**其它仓库**的脚本（本仓库没有是正常的） */
const OTHER_REPO_SCRIPTS = new Set([
  'scripts/server.py',        // → image-recognition-ai-ocr 独立仓库
  'scripts/rerank_server.py', // → 本仓库有，但若将来拆走需同步更新名单
]);

/** 占位示例（不是真引用） */
const PLACEHOLDER_SCRIPTS = new Set([
  'scripts/test-xxx.mjs',
  // ★ 2026-12-16：本机临时探针（`.gitignore` 的 `probe-*.mjs` 明确排除，见 references/admin.md）。
  //   references 里教维护者在本机跑它是对的，但仓库里本来就不该有 —— 不是断链。
  'scripts/probe-dom.mjs',
]);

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

const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'reports', 'logs', '__pycache__', '.venv', 'tmp']);

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const allFiles = walk(ROOT);
const textFiles = allFiles.filter((f) => ['.md', '.mjs', '.json', '.ps1', '.cmd', '.yml', '.txt'].includes(extname(f)));

// ── ① 本机绝对路径（别人没有这个目录）──
// 判定口径：**含本机用户名**或**含工作区特征路径**才算问题。
// `~/.dsh`、`C:\Users\<你>\...`、`<npm 全局前缀>` 这类是通用写法 / 常见位置候选，放行。
  // （2026-12-10 补：这里原本写的是**具体盘符前缀**，属于「规则说明里带真实本机路径」，已换为占位符。）
// ★★ 2026-12-10（大哥）：「应使用对应变量」——**不要把本机用户名写死在检测规则里**。
//   原来这里硬编码了**本机用户名**，等于「防泄露的规则自己把要防的东西公开了」，
//   而且别人机器上用户名不同 → 规则对他们完全无效。
//   ⇒ 改为**动态取当前机器用户名**：规则对谁都成立，源码里一个真实值都没有。
const ME = (() => {
  try {
    return userInfo().username || '';
  } catch {
    return '';
  }
})();
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const ABS_PATTERNS = [
  ...(ME ? [{ name: '含本机用户名', re: new RegExp(`C:\\\\Users\\\\${escRe(ME)}\\\\`, 'i') }] : []),
  // 工作区特征路径：不绑死盘符（原来写 `[DE]`），任何盘符下的 `\work\AI\` 都算
  { name: '含本机工作区路径', re: /[A-Za-z]:\\work\\AI\\/i },
  ...(ME ? [{ name: '含本机用户目录（含用户名）', re: new RegExp(`Users[\\\\/]+${escRe(ME)}`, 'i') }] : []),
];

console.log('=== ① 不得引用本机绝对路径（别人没有这个目录）===');
{
  const hits = [];
  for (const f of textFiles) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    // 镜像模式：发布时会脱敏的文件不算问题
    if (repoIdx < 0 && DESENSITIZED_ON_PUBLISH.has(rel)) continue;
    // 工具自身（正则/注释必须提到路径形态）
    if (SELF_EXEMPT.has(rel)) continue;
    const lines = readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const p of ABS_PATTERNS) {
        if (p.re.test(line)) hits.push(`${rel}:${i + 1} [${p.name}] ${line.trim().slice(0, 90)}`);
      }
    });
  }
  t('没有本机绝对路径', hits.length === 0, hits.slice(0, 8).join(' | '));
}

// ── ② 私有 / 需登录的引用（非公共资源）──
console.log('\n=== ② 不得引用私有或需登录的资源 ===');
{
  const PRIVATE_PATTERNS = [
    { name: '私有仓库地址', re: /github\.com\/[^/\s]+\/[^/\s]+\/[^/\s]*private/i },
    { name: '内网地址', re: /\b(?:10|172|192)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/ },
    { name: '带凭据的 URL', re: /https?:\/\/[^/\s:@]+:[^/\s@]+@/ },
    { name: '带 token 的 URL', re: /https?:\/\/[^/\s]*[?&](?:access_token|api_key|token)=/i },
  ];
  const hits = [];
  for (const f of textFiles) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    const lines = readFileSync(f, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const p of PRIVATE_PATTERNS) {
        if (p.re.test(line)) hits.push(`${rel}:${i + 1} [${p.name}] ${line.trim().slice(0, 90)}`);
      }
    });
  }
  t('没有私有/需登录引用', hits.length === 0, hits.slice(0, 8).join(' | '));
}

// ── ③ 命令行引用到的脚本必须存在 ──
// 文档里写 `node scripts/xxx.mjs` → 那个文件必须在仓库里
console.log('\n=== ③ 命令里引用的脚本必须在仓库里 ===');
{
  const hits = [];
  const SCRIPT_RE = /(?:node|python|pwsh|powershell)\s+(?:--?[\w-]+\s+)*(scripts[\\/][A-Za-z0-9_\-./\\]+\.(?:mjs|js|py|ps1))/g;
  for (const f of textFiles.filter((x) => extname(x) === '.md' || extname(x) === '.ps1')) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    const text = readFileSync(f, 'utf8');
    let m;
    SCRIPT_RE.lastIndex = 0;
    while ((m = SCRIPT_RE.exec(text))) {
      const target = m[1].replace(/\\/g, '/');
      if (!existsSync(join(ROOT, target))) {
        // 属于其它仓库的脚本 / 占位示例 → 不是问题
        if (OTHER_REPO_SCRIPTS.has(target) || PLACEHOLDER_SCRIPTS.has(target)) continue;
        hits.push(`${rel} → ${target}（仓库里没有这个文件）`);
      }
    }
  }
  t('命令引用的脚本都在', hits.length === 0, hits.slice(0, 8).join(' | '));
}

// ── ④ 第三方依赖必须是公共包 ──
console.log('\n=== ④ 依赖必须是公共 npm 包 ===');
{
  const pkgPath = join(ROOT, 'package.json');
  if (!existsSync(pkgPath)) {
    t('有 package.json', false, '没有');
  } else {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const names = Object.keys(deps);
    t('依赖全是公共包（无 file:/git+/workspace: 协议）',
      names.every((n) => !/^(file:|git\+|https?:|workspace:|file:)/.test(deps[n])),
      names.map((n) => `${n}@${deps[n]}`).join(', '));
    console.log(`     （${names.length} 个依赖：${names.join(', ') || '无'}）`);
  }
}

// ── ⑤ 本机真值不得进仓库 ──
// 复刻 publish-repo 的判定口径：从 live config 取真实 id，逐文件扫
console.log('\n=== ⑤ 本机真值不得进仓库 ===');
{
  const cfgPathReal = join(ROOT, 'scripts', 'config.json');
  // ★ 2026-12-10：产物不再带真实 config.json（只带 config.example.json）。
  //   原来这里硬读 config.json → 产物模式直接 ENOENT 崩掉（实测）。
  //   没有真实配置时：真值没有比对样本，本项改为「确认确实没发真实配置」，
  //   真值扫描交给 publish-repo 的「个人信息扫描」（它手上有真 config）。
  if (!existsSync(cfgPathReal)) {
    const hasExample = existsSync(join(ROOT, 'scripts', 'config.example.json'));
    t('产物不含真实 config.json（只带 config.example.json）', hasExample, hasExample ? '' : '连 example 都没有');
    console.log('  ✓ 真值扫描由 publish-repo 的「个人信息扫描」负责（产物侧无可比对的真值）');
  }
  const cfg = existsSync(cfgPathReal) ? JSON.parse(readFileSync(cfgPathReal, 'utf8')) : {};
  const secrets = new Set(
    [cfg.myUserId, ...(cfg.teamUserIds || []), ...(cfg.teamIds || [])]
      .map((x) => String(x || '').trim())
      .filter((x) => x && !x.includes('*')) // 脱敏占位不算
  );
  const hits = [];
  if (secrets.size) {
    for (const f of textFiles) {
      const rel = relative(ROOT, f).replace(/\\/g, '/');
      // 镜像模式：config.json 是运行时真源（含真值是正常的），发布时才脱敏
      if (repoIdx < 0 && rel === 'scripts/config.json') continue;
      // 镜像模式：01-facts.md 同理（发布时脱敏）
      if (repoIdx < 0 && DESENSITIZED_ON_PUBLISH.has(rel)) continue;
      const text = readFileSync(f, 'utf8');
      for (const s of secrets) {
        if (text.includes(s)) hits.push(`${rel} 含 ${s}`);
      }
    }
  }
  t('仓库里没有本机真实 id', hits.length === 0, hits.slice(0, 8).join(' | '));
  console.log(`     （扫了 ${secrets.size} 个真实 id${repoIdx < 0 ? '；镜像模式已排除 scripts/config.json（运行时真源）' : ''}）`);
}

// ── ⑥ 发布产物必须能独立跑测试 ──
// 这是最硬的一条：别人 clone 下来 `npm test` 必须是绿的。
// 注意：脱敏会改 `myUserId`/`teamUserIds` → 任何**依赖这两个字段**的断言都会红。
// （2026-12-03 实测：test-signature-split 正是这样红的。）
console.log('\n=== ⑥ 测试不得依赖会被脱敏的字段 ===');
{
  const SUSPECT = [
    { name: 'myUserId', re: /config\.myUserId/ },
    { name: 'teamUserIds', re: /config\.teamUserIds/ },
  ];
  const hits = [];
  for (const f of allFiles.filter((x) => /^test-.*\.mjs$/.test(x.name))) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    const text = readFileSync(f, 'utf8');
    for (const s of SUSPECT) {
      // 允许「显式用 fixture 覆盖」的写法：形如 { ...config, myUserId: FIXTURE }
      const lines = text.split('\n');
      lines.forEach((line, i) => {
        if (s.re.test(line) && !/FIXTURE|fixture|fake|FAKE/.test(line)) {
          hits.push(`${rel}:${i + 1} 直接读 ${s.name}（发布产物里会被脱敏）`);
        }
      });
    }
  }
  t('测试不直接依赖脱敏字段', hits.length === 0, hits.slice(0, 8).join(' | '));
}

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');
