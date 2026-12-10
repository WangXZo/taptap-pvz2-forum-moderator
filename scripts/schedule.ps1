<#
.SYNOPSIS
  把 TapTap 答疑守护做成「登录即启动、崩溃自动重启」的计划任务（Windows）。

.DESCRIPTION
  为什么不是 Windows 服务？
    Windows 服务跑在 Session 0（隔离会话），看不到你桌面上已登录的 Chrome，
    而本工具的回复完全依赖操作真实的、已登录 TapTap 的浏览器窗口。
    → 只能做成「用户登录时运行」的计划任务。

  前提：
    1) 本机已装 opencli + 浏览器扩展，Chrome 已登录 TapTap（opencli doctor 全绿）
    2) config.json 的 myUserId 已填
    3) 机器保持登录状态（锁屏可以，注销/关机不行 —— 注销就没有桌面会话了）

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\schedule.ps1 -Action install
  powershell -ExecutionPolicy Bypass -File scripts\schedule.ps1 -Action status
  powershell -ExecutionPolicy Bypass -File scripts\schedule.ps1 -Action doctor
  powershell -ExecutionPolicy Bypass -File scripts\schedule.ps1 -Action uninstall
#>
[CmdletBinding()]
param(
  [ValidateSet('install', 'uninstall', 'status', 'doctor', 'start', 'stop')]
  [string]$Action = 'status',

  [string]$TaskName = 'TapTap-PVZ2-答疑守护',

  # 每日答疑库合并任务（准绳 §十）：02:00~05:00 每 30 分钟唤一次，
  # 由 `qa-merge --schedule` 自己决定「今天该跑的那一个随机时刻」→ 一天只真跑一次
  [string]$MergeTaskName = 'TapTap-PVZ2-答疑库合并',
  [int]$MergeFromHour = 2,
  [int]$MergeToHour = 5,
  [int]$MergeIntervalMinutes = 30,

  # 登录后延迟启动，等 Chrome / opencli daemon 起来
  [int]$DelayMinutes = 2,

  # ★ 2026-11-30 大哥定：**只装每日合并任务，不装守护任务**。
  #   守护继续手工按《人工命令说明》的「方式 A：隐藏后台」起 ——
  #   因为守护依赖桌面 Chrome 登录态，装在计划任务里出问题更难排查；
  #   而合并任务是纯 Node 脚本、每天最多跑一次、失败也无副作用 → 适合自动化。
  [switch]$MergeOnly,

  # 崩溃后重启次数与间隔
  [int]$RestartCount = 999,
  [int]$RestartMinutes = 1
)

$ErrorActionPreference = 'Stop'

$Skill   = Split-Path $PSScriptRoot -Parent          # scripts\ 的上一级 = skill 根目录
$Launcher = Join-Path $PSScriptRoot 'run-watch.cmd'
$LogFile  = Join-Path $Skill 'logs\watch.log'

function Write-Head($t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }
function Write-Ok($t)   { Write-Host "  [OK] $t" -ForegroundColor Green }
function Write-Warn2($t){ Write-Host "  [!]  $t" -ForegroundColor Yellow }
function Write-Err2($t) { Write-Host "  [X]  $t" -ForegroundColor Red }

function Resolve-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

