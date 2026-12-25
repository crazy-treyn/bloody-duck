# Quickstart

A two-minute native smoke test for DuckDB for Blood on Linux, macOS and Windows. It opens an in-memory database, prints the DuckDB version, inserts two rows with bound parameters, sums them and prints the result.

## Steps

1. Install [Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23), Git and the platform compiler:
   - **Linux x86-64** with AVX2, glibc: Clang 16+ and the libstdc++ development files.
   - **macOS 15+ on Apple Silicon**: the Xcode Command Line Tools.
   - **Windows x64** with AVX2: LLVM Clang 16+, LLD and Visual Studio C++ Build Tools with the Windows SDK, in an x64 Developer PowerShell. Blood's Windows support is experimental.

2. Create a project. `blood new quickstart` creates `main.blood` in the package root.

   ```sh
   blood new quickstart
   cd quickstart
   ```

3. Install the platform package. Run the command for your target.

   **Linux x86-64**

   ```sh
   blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/linux-x64 --path duckdb --allow-ffi
   ```

   **macOS 15+ on Apple Silicon**

   ```sh
   blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/macos-arm64 --path duckdb --allow-ffi
   ```

   **Windows x64** (x64 Developer PowerShell)

   ```powershell
   blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/windows-x64 --path duckdb --allow-ffi
   ```

   Commit `package.blood` and `package.lock` so new checkouts can restore the same revision with `blood pkg fetch`. Each lock selects one platform.

4. Replace the contents of `main.blood` with [main.blood](main.blood).

5. Run the program. `blood run` and `blood build --release` run or build the application's `main`.

   ```sh
   blood run
   ```

   Expected output:

   ```text
   DuckDB version: v2.0.1
   Total: 750 cents
   duckdb-blood OK
   ```

The Linux x86-64 steps were verified with Blood 0.0.23 on Linux x86-64. The macOS and Windows steps follow the documented commands in the project README and have not yet been run on a desktop Mac or Windows 10/11 machine.

## Next steps

For tests and `blood build --release`, see [First query](../../README.md#first-query). For browser Wasm applications, see the [browser guide](../../web/README.md).
