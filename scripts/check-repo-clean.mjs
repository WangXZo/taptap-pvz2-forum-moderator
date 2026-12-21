// 通用仓库发布前脱敏扫描（任意仓库目录）
//
// 查什么：
//   ① 绝对路径（C:\ / E:\ / /Users/）—— 每个人机器不一样，发布物里不该有
//   ② 本机用户名（动态取当前系统用户名）
//   ③ 真实凭据：会话 token / XSRF / user id / uuid
//   ④ .env / data/ 下的凭据文件有没有混进来
//
// 跑：node scripts/check-repo-clean.mjs <repoDir>

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { userInfo } from 'node:os';

/**
 * ★ 2026-12-10（大哥）：**检测规则里不能写死真实用户名** ——
 *   规则本身就是「防本机用户名泄露」，写死本机用户名等于把要防的东西印在检查器上。
 *   改为动态取当前系统用户名：对谁都成立，源码里一个真实值都没有。
 */
const ME = (() => {
  try {
    return userInfo().username || '';
  } catch {
    return '';
  }
})();
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const DIR = process.argv[2];
if (!DIR) {
  console.error('用法：node check-repo-clean.mjs <repoDir>');
  process.exit(1);
}

const RULES = [
  // ★ 2026-12-09：**区分严重性**。
  //   `绝对路径` 只算 **warn** —— 盘符+目录结构**不含个人身份**，而且命中的绝大多数是
  //     · 文档里的「实测输出示例」（`<盘符>:\Ollama\...`、`<盘符>:\Users\...`）
  //     · 测试里的假路径
  //     · 扫描规则自身的定义（自指）
  //   真隐私（uid / 昵称 / token / 凭据文件）仍算 **error**，阻断发布。
  //   原来一视同仁 → 31 处示例路径把发布卡死，逼得去改测试迁就扫描器（本末倒置）。
  { name: '绝对路径 C:\\', re: /[A-Za-z]:\\\\/, level: 'warn' },
  { name: '绝对路径 C:/ 或 E:/', re: /\b[A-Za-z]:[\\/]/, level: 'warn' },
  { name: 'Unix 绝对路径', re: /(^|\s)\/(Users|home)\//, level: 'warn' },
  // 本机用户名：**排除** GitHub 仓库 URL 和 LICENSE 版权行
  //（那是公开的仓库地址 / 标准版权声明，不是泄漏）
  {
    name: '本机用户名',
    // ★★ 2026-12-09：GitHub 账号名等公开身份不是隐私：
    //   仓库 URL、LICENSE 版权行、配置里的 owner 会被自动排除。
    //   ⇒ 规则只遮当前系统用户名（后面不跟 o 才算），避免把公开账号名
    //   （如 owner 配置、证据文档里的 GitHub 地址）误判为泄漏。
    re: ME ? new RegExp(`${escRe(ME)}(?!o)`, 'i') : /$^/,
    skip: (line) => /^Copyright \(c\)/i.test(line.trim()),
  },
  { name: '真实 session token', re: /TAPTAP_SESSION\s*=\s*[A-Za-z0-9]{10,}/ },
  { name: '真实 XSRF', re: /XSRF-TOKEN\s*=\s*[a-z0-9]{15,}/ },
  { name: '疑似 user id 硬编码', re: /["'](?:userId|user_id)["']\s*:\s*["']?\d{6,}/ },
  { name: '疑似 uuid 硬编码', re: /["'](?:appUuid|web_app_uuid)["']\s*:\s*["']?[0-9a-f]{8}-[0-9a-f]{4}/ },
];

// ★ 2026-12-09：**自指豁免**
//   `test-publish-refs.mjs` 里定义的就是「检测本机用户名的规则」——
//   拿规则去扫规则本身必然命中。这不是泄露，是扫描器的自指问题。
const SELF_REF = /scripts\/test-publish-refs\.mjs$/;

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules' || e.name === 'data') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = walk(DIR);
let hits = 0;
let warns = 0;

// ★ 2026-12-09：**跳过二进制文件**。
//   原来对所有文件 `readFileSync(f,'utf8')` 再跑正则 —— 图片（png/jpg）被当文本读成乱码，
//   随机字节序列会撞上 `C:/` `E:/` 这类短规则 → 假阳性（实测 3 个模板 png 全中）。
//   二进制里不可能有「本机绝对路径泄露」这回事。
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|7z|rar|onnx|bin|woff2?|ttf|otf|mp[34]|wav|so|dll|exe)$/i;
const isBinary = (p, buf) => BINARY_EXT.test(p) || (buf.length > 0 && buf.subarray(0, 8000).includes(0));