function Show-Status {
  Write-Head "计划任务状态"
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Warn2 "任务「$TaskName」未安装。装：-Action install"
  } else {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Ok "已安装：$TaskName（状态 $($task.State)）"
    Write-Host ("     上次运行：{0}   结果：0x{1:X}   下次运行：{2}" -f $info.LastRunTime, $info.LastTaskResult, $info.NextRunTime)
    Write-Host ("     触发器：{0}" -f (($task.Triggers | ForEach-Object { $_.CimClass.CimClassName }) -join ', '))
  }

  Write-Head "进程"
  # 只认「命令行以 watch.mjs 结尾」的 node 进程。
  # 别用 -like '*watch.mjs*'：查询命令/DSH 包装进程的命令行里也含这个字样，会误报多个守护。
  $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'watch\.mjs"?\s*$' -and $_.CommandLine -notmatch 'runner\.js|Get-CimInstance' }
  if ($procs) {
    $procs | ForEach-Object { Write-Ok "watch.mjs 正在运行 PID=$($_.ProcessId)" }
    if (($procs | Measure-Object).Count -gt 1) {
      Write-Err2 "发现多个 watch.mjs 同时在跑！会重复回复，请只保留一个"
    }
  } else {
    Write-Warn2 "没有发现运行中的 watch.mjs"
  }

  Write-Head "每日合并任务"
  $mtask = Get-ScheduledTask -TaskName $MergeTaskName -ErrorAction SilentlyContinue
  if (-not $mtask) {
    Write-Warn2 "任务「$MergeTaskName」未安装。装：-Action install"
  } else {
    $minfo = Get-ScheduledTaskInfo -TaskName $MergeTaskName
    Write-Ok "已安装：$MergeTaskName（状态 $($mtask.State)）"
    Write-Host ("     上次运行：{0}   结果：0x{1:X}   下次运行：{2}" -f $minfo.LastRunTime, $minfo.LastTaskResult, $minfo.NextRunTime)
    $lock = Join-Path $Skill 'data\merge-lock.json'
    if (Test-Path $lock) {
      try {
        $j = Get-Content $lock -Raw -Encoding UTF8 | ConvertFrom-Json
        Write-Host ("     今日随机时刻：{0}   已执行：{1}" -f $j.scheduledAt, $j.done)
      } catch { Write-Warn2 "锁文件读不出来：$lock" }
    } else {
      Write-Warn2 "还没有锁文件（data\merge-lock.json）→ 第一次跑才会生成"
    }
  }

  Write-Head "日志（最后 20 行）"
  if (Test-Path $LogFile) {
    Get-Content $LogFile -Tail 20 -Encoding UTF8
  } else {
    Write-Warn2 "还没有日志：$LogFile"
  }
}

function Show-Doctor {
  Write-Head "自检"
  $node = Resolve-Node
  if ($node) { Write-Ok "node：$node" } else { Write-Err2 "找不到 node.exe" }

  $cfgPath = Join-Path $PSScriptRoot 'config.json'
  if (Test-Path $cfgPath) {
    try {
      $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ([string]::IsNullOrWhiteSpace($cfg.myUserId)) {
        Write-Err2 "config.json 里 myUserId 是空的 → 判断不了「我回过没」，会重复回"
      } else {
        Write-Ok "myUserId = $($cfg.myUserId)"
      }
      Write-Host ("     dryRun = {0}（false 才会真发）" -f $cfg.reply.dryRun)
      Write-Host ("     appId/groupId = {0}/{1}" -f $cfg.appId, $cfg.groupId)
    } catch { Write-Err2 "config.json 解析失败：$($_.Exception.Message)" }
  } else { Write-Err2 "找不到 config.json" }

  foreach ($f in @('scripts\watch.mjs', 'scripts\run-watch.cmd', 'qa\答疑库.md')) {
    if (Test-Path (Join-Path $Skill $f)) { Write-Ok "存在：$f" } else { Write-Err2 "缺失：$f" }
  }

  Write-Head "opencli"
  $oc = Get-Command opencli -ErrorAction SilentlyContinue
  if ($oc) {
    # opencli 正常退出码可能非 0（会打印「有新版本」），这里临时放开 Stop 以免抛异常
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $out = (& opencli doctor 2>&1 | Out-String)
    } catch {
      $out = "执行失败：$($_.Exception.Message)"
    } finally {
      $ErrorActionPreference = $prev
    }
    # ⚠️ doctor 输出格式变过（2026-11-12，opencli 2.0.3）：
    #    旧版纯文本 `Extension: connected`；新版 JSON `{"ok":true,"data":{"extensionConnected":true,...}}`
    #    两种都认 —— 只认旧正则会把「已连接」误报成「可能未连接」。
    $extConnected = $false
    try {
      $j = $out | ConvertFrom-Json -ErrorAction Stop
      $data = if ($j.data) { $j.data } else { $j }
      $extConnected = ($data.extensionConnected -eq $true) -or
        (@($data.profiles) | Where-Object { $_.extensionConnected -eq $true }).Count -gt 0
    } catch {
      $extConnected = ($out -match 'Extension:\s*connected')
    }
    if ($extConnected) { Write-Ok 'opencli 扩展已连接' }
    else {
      Write-Warn2 '扩展可能未连接，输出如下：'
      Write-Host ($out.Trim() | Select-Object -First 1)
      ($out -split "`n" | Select-Object -First 12) | ForEach-Object { Write-Host "     $_" }
    }
  } else {
    Write-Warn2 '没装 opencli：npm i -g @jackwener/opencli'
  }

  Write-Head "浏览器登录态提醒"
  Write-Host '  opencli 驱动的是你桌面上那个 Chrome。要求：'
  Write-Host '    · Chrome 已登录 www.taptap.cn'
  Write-Host '    · 机器保持登录（锁屏 OK，注销/关机不行）'
  Write-Host '    · 不要用「服务」方式运行（Session 0 看不到桌面 Chrome）'
}

