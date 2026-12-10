// 准绳 §十「计划任务：schedule.ps1 注册 qa-merge --schedule（02:00~05:00 随机时刻 + 幂等锁）」的验收
// （2026-11-27 · P1-9）
//
// ⚠️ 为什么是**静态断言**而不是真的装一个计划任务：
//   ① 验收跑在沙盒/CI 里，没有权限也没有意义去改宿主的计划任务表；
//   ② `qa-merge --schedule` 真跑会写答疑库 + 走 git/gh，不是只读操作。
//   所以这里锁的是「**契约**」：
//     · schedule.ps1 注册的任务名、窗口、频率、幂等做法（注册前先 Unregister）
//     · qa-merge.mjs 的 --schedule 语义（没到点退出 / 今天跑过就跳过 / 时刻按日期算，不掷随机）
//   手工验一次的步骤写在报告里（`-Action install` → `-Action status` 应只看到 1 个合并任务）。
//
// 跑：node scripts/test-qa-merge-schedule.mjs

import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const ps1 = read('./schedule.ps1');
const merge = read('./qa-merge.mjs');

let passed = 0;
let failed = 0;
function t(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${extra ? `  ${extra}` : ''}`);
  }
}

console.log('\n== ① schedule.ps1：注册了「答疑库合并」任务 ==');
{
  t('有独立的合并任务名参数', /\[string\]\$MergeTaskName\s*=\s*'TapTap-PVZ2-答疑库合并'/.test(ps1));
  t('窗口起始 = 02 点', /\[int\]\$MergeFromHour\s*=\s*2\b/.test(ps1));
  t('窗口结束 = 05 点', /\[int\]\$MergeToHour\s*=\s*5\b/.test(ps1));
  t('呼叫间隔 = 30 分钟', /\[int\]\$MergeIntervalMinutes\s*=\s*30\b/.test(ps1));
  t('登记的目标脚本是 qa-merge.mjs', /qa-merge\.mjs/.test(ps1));
  // 注意：`$mergeScript = ...qa-merge.mjs` 与 `--schedule` 之间隔着几十行（日志/动作构造），
  //  不能用固定窗口正则，直接取 Install-MergeTask 整段来判
  const iFn = ps1.indexOf('function Install-MergeTask');
  const segFn = ps1.slice(iFn, ps1.indexOf('function Uninstall-MergeTask'));
  t('安装函数里真的把 --schedule 传给了它', /--schedule/.test(segFn));
  t('安装函数里同时带 --apply（否则只演练不合并，且锁文件也不写）', /--apply/.test(segFn));

  // ★ 2026-12-04 修（真 bug）：`$at` **从来没定义过** ——
  //   整个 schedule.ps1 只有 XML 模板那一行用到 `$at`，没有赋值。
  //   PS 5.1 对 `$null.ToString(...)` 抛
  //   「You cannot call a method on a null-valued expression」，
  //   而脚本头部 `$ErrorActionPreference='Stop'` → **整个 Install-MergeTask 抛错**
  //   → 手册里的「方式 A（推荐）」**根本装不上**。
  //   （实机跑的那份是按「方式 B（图形界面）」手工建的，所以这 bug 一直没暴露。）
  {
    const atDef = /\$at\s*=\s*\(Get-Date\)\.Date\.AddHours\(\$MergeFromHour\)/.test(segFn);
    t('★ `$at` 在安装函数段内有定义（方式 A 装得上）', atDef);
    // 用到 $at 的地方必须在定义之后
    const iAtUse = segFn.indexOf('$at.ToString');
    const iAtDef = segFn.search(/\$at\s*=\s*\(Get-Date\)/);
    t('★ `$at` 的使用在定义之后', iAtDef >= 0 && iAtUse > iAtDef, `def=${iAtDef} use=${iAtUse}`);
  }

  // ★ 2026-12-04：PS 5.1 的隐形杀手 —— **.ps1 必须带 UTF-8 BOM**
  //   没有 BOM 时 PS 5.1 按 ANSI 解析 → 中文注释里的字符被拆成语法符号
  //   → 整份脚本解析失败（实测 9 处语法错误，且是**静默**的：编辑工具改完看着没问题）。
  {
    const bytes = readFileSync(new URL('./schedule.ps1', import.meta.url));
    const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    t('★ schedule.ps1 带 UTF-8 BOM（PS 5.1 否则按 ANSI 解析中文 → 语法崩）', hasBom,
      `前3字节=${bytes[0]},${bytes[1]},${bytes[2]}`);
  }

  // ★★ 2026-12-08（P0-3）：**写 Unicode 读 UTF8 的编码错配**
  //   原来 `[System.IO.File]::WriteAllText($xmlFile, $xml, Encoding::Unicode)`
  //   然后 `Get-Content $xmlFile -Raw -Encoding UTF8` → 读回来是乱码 → `-Xml` 拿坏内容 → 注册失败。
  //   现在必须**从内存变量 $xml 直接注册**，不许再经文件转手。
  {
    const iWrite = ps1.indexOf('WriteAllText($xmlFile, $xml');
    const iTail = ps1.indexOf('function Uninstall-MergeTask');
    const seg = iWrite >= 0 ? ps1.slice(iWrite, iTail > iWrite ? iTail : undefined) : '';
    t('★ 注册不再从 UTF-16 文件读（-Xml 直接吃内存变量 $xml）',
      /Register-ScheduledTask\s+-TaskName\s+\$MergeTaskName\s+-Xml\s+\$xml\b/.test(ps1),
      '没找到 `-Xml $xml`');
    t('🔴 不再出现「Get-Content … -Encoding UTF8」去读那个 UTF-16 文件',
      // 去掉 PS 行注释再判（我的说明文字里提到过这行，不能算违规）
      !/Get-Content\s+\$xmlFile[^|]*-Encoding\s+UTF8/.test(ps1.replace(/#[^\n]*/g, '')),
      '还残留 UTF8 读 UTF-16');
    t('注册失败时会把 XML 落到 logs（便于排查）', /merge-task-failed-/.test(ps1));
    t('临时 XML 文件仍会清理（finally）', /finally[\s\S]{0,120}Remove-Item \$xmlFile/.test(seg || ps1));
  }
}

console.log('\n== ② 幂等：重复注册不会产生第二个任务 ==');
{
  // 关键：注册（Register-ScheduledTask）之前必须先 Unregister 同名任务
  const iInstall = ps1.indexOf('function Install-MergeTask');
  const iEnd = ps1.indexOf('function Uninstall-MergeTask');
  const seg = ps1.slice(iInstall, iEnd > iInstall ? iEnd : undefined);
  const iExisting = seg.indexOf('Get-ScheduledTask -TaskName $MergeTaskName');
  const iUnreg = seg.indexOf('Unregister-ScheduledTask -TaskName $MergeTaskName');
  const iReg = seg.indexOf('Register-ScheduledTask -TaskName $MergeTaskName');
  t('先查同名任务', iExisting > 0, `idx=${iExisting}`);
  t('注册前先卸旧任务（幂等锁）', iUnreg > 0 && iUnreg < iReg, `unreg=${iUnreg} reg=${iReg}`);
  t('同名任务名复用同一个变量（不会拼出第二个名字）', (seg.match(/Register-ScheduledTask -TaskName \$(\w+)/) || [])[1] === 'MergeTaskName');

  // ★ 2026-12-01 修正：这两条原来只认 **PowerShell API 写法**
  //   （-MultipleInstances IgnoreNew / -ExecutionTimeLimit），
  //   但注册方式已改成 **XML**（PS 5.1 上 Repetition 赋值静默失效、参数集冲突、CIM 属性缺失，
  //   三次尝试都失败 → 最终用 XML 注册才有重复触发器）。
  //   XML 里对应的是 <MultipleInstancesPolicy>IgnoreNew</...> 和 <ExecutionTimeLimit>PT30M</...>。
  //   → 测试改成**两种写法都认**：验「语义在」，不验「用哪个 API 实现的」。
  //     （锁 API 写法 = 换实现就红，但功能其实没退化。）
  const hasIgnoreNew = /-MultipleInstances\s+IgnoreNew/.test(seg) || /<MultipleInstancesPolicy>\s*IgnoreNew\s*<\/MultipleInstancesPolicy>/i.test(seg);
  const hasTimeLimit = /-ExecutionTimeLimit/.test(seg) || /<ExecutionTimeLimit>\s*PT[\d.]+\w+\s*<\/ExecutionTimeLimit>/i.test(seg);
  t('多实例策略 = IgnoreNew（不会并行跑两份）', hasIgnoreNew, hasIgnoreNew ? '' : '两种写法都没找到');
  t('有执行超时上限（避免挂死）', hasTimeLimit, hasTimeLimit ? '' : '两种写法都没找到');
}

console.log('\n== ③ qa-merge.mjs：--schedule 的语义 ==');
{
  t('支持 --schedule 开关', /has\('--schedule'\)/.test(merge));
  t('今天已跑过 → 直接跳过（每天只真跑一次）', /lock\?\.date === dateStr && lock\?\.ranAt/.test(merge));
  t('没到点 → 打印还没到并退出 0', /还没到/.test(merge) && /process\.exit\(0\)/.test(merge));
  t('窗口默认 02:00~05:00', /start:\s*'02:00'/.test(merge) && /end:\s*'05:00'/.test(merge));
  t('随机时刻由**日期做种子**算出（不掷 Math.random，跨进程一致）', /charCodeAt/.test(merge) && !/Math\.random/.test(merge));
  t('锁文件里记住当天的时刻（同一天稳定）', /scheduledMinute/.test(merge) && /lock\?\.date === dateStr/.test(merge));
  t('跑完把 ranAt 写回锁文件', /ranAt:\s*new Date\(\)\.toISOString\(\)/.test(merge));
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
if (failed) process.exitCode = 1;