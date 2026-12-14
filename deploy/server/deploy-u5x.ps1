param(
    [string]$SshConfig = (Join-Path $env:USERPROFILE '.ssh/rightdata_u5x_config'),
    [string]$PackagePath,
    [switch]$BuildOnly
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path "$PSScriptRoot/../..").Path
$version = (Get-Content "$project/client/package.json" -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release version.' }
$id = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$archive = "RightDataServer-$version-linux-arm64-$id.tar.gz"
$output = Join-Path $project 'test/artifacts/release'
New-Item -ItemType Directory -Force $output | Out-Null
$image = 'rightdata-server-arm64-builder'

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with exit code $LASTEXITCODE." }
}

if (!$PackagePath) {
Invoke-Checked docker @('build', '--platform', 'linux/amd64', '-t', $image, '-f', "$PSScriptRoot/linux/arm64.Dockerfile", "$PSScriptRoot/linux")
Invoke-Checked docker @('run', '--rm', '--platform', 'linux/amd64',
    '--mount', "type=bind,source=$project,target=/source,readonly",
    '--mount', "type=bind,source=$output,target=/output",
    $image, '/bin/sh', '-c', 'tr -d "\015" </source/deploy/server/linux/package-arm64.sh >/tmp/package.sh && exec /bin/sh /tmp/package.sh "$@"', 'sh', $version, $archive)

$PackagePath = Join-Path $output $archive
}
$PackagePath = (Resolve-Path -LiteralPath $PackagePath).Path
Write-Output "Package: $packagePath"
if ($BuildOnly) { return }

$target = 'rightdata-u5x-easytier'
$sshArgs = @('-F', (Resolve-Path -LiteralPath $SshConfig).Path, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12')
$probe = 'https://10.231.1.3:8003/api/probe'
function Read-Probe([string]$Url) {
    $response = & node -e 'const https=require("node:https");const ca=require("node:fs").readFileSync(process.argv[2]);const req=https.get(process.argv[1],{ca,rejectUnauthorized:true},res=>{if(res.statusCode!==200)process.exit(1);res.pipe(process.stdout)});req.setTimeout(6000,()=>req.destroy());req.on("error",err=>{console.error(err.message);process.exit(1)})' $Url "$project/client/platform/rightdata-ca.crt"
    if ($LASTEXITCODE -ne 0) { return $null }
    try {
        $result = $response | ConvertFrom-Json
        if ($result.code -eq 'ok' -and $result.data.service -eq 'RightData' -and $result.data.ready -eq $true) { return $result.data }
    } catch {}
    return $null
}
$previous = Read-Probe $probe
if (!$previous) { throw 'The existing RightData service is not ready over EasyTier.' }

$incoming = "rightdata-mobile/.incoming/$id"
Invoke-Checked ssh ($sshArgs + @($target, "umask 077; mkdir -p rightdata-mobile/.incoming && mkdir $incoming"))
Invoke-Checked scp ($sshArgs + @('-q', $packagePath, "${target}:$incoming/package.tar.gz"))
$digest = (Get-FileHash -LiteralPath $packagePath -Algorithm SHA256).Hash.ToLowerInvariant()
$script = (Get-Content "$PSScriptRoot/linux/install-u5x.sh" -Raw).Replace("`r`n", "`n")
$script | & ssh @sshArgs $target "tr -d '\015' | sh -s -- '$id' '$digest' '$version'"
if ($LASTEXITCODE -ne 0) { throw "Phone deployment failed. Deployment identifier: $id." }

$current = Read-Probe $probe
if (!$current -or $current.version -ne $version -or $current.instanceId -ne $previous.instanceId) {
    throw "EasyTier did not confirm version $version on the original instance: $probe"
}
Write-Output "EasyTier ready: $probe, version $($current.version)"
$lanProbe = 'https://192.168.3.30:8003/api/probe'
$lanAddress = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -like '192.168.3.*' -and $_.AddressState -eq 'Preferred' } |
    Where-Object { (Get-NetAdapter -InterfaceIndex $_.InterfaceIndex -ErrorAction SilentlyContinue).HardwareInterface }
if ($lanAddress) {
    $lan = Read-Probe $lanProbe
    if (!$lan -or $lan.version -ne $version -or $lan.instanceId -ne $current.instanceId) { throw "LAN probe failed: $lanProbe" }
    Write-Output "LAN ready: $lanProbe"
} else {
    Write-Output "LAN untested from a separate device: this Windows PC has no interface on 192.168.3.0/24."
}
