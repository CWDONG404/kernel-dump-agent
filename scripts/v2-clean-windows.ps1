#requires -Version 7.2
# 只在 Windows Sandbox CLI 已安装且显式传入 -RunIsolated 后才会创建临时沙盒。
[CmdletBinding()]
param([switch]$RunIsolated, [switch]$TestZip, [ValidateRange(90, 600)][int]$TimeoutSec = 240)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$project = Split-Path -LiteralPath $PSScriptRoot
function Confirm-PlainEntry([string]$Path, [bool]$Directory) {
    $target = [IO.Path]::GetFullPath($Path)
    if (!$target.StartsWith($project + '\', [StringComparison]::OrdinalIgnoreCase)) {throw '需要项目内的绝对路径'}
    $part = $target
    while ($part -ne $project) {
        $entry = Get-Item -LiteralPath $part -Force
        if ($entry.PSIsContainer -ne ($Directory -or $part -ne $target) -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw '安装验证拒绝重解析点或类型不符的路径'
        }
        $part = Split-Path -LiteralPath $part
    }
}
function Read-ReceiptJson([string]$Path) {
    Confirm-PlainEntry $Path $false
    if ((Get-Item -LiteralPath $Path).Length -gt 128KB) {throw '验证文件过大'}
    return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}
function Write-ProtectedInput([string]$Location, [string]$Text) {
    [IO.File]::WriteAllText($Location, $Text, [Text.UTF8Encoding]::new($true))
}
function Invoke-IsolatedTest {
    if (!$IsWindows) {throw '需要已启用 Windows Sandbox CLI 的 Windows'}
    $anchor = Join-Path $project '.tmp\installer-check'
    $pointer = Read-ReceiptJson (Join-Path $anchor 'latest.json')
    if (![IO.Path]::GetFullPath($pointer.receipt).StartsWith($anchor + '\', [StringComparison]::OrdinalIgnoreCase)) {throw '安装收据路径错误'}
    $receipt = Read-ReceiptJson $pointer.receipt
    $package = Read-ReceiptJson (Join-Path $project 'package.json')
    if ($receipt.version -ne $package.version -or $receipt.installer -ne "KernelDumpAgent-Setup-$($package.version)-x64.exe" -or
        $receipt.installer -notmatch '^[a-zA-Z0-9.-]+\.exe$') { throw '请先核验本版安装程序' }
    $setup = Join-Path $project "release\$($receipt.installer)"
    Confirm-PlainEntry $setup $false
    if ($receipt.installerSha256 -notmatch '^[a-f0-9]{64}$' -or $receipt.installerSha256 -ne (Get-FileHash -LiteralPath $setup).Hash) {throw '安装程序已改变，请重新验证'}
    $source = Join-Path $PSScriptRoot 'v2-sandbox-guest.ps1'
    Confirm-PlainEntry $source $false
    $uia = Join-Path $PSScriptRoot 'v2-uia.ps1'
    Confirm-PlainEntry $uia $false
    foreach ($file in @($source, $uia, (Join-Path $PSScriptRoot 'v2-zip-ui.ps1'))) {
        Confirm-PlainEntry $file $false
        $errors = $null
        $null = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$null, [ref]$errors)
        if ($errors.Count) {throw $errors[0].Message}
    }
    if ($TestZip -and $RunIsolated) { throw 'ZIP 实窗验证和断网沙盒安装请分开运行' }
    if ($TestZip) {
        . "$PSScriptRoot\v2-zip-ui.ps1"
        Test-ZipApplication $receipt $project (Split-Path -LiteralPath $pointer.receipt)
        return
    }
    if (!$RunIsolated) {Write-Host '收据和来宾脚本已核对。加 -RunIsolated 才启动断网 Windows Sandbox。'; return}
    $cli = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\wsb.exe'
    if (!(Test-Path -LiteralPath $cli)) {throw '系统没有 Windows Sandbox CLI，不修改 Windows 组件。'}
    $id = [Guid]::NewGuid().ToString()
    $sandboxTest = Join-Path $project ".tmp\clean-$id"
    $inputDir = Join-Path $sandboxTest 'input'
    $outputDir = Join-Path $sandboxTest 'result'
    foreach ($dir in @($sandboxTest, $inputDir, $outputDir)) {
        $null = New-Item -ItemType Directory -Path $dir
        Confirm-PlainEntry $dir $true
    }
    Copy-Item -LiteralPath $setup -Destination (Join-Path $inputDir 'setup.exe')
    Write-ProtectedInput (Join-Path $inputDir 'guest.ps1') ([IO.File]::ReadAllText($source))
    Write-ProtectedInput (Join-Path $inputDir 'v2-uia.ps1') ([IO.File]::ReadAllText($uia))
    Write-ProtectedInput (Join-Path $inputDir 'manifest.json') (@{id=$id;sha256=$receipt.installerSha256;files=$receipt.files} | ConvertTo-Json -Depth 5)
    # 只映射四份输入和单独的空输出目录。不共享工作区、个人目录、剪贴板、网络或硬件输入。
    $inputXml = [Security.SecurityElement]::Escape($inputDir)
    $outputXml = [Security.SecurityElement]::Escape($outputDir)
    $command = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File C:\KdaInput\guest.ps1'
    $config = @"
<Configuration>
  <VGpu>Disable</VGpu>
  <Networking>Disable</Networking>
  <AudioInput>Disable</AudioInput>
  <VideoInput>Disable</VideoInput>
  <PrinterRedirection>Disable</PrinterRedirection>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$inputXml</HostFolder><SandboxFolder>C:\KdaInput</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$outputXml</HostFolder><SandboxFolder>C:\KdaResult</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>$command</Command></LogonCommand>
</Configuration>
"@ -replace '>\s+<','><'
    $expected = @('fresh-user','installer-sha256','nsis-install','installed-payload-sha256','basic-engine-only',
        'desktop-link','start-menu-link','first-launch','dbgeng-lab-initial','two-sample-investigation',
        'history-after-restart','nsis-uninstall','links-removed','kept-local-data')
    $progress = Join-Path $outputDir 'progress.txt'
    $done = Join-Path $outputDir 'done.txt'
    $started = $false
    $last = ''
    Write-Host "开始断网 Windows Sandbox $id"

    try {
        $response = & $cli start --id $id --config $config --raw
        if ($LASTEXITCODE -ne 0) {throw "不能创建沙盒 $response"}
        $started = $true
        Write-Host "已创建本次沙盒 $response"
        $client = Start-Process -FilePath $cli -ArgumentList @('connect', '--id', $id, '--raw') -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $sandboxTest 'connect.log') -RedirectStandardError (Join-Path $sandboxTest 'connect-errors.log')
        $until = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
        while (!(Test-Path -LiteralPath $done)) {
            if ([DateTime]::UtcNow -ge $until) {throw "沙盒验收超时，最后通过项 $last"}
            if (Test-Path -LiteralPath $progress) {
                Confirm-PlainEntry $progress $false
                if ((Get-Item -LiteralPath $progress).Length -gt 128) {throw '意外的进度信息'}
                $now = [IO.File]::ReadAllText($progress)
                if ($now -in $expected -and $last -ne $now) {Write-Host "来宾已通过 $now"; $last = $now}
            } elseif ($client.HasExited -and $client.ExitCode -ne 0) {throw "无法连接本次沙盒，状态 $($client.ExitCode)"}
            Start-Sleep -Milliseconds 500
        }
        Confirm-PlainEntry $done $false
        if ((Get-Item -LiteralPath $done).Length -ne 36 -or [IO.File]::ReadAllText($done) -ne $id) {throw '验收信号错误'}
        $report = Read-ReceiptJson (Join-Path $outputDir 'guest.json')
        if ($report.id -ne $id -or $report.installerSha256 -ne $receipt.installerSha256) {throw '来宾收据关联错误'}
        if ($report.passed -isnot [bool] -or $report.windows -notmatch '^\d+\.\d+\.\d+(\.\d+)?$' -or
            $report.checks.Count -gt $expected.Count -or
            ($report.checks -join ',') -ne (($expected | Select-Object -First $report.checks.Count) -join ',')) {throw '来宾收据有误'}
        if ($report.passed -and ($report.checks.Count -ne $expected.Count -or $report.files -ne $receipt.files.Count)) {throw '来宾收据不完整'}
    } finally {
        if ($started) {
            $stop = & $cli stop --id $id --raw
            if ($LASTEXITCODE -ne 0) {throw "未能关闭本次沙盒 $id $stop"}
            Write-Host '本次沙盒已关闭。'
        }
    }
    $dir = Join-Path $project 'release\verification'
    if (!(Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir }
    Confirm-PlainEntry $dir $true
    $target = Join-Path $dir ('clean-windows-' + $id + '.json')
    $record = [ordered]@{at=[DateTime]::UtcNow.ToString('o');version=$package.version;installerSha256=$receipt.installerSha256;
        sandbox='Windows Sandbox';networking='Disable';windows=$report.windows;passed=$report.passed;
        checks=@($expected | Select-Object -First $report.checks.Count);guestClosed=$true}
    if ($report.passed) {
        $record.files = $receipt.files.Count
        $record.generatedSamplesOnly = $true
        $record.enhancementInstalled = $false
    } else {
        $record.failedAt = @($expected + 'guest-result')[$report.checks.Count]
        $record.reason = if ($report.failure -match 'application control policy|应用程序控制策略') {'application-control-blocked'} else {'guest-check-failed'}
        if ($report.PSObject.Properties['nativeCode']) { $record.nativeCode = [int]$report.nativeCode }
    }
    [IO.File]::WriteAllText($target, ($record | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
    if (!$report.passed) {
        Write-Host "已保存失败回执 $target"
        throw "隔离安装检查失败，来宾第 $($report.line) 行，$($report.failure)"
    }
    Write-Host "安装、初查、补查、重启和卸载已完成，核对记录 $target"
}
Invoke-IsolatedTest
