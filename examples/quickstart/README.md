# Quickstart

Try Bloody Duck on Linux, macOS or Windows in two minutes. The example opens an in-memory database, prints the DuckDB version, inserts two rows with bound parameters, sums them and prints the result.

## Steps

1. Install [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25), Git and the platform compiler:
   - **Linux x86-64** (x86-64-v3 / AVX2, glibc): Clang 18+ and the libstdc++ development files.
   - **macOS 15+ on Apple Silicon**: the Xcode Command Line Tools.
   - **Windows x64** (x86-64-v3 / AVX2): LLVM Clang 16+, LLD and Visual Studio C++ Build Tools with the Windows SDK, in an x64 Developer PowerShell. Blood's Windows support is experimental.

2. Create a project. `blood new quickstart` creates `main.blood` in the package root.

   ```sh
   blood new quickstart
   cd quickstart
   blood toolchain use 0.0.25
   blood --version
   ```

3. Check that the project reports `blood 0.0.25`. See [compiler setup](../../docs/errors.md#compiler-version-and-stale-locks) if it reports a different version.

4. Add `duckdb` from `v0.2.0` and fetch the verified DuckDB v2.0.1 static archives once per machine:

   ```sh
   blood pkg add github:crazy-treyn/bloody-duck@v0.2.0 --path pkg/duckdb --allow-ffi
   ```

   **Linux x86-64**

   ```sh
   mkdir -p ~/.cache/duckdb-v2.0.1
   curl -fsSL https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-static-libs-linux-amd64.tar.gz -o /tmp/duckdb.tar.gz
   echo "2d5655fd5948dfb0cd16df5fc8f7cdf0b37948374cf0629af995cf4a5e3a4c82  /tmp/duckdb.tar.gz" | sha256sum --check
   tar -xzf /tmp/duckdb.tar.gz -C ~/.cache/duckdb-v2.0.1
   export LIBRARY_PATH="$HOME/.cache/duckdb-v2.0.1"
   ```

   **macOS 15+ Apple Silicon**

   ```sh
   mkdir -p ~/Library/Caches/duckdb-v2.0.1
   curl -fsSL https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-static-libs-osx-arm64.tar.gz -o /tmp/duckdb.tar.gz
   echo "adaada35202db67d010b06277320aa700f1313d9997b549a948349c9fd749a41  /tmp/duckdb.tar.gz" | shasum -a 256 --check
   tar -xzf /tmp/duckdb.tar.gz -C ~/Library/Caches/duckdb-v2.0.1
   export LIBRARY_PATH="$HOME/Library/Caches/duckdb-v2.0.1"
   ```

   **Windows x64** (x64 Developer PowerShell)

   ```powershell
   $dir = "$env:LOCALAPPDATA\duckdb-v2.0.1-md"
   New-Item -ItemType Directory -Force $dir | Out-Null
   curl.exe -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.2.0/duckdb-2.0.1-windows-x64-md.tar.gz -o "$dir\duckdb.tar.gz"
   if ((Get-FileHash "$dir\duckdb.tar.gz" -Algorithm SHA256).Hash -ne '1B757DAAFA0A6919536C63D0BB1DF7C58577228B6810BC0181B1F54DE2C9CCBB') { throw 'Checksum mismatch' }
   tar.exe -xzf "$dir\duckdb.tar.gz" -C $dir
   $env:LIB = "$dir;$env:LIB"
   ```

   Commit `package.blood` and `package.lock` so new checkouts can restore the same revision with `blood pkg fetch`. One lockfile works across Linux, macOS, and Windows.

5. Replace the generated `main.blood` with [main.blood](main.blood).

6. Check and run the program.

   ```sh
   blood check
   blood test
   blood run
   ```

   Expected output:

   ```text
   DuckDB version: v2.0.1
   Total: 750 cents
   Bloody Duck OK
   ```

The Linux x86-64 steps were verified with Blood 0.0.25 on Linux x86-64. The macOS and Windows steps follow the documented commands in the project README and have not yet been run on a desktop Mac or Windows 10/11 machine.
