[CmdletBinding()]
param([string]$SshConfig = (Join-Path $env:USERPROFILE '.ssh/rightdata_u5x_config'))
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path "$PSScriptRoot/../..").Path
$target = 'rightdata-u5x-easytier'
$opt = @('-F',(Resolve-Path -LiteralPath $SshConfig).Path,'-o','BatchMode=yes','-o','ConnectTimeout=12')
$build = Join-Path $project 'test/build'
New-Item -ItemType Directory -Force $build | Out-Null
$ca = Join-Path $project 'client/platform/rightdata-ca.crt'
$prior = $env:GOOS,$env:GOARCH,$env:CGO_ENABLED
try {
    $env:GOOS='android'
    $env:GOARCH='arm64'
    $env:CGO_ENABLED='0'
    & go build -trimpath -ldflags '-s -w' -o "$build/rd-https" "$PSScriptRoot/https/main.go"
    if ($LASTEXITCODE) { throw 'Gateway build failed' }
} finally {
    $env:GOOS,$env:GOARCH,$env:CGO_ENABLED = $prior
}
$hash=(Get-FileHash "$build/rd-https").Hash.ToLowerInvariant()
$verify='true'
if (Test-Path -LiteralPath $ca) {
    $pin=(Get-FileHash $ca).Hash.ToLowerInvariant()
    $verify="echo '$pin  issuer.crt' | sha256sum -c --status - && test -s issuer.key"
}
& ssh @opt $target "set -eu; umask 077; mkdir -p rightdata-mobile/tls; cd rightdata-mobile/tls; $verify || exit 1"
if ($LASTEXITCODE) { throw 'Server CA missing or changed. Refusing to replace the trust anchor.' }
& scp @opt -q "$build/rd-https" "${target}:rightdata-mobile/tls/gateway.next"
if ($LASTEXITCODE) { throw 'Gateway upload failed' }
& ssh @opt $target "set -eu; cd rightdata-mobile/tls; echo '$hash  gateway.next' | sha256sum -c --status -; chmod 700 gateway.next; ./gateway.next init; if cmp -s gateway gateway.next; then rm gateway.next; else mv gateway.next gateway; fi"
if ($LASTEXITCODE) { throw 'Gateway initialization failed' }
if (!(Test-Path -LiteralPath $ca)) {
    & scp @opt -q "${target}:rightdata-mobile/tls/issuer.crt" $ca
    if ($LASTEXITCODE) { throw 'CA download failed' }
}
Write-Output "RightData CA SHA256 $((Get-FileHash $ca).Hash)"
