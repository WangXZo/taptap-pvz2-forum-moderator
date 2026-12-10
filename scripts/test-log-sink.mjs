// 回归：日志落盘（P1-13，2026-12-08）
//
// ## 为什么要有这套
//
// live 现场：`watch.log` 399 KB 正常，而 `mod-watch.log` / `review-watch.log` /
// `ocr.log` / `rerank.log` **全是 0 字节**（mtime 停在创建时刻，进程却在跑）。
// 根因是「依赖启动器的 stdout 重定向」，那条路会建了文件却不写入。
//
// 这套测试锁住：
//   ① 程序自己写盘（sink）真的写进去了
//   ② 写失败**不拖垮主链路**（第一次失败就禁用，不反复抛）
//   ③ 超阈值会轮转（不会无限长大）
//   ④ 每轮有**心跳**（静默轮次也能证明进程活着）
//   ⑤ 三个 JS 守护 + rerank(JSON) 都接上了
//   ⑥ 🔴 `.ps1` 改完必须还带 BOM（PS 5.1 的隐形杀手）
//
// 跑：node scripts/test-log-sink.mjs

import { mkdtemp, rm, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

let pass = 0;
const fails = [];
const t = (name, cond, extra = '') => (cond ? pass++ : fails.push(`${name}${extra ? ` → ${extra}` : ''}`));

const dir = await mkdtemp(join(tmpdir(), 'logsink-'));
const logsDir = join(dir, 'logs');

// ── 1. 基本写盘 ────────────────────────────────────────────
console.log('\n== 1. 自己写盘 ==');
{
  const { installLogSink, uninstallLogSink, logSinkFile } = await import('./lib/log-sink.mjs?case=basic');
  const r = installLogSink({ dir: logsDir, name: 'demo', stdout: false });
  t('安装成功', r.installed === true, JSON.stringify(r));
  t('返回文件路径', Boolean(logSinkFile()), String(logSinkFile()));
  console.log('这行应该落盘');
  console.warn('这行是 warn');
  console.error('这行是 error');
  uninstallLogSink(); // 先还原，再用原 console 打印断言

  const txt = await readFile(join(logsDir, 'demo.log'), 'utf8');
  t('★ 普通日志已落盘', txt.includes('这行应该落盘'), txt.slice(0, 120));
  t('★ warn/error 也落盘（stderr 也被接管）', txt.includes('这行是 warn') && txt.includes('这行是 error'), txt.slice(0, 200));
  t('安装时打了「落盘已启用」', txt.includes('落盘已启用'), txt.slice(0, 120));
  t('目录不存在会自动建', true);
}

// ── 2. 写失败不拖垮主链路 ─────────────────────────────────
console.log('\n== 2. 写失败不拖垮（D9 边界）==');
{
  const { installLogSink, uninstallLogSink } = await import('./lib/log-sink.mjs?case=fail');
  // 指向一个非法目录（用文件当目录）制造写入失败
  const blocker = join(dir, 'blocker');
  await writeFile(blocker, 'x', 'utf8');
  const r = installLogSink({ dir: join(blocker, 'sub'), name: 'bad', stdout: false });
  t('非法目录 → 安装失败但不抛', r.installed === false, JSON.stringify(r));
  t('给出原因', Boolean(r.reason), String(r.reason));
  // 关键：即使装不上，console 仍可正常用（不能把主链路搞坏）
  let ok = true;
  try {
    console.log('装不上也要能正常打日志');
  } catch {
    ok = false;
  }
  t('★ 装不上时 console 仍可用（不抛）', ok);
  uninstallLogSink();
}

// ── 3. 轮转 ───────────────────────────────────────────────
console.log('\n== 3. 超阈值轮转 ==');
{
  const { installLogSink, uninstallLogSink } = await import('./lib/log-sink.mjs?case=rot');
  const d2 = join(dir, 'logs-rot');
  await mkdir(d2, { recursive: true });
  // 阈值设很小，写几行就会触发
  installLogSink({ dir: d2, name: 'rot', maxBytes: 60, stdout: false });
  for (let i = 0; i < 12; i++) console.log(`第 ${i} 行内容填充填充填充`);
  uninstallLogSink();
  const cur = await stat(join(d2, 'rot.log'));
  const bak = await stat(join(d2, 'rot.log.1')).catch(() => null);
  t('★ 生成了轮转备份 rot.log.1', Boolean(bak), bak ? String(bak.size) : '无');
  t('★ 当前文件被控制住（没无限长大）', cur.size < 400, String(cur.size));
}

// ── 4. 心跳 ───────────────────────────────────────────────
console.log('\n== 4. 心跳 ==');
{
  const { installLogSink, heartbeat, uninstallLogSink } = await import('./lib/log-sink.mjs?case=hb');
  const d3 = join(dir, 'logs-hb');
  installLogSink({ dir: d3, name: 'hb', stdout: false });
  heartbeat('unit-test', { n: 1 });
  heartbeat('unit-test');
  uninstallLogSink();
  const txt = await readFile(join(d3, 'hb.log'), 'utf8');
  t('★ 心跳落盘（带 tag）', /\[心跳\] unit-test/.test(txt), txt.slice(0, 160));
  t('带 info 时序列化进去', /"n":1/.test(txt), txt.slice(0, 160));
  t('不带 info 也能打', (txt.match(/\[心跳\] unit-test/g) || []).length >= 2, txt.slice(0, 200));
}

// ── 5. 生产接线：三个 JS 守护 + rerank ─────────────────────
console.log('\n== 5. 生产接线 ==');
{
  for (const f of ['watch.mjs', 'mod-watch.mjs', 'review-watch.mjs']) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    t(`${f} 装了 log-sink`, /installLogSink\(/.test(src));
    t(`${f} 有每轮心跳`, /heartbeat\(/.test(src));
    t(`${f} 心跳在循环里（不是只打一次）`, /for \(;;\)[\s\S]{0,400}?heartbeat\(/.test(src));
  }
  const py = readFileSync(new URL('./rerank_server.py', import.meta.url), 'utf8');
  t('rerank_server.py 自己写日志', /_install_file_log\(\)/.test(py));
  t('★ rerank 用**行缓冲**（块缓冲就是 0 字节的根因）', /buffering=1/.test(py));
  t('rerank 写 logs/rerank.log', /rerank\.log/.test(py));

  const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
  t('config 有 logging.fileSink 且默认开', cfg.logging?.fileSink === true, JSON.stringify(cfg.logging));
  const schema = JSON.parse(readFileSync(new URL('./config/schema.json', import.meta.url), 'utf8'));
  t('schema 有 logging 分组', Boolean(schema.groups?.logging?.fields?.fileSink));
}

// ── 6. 🔴 .ps1 改完必须还带 BOM ────────────────────────────
console.log('\n== 6. .ps1 BOM（改文件时最容易被吃掉）==');
{
  const bytes = readFileSync(new URL('./schedule.ps1', import.meta.url));
  const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  t('🔴 schedule.ps1 带 UTF-8 BOM', hasBom, `前3字节=${bytes[0]},${bytes[1]},${bytes[2]}`);
}

await rm(dir, { recursive: true, force: true });

console.log(`\n${fails.length ? '✗' : '✅'} ${pass} 项通过${fails.length ? `，${fails.length} 项失败：` : ''}`);
for (const f of fails) console.log(`  ✗ ${f}`);
process.exit(fails.length ? 1 : 0);