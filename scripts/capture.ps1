#requires -Version 5.1
<#
.SYNOPSIS
  荒野图志 · 一键采集脚本：注入采集代理 → （手动重进世界）→ adb pull → 转换 → 上传导入。

.DESCRIPTION
  把采集一键流程做成可重复执行的 PowerShell 脚本。
  整个流程中**唯一需要手动完成的步骤**是：注入成功后，回到游戏里退出当前世界并重新进入
  你的沙盒世界（全量地形 / 实体只在进入世界时由服务端下发），然后按回车。

  脚本会自动完成：
    1) 检查 Node / adb / 脚本文件；选择 adb 设备、确认游戏 PID、创建设备捕获目录；
    2) 若需要导入：检查网站服务（或 -StartServer 自动拉起）；设置 adb forward；
    3) 调用 collector/inject_lua.ts 注入 collector/bot_agent.lua（7 个监听 + 4–6 秒超时 + 自动 detach）；
    4) 等你在游戏里重进世界后，清理并 adb pull 设备 jhcap/ 到本地；
    5) 调用 collector/convert_capture.ts 转成 jh-world-v1（world_bundle.json）；
    6) POST /api/maps/import 导入并打印查看链接。

  兼容 Windows PowerShell 5.1（powershell.exe）与 PowerShell 7（pwsh）。本文件以 UTF-8 BOM 保存，
  以保证 Windows PowerShell 5.1 正确读取中文。
  运行方式（在仓库根目录或任意目录均可）：
      powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1
      powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -Help

.PARAMETER PackageName
  游戏包名，默认 com.tencent.dontstarve（别名 -Package）。

.PARAMETER AdbPath
  adb 可执行文件路径或命令名，默认 adb（PATH 中查找）。雷电模拟器示例：C:\LDPlayer\LDPlayer9\adb.exe。

.PARAMETER ServerUrl
  网站服务地址，默认 http://127.0.0.1:8765（末尾斜杠会被去掉）。

.PARAMETER FridaHost
  传给 inject_lua.ts 的 --host，默认 127.0.0.1:27042（经 adb forward 转发到设备的 27042）。
  只写主机名时端口默认 27042。

.PARAMETER FridaDevicePort
  设备上 frida-server 监听端口（adb forward 的目标端口），默认 27042。

.PARAMETER TimeoutMs
  注入超时（毫秒），默认 5000，范围 500–120000；传给 inject_lua.ts --timeout。

.PARAMETER OutputPath
  转换输出 JSON 路径，默认 world_bundle.json（相对项目根目录）。

.PARAMETER LocalCaptureDir
  本地拉取目录，默认 jhcap（相对项目根目录；拉取前会被清空重建）。

.PARAMETER RemoteCaptureDir
  设备捕获目录，默认 /sdcard/Android/data/<PackageName>/files/jhcap。

.PARAMETER Serial
  指定 adb 设备序列号（多设备时必填；单设备自动选择）。例如 emulator-5554 或 127.0.0.1:5555。

.PARAMETER SkipInject
  跳过注入步骤（假设监听已经装好、且你已经准备重进世界）；仍会等待/拉取/转换/导入。

.PARAMETER SkipPrompt
  不等待“按回车”，立即继续拉取（供自动化/测试；请自行确保重进世界已完成）。

.PARAMETER SkipImport
  只生成 world_bundle.json，不上传导入（不需要网站服务运行）。

.PARAMETER StartServer
  若网站服务不可达，自动在后台启动 `node src/server.ts`（按 ServerUrl 的 host/port 设置 HOST/PORT），
  并保持其运行；结束时打印 PID 与停止方法。默认不自动启动。

.PARAMETER Help
  打印帮助并退出。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -AdbPath "C:\LDPlayer\LDPlayer9\adb.exe" -ServerUrl http://127.0.0.1:8765
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -SkipInject -SkipPrompt -SkipImport

.NOTES
  实机链路（Frida attach / 游戏侧监听接口）未在真实模拟器/账号上验证；本脚本的设备侧假设与
  适配说明见 collector/README.md。仅用于采集你自己的账号与本地地图。
#>
[CmdletBinding()]
param(
  [Alias('Package')]
  [string]$PackageName = 'com.tencent.dontstarve',
  [string]$AdbPath = 'adb',
  [string]$ServerUrl = 'http://127.0.0.1:8765',
  [string]$FridaHost = '127.0.0.1:27042',
  [int]$FridaDevicePort = 27042,
  [int]$TimeoutMs = 5000,
  [Alias('Output')]
  [string]$OutputPath = 'world_bundle.json',
  [string]$LocalCaptureDir = 'jhcap',
  [string]$RemoteCaptureDir = '',
  [string]$Serial = '',
  [switch]$SkipInject,
  [switch]$SkipPrompt,
  [switch]$SkipImport,
  [switch]$StartServer,
  [switch]$Help
)

