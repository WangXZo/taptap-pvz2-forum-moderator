/**
 * test-dead-links.mjs —— 发布前死链扫描
 *
 * ## 为什么要有
 *
 * `publish-repo.mjs` 只白名单同步部分文件。某个 md 链接指向**不会被发布**的路径时，
 * 本机点开是通的，GitHub 上却是死链 —— 这种错只有靠脚本查，人是查不出来的。
 *
 * ## 实测抓到过的两类
 *
 * 1. **归档时相对路径少加一层 `../`**
 *    2026-12-02 把 `docs/方案.md` 归档到 `docs/历史/方案.md` 时，
 *    **外面指向它的链接改了，它自己里面的 `../references/x.md` 没改** →
 *    解析成 `docs/references/x.md` → 19 处死链。
 *    归档这类操作**必须连文件内部的相对链接一起改**，否则等于埋雷。
 *
 * 2. **指向已删除目录的链接**
 *    识图 skill 改走独立仓库后，`README.md` 里指向 `skills/image-recognition-ai-ocr/SKILL.md`
 *    的链接在发布后必然 404（那个目录不再随包分发）。
 *
 * ## 口径：不自己维护「哪些会发布」
 *
 * 直接从 `publish-repo.mjs` 的白名单里解析 —— **单一真相源**。
 * 曾经出过两边不一致：扫描器以为 `CONTRIBUTING.md` 不发布，实际它在白名单里 → 误报。
 *
 * ## 误报处理
 *
 * 代码块（``` / ~~~ 围栏）里的内容不当链接解析 ——
 * 否则 PowerShell 的 `$_` 之类会被当成路径。
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 不扫描的目录（运行时产物 / 依赖） */
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'reports', 'logs', '__pycache__', '.venv']);

// ── 1. 从 publish-repo.mjs 解析发布白名单（单一真相源）──
function parsePublishedSet() {
  const src = readFileSync(join(ROOT, 'scripts', 'publish-repo.mjs'), 'utf8');

  const grab = (name) => {
    const i = src.indexOf(`const ${name} = [`);
    if (i < 0) return [];
    const start = src.indexOf('[', i);
    const end = src.indexOf(']', start);
    const body = src.slice(start + 1, end);
    return [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  };

  return { files: new Set(grab('DEFAULT_FILES')), dirs: grab('MIRRORED_DIRS') };
}

const { files: PUBLISHED_FILES, dirs: PUBLISHED_DIRS } = parsePublishedSet();

/** 这个相对路径（相对 skill 根）会不会被发布 */
function isPublished(rel) {
  if (PUBLISHED_FILES.has(rel)) return true;
  return PUBLISHED_DIRS.some((d) => rel.startsWith(d.replace(/\/$/, '') + '/'));
}

/**
 * 目录链接：GitHub 上渲染成该目录的文件列表，
 * **只要目录里有已发布的文件**就不是死链。
 */
function dirLinkIsLive(rel) {
  if (!existsSync(join(ROOT, rel))) return false;
  let entries = [];
  try {
    entries = readdirSync(join(ROOT, rel), { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some(
    (e) =>
      (e.isFile() || e.isDirectory()) &&
      isPublished(relative(ROOT, join(ROOT, rel, e.name)).replace(/\\/g, '/'))
  );
}

// ── 2. 收集文件 ──
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(join(dir, e.name), out);
    } else {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

// ── 3. 剥掉代码块，避免把代码当链接 ──
function stripCodeBlocks(text) {
  const lines = text.split('\n');
  let inFence = false;
  let fenceMark = '';
  return lines
    .map((line) => {
      const m = line.match(/^\s*(```+|~~~+)/);
      if (m) {
        const mark = m[1][0];
        if (!inFence) {
          inFence = true;
          fenceMark = mark;
        } else if (mark === fenceMark) {
          inFence = false;
          fenceMark = '';
        }
        return '';
      }
      return inFence ? '' : line;
    })
    .join('\n');
}

// ── 4. 扫链接 ──
const LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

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

console.log('=== ① 白名单解析 ===');
t('能从 publish-repo.mjs 解析出发布文件清单', PUBLISHED_FILES.size > 100, `size=${PUBLISHED_FILES.size}`);
t('能解析出镜像目录清单', PUBLISHED_DIRS.length > 0, JSON.stringify(PUBLISHED_DIRS));

console.log('\n=== ② 只检查「会发布」的 md ===');
const allFiles = walk(ROOT);
const publishedMd = allFiles.filter((f) => {
  const rel = relative(ROOT, f).replace(/\\/g, '/');
  return f.endsWith('.md') && isPublished(rel);
});
t('找到会发布的 md', publishedMd.length > 50, `${publishedMd.length} 个`);

console.log('\n=== ③ 相对链接检查 ===');
let checked = 0;
const broken = [];
const notPublished = [];

for (const f of publishedMd) {
  const rel = relative(ROOT, f).replace(/\\/g, '/');
  const raw = readFileSync(f, 'utf8');
  const text = stripCodeBlocks(raw);
  const rawLines = raw.split('\n');
  const strippedLines = text.split('\n');

  let m;
  LINK_RE.lastIndex = 0;
  while ((m = LINK_RE.exec(text))) {
    const target = m[1];
    if (/^(https?:|mailto:|#|data:)/i.test(target)) continue;
    const clean = target.split('#')[0];
    if (!clean) continue;
    checked++;

    const lineNo =
      rawLines.findIndex((l, i) => strippedLines[i] !== undefined && strippedLines[i].includes(target)) + 1;

    const abs = resolve(dirname(f), clean);
    if (!existsSync(abs)) {
      broken.push(`${rel}:${lineNo} → ${target}`);
      continue;
    }
    const targetRel = relative(ROOT, abs).replace(/\\/g, '/');

    // 判断「这个路径本身是不是目录」要用 stat，不能看「里面有没有子目录」
    // —— playbook/ 里全是 .md 文件，没有子目录，但它是目录链接。
    if (statSync(abs).isDirectory()) {
      if (!dirLinkIsLive(targetRel)) {
        notPublished.push(`${rel}:${lineNo} → ${targetRel}（目录里没有会发布的文件）`);
      }
      continue;
    }

    if (!isPublished(targetRel)) {
      notPublished.push(`${rel}:${lineNo} → ${targetRel}（不会发布）`);
    }
  }
}

console.log(`  扫描 ${publishedMd.length} 个 md，${checked} 条相对链接`);
t('没有「目标不存在」的死链', broken.length === 0, broken.join(' | '));
t('没有「存在但不会发布」的死链', notPublished.length === 0, notPublished.join(' | '));

console.log(`\n结果：${pass} 通过 / ${fails.length} 失败`);
if (fails.length) {
  for (const f of fails) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('全部通过 ✓');
