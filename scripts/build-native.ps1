$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
& (Join-Path $PSScriptRoot 'restore-dbgeng.ps1')

$manifestPath = Join-Path $projectRoot '.native-cache\dbgeng-manifest.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) {
    throw '未找到 Visual Studio Build Tools。请安装 MSVC v143 x64/x86 Build Tools 和 Windows 11 SDK。'
}

$msbuild = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'MSBuild\**\Bin\MSBuild.exe' | Select-Object -First 1
if (-not $msbuild -or -not (Test-Path -LiteralPath $msbuild)) {
    throw '已检测到 Visual Studio Installer，但没有可用的 MSVC x64 MSBuild。'
}

$project = Join-Path $projectRoot 'native\dump-engine.vcxproj'
& $msbuild $project /m /t:Rebuild /p:Configuration=Release /p:Platform=x64 "/p:DbgEngPackageRoot=$($manifest.packageRoot)" /verbosity:minimal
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

& (Join-Path $PSScriptRoot 'check-native-dependencies.ps1')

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
