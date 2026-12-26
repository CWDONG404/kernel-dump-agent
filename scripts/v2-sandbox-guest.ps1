# 仅供 scripts/v2-clean-windows.ps1 创建的临时 Windows Sandbox 内使用。
# Windows PowerShell 5.1。在主机准备映射时会补上 UTF-8 BOM。
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($env:USERNAME -ne 'WDAGUtilityAccount' -or $PSScriptRoot -ne 'C:\KdaInput' -or
    !(Test-Path -LiteralPath 'C:\KdaResult' -PathType Container)) {
    throw '只允许从隔离的 Windows Sandbox 映射目录执行。'
}
$spec = Get-Content -LiteralPath 'C:\KdaInput\manifest.json' -Raw -Encoding UTF8 | ConvertFrom-Json
if ($spec.id -notmatch '^[0-9a-f-]{36}$' -or $spec.sha256 -notmatch '^[0-9a-f]{64}$') {throw '校验内容无效'}
if (Test-Path -LiteralPath 'C:\KdaResult\entered.txt') {exit 1}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText('C:\KdaResult\entered.txt', $spec.id, $utf8)
$report = [ordered]@{
    id = $spec.id
    installerSha256 = $spec.sha256
    windows = [Environment]::OSVersion.Version.ToString()
    checks = @()
    passed = $false
}
function Add-GuestCheck([string]$Key, [bool]$Condition) {
    if (!$Condition) { throw "检查失败 $Key" }
    $report.checks += $Key
    [IO.File]::WriteAllText('C:\KdaResult\progress.txt', $Key, $utf8)
}
. "$PSScriptRoot\v2-uia.ps1"
function Start-KdaTestApp {
    # 在断网来宾里操作可见的桌面窗口。
    return [Diagnostics.Process]::Start($exe, '--force-renderer-accessibility')
}
try {
    $appDir = Join-Path $env:LOCALAPPDATA 'Programs\KdaInstallTest'
    $dataDir = Join-Path $env:LOCALAPPDATA 'KernelDumpAgentV2'
    $installer = Join-Path $env:TEMP 'KdaSetup.exe'
    $exe = Join-Path $appDir 'Kernel Dump Agent V2.exe'
    $uninstaller = Join-Path $appDir 'Uninstall Kernel Dump Agent V2.exe'
    $desktopLink = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Kernel Dump Agent V2.lnk'
    $menuLink = Join-Path ([Environment]::GetFolderPath('Programs')) 'Kernel Dump Agent V2.lnk'
    Add-GuestCheck 'fresh-user' ([Environment]::Is64BitOperatingSystem -and !(Test-Path -LiteralPath $dataDir) -and !(Test-Path -LiteralPath $appDir) -and !(Test-Path -LiteralPath $installer))
    Copy-Item -LiteralPath 'C:\KdaInput\setup.exe' -Destination $installer
    Add-GuestCheck 'installer-sha256' ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -eq $spec.sha256)
    $process = Start-Process -FilePath $installer -ArgumentList @('/S', "/D=$appDir") -WindowStyle Hidden -PassThru -Wait
    Add-GuestCheck 'nsis-install' ($process.ExitCode -eq 0 -and (Test-Path -LiteralPath $exe -PathType Leaf) -and (Test-Path -LiteralPath $uninstaller -PathType Leaf))
    $count = 0
    foreach ($item in $spec.files) {
        if ($item.name -notmatch '^[A-Za-z0-9._ /-]+$' -or $item.name -match '\.\.|^/') {throw '归档文件路径无效'}
        $installed = Join-Path $appDir $item.name
        if ((Get-FileHash -LiteralPath $installed -Algorithm SHA256).Hash -ne $item.sha256) {throw ('文件不一致 ' + $item.name)}
        $count++
    }
    $report.files = $count
    Add-GuestCheck 'installed-payload-sha256' ($count -ge 25)
    Add-GuestCheck 'basic-engine-only' (!(Test-Path -LiteralPath (Join-Path $appDir 'resources\native\msdia140.dll')))
    $shell = New-Object -ComObject WScript.Shell
    Add-GuestCheck 'desktop-link' ((Test-Path -LiteralPath $desktopLink) -and $shell.CreateShortcut($desktopLink).TargetPath -eq $exe)
    Add-GuestCheck 'start-menu-link' ((Test-Path -LiteralPath $menuLink) -and $shell.CreateShortcut($menuLink).TargetPath -eq $exe)
    Test-KdaInteraction
    $process = Start-Process -FilePath $uninstaller -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
    $limit = [DateTime]::UtcNow.AddSeconds(12)
    while ((Test-Path -LiteralPath $exe) -and [DateTime]::UtcNow -lt $limit) {Start-Sleep -Milliseconds 300}
    Add-GuestCheck 'nsis-uninstall' ($process.ExitCode -eq 0 -and !(Test-Path -LiteralPath $exe) -and !(Test-Path -LiteralPath (Join-Path $appDir 'resources\native\dump-engine.exe')))
    Add-GuestCheck 'links-removed' (!(Test-Path -LiteralPath $desktopLink) -and !(Test-Path -LiteralPath $menuLink))
    Add-GuestCheck 'kept-local-data' (Test-Path -LiteralPath $dataDir -PathType Container)
    $report.passed = $true
} catch {
    $report.failure = $_.Exception.Message
    $report.line = $_.InvocationInfo.ScriptLineNumber
    $exception = $_.Exception
    while ($exception) {
        if ($exception -is [ComponentModel.Win32Exception]) { $report.nativeCode = $exception.NativeErrorCode; break }
        $exception = $exception.InnerException
    }
    if (Test-Path -LiteralPath variable:script:lastLabels) {
        [IO.File]::WriteAllText('C:\KdaResult\ui-labels.txt', ($script:lastLabels -join [Environment]::NewLine), $utf8)
    }
} finally {
    [IO.File]::WriteAllText('C:\KdaResult\guest.json', ($report | ConvertTo-Json -Depth 4), $utf8)
    [IO.File]::WriteAllText('C:\KdaResult\done.txt', $spec.id, $utf8)
}
