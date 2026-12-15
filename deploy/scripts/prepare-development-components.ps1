# Prepare versioned files for the static /rightdata-updates/ web root.
[CmdletBinding()]
param([string]$Cache = (Join-Path $PSScriptRoot '../../test/results/dev-201'))
$ErrorActionPreference='Stop'
$version='2.0.1'
$target=Join-Path $PSScriptRoot "../artifacts/rightdata-updates/components/duckdb/$version"
$assets=@{
 'duckdb-shared-libs-osx-universal.tar.gz'='9A4BE5A2A31AD5BB8C92BF37F18D59B9C10A79B392D7848CABD6EB2E05837449'
 'duckdb-shared-libs-windows-amd64.tar.gz'='D51F23831423B82418EE1D5BAE324484F9FBE4A2C2424FA5B6BE3392453C62CE'
 'osx_amd64-excel.duckdb_extension.gz'='022C22D255AB0A07B019B001088EBCAE8496BE0D2AF92145B40D529DF476A373'
 'osx_arm64-excel.duckdb_extension.gz'='063CAEE65B4E4347E84DEB1F701CB3334935610EEDC2CA3E531A06BBA182E5F4'
 'windows_amd64-excel.duckdb_extension.gz'='6CD110CA05B5192E42E7FACA4E94AEC517BEFAC782AF5C8A5823661943B68B9D'
}
New-Item -ItemType Directory -Path $target -Force | Out-Null
foreach ($name in $assets.Keys) {
 $path=Join-Path $target $name
 if ((Test-Path -LiteralPath $path) -and (Get-FileHash -LiteralPath $path).Hash -eq $assets[$name]) { continue }
 $local=Join-Path $Cache $name
 $temp="$path.$([guid]::NewGuid()).part"
 try {
  if (Test-Path -LiteralPath $local) { Copy-Item -LiteralPath $local -Destination $temp }
  else {
   $platform=$name.Split('-')[0]
   $url=if ($name.EndsWith('.tar.gz')) { "https://github.com/duckdb/duckdb/releases/download/v$version/$name" } else { "https://extensions.duckdb.org/v$version/$platform/excel.duckdb_extension.gz" }
   Invoke-WebRequest -Uri $url -OutFile $temp -UseBasicParsing
  }
  if ((Get-FileHash -LiteralPath $temp).Hash -ne $assets[$name]) { throw "Invalid SHA256 for $name" }
  Move-Item -LiteralPath $temp -Destination $path -Force
 } finally {
  if(Test-Path -LiteralPath $temp){ Remove-Item -LiteralPath $temp }
 }
}
Get-ChildItem -LiteralPath $target -File | Select-Object Name,Length
