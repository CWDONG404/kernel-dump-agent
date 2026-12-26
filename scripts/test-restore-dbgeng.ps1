# 离线验收。只读项目已还原的两个固定微软包与 SDK 许可，在独立临时项目中运行恢复脚本。
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$source = Join-Path $project '.native-cache'
$scratch = Join-Path $project '.tmp'
$run = Join-Path $scratch ('restore-test-' + [guid]::NewGuid().ToString('N'))
$cache = Join-Path $run '.native-cache'
$script = Join-Path $run 'scripts\restore-dbgeng.ps1'
$version = '20260319.1511.0'
$mainPackage = "Microsoft.Debugging.Platform.DbgEng.$version.nupkg"
$symPackage = "Microsoft.Debugging.Platform.SymSrv.$version.nupkg"
$files = @($mainPackage, $symPackage, 'WinSDK-License.rtf')

function Invoke-IsolatedRestore {
    & $script -Offline 6>$null
}

function Assert-RestoreRejected([string] $scenario, [string] $pattern) {
    $failure = $null
    try { Invoke-IsolatedRestore } catch { $failure = $_.Exception.Message }
    if (-not $failure) { throw "应阻止构建，但恢复成功。$scenario" }
    if ($failure -notmatch $pattern) { throw "$scenario 未给出预期错误。$failure" }
    Write-Host "通过 · $scenario"
}

function Test-ModifiedCopy([string] $relative, [string] $pattern) {
    $path = Join-Path $cache $relative
    $original = [IO.File]::ReadAllBytes($path)
    $changed = $original.Clone()
    $changed[0] = $changed[0] -bxor 1
    [IO.File]::WriteAllBytes($path, $changed)
    $digest = (Get-FileHash -LiteralPath $path).Hash
    try {
        Assert-RestoreRejected "同长度内容变化 $relative" $pattern
        if ((Get-FileHash -LiteralPath $path).Hash -ne $digest) { throw '不得覆盖异常文件' }
    } finally {
        [IO.File]::WriteAllBytes($path, $original)
    }
}

foreach ($path in @($scratch, $source)) {
    if (Test-Path -LiteralPath $path) {
        $entry = Get-Item -LiteralPath $path -Force
        if (-not $entry.PSIsContainer -or $entry.LinkType) { throw '测试只接受普通项目目录' }
    }
}
foreach ($name in $files) {
    $entry = Get-Item -LiteralPath (Join-Path $source $name) -Force -ErrorAction SilentlyContinue
    if (-not $entry -or $entry.PSIsContainer -or $entry.LinkType -or -not $entry.Length) {
        throw '需要先完成 native:restore 准备固定版本的微软包与许可。验收本身不联网。'
    }
}
if (Test-Path -LiteralPath $run) { throw '测试目录已存在' }
[void][IO.Directory]::CreateDirectory($run)
try {
    [void][IO.Directory]::CreateDirectory($cache)
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $script))
    [IO.File]::Copy((Join-Path $PSScriptRoot 'restore-dbgeng.ps1'), $script)
    foreach ($name in $files) { [IO.File]::Copy((Join-Path $source $name), (Join-Path $cache $name)) }
    Invoke-IsolatedRestore
    $receipt = Join-Path $cache 'dbgeng-manifest.json'
    $manifest = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
    if ($manifest.packageRoot -cne (Join-Path $cache "dbgeng-$version") -or
        $manifest.symSrvPackageRoot -cne (Join-Path $cache "symsrv-$version") -or
        $manifest.license -cne (Join-Path $cache 'WinSDK-License.rtf')) { throw '清单路径与构建预期不一致' }
    Invoke-IsolatedRestore
    Write-Host '通过 · 空目录首次提取和二次复用'
    $manifest.packageRoot = Join-Path $run 'previous-location'
    $manifest | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding utf8
    Invoke-IsolatedRestore
    if ((Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json).packageRoot -cne (Join-Path $cache "dbgeng-$version")) {
        throw '项目迁移后应更新已识别的清单'
    }
    Write-Host '通过 · 重新定位项目后修正旧清单路径'

    foreach ($name in @("dbgeng-$version\build\native\inc\dbgeng.h",
        "dbgeng-$version\build\native\lib\amd64\dbghelp.lib",
        "dbgeng-$version\content\amd64\dbgeng.dll",
        "symsrv-$version\content\amd64\symsrv.dll")) {
        Test-ModifiedCopy $name '缓存'
    }
    foreach ($name in $files) { Test-ModifiedCopy $name 'SHA-256' }
    $inc = Join-Path $cache "dbgeng-$version\build\native\inc"
    $extra = Join-Path $inc 'other.h'
    [IO.File]::WriteAllText($extra, 'fixture')
    Assert-RestoreRejected '额外头文件' '缓存'
    if ([IO.File]::ReadAllText($extra) -ne 'fixture') { throw '不得删除额外文件' }
    [IO.File]::Delete($extra)
    $header = Join-Path $inc 'dbgeng.h'
    $hold = Join-Path $run 'kept.h'
    [IO.File]::Move($header, $hold)
    Assert-RestoreRejected '缺失的头文件' '缓存'
    if (Test-Path -LiteralPath $header) { throw '不得重建或清理旧目录' }
    [IO.File]::Move($hold, $header)
    [void](New-Item -ItemType HardLink -Path $hold -Target $header)
    Assert-RestoreRejected '内容一致的硬链接' '链接'
    [IO.File]::Delete($hold)
    $retained = Join-Path $run 'retained-headers'
    if ((Resolve-Path -LiteralPath $inc).ProviderPath -ne $inc -or
        -not $inc.StartsWith($cache + '\', [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetDirectoryName($retained) -ne $run -or (Get-Item -LiteralPath $inc -Force).LinkType) {
        throw '拒绝移动异常测试目录'
    }
    [IO.Directory]::Move($inc, $retained)
    [void](New-Item -ItemType Junction -Path $inc -Target $retained)
    try {
        Assert-RestoreRejected '内容完全相同的目录联接' '链接'
        if (-not (Test-Path -LiteralPath (Join-Path $retained 'dbgeng.h'))) { throw '联接目标被改写' }
    } finally {
        if ((Get-Item -LiteralPath $inc -Force).LinkType -ne 'Junction') { throw '测试联接状态异常' }
        [IO.Directory]::Delete($inc)
    }
    [IO.Directory]::Move($retained, $inc)
    $license = Join-Path $cache 'WinSDK-License.rtf'
    $saved = Join-Path $run 'license-copy.rtf'
    [IO.File]::Move($license, $saved)
    Assert-RestoreRejected '离线缺件' '离线'
    [IO.File]::Move($saved, $license)
    [IO.File]::WriteAllText($receipt, '保留非项目文件')
    Assert-RestoreRejected '非项目清单' '清单'
    if ([IO.File]::ReadAllText($receipt) -ne '保留非项目文件') { throw '不得改写未知清单' }
    [IO.File]::Delete($receipt)
    Invoke-IsolatedRestore
    Write-Host '通过 · 保留原有资产，恢复正确内容后可重新开始构建'
} finally {
    $resolved = (Resolve-Path -LiteralPath $run).ProviderPath
    if ($resolved -ne $run -or [IO.Path]::GetDirectoryName($resolved) -ne $scratch -or
        [IO.Path]::GetFileName($resolved) -notmatch '^restore-test-[a-f0-9]{32}$' -or
        (Get-Item -LiteralPath $resolved -Force).LinkType) { throw '拒绝清理异常路径' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