function Install-Task {
  Write-Head "安装计划任务"

  if (-not (Test-Path $Launcher)) { throw "找不到启动器：$Launcher" }
  $node = Resolve-Node
  if (-not $node) { throw "找不到 node.exe，请先安装 Node.js" }
  # 把 node 绝对路径固定下来：计划任务的环境变量可能不完整
  Set-Content -Path (Join-Path $PSScriptRoot 'node-path.txt') -Value $node -Encoding ASCII
  Write-Ok "node 路径已固化：$node"

  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Warn2 "已存在同名任务，先卸载旧的"
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }

  $action = New-ScheduledTaskAction -Execute 'cmd.exe' `
    -Argument ('/c ""{0}""' -f $Launcher) `
    -WorkingDirectory $Skill

  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  try { $trigger.Delay = "PT$($DelayMinutes)M" } catch { Write-Warn2 "设置延迟失败，将立即启动" }

  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount $RestartCount -RestartInterval (New-TimeSpan -Minutes $RestartMinutes) `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0)

  # Interactive = 只在用户登录时运行（必须有桌面会话才能操作 Chrome）
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal `
    -Description 'TapTap 植物大战僵尸2 论坛答疑守护：每 2 分钟检查、队列逐条答疑（新到旧、不打断当前）、夸答题玩家' | Out-Null

  Write-Ok "已注册：$TaskName（登录后 $DelayMinutes 分钟启动，崩溃每 $RestartMinutes 分钟重启）"
  Write-Host "`n  立即试跑一次：powershell -ExecutionPolicy Bypass -File scripts\schedule.ps1 -Action start"
  Write-Host "  看状态：      powershell -ExecutionPolicy Bypass -File scripts\schedule.ps1 -Action status"
  Write-Host "  日志：        $LogFile"
}

function Uninstall-Task {
  Write-Head "卸载计划任务"
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Warn2 "任务不存在，跳过"; return }
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Ok "已卸载：$TaskName"
  Write-Host "  （data\state.json、qa\答疑库.md 都保留，不会被删）"
}

