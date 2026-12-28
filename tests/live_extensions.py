#!/usr/bin/env python3
"""Live end-to-end test for DuckDB extension INSTALL, LOAD, and autoload."""
import argparse
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from installation import BRANCH, ROOT, clean_consumer_env, create_git_fixture, invoke, safe_temp_root


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--windows-mt", action="store_true",
                        help="Build and run through scripts/with-duckdb.ps1 (/MT) instead of DUCKDB_LIB_DIR")
    args = parser.parse_args()

    if args.windows_mt and os.name != "nt":
        raise SystemExit("--windows-mt is only supported on Windows")

    lib_dir = None
    if not args.windows_mt:
        raw = os.environ.get("DUCKDB_LIB_DIR")
        if not raw or not Path(raw).is_dir():
            raise SystemExit("Set DUCKDB_LIB_DIR to the verified DuckDB static library directory")
        lib_dir = str(Path(raw).resolve())

    with TemporaryDirectory(prefix="bd-live-ext-", dir=safe_temp_root()) as tmp:
        work = Path(tmp).resolve()
        env = clean_consumer_env(work, lib_dir)
        env["BLOOD_NO_VERDICT_CACHE"] = "1"

        repo = work / "fixture"
        create_git_fixture(env, repo, ("pkg/duckdb",))

        app = work / "consumer"
        invoke(env, work, "blood", "new", "consumer")
        invoke(env, app, "blood", "toolchain", "use", "0.0.25")
        invoke(env, app, "blood", "pkg", "add", repo.as_uri(), "--branch", BRANCH, "--path", "pkg/duckdb", "--allow-ffi")

        ext_dir = (work / "extensions").as_posix()
        sqlite_path = (work / "sample.sqlite").as_posix()
        (app / "main.blood").write_text(f"""namespace consumer

pub fn main() -> u8 {{ 0 }}

test "live install, load, sqlite attach, httpfs, and icu autoload" {{
    provide {{ duckdb.Engine }} {{
        assert duckdb.loadable_extensions_enabled()

        let db = duckdb.open_with(":memory:", duckdb.Config {{
            threads: 1,
            extension_directory: "{ext_dir}",
        }})?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec("INSTALL sqlite_scanner")?
        let _ = conn.exec("LOAD sqlite_scanner")?
        assert conn.scalar_i64("SELECT count(*) FROM duckdb_extensions() WHERE extension_name = 'sqlite_scanner' AND loaded")? == 1
        let _ = conn.exec("ATTACH '{sqlite_path}' AS sq (TYPE sqlite)")?
        let _ = conn.exec("CREATE TABLE sq.items(id INTEGER, name VARCHAR)")?
        let _ = conn.exec("INSERT INTO sq.items VALUES (1, 'duck')")?
        assert conn.scalar_i64("SELECT count(*) FROM sq.items")? == 1

        let _ = conn.exec("INSTALL httpfs")?
        let _ = conn.exec("LOAD httpfs")?
        assert conn.scalar_i64("SELECT count(*) FROM duckdb_extensions() WHERE extension_name = 'httpfs' AND loaded")? == 1

        let auto_db = duckdb.open_with(":memory:", duckdb.Config {{
            threads: 1,
            autoinstall_extensions: true,
            autoload_extensions: true,
            extension_directory: "{ext_dir}",
        }})?
        defer duckdb.Database.close(move auto_db)
        let auto_conn = auto_db.connect()?
        defer duckdb.Connection.close(move auto_conn)

        let key = auto_conn.scalar("SELECT icu_sort_key('a', 'en')", [])?
        assert key is .Text(_)
        assert auto_conn.scalar_i64("SELECT count(*) FROM duckdb_extensions() WHERE extension_name = 'icu' AND loaded")? == 1
    }}
}}
""", encoding="utf-8")

        if args.windows_mt:
            cmd = ("pwsh", "-NoProfile", "-File", str(ROOT / "scripts/with-duckdb.ps1"), "blood", "test", "--release")
        else:
            cmd = ("blood", "test", "--release")
        output = invoke(env, app, *cmd, timeout=240)
        print(output, end="")
        if "executed=1 passed=1 failed=0 skipped=0 refused=0" not in output:
            raise SystemExit("Live loadable extension test did not report 1/1 pass")
        mode = "Windows /MT" if args.windows_mt else sys.platform
        print(f"Live loadable extensions verified ({mode}): sqlite_scanner, httpfs, icu autoload")


if __name__ == "__main__":
    main()
