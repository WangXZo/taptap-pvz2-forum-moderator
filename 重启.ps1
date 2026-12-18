cd $env:USERPROFILE\.dsh\skills\taptap-pvz2-forum-moderator
Write-Host "------------------------开始---------------------------"

# ① 停掉现有的（按端口找最准）
foreach ($port in 45871,45872,45873,8790,8791) {
  $pids = netstat -ano | Select-String ":$port\s" |
          ForEach-Object { ($_ -split '\s+')[-1] } | Sort-Object -Unique
  foreach ($p in $pids) { if ($p -and $p -ne '0') { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue } }
}
Write-Host "1、当前助手已终止"
Start-Sleep -Seconds 3

# ② 启动 3 个守护
# ★★ 2026-12-09（P1-13）：**不要再加 `-RedirectStandardOutput` / `-RedirectStandardError`**
#    这三个程序现在**自己写日志**（`lib/log-sink.mjs` → `logs\<name>.log`，5MB 轮转 + 每轮心跳）。
#    为什么改：实测 `Start-Process -RedirectStandardOutput` 会**建了文件却一直是 0 字节**
#      （live 的 mod-watch / review-watch / ocr / rerank 连续 3 天 0 字节，而进程一直在跑），
#      违反 D9「出错必须留诊断」—— 那段时间「看日志确认状态」这件事是失效的。
#    留着重定向也无害（只会多一个 0 字节空文件），但别指望它写日志。
#    想退回旧行为：config.json 里 `logging.fileSink = false`。
foreach ($s in 'watch','mod-watch','review-watch') {
  Start-Process -FilePath "node" -ArgumentList "scripts\$s.mjs" -WorkingDirectory $PWD -WindowStyle Hidden
}
Write-Host "2、助手-主体已启动"
# ③ 启动 2 个服务
#    rerank：同样自己写日志（`rerank_server.py` 里的 `_install_file_log()`，行缓冲）
Start-Process -FilePath "python" -ArgumentList "scripts\rerank_server.py" -WorkingDirectory $PWD -WindowStyle Hidden

# 识图 skill 是**独立 skill**（有自己的仓库），不在本 skill 目录里。
# ★ 不要写成 `$PWD\skills\image-recognition-ai-ocr` —— 那是指向「skill 内副本」的旧路径，已废弃。
#   定位：优先 $env:DSH_HOME（DSH 自己的 home，可自定义），没有就回退 ~\.dsh。
#   这样不写死用户名、也不假设 .dsh 一定在用户目录下。
#   ?? OCR 服务（`server.py`）**不在本 skill 里** → 它的日志仍靠重定向，**那个 0 字节问题要在它自己的项目修**。
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$Ocr = Join-Path $DshHome 'skills\image-recognition-ai-ocr'
Start-Process -FilePath "python" -ArgumentList "scripts\server.py --port 8791 --host 127.0.0.1" `
  -WorkingDirectory $Ocr `
  -WindowStyle Hidden -RedirectStandardOutput "logs\ocr.log" -RedirectStandardError "logs\ocr.err.log"
Write-Host "3、助手-识图启动"

Start-Sleep -Seconds 3
Write-Host "---------------------助手-自检------------------------"
# ④ 验证：5 个程序「各 1 个实例」
#    这条比裸 netstat 好在能**数实例数** —— 端口被两个进程同时 LISTEN 是最隐蔽的故障
#    （Windows 下 SO_REUSEADDR 允许重复绑定，光看「有没有 LISTENING」看不出来）。
$want = [ordered]@{ 45871='答疑'; 45872='版主'; 45873='评价'; 8790='rerank'; 8791='OCR' }
foreach ($kv in $want.GetEnumerator()) {
  $x = @(netstat -ano | Select-String (":{0}\s+0\.0\.0\.0:0\s+LISTENING" -f $kv.Key))
  $state = if ($x.Count -eq 0) { 'DOWN' }
           elseif ($x.Count -gt 1) { "！双实例 PID=" + (($x | ForEach-Object { ($_ -split '\s+')[-1] }) -join ',') }
           else { 'OK PID=' + (($x[0] -split '\s+')[-1]) }
  "{0,-6} {1,-7} {2} 个实例  {3}" -f $kv.Key, $kv.Value, $x.Count, $state
}

Write-Host "------------------------结束---------------------------"
# 脚本末尾：延迟 N 秒自动退出，方便看执行输出
[int]$ExitDelaySeconds = 10   # ← 要改秒数改这里
Write-Host "退出中... ${ExitDelaySeconds} 秒后自动关闭"
Start-Sleep -Seconds $ExitDelaySeconds
exit 0