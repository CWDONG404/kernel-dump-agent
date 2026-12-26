$ErrorActionPreference = 'Stop'

$packageId = 'Microsoft.Debugging.Platform.DbgEng'
$symSrvPackageId = 'Microsoft.Debugging.Platform.SymSrv'
$packageVersion = '20260319.1511.0'
$expectedSha256 = '875678516F9CEED4A1C8B9B106D165106FCAA38723AD7C584C47B95B231600DE'
$symSrvExpectedSha256 = '8D24440267581038DE0101B36C0D75DAF7F063D86F3D6ADCA61038C236DF7CE7'
$licenseExpectedSha256 = 'DD07EB178E00C6BBA4148457FC00FF77CD4887EB521D504186FE59C9EC8BBE62'
$projectRoot = Split-Path -Parent $PSScriptRoot
$cacheRoot = Join-Path $projectRoot '.native-cache'
$packagePath = Join-Path $cacheRoot "$packageId.$packageVersion.nupkg"
$extractRoot = Join-Path $cacheRoot "dbgeng-$packageVersion"
$packageUrl = "https://api.nuget.org/v3-flatcontainer/$($packageId.ToLowerInvariant())/$packageVersion/$($packageId.ToLowerInvariant()).$packageVersion.nupkg"
$symSrvPackagePath = Join-Path $cacheRoot "$symSrvPackageId.$packageVersion.nupkg"
$symSrvExtractRoot = Join-Path $cacheRoot "symsrv-$packageVersion"
$symSrvPackageUrl = "https://api.nuget.org/v3-flatcontainer/$($symSrvPackageId.ToLowerInvariant())/$packageVersion/$($symSrvPackageId.ToLowerInvariant()).$packageVersion.nupkg"
$licensePath = Join-Path $cacheRoot 'WinSDK-License.rtf'

function Get-Sha256([string] $path) {
    $stream = [IO.File]::OpenRead($path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToUpperInvariant()
    }
    finally {
        $sha.Dispose()
        $stream.Dispose()
    }
}

function Save-VerifiedPackage([string] $uri, [string] $destination, [string] $expected) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $client = New-Object Net.WebClient
    $partial = $destination + '.' + [guid]::NewGuid().ToString('N') + '.partial'
    try {
        $client.DownloadFile($uri, $partial)
        if ((Get-Sha256 $partial) -ne $expected) { throw '下载内容的 SHA-256 与已审核版本不符，请先核对上游。' }
        [IO.File]::Move($partial, $destination, $true)
    }
    finally {
        $client.Dispose()
        if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
    }
}

New-Item -ItemType Directory -Force -Path $cacheRoot | Out-Null

if (-not (Test-Path -LiteralPath $packagePath) -or (Get-Item -LiteralPath $packagePath).Length -eq 0) {
    Write-Host "Downloading $packageId $packageVersion from NuGet.org..."
    Save-VerifiedPackage $packageUrl $packagePath $expectedSha256
}

$actualSha256 = Get-Sha256 $packagePath
if ($actualSha256 -ne $expectedSha256) {
    throw "DbgEng package SHA256 mismatch. Expected $expectedSha256, got $actualSha256."
}

if (-not (Test-Path -LiteralPath $symSrvPackagePath) -or (Get-Item -LiteralPath $symSrvPackagePath).Length -eq 0) {
    Write-Host "Downloading $symSrvPackageId $packageVersion from NuGet.org..."
    Save-VerifiedPackage $symSrvPackageUrl $symSrvPackagePath $symSrvExpectedSha256
}
$symSrvActualSha256 = Get-Sha256 $symSrvPackagePath
if ($symSrvActualSha256 -ne $symSrvExpectedSha256) {
    throw "SymSrv package SHA256 mismatch. Expected $symSrvExpectedSha256, got $symSrvActualSha256."
}

$headerPath = Join-Path $extractRoot 'build\native\inc\dbgeng.h'
if (-not (Test-Path -LiteralPath $headerPath)) {
    $resolvedCache = [IO.Path]::GetFullPath($cacheRoot).TrimEnd('\') + '\'
    $resolvedExtract = [IO.Path]::GetFullPath($extractRoot)
    if (-not $resolvedExtract.StartsWith($resolvedCache, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Refusing to replace a directory outside .native-cache.'
    }
    if (Test-Path -LiteralPath $extractRoot) {
        Remove-Item -LiteralPath $extractRoot -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $extractRoot | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($packagePath, $extractRoot)
}

$symSrvDll = Join-Path $symSrvExtractRoot 'content\amd64\symsrv.dll'
if (-not (Test-Path -LiteralPath $symSrvDll)) {
    $resolvedCache = [IO.Path]::GetFullPath($cacheRoot).TrimEnd('\') + '\'
    $resolvedExtract = [IO.Path]::GetFullPath($symSrvExtractRoot)
    if (-not $resolvedExtract.StartsWith($resolvedCache, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Refusing to replace a directory outside .native-cache.'
    }
    if (Test-Path -LiteralPath $symSrvExtractRoot) {
        Remove-Item -LiteralPath $symSrvExtractRoot -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $symSrvExtractRoot | Out-Null
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($symSrvPackagePath, $symSrvExtractRoot)
}

if (-not (Test-Path -LiteralPath $licensePath) -or (Get-Item -LiteralPath $licensePath).Length -eq 0) {
    Write-Host 'Downloading the Microsoft Windows SDK license...'
    Save-VerifiedPackage 'https://aka.ms/WinSDKLicenseURL' $licensePath $licenseExpectedSha256
}
if ((Get-Sha256 $licensePath) -ne $licenseExpectedSha256) { throw 'SDK 许可文本与已审核的版本不符。' }

$manifest = [ordered]@{
    package = $packageId
    version = $packageVersion
    sha256 = $actualSha256
    packageRoot = $extractRoot
    symSrvPackage = $symSrvPackageId
    symSrvSha256 = $symSrvActualSha256
    symSrvPackageRoot = $symSrvExtractRoot
    license = $licensePath
}
$manifest | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $cacheRoot 'dbgeng-manifest.json') -Encoding UTF8
Write-Host "DbgEng restored and verified: $extractRoot"
