#requires -Version 7.4
# Maintainer build only. The consumer package ships native COFF archives.
# Use the same LLVM front end and unity builds as DuckDB's Windows release.
# Blood 0.0.25 links /MD, so compile the engine, capabilities, and extensions with /MD.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:VSCMD_ARG_TGT_ARCH -notin @('x64', 'amd64')) { throw 'Use an x64 Developer PowerShell' }
$version = '2.0.1'
$expected = '1deae9d4917bd069c46c25c6ddbe51a2ef06cc7c12e6a10132af4fa0fb834a14'
$out = Join-Path $PSScriptRoot '../build'
$work = Join-Path ([IO.Path]::GetTempPath()) ('blood-md-' + [IO.Path]::GetRandomFileName())
$null = [IO.Directory]::CreateDirectory($out)
$null = [IO.Directory]::CreateDirectory($work)
Push-Location $work
try {
    curl.exe --disable --proto '=https' --retry 3 -fsSL "https://codeload.github.com/duckdb/duckdb/tar.gz/refs/tags/v$version" -o source.tar.gz
    if ((Get-FileHash source.tar.gz).Hash -ne $expected) { throw 'Unexpected DuckDB source archive' }
    tar.exe -xzf source.tar.gz
    $src = "duckdb-$version"
    $cmake = (Resolve-Path "$src/CMakeLists.txt").Path
    $text = [IO.File]::ReadAllText($cmake)
    $original = 'set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")'
    if (!$text.Contains($original)) { throw 'Unexpected DuckDB CRT selection' }
    $replacement = 'set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreadedDLL")' + [Environment]::NewLine + 'add_compile_definitions(DUCKDB_STATIC_BUILD)'
    [IO.File]::WriteAllText($cmake, $text.Replace($original, $replacement))
    # Same Windows header order as DuckDB's scripts/windows_ci.py.
    $common = (Resolve-Path "$src/src/include/duckdb/common/common.hpp").Path
    $guard = @'
#pragma once
#if defined(_WIN32) && defined(DUCKDB_MAIN_LIBRARY)
#include "duckdb/common/windows.hpp"
#endif
'@
    [IO.File]::WriteAllText($common, [IO.File]::ReadAllText($common).Replace('#pragma once', $guard))
    $env:CC = 'clang-cl'
    $env:CXX = 'clang-cl'
    clang-cl.exe --version
    cmake.exe -S $src -B obj -G Ninja -DCMAKE_BUILD_TYPE=Release "-DDUCKDB_EXPLICIT_VERSION=v$version" -DGIT_COMMIT_HASH=8d78114e90a53823803660bf821f6073ac87da8c -DBUILD_UNITTESTS=OFF -DBUILD_SHELL=OFF -DENABLE_JEMALLOC=OFF -DEXPORT_DLL_SYMBOLS=OFF
    $commands = [IO.File]::ReadAllText((Resolve-Path 'obj/compile_commands.json'))
    if ($commands -notmatch ' [-/]MD ' -or $commands -match ' [-/]MTd?(?: |")' -or $commands -notmatch 'DUCKDB_STATIC_BUILD') {
        throw 'Expected /MD throughout the engine and extensions'
    }
    cmake.exe --build obj --parallel 2 --target duckdb_static duckdb_loadable_extensions duckdb_httplib core_functions_extension icu_extension json_extension parquet_extension
    $null = New-Item -ItemType Directory -Path lib
    foreach ($file in 'src/duckdb_static', 'src/main/extension/duckdb_loadable_extensions', 'src/main/http/duckdb_httplib', 'extension/core_functions/core_functions_extension', 'extension/icu/icu_extension', 'extension/json/json_extension', 'extension/parquet/parquet_extension') {
        Copy-Item "obj/$file.lib" lib
    }
    Get-ChildItem lib | Format-Table Name, Length
    Get-ChildItem lib | Get-FileHash | Format-Table -AutoSize
    $bundle = Join-Path $out "duckdb-$version-windows-x64-md.tar.gz"
    tar.exe -czf $bundle -C lib duckdb_static.lib duckdb_loadable_extensions.lib duckdb_httplib.lib core_functions_extension.lib icu_extension.lib json_extension.lib parquet_extension.lib
    Write-Host "Archive SHA-256 $((Get-FileHash $bundle).Hash)"
} finally {
    Pop-Location
    Remove-Item -LiteralPath $work -Recurse -Force
}
