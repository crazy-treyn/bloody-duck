# Use & .\with-duckdb.ps1 to activate this shell, or pass a command to scope
# the settings to that command alone. Requires an x64 Developer PowerShell.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ([IO.Path]::DirectorySeparatorChar -ne '\' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or
    ($env:VSCMD_ARG_TGT_ARCH -and $env:VSCMD_ARG_TGT_ARCH -notin 'x64', 'amd64')) {
    throw 'Use an x64 Developer PowerShell on Windows x64.'
}
if ($env:DUCKDB_LINK -and $env:DUCKDB_LINK -ne 'static') {
    throw 'Only static DuckDB linking is supported on Windows.'
}

$version = 'v2.0.1'
$archiveHash = '5dc279579e87ae657bc7b5e2988742a6fd6ca3cd1c326990c05bb0a0f9939bf0'
$libraries = @{
    'duckdb_static.lib'              = 'a706a4e3f41060caa4f07b874c584d5cb8461c03eb4efe25061d163b51b145fb'
    'duckdb_loadable_extensions.lib' = 'd82b7d634dba24047748223e41a65ae220304facef2cda9ec1571814acbf37a7'
    'duckdb_httplib.lib'             = 'b622688ea753c45dd9c2d1899524a9124f7dfa3ad043b5402a81a81d766817ec'
    'core_functions_extension.lib'   = 'e21b85b59fea3e5e66706d9e1bd848772fa1f52432f03c676d23b43fb2b92e03'
    'icu_extension.lib'              = '7c2297b7dc9c0112ee75cd21e16e82f9819e4a287c980205599ea78f1bcfba5f'
    'json_extension.lib'             = '4557cea2cb761b3620036bca52bc9c28115c9fc40309e3936ec6a76c97e8749e'
    'parquet_extension.lib'          = '78f54292a5342f2cb6acbfe5077a950a9adddc55115ae3820dee823016f298ca'
}

function Find-DuckDBProgram([string]$Name) {
    # Skip relative PATH entries and never search the application directory implicitly.
    if (!$Name.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { $Name += '.exe' }
    if ($Name -match '^[a-z]:[\\/]') {
        if ([IO.File]::Exists($Name)) { return [IO.Path]::GetFullPath($Name) }
    } elseif ($Name -notmatch '[\\/:]') {
        foreach ($directory in $env:PATH.Split(';')) {
            $dir = $directory.Trim('"')
            if ($dir -notmatch '^[a-z]:[\\/]') { continue }
            $path = [IO.Path]::Combine($dir, $Name)
            if ([IO.File]::Exists($path)) { return [IO.Path]::GetFullPath($path) }
        }
    }
    throw "Put $Name on PATH before building."
}

function Assert-DuckDBDirectory([string]$Path) {
    if (![IO.Directory]::Exists($Path) -or
        ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Invalid DuckDB cache directory at $Path"
    }
}

function Assert-DuckDBFiles([string]$Directory, [string[]]$Names) {
    Assert-DuckDBDirectory $Directory
    if ([IO.Directory]::GetFileSystemEntries($Directory).Length -ne $Names.Length) {
        throw "Unexpected files in $Directory"
    }
    foreach ($name in $Names) {
        $path = [IO.Path]::Combine($Directory, $name)
        if (![IO.File]::Exists($path) -or
            ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Missing or unsafe cache file at $path"
        }
    }
}

function Assert-DuckDBHash([string]$Path, [string]$Expected) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw "Checksum mismatch for $Path"
    }
}

function Assert-DuckDBLibraries([string]$Directory) {
    Assert-DuckDBFiles $Directory $libraries.Keys
    foreach ($name in $libraries.Keys) {
        Assert-DuckDBHash ([IO.Path]::Combine($Directory, $name)) $libraries[$name]
    }
}

function Publish-DuckDBDirectory([string]$Stage, [string]$Destination) {
    try { [IO.Directory]::Move($Stage, $Destination) }
    catch [IO.IOException] {
        # A concurrent install may have won. The caller verifies the winner.
        if (![IO.Directory]::Exists($Destination)) { throw }
    }
}