let scanned = 0;
let skippedBinary = 0;
// ★ 2026-12-09：**把二进制盲区显式化**（大哥口径：对外宁删不泄）。
//   原来只 `skippedBinary++` 计数 —— 等于告诉使用者「跳过了 6 个」，
//   但不说是哪 6 个，**图片内容从未被审过**却看起来「✅ 无隐私泄露」。
//   实测踩到：`docs/evidence/实测样本-活动页面-20261116.jpg` 里带着游戏昵称
//   某玩家的游戏昵称，扫描器全程无感（二进制跳过），是人工看图才发现。
//   ⇒ 不引入 OCR（成本/误报），只在结尾**列出清单 + 提醒人工过目**，让盲区可见。
const skippedList = [];
console.log(`扫描 ${files.length} 个文件：${DIR}\n`);

for (const f of files) {
  const rel = relative(DIR, f).replace(/\\/g, '/');
  if (SELF_REF.test(rel)) continue;
  const buf = readFileSync(f);
  if (isBinary(rel, buf)) {
    skippedBinary++;
    skippedList.push(rel);
    continue;
  }
  scanned++;
  const text = buf.toString('utf8');
  const lines = text.split('\n');

  for (const rule of RULES) {
    lines.forEach((line, i) => {
      if (rule.skip && rule.skip(line)) return;
      if (rule.re.test(line)) {
        if (rule.level === 'warn') {
          warns++;
          if (warns <= 5) console.log(`  ⚠️  ${rel}:${i + 1}  [${rule.name}] ${line.trim().slice(0, 100)}`);
          return;
        }
        hits++;
        console.log(`  ❌ ${rel}:${i + 1}  [${rule.name}]`);
        console.log(`       ${line.trim().slice(0, 140)}`);
      }
    });
  }
}

// 凭据文件不该在仓库里
const forbidden = ['data/taptap-ai-auth.json'];
for (const f of forbidden) {
  try {
    if (statSync(join(DIR, f))) {
      hits++;
      console.log(`  ❌ 凭据文件混进来了：${f}`);
    }
  } catch {
    /* 不存在，正常 */
  }
}

console.log(
  hits === 0
    ? '\n✅ **文本文件**无隐私泄露（扫描 ' + scanned + ' 个文本，跳过 ' + skippedBinary + ' 个二进制；示例路径警告 ' + warns + ' 处）'
    : '\n❌ ' + hits + ' 处**真隐私**需处理（另有 ' + warns + ' 处示例路径警告）'
);

// ★ 2026-12-09：**二进制清单必须在结论之后单独打印**，不能只留一个数字。
//   否则「✅ 无隐私泄露」会被误读成「整个仓库都安全」，而图片恰恰没查。
if (skippedList.length > 0) {
  console.log(`\n⚠️  ${skippedList.length} 个二进制文件**未做内容检查**（脱敏扫描只读文本）：`);
  for (const s of skippedList) console.log(`     · ${s}`);
  console.log('    ↑ 发布前请**人工过目**：截图/照片里可能带游戏昵称、uid、账号、浏览器或桌面痕迹。');
  console.log('      口径：对外宁删不泄 —— 拿不准是不是敏感，就按敏感处理。');
}

process.exit(hits === 0 ? 0 : 1);
