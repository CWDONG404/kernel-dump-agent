#requires -Version 7.0
[CmdletBinding()]
param([switch] $CheckOnly, [switch] $Offline)
$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$sdkRoot = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots' -Name KitsRoot10 -ErrorAction SilentlyContinue).KitsRoot10
if (-not $sdkRoot) { $sdkRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10' }
$json = & node (Join-Path $PSScriptRoot 'native-toolchain.mjs') --json $sdkRoot
if ($LASTEXITCODE -ne 0) { throw '原生工具链预检失败，未执行调试库还原。' }
$tools = $json | ConvertFrom-Json
if (-not $tools.sdkVersion -or -not $tools.toolsVersion -or -not $tools.msbuild) { throw '未能核实原生工具链。' }
Write-Host "VS $($tools.installationVersion) · MSVC v143 $($tools.toolsVersion) · Windows SDK $($tools.sdkVersion) · x64"
if ($CheckOnly) { return }

& (Join-Path $PSScriptRoot 'restore-dbgeng.ps1') -Offline:$Offline

$manifestPath = Join-Path $projectRoot '.native-cache\dbgeng-manifest.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$project = Join-Path $projectRoot 'native\dump-engine.vcxproj'
& $tools.msbuild $project /m /t:Rebuild /p:Configuration=Release /p:Platform=x64 "/p:VCToolsVersion=$($tools.toolsVersion)" "/p:WindowsTargetPlatformVersion=$($tools.sdkVersion)" "/p:DbgEngPackageRoot=$($manifest.packageRoot)" /verbosity:minimal
if ($LASTEXITCODE -ne 0) { throw "MSBuild failed with exit code $LASTEXITCODE." }

$output = Join-Path $projectRoot 'resources\native'
$runtime = Join-Path $manifest.packageRoot 'content\amd64'
Copy-Item -LiteralPath (Join-Path $runtime 'dbgeng.dll') -Destination $output -Force
Copy-Item -LiteralPath (Join-Path $runtime 'dbgcore.dll') -Destination $output -Force
Copy-Item -LiteralPath (Join-Path $runtime 'dbghelp.dll') -Destination $output -Force
Copy-Item -LiteralPath (Join-Path $runtime 'dbgmodel.dll') -Destination $output -Force
Copy-Item -LiteralPath (Join-Path $runtime 'msdia140.dll') -Destination $output -Force
Copy-Item -LiteralPath (Join-Path $manifest.symSrvPackageRoot 'content\amd64\symsrv.dll') -Destination $output -Force
Copy-Item -LiteralPath $manifest.license -Destination (Join-Path $output 'LICENSE-Microsoft-Windows-SDK.rtf') -Force

& (Join-Path $PSScriptRoot 'check-native-dependencies.ps1') -Dumpbin $tools.dumpbin

$runtimeManifest = [ordered]@{
    package = $manifest.package
    version = $manifest.version
    sha256 = $manifest.sha256
    symSrvPackage = $manifest.symSrvPackage
    symSrvSha256 = $manifest.symSrvSha256
    architecture = 'x64'
    workerSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $output 'dump-engine.exe')).Hash
    files = @('dump-engine.exe', 'dbgeng.dll', 'dbgcore.dll', 'dbghelp.dll', 'dbgmodel.dll', 'msdia140.dll', 'symsrv.dll')
}
$runtimeManifest | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'dbgeng-runtime.json') -Encoding UTF8
Write-Host "Native engine ready: $(Join-Path $output 'dump-engine.exe')"