# ─────────────────────────────────────────────────────────────────────────────
# 帮助
# ─────────────────────────────────────────────────────────────────────────────
if ($Help) {
  Write-Host @'
荒野图志 · 一键采集脚本（scripts/capture.ps1）

用法:
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 [参数]
  pwsh -File .\scripts\capture.ps1 [参数]
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -Help

流程（唯一手动步骤是第 4 步“重进世界”）:
  1. 检查 Node / adb / 脚本；选择设备、确认游戏 PID、创建设备捕获目录 jhcap/
  2. 检查网站服务是否可达（或 -StartServer 自动拉起）；配置 adb forward
  3. 注入 collector/bot_agent.lua：注册 7 个网络消息监听（Frida 执行完立即摘钩并 detach）
  4. 【手动】回到游戏：退出当前世界，再重新进入你的沙盒世界，然后按回车
  5. adb pull 设备 jhcap/ → collector/convert_capture.ts → world_bundle.json
  6. POST /api/maps/import 导入网站，打印 #room=<玩家ID> 查看链接

常用参数:
  -PackageName <包名>       游戏包名（默认 com.tencent.dontstarve；别名 -Package）
  -AdbPath <路径>           adb 路径或命令名（默认 adb；雷电示例 C:\LDPlayer\LDPlayer9\adb.exe）
  -ServerUrl <URL>          网站地址（默认 http://127.0.0.1:8765）
  -FridaHost <host[:port]>  frida-server 地址（默认 127.0.0.1:27042；经 adb forward）
  -FridaDevicePort <端口>   设备上 frida-server 端口（默认 27042）
  -TimeoutMs <毫秒>         注入超时（默认 5000；范围 500–120000）
  -OutputPath <文件>        转换输出（默认 world_bundle.json；别名 -Output）
  -LocalCaptureDir <目录>   本地拉取目录（默认 jhcap，拉取前清空；相对项目根目录）
  -RemoteCaptureDir <目录>  设备捕获目录（默认 /sdcard/Android/data/<包名>/files/jhcap）
  -Serial <序列号>          adb 设备序列号（多设备时必填；单设备自动选择）

开关:
  -SkipInject     跳过注入（监听已装好，直接走“重进世界 → 拉取 → 转换 → 导入”）
  -SkipPrompt     不等待回车，立即继续（自动化用；请自行确保已完成重进世界）
  -SkipImport     只生成 world_bundle.json，不上传（不要求网站服务可达）
  -StartServer    网站服务不可达时自动后台启动 node src/server.ts 并保持运行
  -Help           显示本帮助

示例:
  # 标准一键流程（先另开终端 npm run start，或加 -StartServer）
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1

  # 雷电模拟器 adb 不在 PATH、网站服务未开：
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -AdbPath "C:\LDPlayer\LDPlayer9\adb.exe" -StartServer

  # 设备已 root 且 frida-server 监听 27042；多开模拟器端口不同：先 adb connect 127.0.0.1:5557 再 -Serial 127.0.0.1:5557

  # 已手动装好监听，只做拉取+转换（不导入）：
  powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -SkipInject -SkipPrompt -SkipImport

前置条件:
  * 游戏已登录并停在任意世界；已按 collector/README.md 启动 frida-server、adb forward；
  * 已装好 Node（推荐 24；Node 22.18+ 可直接运行 .ts，较低版本回退到 node_modules/tsx 或 npx tsx）；
  * 已安装可选依赖 frida@17.32.1（或按 collector/README.md 用 --emit-script + frida-tools 兜底）；
  * 网站服务已启动（npm run start），或加 -StartServer。

退出码: 0 成功；1 失败（具体原因见 [失败] 行与上方日志）。
'@
  exit 0
}

# ─────────────────────────────────────────────────────────────────────────────
# 基础设置
# ─────────────────────────────────────────────────────────────────────────────
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  # 让本机原生程序（node / adb）的 UTF-8 中文输出在 Windows PowerShell 5.1 中正确显示。
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }

$script:ProjectRoot = $null
$script:NodeExe = $null
$script:AdbExe = $null
$script:AdbSerial = $null
$script:UseNativeTs = $false
$script:TsxCliPath = ''
$script:NpxCmdPath = ''
$script:AdbTimeoutCount = 0
$pushed = $false

function Write-Banner {
  param([string]$Text)
  Write-Host ''
  Write-Host ('=' * 72) -ForegroundColor DarkCyan
  Write-Host ('  ' + $Text) -ForegroundColor Cyan
  Write-Host ('=' * 72) -ForegroundColor DarkCyan
}
function Write-Step {
  param([string]$Text)
  Write-Host ''
  Write-Host ('[' + $Text + ']') -ForegroundColor Cyan
}
function Write-Ok {
  param([string]$Text)
  Write-Host ('  [ok] ' + $Text) -ForegroundColor Green
}
function Write-Info {
  param([string]$Text)
  Write-Host ('  ' + $Text) -ForegroundColor Gray
}
function Write-WarnLine {
  param([string]$Text)
  Write-Host ('  [!] ' + $Text) -ForegroundColor Yellow
}

# 抛出中文错误（由顶层 catch 统一打印 [失败] + 提示 + 退出码 1）。
function Fail {
  param([string]$Message, [string]$Hint = '')
  $full = $Message
  if ($Hint -ne '') { $full = $Message + "`n`n处理建议：`n" + $Hint }
  throw $full
}

# 运行原生程序并实时回显（合并 stderr），返回退出码/行/文本；不因 stderr 抛错。
function Invoke-ExeStream {
  param([string]$Exe, [string[]]$Arguments)
  $lines = New-Object System.Collections.Generic.List[string]
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Exe @Arguments 2>&1 | ForEach-Object {
      $line = "$_"
      $lines.Add($line)
      Write-Host $line
    }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $old
  }
  if ($null -eq $code) { $code = -1 }
  return [pscustomobject]@{ ExitCode = [int]$code; Lines = @($lines); Text = ($lines -join "`n") }
}

# 运行 adb（自动附加 -s <Serial>）并捕获输出；AllowFailure 时不因退出码非零抛错。
function Invoke-Adb {
  param([string[]]$Arguments, [switch]$AllowFailure)
  # 初始探测（adb devices）时还没选定 Serial：不能传 "-s $null"，否则 adb 会把后面的参数错位。
  $argv = @()
  if ($null -ne $script:AdbSerial -and [string]$script:AdbSerial -ne '') { $argv += @('-s', [string]$script:AdbSerial) }
  $argv += $Arguments
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $script:AdbExe @argv 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $old
  }
  if ($null -eq $code) { $code = -1 }
  $text = (@($out) -join "`n")
  if (-not $AllowFailure -and $code -ne 0) {
    throw "adb 命令失败（exit $code）：adb $($Arguments -join ' ')`n$text"
  }
  return [pscustomobject]@{ ExitCode = [int]$code; Lines = @($out); Text = $text }
}

