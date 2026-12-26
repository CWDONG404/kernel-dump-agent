# 仅从 v2-clean-windows.ps1 传入已核验的本地收据。此脚本在开发机执行，无需安装。
. "$PSScriptRoot\v2-uia.ps1"
function Test-ZipApplication($Receipt, [string]$ProjectPath, [string]$RunPath) {
    $zip = $receipt.zip
    $appDir = Join-Path $RunPath '免安装 解压'
    $exe = Join-Path $appDir 'Kernel Dump Agent V2.exe'
    if ($zip.file -ne "KernelDumpAgent-$($receipt.version)-x64.zip" -or $appDir -ne (Join-Path $ProjectPath $zip.extracted)) { throw 'ZIP 身份或路径无效' }
    Confirm-PlainEntry $appDir $true
    $source = Join-Path $ProjectPath "release\$($zip.file)"
    Confirm-PlainEntry $source $false
    if ((Get-FileHash -LiteralPath $source).Hash -ne $zip.sha256) {throw 'ZIP 在解包后发生变化'}
    $known = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($item in $Receipt.files) {
        if ($item.name -notmatch '^[A-Za-z0-9._ /-]+$' -or $item.name -match '\.\.|^/') {throw '归档文件路径无效'}
        $path = [IO.Path]::GetFullPath((Join-Path $appDir $item.name))
        Confirm-PlainEntry $path $false
        if (!$known.Add($path) -or (Get-FileHash -LiteralPath $path).Hash -ne $item.sha256) {throw "文件不一致 $($item.name)"}
    }
    if (!$known.Contains($exe)) {throw '缺少主程序'}
    foreach ($file in Get-ChildItem -LiteralPath $appDir -Recurse -Force) {
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw '发现重解析点'}
        if (!$file.PSIsContainer -and !$known.Contains($file.FullName)) {throw '解压后加入了意外文件'}
    }
    $id = [guid]::NewGuid().ToString()
    $profile = Join-Path $ProjectPath ".tmp\zip-ui-$id"
    foreach ($dir in @($profile, "$profile\data", "$profile\local", "$profile\roaming", "$profile\temp")) {
        $null = New-Item -ItemType Directory -Path $dir
        Confirm-PlainEntry $dir $true
    }
    $checks = [Collections.Generic.List[string]]::new()
    function Add-GuestCheck([string]$Key, [bool]$Condition) {
        if (!$Condition) {throw "界面验收失败 $Key"}
        $checks.Add($Key)
        Write-Host "ZIP 实窗通过 $Key"
    }
    function Start-KdaTestApp {
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.UseShellExecute = $false
        # 这是待交互的窗口本身。隐藏窗口不会向辅助功能暴露可操作的 UI。
        $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Normal
        $start.WorkingDirectory = $appDir
        $start.FileName = $exe
        $start.ArgumentList.Add('--force-renderer-accessibility')
        $start.ArgumentList.Add("--user-data-dir=$profile\data")
        $start.Environment.Clear()
        foreach ($key in @('WINDIR', 'SystemRoot', 'SystemDrive', 'ComSpec')) {
            $start.Environment[$key] = [Environment]::GetEnvironmentVariable($key)
        }
        $start.Environment['HOME'] = $profile
        $start.Environment['USERPROFILE'] = $profile
        $start.Environment['LOCALAPPDATA'] = "$profile\local"
        $start.Environment['APPDATA'] = "$profile\roaming"
        $start.Environment['TEMP'] = "$profile\temp"
        $start.Environment['TMP'] = "$profile\temp"
        return [Diagnostics.Process]::Start($start)
    }
    try { Test-KdaInteraction } catch {
        if (Test-Path variable:script:lastLabels) { [IO.File]::WriteAllLines("$profile\ui-labels.txt", [string[]]$script:lastLabels) }
        throw
    }
    $db = "$profile\data\cases.sqlite"
    Confirm-PlainEntry $db $false
    if ((Get-Item -LiteralPath $db).Length -le 0 -or $checks.Count -ne 4) {throw '未生成本地案件或缺少 UIA 检查'}
    $dir = Join-Path $ProjectPath 'release\verification'
    if (!(Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir }
    Confirm-PlainEntry $dir $true
    $result = [ordered]@{at=[DateTime]::UtcNow.ToString('o');version=$Receipt.version;zipSha256=$zip.sha256;files=$known.Count;
        platform='Windows development host';tool='Windows UI Automation';generatedSamplesOnly=$true;installed=$false;
        packagedApp=$true;enhancementInstalled=$false;checks=$checks}
    $target = Join-Path $dir "zip-ui-$id.json"
    [IO.File]::WriteAllText($target, ($result | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
    Write-Host "ZIP 实窗核验通过 $target"
}