# ------------------------------------------------------------------
# 每日答疑库合并任务（准绳 §十「计划任务：schedule.ps1 注册 qa-merge --schedule」）
#
# 为什么这样设计：
#   · `qa-merge --schedule` 自己决定「今天该跑的那一个随机时刻」（窗口内随机，
#     锁文件 data/merge-lock.json 记住 → 同一天跨进程一致）
#   · 计划任务在 02:00~05:00 **每 30 分钟唤一次**，脚本没到点就打印「还没到 xx:xx」退出；
#     到了点就真跑，且**幂等** → 同一天跑几次结果一样（不会灌重复内容）
#   · 这样既满足「窗口内随机时刻」，又保证**一天一定会有一次**被唤到
# ------------------------------------------------------------------
function Install-MergeTask {
  Write-Head "安装每日合并任务"

  $node = Resolve-Node
  if (-not $node) { throw "找不到 node.exe，请先安装 Node.js" }
  $logDir = Join-Path $Skill 'logs'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $mergeLog = Join-Path $logDir 'merge.log'
  $mergeScript = Join-Path $Skill 'scripts\qa-merge.mjs'
  if (-not (Test-Path $mergeScript)) { throw "找不到合并脚本：$mergeScript" }

  $existing = Get-ScheduledTask -TaskName $MergeTaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Warn2 "已存在同名任务，先卸载旧的"
    Unregister-ScheduledTask -TaskName $MergeTaskName -Confirm:$false
  }

  # 用 cmd 包一层，把输出追加进 logs\merge.log（Node 自己不会写文件）
  # ★ 2026-12-01 修（真 bug）：**必须带 --apply**。
  #   `qa-merge.mjs` 默认是 dry-run（只出计划不写回），
  #   原来命令是 `--schedule`（不带 --apply）→ 就算到点也**只演练不合并**，
  #   而且因为 `process.exit(0)` 提前退出 → **锁文件也不写** → 每天都白跑。
  #   语义分工：
  #     · --schedule  调度模式：没到当天随机时刻就退出（到点才跑）
  #     · --apply     真写回（否则永远只是演练）
  #   两个一起给才对。
  $action = New-ScheduledTaskAction -Execute 'cmd.exe' `
    -Argument ('/c ""{0}" "{1}" --schedule --apply >> "{2}" 2>&1"' -f $node, $mergeScript, $mergeLog) `
    -WorkingDirectory $Skill

  # 每天从 MergeFromHour 点开始，每 MergeIntervalMinutes 分钟一次，持续到 MergeToHour 点
  # ★ 2026-12-04 修（真 bug）：`$at` **从来没定义过** ——
  #   整个文件只有下面第 299 行用到它，**没有任何赋值**。
  #   PS 5.1 对 `$null.ToString(...)` 抛「You cannot call a method on a null-valued expression」，
  #   而脚本头部 `$ErrorActionPreference='Stop'` → **整个 Install-MergeTask 抛错**
  #   → 手册《计划任务注册操作手册》里的「方式 A（推荐）」**根本装不上**。
  #   （实机上跑的那份是按「方式 B（图形界面）」手工建的，所以这个 bug 一直没暴露。）
  #   它应该是「**今天 MergeFromHour 点整**」—— StartBoundary 是日历触发的**起点**，
  #   之后的重复间隔由下面 <Repetition> 决定（PT{间隔}M × PT{时长}H）。
  $at = (Get-Date).Date.AddHours($MergeFromHour)
  # ⚠️ 2026-12-01（三次踩坑才搞定）：
  #   ① `$trigger.Repetition = New-ScheduledTaskRepetition ...` 赋值法在 PS 5.1 上**静默失败**
  #      （注册出来的任务 Repetition.Interval/Duration 都是空 → 只在 02:00 触发一次）。
  #   ② `New-ScheduledTaskTrigger -RepetitionInterval ... -RepetitionDuration ...`
  #      **参数集冲突**（AmbiguousParameterSet）→ 整个注册失败。
  #   ③ `New-CimInstance -ClassName MSFT_TaskDailyTrigger -ClientOnly` 建出来的对象
  #      **没有那些属性**（StartBoundary 设不进去）→ 又失败。
  #   → 最终用 **XML 注册**：完全绕开 CIM 类的所有坑，
  #     而且重复间隔在 XML 里就是一行 <Repetition>，可读可改可回读校验。
  $xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>TapTap PVZ2 答疑库每日合并：$MergeFromHour 点~$MergeToHour 点每 $MergeIntervalMinutes 分钟唤一次 qa-merge --schedule --apply，实际执行时刻由脚本在窗口内随机决定，幂等，一天只真跑一次</Description>
    <URI>\\$MergeTaskName</URI>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>$($at.ToString('yyyy-MM-ddTHH:mm:ss'))</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>
      <Repetition>
        <Interval>PT${MergeIntervalMinutes}M</Interval>
        <Duration>PT$($MergeToHour - $MergeFromHour)H</Duration>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$env:USERDOMAIN\$env:USERNAME</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>/c ""$node" "$mergeScript" --schedule --apply >> "$mergeLog" 2>&amp;1"</Arguments>
      <WorkingDirectory>$Skill</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@

  # XML 注册要求 UTF-16 编码
  $xmlFile = Join-Path $env:TEMP ("taptask-{0}.xml" -f ([guid]::NewGuid().ToString('N')))
  [System.IO.File]::WriteAllText($xmlFile, $xml, [System.Text.Encoding]::Unicode)
  try {
    # ★★ 2026-12-08 修（P0-3）：**写 Unicode / 读 UTF8 的编码错配**。
    #   原来 `Get-Content $xmlFile -Raw -Encoding UTF8` 去读一个 UTF-16LE 文件
    #   → 读回来是乱码（每个字节被当 UTF-8 解）→ `-Xml` 拿到坏内容 → 注册失败。
    #   这正是不管怎么装都装不上的根因。
    #
    #   现在**不经过文件**：`-Xml` 本来就吃字符串，直接把内存里的 $xml 传进去，
    #   编码错配从根上不存在。临时文件仍写（排错时能看），但**不再用它注册**。
    Register-ScheduledTask -TaskName $MergeTaskName -Xml $xml -Force | Out-Null
  } catch {
    # 注册失败时把 XML 落一份到 logs 便于排查（此时编码是 UTF-8，记事本能直接看）
    $dump = Join-Path $Skill 'logs'
    if (-not (Test-Path $dump)) { New-Item -ItemType Directory -Path $dump -Force | Out-Null }
    $dumpFile = Join-Path $dump ("merge-task-failed-{0}.xml" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
    [System.IO.File]::WriteAllText($dumpFile, $xml, (New-Object System.Text.UTF8Encoding($false)))
    Write-Err2 "注册失败：$($_.Exception.Message)"
    Write-Host "    已把任务 XML 落到：$dumpFile"
    throw
  } finally {
    Remove-Item $xmlFile -Force -ErrorAction SilentlyContinue
  }

  # ★ 回读校验：重复触发器真的生效了吗？（不校验就会出现「装好了但只在 02:00 跑一次」）
  $chk = Get-ScheduledTask -TaskName $MergeTaskName -ErrorAction SilentlyContinue
  if (-not $chk) { throw "注册后回读不到任务「$MergeTaskName」" }
  $rep = $chk.Triggers[0].Repetition
  if ($rep -and $rep.Interval -and $rep.Duration) {
    Write-Ok "重复触发已生效：每 $MergeIntervalMinutes 分钟一次，持续 $($rep.Duration)"
  } else {
    Write-Warn2 "⚠️ 重复触发器没生效 → 这个任务每天只在 $MergeFromHour 点跑一次，窗口内其余机会全丢"
    Write-Host "     手工兜底：node scripts\qa-merge.mjs --schedule --apply --now"
  }
  $cmd = (Get-ScheduledTask -TaskName $MergeTaskName).Actions[0].Arguments
  if ($cmd -like '*--apply*') {
    Write-Ok "命令带 --apply（会真写回）"
  } else {
    Write-Err2 "命令缺 --apply → 只会演练不会合并：$cmd"
  }

  Write-Ok "已注册：$MergeTaskName（$MergeFromHour 点~$MergeToHour 点，每 $MergeIntervalMinutes 分钟唤一次）"
  Write-Host "  日志：        $mergeLog"
  Write-Host "  手工试跑：    node scripts\qa-merge.mjs --status"
}

