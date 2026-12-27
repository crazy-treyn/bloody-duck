# Download and SHA-256-verify the /MD-compatible DuckDB v2.0.1 static libraries
# for Windows x64 into a local cache directory.
[CmdletBinding()]
param(
    [switch]$PrintDir,
    [string]$ArchivePath = '',
    [string]$ReleaseTag = 'v0.1.0'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

if ([IO.Path]::DirectorySeparatorChar -ne '\' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw 'Expected Windows x64.'
}

$version = 'v2.0.1'
$asset = 'duckdb-2.0.1-windows-x64-md.tar.gz'
$digest = '1b757daafa0a6919536c63d0bb1df7c58577228b6810bc0181b1f54de2c9ccbb'
$files = @('duckdb_static.lib', 'core_functions_extension.lib', 'json_extension.lib', 'parquet_extension.lib')

$base = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'bloody-duck' } else { Join-Path $HOME '.cache\bloody-duck' }
$cache = Join-Path $base $version
$dest = Join-Path $cache "static-md-$digest"
[void][IO.Directory]::CreateDirectory($cache)

function Test-Ready([string]$Dir) {
    if (![IO.Directory]::Exists($Dir)) { return $false }
    foreach ($f in $files) {
        if (![IO.File]::Exists((Join-Path $Dir $f))) { return $false }
    }
    return [IO.File]::Exists((Join-Path $Dir '.verified'))
}

if (!(Test-Ready $dest)) {
    $stage = Join-Path $cache ('install-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        $archive = if ($ArchivePath) {
            (Resolve-Path -LiteralPath $ArchivePath).Path
        } else {
            $downloaded = Join-Path $stage $asset
            $url = "https://github.com/crazy-treyn/bloody-duck/releases/download/$ReleaseTag/$asset"
            $curlArgs = @('--disable', '-fsSL', '--retry', '3', '--proto', '=https')
            if ($env:GITHUB_TOKEN) {
                $curlArgs += @('-H', "Authorization: Bearer $env:GITHUB_TOKEN")
            }
            $curlArgs += @($url, '-o', $downloaded)
            & curl.exe @curlArgs
            if ($LASTEXITCODE -ne 0) { throw "Failed to download $url" }
            $downloaded
        }
        $actual = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $digest) {
            throw "SHA-256 mismatch for $asset (expected $digest, got $actual)"
        }
        $libDir = Join-Path $stage 'lib'
        [void][IO.Directory]::CreateDirectory($libDir)
        & tar.exe -xzf $archive -C $libDir @files
        if ($LASTEXITCODE -ne 0) { throw "Failed to extract $asset" }
        [IO.File]::WriteAllText((Join-Path $libDir '.verified'), "$digest`n")
        if (!(Test-Ready $dest)) {
            [IO.Directory]::Move($libDir, $dest)
        }
    } finally {
        if ([IO.Directory]::Exists($stage)) {
            [IO.Directory]::Delete($stage, $true)
        }
    }
}

if ($PrintDir) {
    Write-Output $dest
} else {
    Write-Host "DuckDB $version (/MD) static libraries ready in:"
    Write-Host "  $dest"
    Write-Host ""
    Write-Host "Run Blood commands in x64 Developer PowerShell with:"
    Write-Host "  `$env:LIB = `"$dest;`$env:LIB`""
}
