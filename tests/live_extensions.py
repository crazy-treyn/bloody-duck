#!/usr/bin/env python3
"""Opt-in live test for on-the-fly DuckDB extension INSTALL, LOAD, and autoload."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import gettempdir, TemporaryDirectory


ROOT = Path(__file__).resolve().parents[1]


def run(env, cwd, *cmd):
    result = subprocess.run(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            encoding="utf-8", timeout=240)
    if result.returncode != 0:
        raise SystemExit(f"Command failed ({result.returncode}): {cmd}\n{result.stdout}\n{result.stderr}")
    return result.stdout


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

    base = Path(os.environ.get("RUNNER_TEMP") or gettempdir()).resolve()
    if ROOT in (base, *base.parents):
        base = Path("/tmp") if os.name != "nt" else Path(gettempdir()).resolve()

    with TemporaryDirectory(prefix="bd-live-ext-", dir=base) as tmp:
        work = Path(tmp).resolve()
        env = os.environ.copy()
        for name in subprocess.check_output(["git", "rev-parse", "--local-env-vars"], cwd=ROOT,
                                            text=True).splitlines():
            env.pop(name, None)
        for name in ("BLOOD_DB", "BLOOD_DAEMON", "BLOOD_TEST_VM", "BLOOD_CC", "BLOOD_DIRECT_LD",
                     "BLOOD_WIN_DIRECT_LLD", "LIBRARY_PATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH",
                     "DUCKDB_LINK", "DUCKDB_SHARED_LIBRARY", "LDFLAGS", "BLOOD_NO_VERDICT_CACHE"):
            env.pop(name, None)
        env.update(
            BLOOD_PKG_ALLOW_LOCAL="1",
            GIT_TERMINAL_PROMPT="0",
            BLOOD_NO_VERDICT_CACHE="1",
            BLOOD_PKG_CACHE=str(work / "cache"),
            BLOOD_OBJ_CACHE=str(work / "objects"),
        )
        if lib_dir:
            if os.name == "nt":
                env["LIB"] = lib_dir + (";" + env["LIB"] if env.get("LIB") else "")
            else:
                env["LIBRARY_PATH"] = lib_dir

        repo = work / "fixture"
        repo.mkdir()
        for item in ("LICENSE", "workspace.blood", "package.lock"):
            shutil.copyfile(ROOT / item, repo / item)
        shutil.copytree(ROOT / "pkg/duckdb", repo / "pkg/duckdb",
                        ignore=shutil.ignore_patterns(".blood", "__pycache__"))
        git_base = ["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture",
                    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"]
        run(env, repo, *git_base, "init", "-q", "--template=", "--object-format=sha1", "--initial-branch=master")
        run(env, repo, *git_base, "add", "-f", "--", ".")
        run(env, repo, *git_base, "commit", "-qm", "Fixture")

        app = work / "consumer"
        run(env, work, "blood", "new", "consumer")
        run(env, app, "blood", "toolchain", "use", "0.0.25")
        run(env, app, "blood", "pkg", "add", repo.as_uri(), "--branch", "master", "--path", "pkg/duckdb", "--allow-ffi")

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
            cmd = ["pwsh", "-NoProfile", "-File", str(ROOT / "scripts/with-duckdb.ps1"), "blood", "test", "--release"]
        else:
            cmd = ["blood", "test", "--release"]
        output = run(env, app, *cmd)
        print(output, end="")
        if "executed=1 passed=1 failed=0 skipped=0 refused=0" not in output:
            raise SystemExit("Live loadable extension test did not report 1/1 pass")
        mode = "Windows /MT" if args.windows_mt else sys.platform
        print(f"Live loadable extensions verified ({mode}): sqlite_scanner, httpfs, icu autoload")


if __name__ == "__main__":
    main()