function Uninstall-MergeTask {
  Write-Head "卸载每日合并任务"
  $task = Get-ScheduledTask -TaskName $MergeTaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Warn2 "任务不存在，跳过"; return }
  Stop-ScheduledTask -TaskName $MergeTaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $MergeTaskName -Confirm:$false
  Write-Ok "已卸载：$MergeTaskName"
}

switch ($Action) {
  'install'   {
    # -MergeOnly：只装「每日答疑库合并」，守护任务不装（手工起）
    if ($MergeOnly) {
      Write-Head "只装合并任务（-MergeOnly）"
      Write-Host "  守护任务「$TaskName」**不动**（保持手工启动）"
      Install-MergeTask
    } else {
      Install-Task; Install-MergeTask
    }
  }
  'uninstall' {
    if ($MergeOnly) { Uninstall-MergeTask } else { Uninstall-Task; Uninstall-MergeTask }
  }
  'start'     {
    $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $t) { throw "任务未安装，先 -Action install" }
    Start-ScheduledTask -TaskName $TaskName
    Write-Ok "已启动：$TaskName"
    Start-Sleep -Seconds 3
    Show-Status
  }
  'stop'      {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Write-Ok "已停止：$TaskName"
  }
  'status'    { Show-Status }
  'doctor'    { Show-Doctor; Show-Status }
}
