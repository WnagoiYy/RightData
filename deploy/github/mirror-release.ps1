[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [string]$Commit,
    [ValidateRange(1, 360)][int]$WaitMinutes = 120
)

$ErrorActionPreference = 'Stop'
$uri = "https://api.github.com/repos/WnagoiYy/RightData/actions/workflows/release.yml/runs?branch=v$Version&event=push&per_page=10"
$headers = @{ Accept = 'application/vnd.github+json' }
if ($env:GH_TOKEN) { $headers.Authorization = "Bearer $env:GH_TOKEN" }
$deadline = [DateTime]::UtcNow.AddMinutes($WaitMinutes)
do {
    $runs = $null
    try {
        $runs = Invoke-RestMethod -Uri $uri -Headers $headers -TimeoutSec 15
    } catch {
        if ([DateTime]::UtcNow -ge $deadline) { throw }
        Write-Output 'GitHub status request interrupted; retrying.'
    }
    $run = $runs.workflow_runs | Where-Object { $_.head_branch -eq "v$Version" -and (!$Commit -or $_.head_sha -eq $Commit) } | Select-Object -First 1
    if ($run.status -eq 'completed') {
        if ($run.conclusion -ne 'success') { throw "GitHub Actions $($run.conclusion): $($run.html_url)" }
        break
    }
    if ([DateTime]::UtcNow -ge $deadline) { throw "GitHub Actions did not finish v$Version within the wait period." }
    Start-Sleep -Seconds 45
} while ($true)

$base = 'https://39.106.128.14/rightdata-updates'
$targets = @('windows-x64', 'macos-x64', 'macos-arm64', 'auto-macos-x64', 'auto-macos-arm64', 'server-windows-x64', 'server-linux-x64', 'server-linux-arm64')
foreach ($target in $targets) {
    $manifest = Invoke-RestMethod -Uri "$base/current/latest-$target.json" -TimeoutSec 15 -MaximumRetryCount 2 -RetryIntervalSec 2
    if ($manifest.version -ne $Version -or $manifest.downloadUrl -ne "$base/releases/v$Version/$($manifest.fileName)") {
        throw "Unexpected public mirror manifest for $target."
    }
}
Write-Output "Verified GitHub Actions and the public HTTPS mirror for v$Version. $($run.html_url)"