# 调用仓库内的 .ts 脚本：
#   Node >= 22.18 / 23.6 / 24 → node 原生类型剥离（与 package.json 的 scripts 一致）
#   较旧 Node 22.x → node node_modules/tsx/dist/cli.mjs；再不行 → npx.cmd tsx
function Invoke-TsScript {
  param([string]$RelativeScript, [string[]]$ScriptArgs)
  $scriptPath = Join-Path $script:ProjectRoot $RelativeScript
  if (-not (Test-Path -LiteralPath $scriptPath)) {
    throw "缺少脚本文件：$scriptPath（请确认在完整仓库中运行本脚本）"
  }
  if ($script:UseNativeTs) {
    $argv = @('--disable-warning=ExperimentalWarning', $scriptPath) + $ScriptArgs
    return Invoke-ExeStream -Exe $script:NodeExe -Arguments $argv
  }
  if ($script:TsxCliPath -ne '' -and (Test-Path -LiteralPath $script:TsxCliPath)) {
    $argv = @($script:TsxCliPath, $scriptPath) + $ScriptArgs
    return Invoke-ExeStream -Exe $script:NodeExe -Arguments $argv
  }
  if ($script:NpxCmdPath -ne '') {
    $argv = @('tsx', $scriptPath) + $ScriptArgs
    return Invoke-ExeStream -Exe $script:NpxCmdPath -Arguments $argv
  }
  throw "当前 Node 不支持原生 TypeScript，且未找到 tsx（node_modules/tsx 或 npx.cmd）。请升级到 Node 22.18+/24，或运行 npm install。"
}

# 网站服务健康检查（GET /api/meta）。任何异常都视为不可达。
function Test-ServerReachable {
  param([string]$BaseUrl)
  try {
    $response = Invoke-WebRequest -Uri ($BaseUrl + '/api/meta') -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
    return ($response.StatusCode -eq 200)
  } catch {
    return $false
  }
}

# 按 ServerUrl 的 host/port 在后台启动 node src/server.ts（保持运行）。
function Start-AtlasServer {
  param([string]$BaseUrl, [string]$NodeExePath, [string]$Root)
  $uri = [Uri]$BaseUrl
  $serverScript = Join-Path $Root 'src/server.ts'
  if (-not (Test-Path -LiteralPath $serverScript)) {
    throw "缺少网站服务脚本：$serverScript"
  }
  $oldPort = $env:PORT
  $oldHost = $env:HOST
  $env:PORT = [string]$uri.Port
  $env:HOST = $uri.Host
  $stamp = [DateTime]::Now.ToString('yyyyMMdd-HHmmss')
  $stdoutLog = Join-Path ([System.IO.Path]::GetTempPath()) ("jh-atlas-server-$stamp.out.log")
  $stderrLog = Join-Path ([System.IO.Path]::GetTempPath()) ("jh-atlas-server-$stamp.err.log")
  try {
    # 路径加引号，兼容含空格的目录。
    $proc = Start-Process -FilePath $NodeExePath `
      -ArgumentList @('--disable-warning=ExperimentalWarning', ('"' + $serverScript + '"')) `
      -WorkingDirectory $Root -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
  } finally {
    if ($null -eq $oldPort) { Remove-Item Env:PORT -ErrorAction SilentlyContinue } else { $env:PORT = $oldPort }
    if ($null -eq $oldHost) { Remove-Item Env:HOST -ErrorAction SilentlyContinue } else { $env:HOST = $oldHost }
  }
  return [pscustomobject]@{ Process = $proc; StdoutLog = $stdoutLog; StderrLog = $stderrLog }
}

# 解析 host[:port]（与 inject_lua.ts 的 --host 规则一致：省略端口时默认 27042）。
function Split-FridaHost {
  param([string]$Raw)
  $value = $Raw.Trim()
  if ($value -eq '') { Fail "-FridaHost 不能为空" "示例：-FridaHost 127.0.0.1:27042" }
  $name = $value
  $port = 27042
  $idx = $value.LastIndexOf(':')
  if ($idx -gt 0) {
    $portText = $value.Substring($idx + 1)
    $parsedPort = 0
    if (-not [int]::TryParse($portText, [ref]$parsedPort)) {
      Fail "-FridaHost 端口不是数字：$Raw" "示例：-FridaHost 127.0.0.1:27042"
    }
    $port = $parsedPort
    $name = $value.Substring(0, $idx).Trim('[', ']')
  }
  if ($port -lt 1 -or $port -gt 65535) { Fail "-FridaHost 端口超出范围（1–65535）：$port" "示例：-FridaHost 127.0.0.1:27042" }
  return [pscustomobject]@{ Name = $name; Port = $port }
}

# ─────────────────────────────────────────────────────────────────────────────
# 主流程
# ─────────────────────────────────────────────────────────────────────────────
$startedServerPid = $null
$startedServerLogs = $null
$exitCode = 0

