# Quickstart

Try Bloody Duck on Linux, macOS or Windows in two minutes. The example opens an in-memory database, prints the DuckDB version, inserts two rows with bound parameters, sums them and prints the result.

## Steps

1. Install [Blood 0.0.24](https://github.com/anomalyco/blood/releases/tag/v0.0.24), Git and the platform compiler:
   - **Linux x86-64** with AVX2, glibc: Clang 16+ and the libstdc++ development files.
   - **macOS 15+ on Apple Silicon**: the Xcode Command Line Tools.
   - **Windows x64** with AVX2: LLVM Clang 16+, LLD and Visual Studio C++ Build Tools with the Windows SDK, in an x64 Developer PowerShell. Blood's Windows support is experimental.

2. Create a project. `blood new quickstart` creates `main.blood` in the package root.

   ```sh
   blood new quickstart
   cd quickstart
   blood toolchain use 0.0.24
   blood --version
   ```

3. Check that the project reports `blood 0.0.24`. See [compiler setup](../../docs/errors.md#compiler-version-and-stale-locks) if it reports a different version.

4. Install the platform package. Run the command for your target.

   **Linux x86-64**

   ```sh
   blood pkg add github:crazy-treyn/bloody-duck --branch pkg/linux-x64 --path duckdb --allow-ffi
   ```

   **macOS 15+ on Apple Silicon**

   ```sh
   blood pkg add github:crazy-treyn/bloody-duck --branch pkg/macos-arm64 --path duckdb --allow-ffi
   ```

   **Windows x64** (x64 Developer PowerShell)

   ```powershell
   blood pkg add github:crazy-treyn/bloody-duck --branch pkg/windows-x64 --path duckdb --allow-ffi
   ```

   Commit `package.blood` and `package.lock` so new checkouts can restore the same revision with `blood pkg fetch`. Each lock selects one platform.

5. Replace the generated `main.blood` with [main.blood](main.blood). You can also copy `starter/quickstart.blood` from the `cache_path` shown by `blood pkg info duckdb --json`.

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

The Linux x86-64 steps were verified with Blood 0.0.24 on Linux x86-64. The macOS and Windows steps follow the documented commands in the project README and have not yet been run on a desktop Mac or Windows 10/11 machine.
