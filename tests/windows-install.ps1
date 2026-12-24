# Run in an x64 Developer PowerShell after the native build.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$helper = Join-Path $PSScriptRoot '..\scripts\with-duckdb.ps1'

function Assert-InstallRefused([string]$Reason) {
    $env:BLOOD_WIN_DIRECT_LLD = 'unchanged'
    try { & $helper }
    catch {
        if ($_.Exception.Message -notmatch $Reason) { throw }
        if ($env:BLOOD_WIN_DIRECT_LLD -ne 'unchanged') { throw 'Failed install changed the environment.' }
        return
    }
    throw "Expected installation to fail with $Reason"
}

$before = @{}
foreach ($name in 'LOCALAPPDATA', 'LIB', 'BLOOD_CC', 'BLOOD_WIN_DIRECT_LLD', 'DUCKDB_LINK', 'DUCKDB_SHARED_LIBRARY') {
    $before[$name] = [Environment]::GetEnvironmentVariable($name)
}
$temp = Join-Path ([IO.Path]::GetTempPath()) ("DuckDB test " + [guid]::NewGuid().ToString())
try {
    # Reuse the official verified inputs. Tamper only with a private copy.
    $env:DUCKDB_LINK = 'static'
    & $helper
    $original = $env:LIB.Split(';')[0]
    $env:LOCALAPPDATA = $temp
    $cache = Join-Path $temp 'duckdb-blood\v2.0.1'
    [void][IO.Directory]::CreateDirectory($cache)
    $copy = Join-Path $cache (Split-Path $original -Leaf)
    Copy-Item -LiteralPath $original -Destination $copy -Recurse
    $env:LIB = $before.LIB
    $env:DUCKDB_SHARED_LIBRARY = 'remove-on-activation'
    & $helper
    if ($env:LIB.Split(';')[0] -ne $copy -or $env:BLOOD_WIN_DIRECT_LLD -ne '0' -or
        [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($env:BLOOD_CC)) -ne $cache -or
        $env:DUCKDB_SHARED_LIBRARY -or ![IO.File]::Exists($env:BLOOD_CC)) {
        throw 'Incomplete Windows activation.'
    }
    $active = $env:LIB
    & $helper
    if ($env:LIB -ne $active) { throw 'Repeat activation changed the link path.' }

    # Check the Clang adapter and the scoped command form, including an exit
    # status that would otherwise terminate a user shell or be lost by pwsh.
    & $env:BLOOD_CC --version
    if ($LASTEXITCODE) { throw 'Cannot run the Clang adapter.' }
    $env:BLOOD_WIN_DIRECT_LLD = 'previous'
    & $helper cmd /d /c 'exit 47'
    if ($LASTEXITCODE -ne 47 -or $env:BLOOD_WIN_DIRECT_LLD -ne 'previous' -or
        (Test-Path -LiteralPath 'Env:DUCKDB_SHARED_LIBRARY')) {
        throw 'Scoped command lost its exit status or changed the parent environment.'
    }
    & $helper blood --version
    if ($LASTEXITCODE) { throw 'Cannot run Blood with the PowerShell helper.' }

    $env:DUCKDB_LINK = 'shared'
    Assert-InstallRefused 'Only static'
    $env:DUCKDB_LINK = 'static'
    $extra = Join-Path $copy 'unexpected.lib'
    [IO.File]::WriteAllText($extra, 'unexpected')
    Assert-InstallRefused 'Unexpected files'
    [IO.File]::Delete($extra)
    [IO.File]::WriteAllText((Join-Path $copy 'duckdb_static.lib'), 'modified')
    Assert-InstallRefused 'Checksum mismatch.*duckdb_static.lib'
    [IO.File]::WriteAllText($env:BLOOD_CC, 'modified')
    Assert-InstallRefused 'Checksum mismatch.*static-clang.exe'
    Write-Host 'Windows activation and cache checks passed'
} finally {
    foreach ($name in $before.Keys) {
        if ($null -eq $before[$name]) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
        else { [Environment]::SetEnvironmentVariable($name, $before[$name]) }
    }
    if ([IO.Directory]::Exists($temp)) { [IO.Directory]::Delete($temp, $true) }
}