try {
  $script:ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
  Push-Location -LiteralPath $script:ProjectRoot
  $pushed = $true

  Write-Banner '荒野图志 · 一键采集（唯一手动步骤：重进世界）'
  Write-Info ("项目根目录：" + $script:ProjectRoot)

  # ── 参数与前置校验 ───────────────────────────────────────────────────────
  if ($PackageName -notmatch '^[A-Za-z0-9_][A-Za-z0-9_\.]*$') {
    Fail "-PackageName 非法：$PackageName" "包名只应包含字母、数字、下划线和点；默认 com.tencent.dontstarve。"
  }
  if ($TimeoutMs -lt 500 -or $TimeoutMs -gt 120000) {
    Fail "-TimeoutMs 需在 500–120000 ms 之间（当前 $TimeoutMs）" "默认 5000；建议 5000–6000。"
  }
  if ($FridaDevicePort -lt 1 -or $FridaDevicePort -gt 65535) {
    Fail "-FridaDevicePort 超出范围（1–65535）：$FridaDevicePort" "frida-server 默认监听 27042。"
  }
  $serverBase = $ServerUrl.Trim().TrimEnd('/')
  if ($serverBase -eq '' -or $serverBase -notmatch '^https?://') {
    Fail "-ServerUrl 必须是 http:// 或 https:// 开头的地址（当前：$ServerUrl）" "示例：-ServerUrl http://127.0.0.1:8765"
  }
  try { $serverUri = [Uri]$serverBase } catch { Fail "-ServerUrl 不是合法 URL：$serverBase" "示例：-ServerUrl http://127.0.0.1:8765" }
  if ($serverUri.Host -eq '') { Fail "-ServerUrl 缺少主机名：$serverBase" "示例：-ServerUrl http://127.0.0.1:8765" }

  $frida = Split-FridaHost -Raw $FridaHost
  $remoteDir = if ($RemoteCaptureDir -ne '') { $RemoteCaptureDir } else { "/sdcard/Android/data/$PackageName/files/jhcap" }
  if ($remoteDir -notmatch '^/') {
    Fail "-RemoteCaptureDir 必须是设备上的绝对路径（当前：$remoteDir）" "默认 /sdcard/Android/data/<包名>/files/jhcap。"
  }
  if ($remoteDir -match '[\s''"]') {
    Fail "-RemoteCaptureDir 不能包含空白、单引号或双引号（当前：$remoteDir）" "请使用不含空格与引号的目录。"
  }
  $outputAbs = if ([System.IO.Path]::IsPathRooted($OutputPath)) { [System.IO.Path]::GetFullPath($OutputPath) } else { [System.IO.Path]::GetFullPath((Join-Path $script:ProjectRoot $OutputPath)) }
  $localAbs = if ([System.IO.Path]::IsPathRooted($LocalCaptureDir)) { [System.IO.Path]::GetFullPath($LocalCaptureDir) } else { [System.IO.Path]::GetFullPath((Join-Path $script:ProjectRoot $LocalCaptureDir)) }

  Write-Info ("包名=" + $PackageName + "；设备目录=" + $remoteDir + "；本地目录=" + $localAbs)
  Write-Info ("输出=" + $outputAbs + "；Frida=" + $frida.Name + ":" + $frida.Port + "；超时=" + $TimeoutMs + "ms")
  Write-Info ("网站=" + $serverBase + $(if ($SkipImport) { '（-SkipImport：不上传）' } else { '' }))

  # 必需的仓库文件
  foreach ($rel in @('collector/inject_lua.ts', 'collector/lua_inject.js', 'collector/bot_agent.lua', 'collector/convert_capture.ts')) {
    $full = Join-Path $script:ProjectRoot $rel
    if (-not (Test-Path -LiteralPath $full)) {
      Fail "缺少采集链路文件：$full" "请确认在完整仓库中运行本脚本，且 collector/ 下 4 个文件未被删除。"
    }
  }

  # Node
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($null -eq $nodeCmd) {
    Fail "未找到 Node.js（node 不在 PATH 中）。" "安装 Node.js 24 LTS（或 22.18+）并重新打开终端；npm 依赖已装好，无需再次 npm install。"
  }
  $script:NodeExe = $nodeCmd.Source
  $nodeVersionText = ''
  try {
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $nodeVersionText = ((& $script:NodeExe -p 'process.versions.node' 2>$null | Select-Object -First 1) | Out-String).Trim() } finally { $ErrorActionPreference = $old }
  } catch { $nodeVersionText = '' }
  if ($nodeVersionText -notmatch '^v?(\d+)\.(\d+)\.') {
    Fail "无法获取 Node.js 版本（node -p process.versions.node 输出：$nodeVersionText）。" "确认 node 可执行且版本 >= 22；当前 PATH 中的 node：$($script:NodeExe)"
  }
  $nodeMajor = [int]$Matches[1]
  $nodeMinor = [int]$Matches[2]
  if ($nodeMajor -lt 22) {
    Fail "Node.js 版本过低：$nodeVersionText（需要 22 及以上，推荐 24 LTS）。" "升级 Node.js 后重试；本项目使用原生 TypeScript 运行，无构建步骤。"
  }
  $script:UseNativeTs = ($nodeMajor -gt 23) -or ($nodeMajor -eq 23 -and $nodeMinor -ge 6) -or ($nodeMajor -eq 22 -and $nodeMinor -ge 18)
  $script:TsxCliPath = Join-Path $script:ProjectRoot 'node_modules\tsx\dist\cli.mjs'
  $npxCmd = Get-Command npx.cmd -ErrorAction SilentlyContinue
  if ($null -ne $npxCmd) { $script:NpxCmdPath = $npxCmd.Source }
  if (-not $script:UseNativeTs) {
    if (Test-Path -LiteralPath $script:TsxCliPath) {
      Write-WarnLine ("Node " + $nodeVersionText + " 不支持默认类型剥离，将回退用 tsx 运行 .ts 脚本。")
    } elseif ($script:NpxCmdPath -ne '') {
      Write-WarnLine ("Node " + $nodeVersionText + " 不支持默认类型剥离，将回退用 npx.cmd tsx（首次可能较慢）。")
    } else {
      Fail "Node.js $nodeVersionText 不支持原生 TypeScript，且未找到 tsx（node_modules/tsx 或 npx.cmd）。" "升级到 Node 22.18+ / 24 LTS，或在项目根目录执行 npm install 安装 devDependencies（tsx）。"
    }
  }
  Write-Ok ("Node.js " + $nodeVersionText + "（" + $(if ($script:UseNativeTs) { '原生 TypeScript' } else { 'tsx 回退' }) + "）：" + $script:NodeExe)

  # adb
  $adbResolved = ''
  if ([System.IO.Path]::IsPathRooted($AdbPath) -or $AdbPath.Contains('\') -or $AdbPath.Contains('/')) {
    if (Test-Path -LiteralPath $AdbPath -PathType Leaf) { $adbResolved = (Resolve-Path -LiteralPath $AdbPath).Path }
  } else {
    $adbCmd = Get-Command $AdbPath -ErrorAction SilentlyContinue
    if ($null -ne $adbCmd) { $adbResolved = $adbCmd.Source }
  }
  if ($adbResolved -eq '') {
    Fail ("找不到 adb：" + $AdbPath) ("1) 安装 Android platform-tools 并把 adb 加入 PATH；`n2) 或指定雷电自带的 adb，例如：-AdbPath 'C:\LDPlayer\LDPlayer9\adb.exe'；`n3) 确认模拟器已开启 ADB 调试并已 adb connect 127.0.0.1:5555。")
  }
  $script:AdbExe = $adbResolved
  Write-Ok ("adb：" + $script:AdbExe)

  # ── [1/6] 设备 / 游戏进程 / 捕获目录 ─────────────────────────────────────
  Write-Step '1/6 选择 adb 设备、确认游戏进程、创建捕获目录'
  $devResult = Invoke-Adb -Arguments @('devices') -AllowFailure
  if ($devResult.ExitCode -ne 0 -and $devResult.Text -notmatch 'List of devices attached') {
    Fail ("adb devices 执行失败（exit " + $devResult.ExitCode + "）：`n" + $devResult.Text) "确认 adb 可用且没有其它 adb 进程冲突（adb kill-server 后重试），以及模拟器 ADB 调试已开启。"
  }
  $onlineDevices = @()
  $offlineDevices = @()
  foreach ($line in $devResult.Lines) {
    if ($line -match '^(\S+)\s+device(\s|$)') { $onlineDevices += $Matches[1] }
    elseif ($line -match '^(\S+)\s+(offline|unauthorized|recovery|sideload)\b') { $offlineDevices += ($Matches[1] + '(' + $Matches[2] + ')') }
  }
  if ($Serial -ne '') {
    if ($onlineDevices -notcontains $Serial) {
      $extra = ''
      if ($offlineDevices.Count -gt 0) { $extra = "；未就绪设备：" + ($offlineDevices -join '、') }
      Fail ("指定的 -Serial '$Serial' 不在线（adb devices 可见：$(if ($onlineDevices.Count -gt 0) { $onlineDevices -join '、' } else { '无' })$extra）。") "先 adb connect 127.0.0.1:5555（雷电默认端口 5555，多开实例端口可能不同）；或去掉 -Serial 让脚本自动选择；adb devices 状态应为 device（不是 offline/unauthorized）。"
    }
    $script:AdbSerial = $Serial
  } elseif ($onlineDevices.Count -eq 1) {
    $script:AdbSerial = $onlineDevices[0]
  } elseif ($onlineDevices.Count -eq 0) {
    $extra = ''
    if ($offlineDevices.Count -gt 0) { $extra = "`n当前未就绪设备：" + ($offlineDevices -join '、') + "（offline 需重连；unauthorized 需在模拟器里允许 USB 调试）。" }
    Fail ("没有在线的 adb 设备（adb devices 未列出 device 状态）。$extra") ("1) 启动雷电模拟器 9（64 位、开启 ADB 调试）；`n2) adb connect 127.0.0.1:5555（第一个实例通常 5555；多开实例在模拟器设置里查看端口）；`n3) adb devices 应显示 emulator-5554 或 127.0.0.1:5555 为 device。")
  } else {
    Fail ("检测到多个 adb 设备：" + ($onlineDevices -join '、') + "。") "请用 -Serial <序列号> 指定运行游戏的设备（例如 -Serial 127.0.0.1:5555）。"
  }
  Write-Ok ("adb 设备：" + $script:AdbSerial)

  # 捕获目录（优先普通 mkdir；失败再尝试 su -c mkdir；最后验证）
  $mkdirResult = Invoke-Adb -Arguments @('shell', ("mkdir -p '" + $remoteDir + "'")) -AllowFailure
  $dirCheck = Invoke-Adb -Arguments @('shell', ("test -d '" + $remoteDir + "' && echo JHCAP_DIR_OK")) -AllowFailure
  if ($dirCheck.Text -notmatch 'JHCAP_DIR_OK') {
    Write-WarnLine '普通 mkdir 未生效，尝试 su -c mkdir（需要 root）...'
    $suCommand = 'su -c "mkdir -p ''' + $remoteDir + '''"'
    Invoke-Adb -Arguments @('shell', $suCommand) -AllowFailure | Out-Null
    $dirCheck = Invoke-Adb -Arguments @('shell', ("test -d '" + $remoteDir + "' && echo JHCAP_DIR_OK")) -AllowFailure
  }
  if ($dirCheck.Text -notmatch 'JHCAP_DIR_OK') {
    $diag = Invoke-Adb -Arguments @('shell', ("ls -ld '" + $remoteDir + "' 2>&1; echo ---; ls -ld '/sdcard/Android/data/" + $PackageName + "' 2>&1")) -AllowFailure
    Fail ("无法在设备上创建/访问捕获目录：" + $remoteDir + "`n" + $diag.Text + "`n（mkdir 输出：" + ($mkdirResult.Text -replace "`n", ' ') + "）") ("1) 确认 -PackageName 正确（默认 com.tencent.dontstarve）；`n2) 手动执行 adb shell mkdir -p '" + $remoteDir + "'，必要时 adb root 或 adb shell su -c ...；`n3) 确实无法写入时可用 -RemoteCaptureDir 指定设备上可写目录。")
  }
  Write-Ok ("设备捕获目录就绪：" + $remoteDir)

  # 游戏 PID（注意：不要用 $pid 变量名，它是 PowerShell 自动变量）
  $pidResult = Invoke-Adb -Arguments @('shell', ("pidof " + $PackageName)) -AllowFailure
  $pids = @()
  foreach ($token in ($pidResult.Text -split '\s+')) {
    if ($token -match '^\d+$') { $pids += $token }
  }
  if ($pids.Count -eq 0) {
    Fail ("游戏 " + $PackageName + " 未在运行（adb shell pidof 返回空）。") ("1) 在模拟器里启动游戏、登录并进入任意世界；`n2) 确认包名正确（雷电里可用 adb shell pm list packages | findstr dontstarve 查）；`n3) 重新运行本脚本。")
  }
  $gamePid = $pids[0]
  if ($pids.Count -gt 1) { Write-WarnLine ("检测到多个 PID（" + ($pids -join ', ') + "），使用第一个：" + $gamePid) }
  Write-Ok ("游戏进程 PID=" + $gamePid + "（" + $PackageName + "）")

  # ── [2/6] 网站服务 + adb forward ──────────────────────────────────────────
  Write-Step '2/6 检查网站服务与 Frida 端口转发'
  if (-not $SkipImport) {
    $reachable = Test-ServerReachable -BaseUrl $serverBase
    if (-not $reachable -and $StartServer) {
      Write-WarnLine ("网站服务不可达（" + $serverBase + "），-StartServer 已启用：正在后台启动 node src/server.ts ...")
      $started = Start-AtlasServer -BaseUrl $serverBase -NodeExePath $script:NodeExe -Root $script:ProjectRoot
      $startedServerPid = $started.Process.Id
      $startedServerLogs = $started.StderrLog
      $ready = $false
      for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-ServerReachable -BaseUrl $serverBase) { $ready = $true; break }
        if ($started.Process.HasExited) { break }
      }
      if (-not $ready) {
        $errTail = ''
        try { if (Test-Path -LiteralPath $started.StderrLog) { $errTail = (Get-Content -LiteralPath $started.StderrLog -Encoding UTF8 -Tail 20 | Out-String) } } catch { }
        try { if (-not $started.Process.HasExited) { Stop-Process -Id $started.Process.Id -Force -ErrorAction SilentlyContinue } } catch { }
        $startedServerPid = $null
        Fail ("自动启动网站服务失败（20 秒内 " + $serverBase + "/api/meta 不可达）。`n" + $errTail) ("1) 另开终端运行 npm run start 查看报错；`n2) 端口被占用时：`$env:PORT=8766; npm run start，并加 -ServerUrl http://127.0.0.1:8766；`n3) 或加 -SkipImport 只生成 world_bundle.json。")
      }
      Write-Ok ("网站服务已启动（PID " + $startedServerPid + "，保持运行）：" + $serverBase)
      Write-Info ("服务日志：" + $started.StdoutLog + " / " + $started.StderrLog)
    } elseif (-not $reachable) {
      Fail ("网站服务不可达：" + $serverBase + "/api/meta") ("1) 先另开终端在项目根目录运行 npm run start（或加 -StartServer 让本脚本自动启动）；`n2) 确认端口一致（默认 8765，可用 -ServerUrl 指定，例如 http://127.0.0.1:8766）；`n3) 如果只想生成 world_bundle.json，可加 -SkipImport 后重跑。")
    } else {
      Write-Ok ("网站服务可达：" + $serverBase + "/api/meta")
    }
  } else {
    Write-Info '-SkipImport：跳过网站服务检查与上传。'
  }

  if (-not $SkipInject) {
    $loopbackNames = @('127.0.0.1', 'localhost', '::1', '[::1]')
    if ($loopbackNames -contains $frida.Name) {
      $fwd = Invoke-Adb -Arguments @('forward', ("tcp:" + $frida.Port), ("tcp:" + $FridaDevicePort)) -AllowFailure
      if ($fwd.ExitCode -ne 0) {
        Fail ("adb forward tcp:" + $frida.Port + " tcp:" + $FridaDevicePort + " 失败：" + $fwd.Text) "确认 adb 设备在线；frida-server 需在设备上监听 27042（可 -FridaDevicePort 指定其它端口）；也可手动执行 adb forward tcp:27042 tcp:27042。"
      }
      Write-Ok ("adb forward tcp:" + $frida.Port + " → 设备 tcp:" + $FridaDevicePort)
    } else {
      Write-Info ("-FridaHost 不是本机回环地址（" + $frida.Name + "），跳过 adb forward；请确保该地址可直接访问设备上的 frida-server:" + $FridaDevicePort)
    }
  } else {
    Write-Info '-SkipInject：跳过 Frida 注入与 adb forward。'
  }

  # ── [3/6] 注入采集代理 ────────────────────────────────────────────────────
  if (-not $SkipInject) {
    Write-Step '3/6 注入采集代理（Frida 一次性执行；完成后立即摘钩并 detach）'
    $injectArgs = @(
      (Join-Path $script:ProjectRoot 'collector\bot_agent.lua'),
      '--pid', [string]$gamePid,
      '--host', ($frida.Name + ':' + $frida.Port),
      '--timeout', [string]$TimeoutMs
    )
    $inject = Invoke-TsScript -RelativeScript 'collector/inject_lua.ts' -ScriptArgs $injectArgs
    if ($inject.ExitCode -ne 0) {
      $hint = '查看上方 [inject] 日志定位原因。'
      if ($inject.ExitCode -eq 2) { $hint = '参数错误：查看上方 [参数错误] 行；可先单独运行 npx tsx collector/inject_lua.ts --help。' }
      elseif ($inject.ExitCode -eq 3) { $hint = "超时：把游戏切回前台并停在任意世界内后重试；确认 frida-server 已启动且与游戏 ABI 匹配（见 collector/README.md）；可试 -TimeoutMs 6000。" }
      elseif ($inject.ExitCode -eq 4) { $hint = "连接/设备失败：确认 frida-server 17.32.1 已启动、adb forward 成功（adb forward --list）；雷电 x86_64 的 ARM 转译需匹配 ABI 的 frida-server。" }
      elseif ($inject.ExitCode -eq 5) { $hint = "进程不存在：游戏可能重启换了 PID；重新运行本脚本（会重新 pidof）。" }
      elseif ($inject.ExitCode -eq 6) { $hint = "frida Node 绑定不可用：npm install frida@17.32.1 --save-optional；若安装失败，按上方提示用 collector/inject_lua.ts --emit-script 生成自包含脚本，再用 frida-tools 的 frida -H 127.0.0.1:27042 -p <PID> -l <bundle.js>（详见 collector/README.md）。" }
      elseif ($inject.ExitCode -eq 1) { $hint = "注入失败：若输出里 agent installed 的 4 个必需项有 false，说明 bot_agent.lua 的监听接口自动适配没命中——按 collector/README.md 把真实接口填入 bot_agent.lua 顶部 CONFIG.custom_register / CONFIG.manual_adapters 后重新注入。" }
      Fail ("注入失败（collector/inject_lua.ts 退出码 " + $inject.ExitCode + "）。") $hint
    }
    foreach ($requiredFlag in @('EnterRoomRsp', 'TileNtf', 'WorldEntsInfoNtf', 'ChangeWorld')) {
      if ($inject.Text -notmatch ($requiredFlag + '=true')) {
        Fail ("注入器返回成功，但输出里没有看到 " + $requiredFlag + "=true。") "请查看上方注入日志；确认 agent installed: 行中 4 个必需项均为 true（见 collector/README.md 的适配说明）。"
      }
    }
    if ($inject.Text -notmatch 'captured lua_State:\s*0x[0-9a-fA-F]+') {
      Write-WarnLine '注入器输出里没有匹配到 captured lua_State: 0x...；请人工确认上方日志。'
    }
    Write-Ok '采集代理安装成功：EnterRoomRsp / TileNtf / WorldEntsInfoNtf / ChangeWorld 全部 true；钩子已摘除、会话已 detach。'
  } else {
    Write-Step '3/6 跳过注入（-SkipInject）'
    Write-Info '假设采集监听已由之前的注入安装好；请确保注入之后尚未重启过游戏（重启会清空监听）。'
  }

  # ── [4/6] 手动：重进世界 ──────────────────────────────────────────────────
  Write-Step '4/6 重进世界（唯一需要手动完成的步骤）'
  Write-Host ''
  Write-Host '  ┌──────────────────────────────────────────────────────────────┐' -ForegroundColor Yellow
  Write-Host '  │  请回到游戏：退出当前世界，再重新进入你的沙盒世界。          │' -ForegroundColor Yellow
  Write-Host '  │  全量地形与实体只在“进入世界”时下发，必须重进一次才会落盘。  │' -ForegroundColor Yellow
  Write-Host '  └──────────────────────────────────────────────────────────────┘' -ForegroundColor Yellow
  Write-Host ''
  Write-Info '进入世界后稍等 2–3 秒（等 EnterRoomRsp / WorldEntsInfoNtf 到达并写完文件）。'
  if ($SkipPrompt) {
    Write-WarnLine '已指定 -SkipPrompt：不等待回车，立即继续拉取（请确认此刻已完成重进世界）。'
  } else {
    try {
      Read-Host '完成重进世界后，按回车继续' | Out-Null
    } catch {
      Fail '无法读取回车（当前可能是非交互环境）。' '请加 -SkipPrompt 并在完成重进世界后运行；或按 README 手动执行 adb pull + convert + curl 导入。'
    }
  }

  # ── [5/6] 拉取 + 转换 ─────────────────────────────────────────────────────
  Write-Step '5/6 拉取捕获文件并转换'
  # 清空本地目录前做安全检查：绝不允许清理项目根或盘符根。
  $rootFull = [System.IO.Path]::GetFullPath($script:ProjectRoot).TrimEnd([char[]]@('\', '/'))
  $driveRoot = [System.IO.Path]::GetPathRoot($localAbs).TrimEnd([char[]]@('\', '/'))
  $localTrim = $localAbs.TrimEnd([char[]]@('\', '/'))
  if ($localTrim -ieq $rootFull -or $localTrim -ieq $driveRoot -or $localTrim.Length -lt 4) {
    Fail ("拒绝清理危险的本地目录：" + $localAbs) "请把 -LocalCaptureDir 指向项目内的子目录（默认 jhcap），不要指向项目根或盘符根。"
  }
  if (Test-Path -LiteralPath $localAbs) {
    Write-Info ("清理旧本地目录：" + $localAbs)
    Remove-Item -LiteralPath $localAbs -Recurse -Force
  }
  Write-Info ("adb pull " + $remoteDir + " → " + $localAbs)
  $pull = Invoke-ExeStream -Exe $script:AdbExe -Arguments @('-s', $script:AdbSerial, 'pull', $remoteDir, $localAbs)
  if ($pull.ExitCode -ne 0) {
    $remoteLs = Invoke-Adb -Arguments @('shell', ("ls -l '" + $remoteDir + "' 2>&1")) -AllowFailure
    Fail ("adb pull 失败（exit " + $pull.ExitCode + "）。`n设备目录内容：`n" + $remoteLs.Text) ("1) 确认重进世界后设备目录确实出现文件（adb shell ls -l '" + $remoteDir + "'）；`n2) 确认注入成功且监听已命中（看设备 " + $remoteDir + "/_agent.log）；`n3) 检查 adb 连接与存储权限。")
  }
  if (-not (Test-Path -LiteralPath $localAbs -PathType Container)) {
    Fail ("adb pull 结束但本地目录不存在：" + $localAbs) "检查 adb pull 输出；可手动 adb pull 后加 -SkipInject -SkipPrompt 重跑（保留本地目录时请自行确认路径）。"
  }
  $localFiles = @(Get-ChildItem -LiteralPath $localAbs -File -ErrorAction SilentlyContinue)
  $enterFiles = @($localFiles | Where-Object { $_.Name -like 'EnterRoomRsp_*.json' })
  $entsFiles = @($localFiles | Where-Object { $_.Name -like 'WorldEntsInfoNtf_*.json' })
  $changeFiles = @($localFiles | Where-Object { $_.Name -like 'ChangeWorld_*.json' })
  $tileFiles = @($localFiles | Where-Object { $_.Name -like 'TileNtf_*.json' })
  Write-Info ("本地文件 " + $localFiles.Count + " 个：EnterRoomRsp×" + $enterFiles.Count + "、WorldEntsInfoNtf×" + $entsFiles.Count + "、ChangeWorld×" + $changeFiles.Count + "、TileNtf×" + $tileFiles.Count)
  if ($enterFiles.Count -eq 0 -or $entsFiles.Count -eq 0) {
    $names = @($localFiles | Select-Object -First 20 | ForEach-Object { $_.Name }) -join '、'
    Fail ("已拉取，但缺少必需文件：EnterRoomRsp_*.json=" + $enterFiles.Count + "、WorldEntsInfoNtf_*.json=" + $entsFiles.Count + "（本地目录：" + $localAbs + "，文件：" + $(if ($names -ne '') { $names } else { '（空）' }) + "）。") ("1) 最常见原因：没有真正重进世界（要退出当前世界再重新进入）——全量数据只在进世界时下发；`n2) 或采集监听没有命中游戏上报接口：看注入输出里 agent installed 的 4 项是否为 true，以及设备 " + $remoteDir + "/_agent.log 的 [jhcap] 行；按 collector/README.md 适配 CONFIG.custom_register / CONFIG.manual_adapters；`n3) 确认拉取的是 jhcap 目录本身（本地目录下应直接看到 *_2026..._*.json 文件）。")
  }
  Write-Ok ("捕获文件齐全：最新 EnterRoomRsp=" + ($enterFiles | Sort-Object LastWriteTime | Select-Object -Last 1).Name + "；最新 WorldEntsInfoNtf=" + ($entsFiles | Sort-Object LastWriteTime | Select-Object -Last 1).Name)

  $convert = Invoke-TsScript -RelativeScript 'collector/convert_capture.ts' -ScriptArgs @($localAbs, '-o', $outputAbs)
  if ($convert.ExitCode -ne 0) {
    Fail ("捕获转换失败（collector/convert_capture.ts 退出码 " + $convert.ExitCode + "）。") "查看上方 [转换失败] 行：常见原因是 EnterRoomRsp 的 world.tiles 损坏/不是 VRSN+zlib、dWorlddata 解压失败、或选到了不完整的旧文件；可清理设备旧文件后重进世界重试。"
  }
  if (-not (Test-Path -LiteralPath $outputAbs -PathType Leaf)) {
    Fail ("转换命令返回成功，但没有找到输出文件：" + $outputAbs) "检查 -OutputPath 参数；确认 convert_capture.ts 的 [convert] 已写入 行。"
  }
  $outSizeKb = [Math]::Round(((Get-Item -LiteralPath $outputAbs).Length / 1024.0), 1)
  Write-Ok ("已生成世界数据：" + $outputAbs + "（" + $outSizeKb + " KB）")

  # ── [6/6] 上传导入 ────────────────────────────────────────────────────────
  $roomUrl = ''
  if ($SkipImport) {
    Write-Step '6/6 跳过上传（-SkipImport）'
    Write-Info ("手动导入：curl.exe -X POST " + $serverBase + "/api/maps/import -H `"Content-Type: application/json`" --data-binary `"@" + $outputAbs + "`"")
  } else {
    Write-Step '6/6 上传导入网站'
    $importBody = $null
    try {
      $importBody = Invoke-RestMethod -Uri ($serverBase + '/api/maps/import') -Method Post -ContentType 'application/json; charset=utf-8' -InFile $outputAbs -TimeoutSec 180 -UseBasicParsing -ErrorAction Stop
    } catch {
      $errText = $_.Exception.Message
      $bodyText = ''
      try {
        if ($null -ne $_.Exception.Response) {
          $stream = $_.Exception.Response.GetResponseStream()
          if ($null -ne $stream) {
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
            $bodyText = $reader.ReadToEnd()
            $reader.Close()
          }
        }
      } catch { }
      $extra = ''
      if ($bodyText -ne '') { $extra = "`n服务端响应：" + $bodyText }
      Fail ("上传导入失败：" + $errText + $extra) ("1) 确认网站服务仍在运行：" + $serverBase + "/api/meta；`n2) 若输出显示 400 校验失败，按 details 检查 world_bundle.json（或加 -SkipImport，手动 curl 排查）；`n3) 服务刚启动可稍等几秒重跑（可用 -SkipInject -SkipPrompt 保留设备侧已装监听）。")
    }
    $mapInfo = $importBody.map
    $roomIdText = ''
    $mapIdText = ''
    if ($null -ne $mapInfo) {
      $roomIdText = [string]$mapInfo.room_id
      $mapIdText = [string]$mapInfo.id
    }
    $roomUrl = $serverBase + '/#room=' + $roomIdText
    Write-Ok ("导入成功：map.id=" + $mapIdText + "，room_id=" + $roomIdText + "，width=" + [string]$importBody.width + "，height=" + [string]$importBody.height + "，boss_count=" + [string]$importBody.boss_count + "，initial_portal=" + [string]$importBody.initial_portal)
    if ($importBody.updated -eq $true) {
      Write-Info '同一 roomid 已存在：按更新处理（保留原 map.id 与 created_at，重新渲染）。'
    }
    if ($null -ne $mapInfo -and $null -ne $mapInfo.name) {
      Write-Info ("地图名称：" + [string]$mapInfo.name + "；世界：" + [string]$mapInfo.world_name + "；类型：" + [string]$mapInfo.room_type_label)
    }
    Write-Host ''
    Write-Host ('  在浏览器打开：' + $roomUrl) -ForegroundColor Green
    if ($mapIdText -ne '') { Write-Host ('  或直接看地图：' + $serverBase + '/#map=' + $mapIdText) -ForegroundColor Green }
  }

  # ── 完成 ──────────────────────────────────────────────────────────────────
  Write-Host ''
  Write-Host ('=' * 72) -ForegroundColor DarkCyan
  Write-Host '  采集流程完成' -ForegroundColor Green
  Write-Host ('=' * 72) -ForegroundColor DarkCyan
  Write-Ok ("世界数据：" + $outputAbs)
  if ($roomUrl -ne '') { Write-Ok ("查看地图：" + $roomUrl) }
  if ($null -ne $startedServerPid) {
    Write-Info ("网站服务由本脚本启动并保持运行（PID " + $startedServerPid + "）；停止：Stop-Process -Id " + $startedServerPid + "；日志：" + $startedServerLogs)
  }
  Write-Info '提示：真实 ChangeWorld 载荷可能含 url/token 等敏感信息，请勿公开分享 jhcap/、world_bundle.json 与 data/。'
} catch {
  Write-Host ''
  Write-Host ('[失败] ' + $_.Exception.Message) -ForegroundColor Red
  Write-Host ''
  Write-Host '如需帮助：powershell -ExecutionPolicy Bypass -File .\scripts\capture.ps1 -Help；采集链路细节见 collector/README.md。' -ForegroundColor DarkGray
  $exitCode = 1
} finally {
  if ($pushed) { try { Pop-Location } catch { } }
}

exit $exitCode
