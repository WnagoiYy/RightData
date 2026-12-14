[CmdletBinding()]
param(
    [switch]$LocalOnly,
    [switch]$UseArtifacts,
    [switch]$MirrorOnly,
    [ValidateRange(1, 360)][int]$CiWaitMinutes = 120,
    [string]$SshConfig = (Join-Path $env:USERPROFILE '.ssh/rightdata_u5x_config')
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path "$PSScriptRoot/..").Path
$repo = Join-Path $PSScriptRoot 'github/repository'
if (Test-Path -LiteralPath (Join-Path $project '.git')) { $repo = $project }
$version = (Get-Content "$project/client/package.json" -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release version.' }
$tag = "v$version"
if ($MirrorOnly) {
    if ($LocalOnly -or $UseArtifacts) { throw '-MirrorOnly does not use local artifacts or local deployment.' }
    & "$PSScriptRoot/github/mirror-release.ps1" -Version $version -WaitMinutes $CiWaitMinutes
    return
}
& "$PSScriptRoot/server/prepare-https.ps1" -SshConfig $SshConfig
$output = Join-Path $project "test/artifacts/release-$version"
New-Item -ItemType Directory -Force $output | Out-Null

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with exit code $LASTEXITCODE." }
}

if (!$LocalOnly) {
    $status = @(Invoke-Checked git @('-C', $repo, 'status', '--porcelain'))
    if ($status.Count) { throw 'Commit the reviewed release source in deploy/github/repository before publishing.' }
    $releaseVersion = (Get-Content "$repo/client/package.json" -Raw | ConvertFrom-Json).version
    if ($releaseVersion -ne $version) { throw 'Local and GitHub release versions differ.' }
    $head = Invoke-Checked git @('-C', $repo, 'rev-parse', 'HEAD')
    $existing = @(Invoke-Checked git @('-C', $repo, 'ls-remote', '--tags', 'origin', "refs/tags/$tag"))
    if ($existing.Count) { throw "GitHub already has tag $tag." }
}

$installer = Join-Path $output "RightData-$version-windows-x64.exe"
$archive = Join-Path $output "RightDataServer-$version-linux-arm64.tar.gz"
if (!$UseArtifacts) {
    & "$PSScriptRoot/windows/package-windows.ps1"
    $folder = Join-Path $project 'client/target/x86_64-pc-windows-msvc/release/bundle/nsis'
    $installers = @(Get-ChildItem -LiteralPath $folder -File -Filter "*_${version}_x64-setup.exe")
    if ($installers.Count -ne 1) { throw "Expected one Windows x64 installer for $version." }
    Copy-Item -LiteralPath $installers[0].FullName -Destination $installer

    $lines = @(& "$PSScriptRoot/server/deploy-u5x.ps1" -SshConfig $SshConfig -BuildOnly)
    $package = $lines | Where-Object { $_ -is [string] -and $_.StartsWith('Package: ') } | Select-Object -Last 1
    if (!$package) { throw 'ARM64 build did not report its output package.' }
    Copy-Item -LiteralPath ($package.Substring(9)) -Destination $archive
}
Get-FileHash -LiteralPath $installer,$archive -Algorithm SHA256 |
    ForEach-Object { "$($_.Hash.ToLowerInvariant())  $(Split-Path $_.Path -Leaf)" } |
    Set-Content -LiteralPath (Join-Path $output 'SHA256SUMS') -Encoding ascii
& "$PSScriptRoot/server/deploy-u5x.ps1" -SshConfig $SshConfig -PackagePath $archive

if (!$LocalOnly) {
    $localTag = & git -C $repo rev-parse -q --verify "refs/tags/$tag^{commit}"
    if ($LASTEXITCODE -eq 0) {
        if ($localTag -ne $head) { throw "Local tag $tag points to another commit." }
    } else {
        Invoke-Checked git @('-C', $repo, 'tag', $tag, $head)
    }
    Invoke-Checked git @('-C', $repo, 'push', '--atomic', 'origin', "${head}:refs/heads/main", "refs/tags/$tag")
    Write-Output "Pushed $tag. The tag starts the GitHub Actions release."
    & "$PSScriptRoot/github/mirror-release.ps1" -Version $version -Commit $head -WaitMinutes $CiWaitMinutes
}
Write-Output "Local release: $output"
