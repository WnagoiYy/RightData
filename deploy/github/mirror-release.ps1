[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [string]$Commit,
    [ValidateRange(1, 360)][int]$WaitMinutes = 120
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path "$PSScriptRoot/../..").Path
$mirror = '39.106.128.14'
$targets = @('windows-x64', 'macos-x64', 'macos-arm64', 'auto-macos-x64', 'auto-macos-arm64', 'server-windows-x64', 'server-linux-x64', 'server-linux-arm64')
$api = 'https://api.github.com/repos/WnagoiYy/RightData'
$headers = @{ Accept = 'application/vnd.github+json' }
if ($env:GH_TOKEN) { $headers.Authorization = "Bearer $env:GH_TOKEN" }
$deadline = [DateTime]::UtcNow.AddMinutes($WaitMinutes)
do {
    $response = Invoke-RestMethod -Uri "$api/actions/workflows/release.yml/runs?branch=v$Version&event=push&per_page=10" -Headers $headers -TimeoutSec 15
    $run = $response.workflow_runs | Where-Object { $_.head_branch -eq "v$Version" -and (!$Commit -or $_.head_sha -eq $Commit) } | Select-Object -First 1
    if ($run.status -eq 'completed') {
        if ($run.conclusion -ne 'success') { throw "GitHub Actions $($run.conclusion): $($run.html_url)" }
        $release = Invoke-RestMethod -Uri "$api/releases/tags/v$Version" -Headers $headers -TimeoutSec 15
        if ($release.tag_name -ne "v$Version" -or $release.draft -or $release.prerelease -or @($release.assets).Count -lt ($targets.Count * 3)) {
            throw "GitHub Actions did not publish a complete v$Version release."
        }
        break
    }
    if ([DateTime]::UtcNow -ge $deadline) { throw "GitHub Actions has not produced the complete v$Version release." }
    Start-Sleep -Seconds 60
} while ($true)

$staging = (New-Item -ItemType Directory -Force "$project/test/artifacts/github-mirror-$Version").FullName
$bundle = "$staging.tar.gz"
$remote = "/var/tmp/rightdata-mirror-$Version-$([Guid]::NewGuid().ToString('N')).tar.gz"
$saved = @{}
Push-Location $project
try {
    $override = @{
        RIGHTDATA_VERIFY_VERSION = $Version
        RIGHTDATA_VERIFY_OUTPUT = $staging
        RIGHTDATA_VERIFY_CURL = '1'
        RIGHTDATA_VERIFY_REQUIRE_MAC_AUTO = '1'
    }
    foreach ($name in $override.Keys) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $override[$name], 'Process')
    }
    & node "$PSScriptRoot/verify-release.mjs"
    if ($LASTEXITCODE) { throw 'GitHub Release package verification failed.' }

    $files = foreach ($target in $targets) {
        $name = "latest-$target.json"
        $path = Join-Path $staging $name
        $manifest = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
        $manifest.downloadUrl = "https://$mirror/rightdata-updates/releases/v$Version/$($manifest.fileName)"
        [IO.File]::WriteAllText($path, ($manifest | ConvertTo-Json -Depth 8))
        $name
        $manifest.fileName
        "$($manifest.fileName).minisig"
    }
    $checksums = Get-FileHash -LiteralPath @($files | ForEach-Object { Join-Path $staging $_ }) -Algorithm SHA256 |
        ForEach-Object { "$($_.Hash.ToLowerInvariant())  $(Split-Path $_.Path -Leaf)" }
    [IO.File]::WriteAllText((Join-Path $staging 'SHA256SUMS'), (($checksums -join "`n") + "`n"))
    & tar.exe -czf $bundle -C $staging @files SHA256SUMS
    if ($LASTEXITCODE) { throw 'Could not bundle verified GitHub artifacts.' }
    $sshArgs = @('-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=12')
    & scp @sshArgs $bundle "${mirror}:$remote"
    if ($LASTEXITCODE) { throw 'Mirror upload failed.' }
    $script = (Get-Content -Raw -LiteralPath "$PSScriptRoot/install-mirror.sh").Replace("`r`n", "`n")
    $script | & ssh @sshArgs $mirror "tr -d '\015' | bash -s -- '$Version' '$remote'"
    if ($LASTEXITCODE) { throw 'Mirror activation failed.' }
    foreach ($target in $targets) {
        $live = Invoke-RestMethod -TimeoutSec 15 -Uri "https://$mirror/rightdata-updates/current/latest-$target.json"
        $expected = Get-Content -LiteralPath (Join-Path $staging "latest-$target.json") -Raw | ConvertFrom-Json
        if ($live.version -ne $Version -or $live.sha256 -ne $expected.sha256 -or $live.downloadUrl -ne $expected.downloadUrl) {
            throw "Mirror manifest did not match the verified GitHub release for $target."
        }
        $response = Invoke-WebRequest -Method Head -TimeoutSec 15 -Uri $live.downloadUrl
        if ([long]($response.Headers['Content-Length'] | Select-Object -First 1) -ne $expected.size) { throw "Mirror package size mismatch for $target." }
    }
    Remove-Item -LiteralPath $bundle
    Write-Output "Verified GitHub Release v$Version on https://$mirror/rightdata-updates/."
} finally {
    Pop-Location
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
}
