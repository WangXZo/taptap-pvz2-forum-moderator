// 巡检报告（2026-11-27）—— **证据留痕，不是交人工的出口**
//
// 大哥定论：「可以写报告，但不是为了写报告，请自行处理不要给人工。要自治。」
//
// 所以这份报告的作用是：
//   · 事后追溯（给大哥看系统自己做了什么）
//   · 统计通知通道漏报率（判断主通道是否健康）
//   · **不是待办清单** —— 三类发现都已经在巡检里自动处理完了
//
// 报告结构：
//   ① 漏接 → 已自动处理（附通知验证结论）
//   ② 说错 → 已自动处理（四分支）
//   ③ 该收手 → 已标记
//   ④ 通知通道漏报统计

import { mkdir, writeFile, appendFile, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';

/** 今天的报告路径 */
export function reportPath(dir, date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const d = `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
  return join(dir, `巡检-${d}.md`);
}

/** 「通知验证」结论的标签 */
const VERDICT_LABEL = {
  reply: '✅ 已自动补发',
  too_new: '⏳ 太新，等通知通道',
  too_old: '🗄 太旧，仅留证据',
  gated: '⛔ 被停发闸拦住',
  stuck: '⚠️ 通知已到但处理卡住',
  notify_missed: '⚠️ 通知漏报',
  // ★ 2026-11-30 补：这两个是 v2.8.0 之后新增的判定，
  //   没标签的话报告会直接显示英文 verdict（kind_skipped / observe_only）→ 读不懂
  kind_skipped: '🚫 不在补发范围（按 kind 分流）',
  observe_only: '👀 仅记录（自愈开关关闭）',
};

/**
 * 把一轮巡检写进当天的报告（追加式）
 *
 * @param {object} o
 * @param {string} o.dir 报告目录（config.paths.reportsDir）
 * @param {object} o.result inspectPost 的结果 + 处置结果
 * @param {object} o.post 帖子信息 {id, title, url}
 * @param {'observe'|'auto'} [o.mode] 'observe'=D1/D2 只判定不执行；'auto'=D3 全自治
 * @param {Date} [o.date]
 */
export async function appendInspectReport({ dir, result, post, mode = 'observe', date = new Date() }) {
  if (!dir) return null;
  const file = reportPath(dir, date);
  await mkdir(dirname(file), { recursive: true });

  // 首次创建：写表头
  let exists = true;
  try {
    await readFile(file, 'utf8');
  } catch {
    exists = false;
  }
  if (!exists) {
    // ★ 2026-12-04：表头**按档位**写。
    //   旧文案硬编码「三类发现都已在巡检里自动处理完毕」—— 那是 D3 的行为。
    //   D2 档下一条都没执行（collect.mjs 日志明写「只判定不执行」），
    //   表头写「已处理完毕」= **假话**，人会以为当天零发现或已闭环。
    const auto = mode === 'auto';
    const head = [
      `# 巡检报告 · ${date.toLocaleDateString('zh-CN')}`,
      '',
      '> 本报告是**证据留痕**，不是待办清单。',
      auto
        ? '> 当前档位 **D3（全自治）**：三类发现都已在巡检里自动处理完毕。'
        : '> 当前档位 **D1/D2（只判定不执行）**：发现会记在这里，**本档不自动处理**（D3 才动手）。',
      '> 判定口径：漏回→通知验证→补发；说错→四分支；该收手→标记。详见 `playbook/答疑库治理.md`。',
      '',
      '',
    ].join('\n');
    await writeFile(file, head, 'utf8');
  }

  const L = [];
  const title = String(post?.title || '').slice(0, 24) || post?.id || '';
  const link = post?.url || `https://www.taptap.cn/moment/${post?.id}`;

  // ① 漏接
  for (const m of result?.missed || []) {
    const label = VERDICT_LABEL[m.verdict] || m.verdict;
    L.push(
      `- **${label}** 《${title}》 ${m.author || '玩家'}：${String(m.text || '').slice(0, 40)}` +
        (m.note ? `（${m.note}）` : '')
    );
  }
  // ② 说错
  for (const w of result?.wrong || []) {
    const branch = w.branch ? `分支 ${w.branch}` : '待核实';
    const act = w.action
      ? [
          w.action.apologize ? '道歉' : null,
          w.action.discuss ? '讨论' : null,
          w.action.soften ? '降调' : null,
          w.action.stopReplying ? '停止回复' : null,
          w.action.correctLibrary ? '补库' : null,
        ]
          .filter(Boolean)
          .join('+')
      : '';
    L.push(`- **说错（${branch}）** 《${title}》 ${w.author || '玩家'}：${String(w.claim || '').slice(0, 40)}${act ? ` → ${act}` : ''}`);
  }
  // ③ 该收手
  if (result?.stop?.shouldStop) {
    L.push(`- **该收手** 《${title}》 ${result.stop.why}`);
  }
  // ④ 疑似纠正**但不成立**（假阴候选）
  //   ★ 2026-12-04 补渲染：之前只渲染 missed / wrong / stop，
  //   而 collect.mjs 的门槛里**明确带了 wrongIgnored**
  //   （注释：漏判（假阴）就藏在这一批里，只记「判出来的」永远算不出说错的真实准确率）。
  //   ⇒ 报告层是盲的：12-03 的样本有 3 条 wrong_ignored，`.md` 却是空报告（273 B）。
  //   ⇒ 人只看 .md 会以为当天零发现。
  for (const w of result?.wrongIgnored || []) {
    const tier = w.tier ? `（${w.tier} 档）` : '';
    L.push(
      `- **疑似纠正但不成立**${tier} 《${title}》 ${String(w.claim || '').slice(0, 40)}` +
        (w.why ? `（${w.why}）` : '')
    );
  }

  if (L.length) {
    await appendFile(file, `${L.join('\n')}\n`, 'utf8');
  }
  return file;
}

/**
 * 通知漏报统计：追加/更新一行汇总
 *
 * 为什么单独统计：主通道是通知。巡检能发现「通知没收到」的情况 → 说明主通道有洞。
 * 这个数字持续 >0 就要查通知接口。
 */
export async function recordNotifyHealth({ dir, checked, missed, date = new Date() }) {
  if (!dir) return null;
  const file = join(dir, `巡检-通知健康-${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}.md`);
  await mkdir(dirname(file), { recursive: true });
  let exists = true;
  try {
    await readFile(file, 'utf8');
  } catch {
    exists = false;
  }
  if (!exists) {
    await writeFile(
      file,
      '# 通知通道健康度\n\n> 巡检比对「通知收到」vs「评论里实际有」，差集 = 通知漏报。\n> 持续 >0 就要查通知接口（分页漏、纯文本 @ 不触发、接口异常）。\n\n',
      'utf8'
    );
  }
  const line = `| ${new Date().toLocaleString('zh-CN')} | ${checked} | ${missed} | ${checked ? ((missed / checked) * 100).toFixed(1) : '0.0'}% |\n`;
  await appendFile(file, line, 'utf8');
  return file;
}