param(
    [string]$EngineVersion = 'v2.0.1',
    [string]$Platform = 'windows_amd64_mingw'
)
$ErrorActionPreference = 'Stop'
if ($EngineVersion -notmatch '^v\d+\.\d+\.\d+$' -or $Platform -notmatch '^[a-z0-9_]+$') {
    throw 'Invalid DuckDB version or platform.'
}
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$resourceRoot = Join-Path $projectRoot 'server/resource/duckdb'
$targetDirectory = Join-Path (Join-Path $resourceRoot $EngineVersion) $Platform
New-Item -ItemType Directory -Path $targetDirectory -Force | Out-Null
$extensionPath = Join-Path $targetDirectory 'httpfs.duckdb_extension'
$expectedHash = switch ("$EngineVersion/$Platform") {
    'v2.0.1/windows_amd64_mingw' { '02E6990A3592ACC8F8363B0AE0B6598E280899A33D6B8BB1A8D4B4D307BB008E' }
    'v2.0.1/linux_amd64' { 'B66F800B84197768A9CC4D65C293D824C94F37F04B3D640C970D2E79AAD8F7B0' }
}
if ($expectedHash -and (Test-Path -LiteralPath $extensionPath) -and
    (Get-FileHash -LiteralPath $extensionPath -Algorithm SHA256).Hash -eq $expectedHash) {
    Write-Output "Verified $EngineVersion / $Platform; SHA256 $expectedHash"
    return
}
$downloadPath = Join-Path $targetDirectory ([Guid]::NewGuid().ToString('N'))
$archivePath = "$downloadPath.gz"
$downloadUri = "https://extensions.duckdb.org/$EngineVersion/$Platform/httpfs.duckdb_extension.gz"
try {
    Invoke-WebRequest -Uri $downloadUri -OutFile $archivePath
    $inputStream = $gzipStream = $outputStream = $null
    try {
        $inputStream = [IO.File]::OpenRead($archivePath)
        $gzipStream = [IO.Compression.GZipStream]::new($inputStream, [IO.Compression.CompressionMode]::Decompress)
        $outputStream = [IO.File]::Open($downloadPath, [IO.FileMode]::CreateNew)
        $gzipStream.CopyTo($outputStream)
    } finally {
        if ($outputStream) { $outputStream.Dispose() }
        if ($gzipStream) { $gzipStream.Dispose() }
        if ($inputStream) { $inputStream.Dispose() }
    }
    $hash = (Get-FileHash -LiteralPath $downloadPath -Algorithm SHA256).Hash
    if ($expectedHash -and $hash -ne $expectedHash) {
        throw 'DuckDB extension checksum does not match the pinned artifact.'
    }
    Move-Item -LiteralPath $downloadPath -Destination $extensionPath -Force
    Write-Output "Prepared $EngineVersion / $Platform; SHA256 $hash"
} finally {
    Remove-Item -LiteralPath $archivePath,$downloadPath -ErrorAction SilentlyContinue
}
