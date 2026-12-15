# Runs as the original desktop user. No elevation, service control or installer access.
$ErrorActionPreference = 'Stop'
$exe = $env:RIGHTDATA_RESTART_EXE
$version = $env:RIGHTDATA_RESTART_VERSION
$logPath = $env:RIGHTDATA_RESTART_LOG
function Write-UpdateLog([string]$message) {
    try { [IO.File]::AppendAllText($logPath, [DateTime]::UtcNow.ToString('o') + " $message version=$version" + [Environment]::NewLine) } catch {}
}
$parent = Get-Process -Id ([int]$env:RIGHTDATA_RESTART_PARENT) -ErrorAction SilentlyContinue
if (!$parent -or $parent.Path -ne $exe) { exit 1 }
[Console]::Out.WriteLine('ready')
if (!$parent.WaitForExit(35000)) { exit 2 }
$deadline = [DateTime]::UtcNow.AddMinutes(3)
do {
    Start-Sleep -Milliseconds 500
    try {
        $installed = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion
        if ($installed -eq $version -and (Get-Service RightDataNetwork).Status -eq 'Running') {
            Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
            Write-UpdateLog 'service_update_restarted'
            exit 0
        }
    } catch { }
} while ([DateTime]::UtcNow -lt $deadline)
Write-UpdateLog 'service_update_timeout'
# Never start a second copy during an in-flight installation.
if ((Test-Path -LiteralPath $exe) -and !(Get-Process -Name 'upgrade-*' -ErrorAction SilentlyContinue)) {
    $env:RIGHTDATA_SKIP_FAILED_UPDATE = '1'
    Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
}
