# 仅检查项目的 Release 构建。缺少 VC++ 运行库时应在交付前失败，而非依赖测试机已安装的运行库。
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$bin = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'VC\Tools\MSVC\**\bin\Hostx64\x64\dumpbin.exe' | Select-Object -First 1
if (-not $bin -or -not (Test-Path -LiteralPath $bin -PathType Leaf)) {
    throw '无法检查运行库。请通过 Visual Studio Installer 安装 MSVC x64 工具。'
}

foreach ($file in @('dump-engine.exe', 'dbgeng.dll', 'dbgmodel.dll', 'dbgcore.dll', 'dbghelp.dll', 'msdia140.dll')) {
    $path = Join-Path $root 'resources\native' $file
    $lines = & $bin /nologo /dependents $path
    if ($LASTEXITCODE -ne 0) { throw "无法检查 $file 的导入表。" }
    $imports = @($lines | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^[A-Za-z0-9_.-]+\.dll$' })
    if ($imports.Count -lt 1) { throw "$file 未读到依赖名称，检查工具输出格式。" }
    $external = @($imports | Where-Object { $_ -match '^(?:MSVCP|VCRUNTIME|VCOMP|CONCRT|MFC|VCAMP)[0-9]' })
    if ($external.Count -gt 0) { throw "$file 依赖未随包提供的运行库 $($external -join ', ')" }
    if ($file -eq 'dump-engine.exe') {
        # 限定静态工作进程实际需要的调试库和系统库，新增依赖必须经复查。
        $allow = @('KERNEL32.dll', 'ole32.dll', 'dbgeng.dll', 'dbghelp.dll', 'ADVAPI32.dll')
        $unknown = @($imports | Where-Object { $_ -notin $allow })
        if ($unknown.Count -gt 0 -or 'dbgeng.dll' -notin $imports) { throw "未核实的工作进程依赖，导入表为 $($imports -join ', ')" }
        Write-Host "Release x64 工作进程导入 $($imports -join ', ')"
    }
}
Write-Host '调试工作进程与四个调试库、可选 DIA 通过运行库检查。'
