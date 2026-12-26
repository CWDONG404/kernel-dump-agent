[CmdletBinding()]
param([switch] $Offline)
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

function Assert-CacheItem($entry, [Nullable[bool]] $directory) {
    if ($entry.LinkType -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "缓存含链接或重解析点，请移开后重试。$($entry.Name)"
    }
    if ($null -ne $directory -and $entry.PSIsContainer -ne $directory) { throw "缓存项目类型异常。$($entry.Name)" }
}

function Get-InputDigest([IO.Stream] $stream) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $sha.Dispose() }
}

function Request-FixedInput([string] $uri, [string] $path, [string] $expected) {
    if (-not (Test-Path -LiteralPath $path)) {
        $name = [IO.Path]::GetFileName($path)
        if ($Offline) { throw "离线恢复缺少 $name，请先准备已审核版本。" }
        Write-Host "正在获取 $name"
        $partial = $path + '.' + [guid]::NewGuid().ToString('N') + '.partial'
        $client = [Net.WebClient]::new()
        $file = $null
        try {
            $file = [IO.File]::Open($partial, 'CreateNew', 'ReadWrite', 'None')
            $remote = $client.OpenRead($uri)
            try { $remote.CopyTo($file) } finally { $remote.Dispose() }
            $file.Position = 0
            if ((Get-InputDigest $file) -ne $expected) { throw "下载的 $name 与已审核的 SHA-256 不符。" }
            $file.Dispose()
            [IO.File]::Move($partial, $path)
            $file = $null
        } finally {
            $client.Dispose()
            if ($null -ne $file) { $file.Dispose(); [IO.File]::Delete($partial) }
        }
    }
    Assert-CacheItem (Get-Item -LiteralPath $path -Force) $false
}

# 对照已核验的官方包，精确检查目录和文件。不能只检查一个标志文件，也不能允许新增同名头文件。
function Test-ExtractedTree([IO.Compression.ZipArchive] $archive, [string] $root) {
    Assert-CacheItem (Get-Item -LiteralPath $root -Force) $true
    $dirs = [Collections.Generic.Stack[string]]::new()
    $dirs.Push($root)
    $count = 0
    while ($dirs.Count) {
        foreach ($item in Get-ChildItem -Force -LiteralPath $dirs.Pop()) {
            Assert-CacheItem $item
            $relative = [IO.Path]::GetRelativePath($root, $item.FullName).Replace('\', '/')
            if ($item.PSIsContainer) {
                if (-not $archive.Entries.Where({ $_.FullName.StartsWith($relative + '/', [StringComparison]::Ordinal) }, 'First').Count) {
                    throw "解压缓存中存在额外目录。$relative"
                }
                $dirs.Push($item.FullName)
                continue
            }
            $entry = $archive.GetEntry($relative)
            if (-not $entry -or $entry.Length -ne $item.Length) { throw "解压缓存存在额外文件或长度不符。$relative" }
            $packed = $entry.Open()
            try { $digest = Get-InputDigest $packed } finally { $packed.Dispose() }
            $disk = [IO.File]::OpenRead($item.FullName)
            try {
                if ((Get-InputDigest $disk) -ne $digest) { throw "解压缓存的 SHA-256 与官方包不符。$relative" }
            } finally { $disk.Dispose() }
            $count++
        }
    }
    # 两个固定版本的 ZIP 都只有文件项，不包含单独的目录项。
    if ($count -ne $archive.Entries.Count) { throw '解压缓存缺少官方包中的文件。' }
}

function Restore-OfficialPackage([string] $path, [string] $destination, [string] $expected) {
    # 先校验完整压缩包，再用同一只读句柄解压和比对，防止两次打开时内容不同。
    $stream = [IO.File]::OpenRead($path)
    try {
        if ((Get-InputDigest $stream) -ne $expected) {
            throw "缓存包 SHA-256 与已审核版本不符，请移开后重试。$([IO.Path]::GetFileName($path))"
        }
        $stream.Position = 0
        $archive = [IO.Compression.ZipArchive]::new($stream, 'Read', $true)
        try {
            if (Test-Path -LiteralPath $destination) {
                Test-ExtractedTree $archive $destination
            } else {
                # 新缓存只发布完整且已验证的副本，不覆盖旧目录或删除开发者的其他文件。
                $staging = $destination + '.' + [guid]::NewGuid().ToString('N') + '.partial'
                if (Test-Path -LiteralPath $staging) { throw '临时缓存目录已存在。' }
                [IO.Compression.ZipFileExtensions]::ExtractToDirectory($archive, $staging)
                Test-ExtractedTree $archive $staging
                [IO.Directory]::Move($staging, $destination)
            }
        } catch {
            throw "校验失败。$($_.Exception.Message) 请检查 .native-cache 下的 $([IO.Path]::GetFileName($destination))，将异常目录改名留存后重新运行 native:restore。"
        } finally { $archive.Dispose() }
    } finally { $stream.Dispose() }
}

if (-not (Test-Path -LiteralPath $cacheRoot)) { [void][IO.Directory]::CreateDirectory($cacheRoot) }
Assert-CacheItem (Get-Item -LiteralPath $cacheRoot -Force) $true
Request-FixedInput $packageUrl $packagePath $expectedSha256
Request-FixedInput $symSrvPackageUrl $symSrvPackagePath $symSrvExpectedSha256
Request-FixedInput 'https://aka.ms/WinSDKLicenseURL' $licensePath $licenseExpectedSha256
if ((Get-FileHash -LiteralPath $licensePath -Algorithm SHA256).Hash -ne $licenseExpectedSha256) {
    throw '缓存中的 SDK 许可 SHA-256 与已审核版本不符，请移开后重试。'
}
Restore-OfficialPackage $packagePath $extractRoot $expectedSha256
Restore-OfficialPackage $symSrvPackagePath $symSrvExtractRoot $symSrvExpectedSha256

$manifest = [ordered]@{
    package = $packageId
    version = $packageVersion
    sha256 = $expectedSha256
    packageRoot = $extractRoot
    symSrvPackage = $symSrvPackageId
    symSrvSha256 = $symSrvExpectedSha256
    symSrvPackageRoot = $symSrvExtractRoot
    license = $licensePath
}
$manifestPath = Join-Path $cacheRoot 'dbgeng-manifest.json'
$json = $manifest | ConvertTo-Json
$exists = Test-Path -LiteralPath $manifestPath
if ($exists) {
    Assert-CacheItem (Get-Item -LiteralPath $manifestPath -Force) $false
    try { $previous = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable }
    catch { throw '无法识别已有缓存清单，请先改名留存。' }
    if ($previous.package -cne $packageId -or $previous.symSrvPackage -cne $symSrvPackageId -or
        $previous.Count -ne $manifest.Count -or (Compare-Object $previous.Keys $manifest.Keys -CaseSensitive)) {
        throw '无法识别已有缓存清单，请先改名留存。'
    }
}
if (-not $exists -or ($previous | ConvertTo-Json) -cne $json) {
    $temporary = $manifestPath + '.' + [guid]::NewGuid().ToString('N') + '.partial'
    $file = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
    try { $file.Write([Text.Encoding]::UTF8.GetBytes($json + [Environment]::NewLine)) }
    finally { $file.Dispose() }
    [IO.File]::Move($temporary, $manifestPath, $exists)
}
Write-Host "DbgEng、SymSrv、SDK 许可和全部构建缓存已核验。$extractRoot"