function Install-DuckDBLibraries([string]$Cache) {
    $libs = Join-Path $Cache "static-windows-amd64-v2-$archiveHash"
    if (![IO.Directory]::Exists($libs)) {
        $temp = [IO.Directory]::CreateDirectory((Join-Path $Cache ([guid]::NewGuid().ToString()))).FullName
        try {
            $archive = Join-Path $temp 'duckdb.tar.gz'
            $url = "https://github.com/duckdb/duckdb/releases/download/$version/duckdb-static-libs-windows-amd64.tar.gz"
            & (Find-DuckDBProgram 'curl') --disable -fsSL --retry 3 --proto '=https' --output $archive $url | Out-Host
            if ($LASTEXITCODE) { throw 'DuckDB download failed.' }
            Assert-DuckDBHash $archive $archiveHash
            $stage = [IO.Directory]::CreateDirectory((Join-Path $temp 'lib')).FullName
            $names = [string[]]$libraries.Keys
            & (Find-DuckDBProgram 'tar') -xf $archive -C $stage @names | Out-Host
            if ($LASTEXITCODE) { throw 'DuckDB extraction failed.' }
            Assert-DuckDBLibraries $stage
            Publish-DuckDBDirectory $stage $libs
        } finally { [IO.Directory]::Delete($temp, $true) }
    }
    Assert-DuckDBLibraries $libs
    return $libs
}

function Install-DuckDBCompiler([string]$Cache) {
    $clang = Find-DuckDBProgram 'clang'
    $info = Get-Item -LiteralPath $clang
    $define = '#define CLANG_PATH L"' + $clang.Replace('\', '\\') + '"'
    $source = $define + [Environment]::NewLine + [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-clang.c'))
    $key = $source + $info.Length + ':' + $info.LastWriteTimeUtc.Ticks
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($key))).Replace('-', '') }
    finally { $sha.Dispose() }
    $folder = Join-Path $Cache "clang-$hash"
    if (![IO.Directory]::Exists($folder)) {
        $temp = [IO.Directory]::CreateDirectory((Join-Path $Cache ([guid]::NewGuid().ToString()))).FullName
        try {
            $stage = [IO.Directory]::CreateDirectory((Join-Path $temp 'tool')).FullName
            $binary = Join-Path $stage 'static-clang.exe'
            $file = Join-Path $temp 'driver.c'
            [IO.File]::WriteAllText($file, $source)
            Push-Location -LiteralPath $temp
            try {
                & $clang -std=c11 -O2 -fms-runtime-lib=static -fuse-ld=lld $file -o $binary | Out-Host
                if ($LASTEXITCODE) { throw 'Cannot build the Clang adapter. Check the x64 C++ tools, LLVM and Windows SDK.' }
            } finally { Pop-Location }
            $digest = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash
            [IO.File]::WriteAllText((Join-Path $stage 'sha256'), $digest)
            Publish-DuckDBDirectory $stage $folder
        } finally { [IO.Directory]::Delete($temp, $true) }
    }
    Assert-DuckDBFiles $folder @('sha256', 'static-clang.exe')
    $exe = Join-Path $folder 'static-clang.exe'
    Assert-DuckDBHash $exe ([IO.File]::ReadAllText((Join-Path $folder 'sha256')))
    return $exe
}

$base = $env:LOCALAPPDATA
if (!$base) { $base = [Environment]::GetFolderPath('LocalApplicationData') }
if ($base -notmatch '^[a-z]:[\\/]' -or $base.Contains(';')) { throw "Invalid LOCALAPPDATA path $base" }
$cache = [IO.Path]::GetFullPath($base)
foreach ($part in 'bloody-duck', $version) {
    $cache = [IO.Directory]::CreateDirectory((Join-Path $cache $part)).FullName
    Assert-DuckDBDirectory $cache
}
$compiler = Install-DuckDBCompiler $cache
$libs = Install-DuckDBLibraries $cache
$old = @{}
foreach ($name in 'LIB', 'BLOOD_CC', 'BLOOD_WIN_DIRECT_LLD', 'DUCKDB_SHARED_LIBRARY') {
    $old[$name] = [Environment]::GetEnvironmentVariable($name)
}
$other = @($env:LIB -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ne $libs })
$env:LIB = (@($libs) + $other) -join ';'
$env:BLOOD_CC = $compiler
$env:BLOOD_WIN_DIRECT_LLD = '0'
$env:DUCKDB_SHARED_LIBRARY = $null
if ($args.Count) {
    try {
        $program = Find-DuckDBProgram $args[0]
        $arguments = @($args | Select-Object -Skip 1)
        & $program @arguments
        $code = $LASTEXITCODE
    } finally {
        foreach ($name in $old.Keys) {
            # PowerShell 7.5+ distinguishes absent and empty environment variables.
            if ($null -eq $old[$name]) { Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue }
            else { [Environment]::SetEnvironmentVariable($name, $old[$name]) }
        }
    }
    exit $code
}
