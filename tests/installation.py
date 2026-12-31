"""Maintainer tests for installing packages directly from master with stock Blood."""
from functools import partial
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import gettempdir, TemporaryDirectory
import unittest


ROOT = Path(__file__).resolve().parents[1]
BRANCH = "master"


def invoke(env, cwd, *command, fails=False, timeout=180):
    result = subprocess.run(command, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            encoding="utf-8", timeout=timeout)
    if (result.returncode != 0) != fails:
        raise AssertionError(f"{command} exited {result.returncode}\n{result.stdout}\n{result.stderr}")
    return result.stdout + result.stderr if fails else result.stdout


def fixture_git(env, cwd, *args):
    return invoke(env, cwd, "git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture",
                  "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", *args).strip()


def safe_temp_root():
    base = Path(os.environ.get("RUNNER_TEMP") or gettempdir()).resolve()
    if not re.fullmatch(r"(?:[A-Za-z]:)?/[a-zA-Z0-9._/-]+", base.as_posix()) or ROOT in (base, *base.parents):
        if os.name == "nt":
            raise RuntimeError("Set RUNNER_TEMP to a local directory without spaces outside the checkout")
        base = Path("/tmp")
    return base


def clean_consumer_env(work, lib_dir=None):
    env = os.environ.copy()
    for name in subprocess.check_output(["git", "rev-parse", "--local-env-vars"], cwd=ROOT,
                                        text=True).splitlines():
        env.pop(name, None)
    for name in ("BLOOD_DB", "BLOOD_DAEMON", "BLOOD_TEST_VM", "BLOOD_CC", "BLOOD_DIRECT_LD",
                 "BLOOD_WIN_DIRECT_LLD", "LIBRARY_PATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH",
                 "DUCKDB_LINK", "DUCKDB_SHARED_LIBRARY", "LDFLAGS", "BLOOD_NO_VERDICT_CACHE"):
        env.pop(name, None)
    env.update(BLOOD_PKG_ALLOW_LOCAL="1", GIT_TERMINAL_PROMPT="0",
               BLOOD_PKG_CACHE=str(work / "cache"), BLOOD_OBJ_CACHE=str(work / "objects"))
    if lib_dir:
        if os.name == "nt":
            env["LIB"] = lib_dir + (";" + env["LIB"] if env.get("LIB") else "")
        else:
            env["LIBRARY_PATH"] = lib_dir
    return env


def create_git_fixture(env, repo, packages, branch=BRANCH):
    repo.mkdir()
    for item in ("LICENSE", "workspace.blood", "package.lock"):
        shutil.copyfile(ROOT / item, repo / item)
    for sub in packages:
        shutil.copytree(ROOT / sub, repo / sub, ignore=shutil.ignore_patterns(".blood", "__pycache__"))
    git = partial(fixture_git, env, repo)
    git("init", "-q", "--template=", "--object-format=sha1", "--initial-branch=" + branch)
    git("add", "-f", "--", ".")
    git("commit", "-qm", "Master fixture")
    return git("rev-parse", "HEAD")


class Installation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        lib_dir = os.environ.get("DUCKDB_LIB_DIR")
        if not lib_dir or not Path(lib_dir).is_dir():
            raise RuntimeError("Set DUCKDB_LIB_DIR to the verified DuckDB static library directory")
        cls.lib_dir = str(Path(lib_dir).resolve())

        temp = TemporaryDirectory(dir=safe_temp_root())
        cls.addClassCleanup(temp.cleanup)
        cls.work = Path(temp.name)
        cls.env = clean_consumer_env(cls.work, cls.lib_dir)

        # Build a clean Git fixture containing the tracked source packages on master.
        repo = cls.work / "fixture"
        cls.rev = create_git_fixture(cls.env, repo, ("pkg/duckdb", "pkg/arrow", "pkg/sql-duckdb", "examples/sales"))
        cls.url = repo.as_uri()

        if sys.platform == "linux":
            tools = cls.work / "bin"
            tools.mkdir()
            for name in ("blood", "git", "sh", "clang", "ld", "ld.lld", "ar", "gcc", "g++", "readelf"):
                tool = shutil.which(name)
                if tool:
                    (tools / name).symlink_to(Path(tool).resolve())
            cls.env["PATH"] = str(tools)

    def setUp(self):
        temp = TemporaryDirectory(dir=self.work)
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.app = self.base / "consumer"
        invoke(self.env, self.base, "blood", "new", "consumer")
        self.blood("toolchain", "use", "0.0.28")
        self.assertTrue(self.blood("--version").startswith("blood 0.0.28 "))

    def blood(self, *args, fails=False):
        return invoke(self.env, self.app, "blood", *args, fails=fails)

    def add(self, path, *flags, fails=False):
        return self.blood("pkg", "add", self.url, "--branch", BRANCH, "--path", path, *flags, fails=fails)

    def info(self, name, expected_path):
        data = json.loads(self.blood("pkg", "info", name, "--json"))
        self.assertEqual(data["source"]["commit"], self.rev)
        self.assertEqual(data["source"]["path"], expected_path)
        self.assertEqual(data["source"]["branch"], BRANCH)
        self.assertTrue(data["allow_ffi"])
        cache = (self.app / data["cache_path"]).resolve(strict=True)
        self.assertEqual(cache.parent, Path(self.env["BLOOD_PKG_CACHE"]).resolve())
        return data

    def test_native_project_and_clean_clone(self):
        self.add("pkg/duckdb", "--allow-ffi")
        source = (ROOT / "examples/sales/main.blood").read_text().replace("namespace sales", "namespace consumer")
        source += '\ntest "sales total" { provide { duckdb.Engine } { assert total()? == 750 } }\n'
        source += 'test "standalone pure test" { assert 1i64 + 2 == 3 }\n'
        source += (
            'test "loadable extensions enabled offline" {\n'
            '    provide { duckdb.Engine } {\n'
            '        assert duckdb.loadable_extensions_enabled()\n'
            '        let db = duckdb.open_memory()?\n'
            '        defer duckdb.Database.close(move db)\n'
            '        let conn = db.connect()?\n'
            '        defer duckdb.Connection.close(move conn)\n'
            '        let res = try conn.exec("LOAD \'/nonexistent/bloody_duck_missing.duckdb_extension\'")\n'
            '        assert res is .Err(e) && e.kind() == .Io\n'
            '    }\n'
            '}\n'
        )
        (self.app / "main.blood").write_text(source)
        self.assertEqual((self.app / "package.lock").read_text().count("LockedDep {"), 1)
        mount = self.app / self.info("duckdb", "pkg/duckdb")["cache_path"]
        skill = "skills/bloody-duck/SKILL.md"
        self.assertEqual((mount / skill).read_bytes(), (ROOT / "pkg/duckdb" / skill).read_bytes())

        # blood check works even without LIBRARY_PATH / LIB set.
        no_lib = dict(self.env)
        no_lib.pop("LIBRARY_PATH", None)
        if os.name == "nt":
            no_lib["LIB"] = ";".join(p for p in no_lib.get("LIB", "").split(";") if p and p != self.lib_dir)
        invoke(no_lib, self.app, "blood", "check")

        self.assertEqual(self.blood("run"), "Revenue: 750 cents\n")
        self.assertIn("passed=3 failed=0 skipped=0 refused=0", self.blood("test"))
        self.blood("lint")
        binary = self.app / ("sales.exe" if os.name == "nt" else "sales")
        self.blood("build", "--release", "-o", binary.name)
        inspector = {"linux": ("readelf", "-d"), "darwin": ("otool", "-L"),
                     "win32": ("dumpbin.exe", "/nologo", "/dependents")}[sys.platform]
        imports = invoke(self.env, self.app, *inspector, binary.name)
        self.assertNotRegex(imports, r"(?i)duckdb[^\s]*\.(?:dll|so|dylib)\b")
        self.assertNotIn(str(mount), imports)
        self.assertEqual(invoke(self.env, self.base, binary), "Revenue: 750 cents\n")

        # Offline restore from manifest + lockfile.
        fresh = self.base / "fresh checkout"
        fresh.mkdir()
        for name in ("package.blood", "package.lock", "main.blood"):
            shutil.copyfile(self.app / name, fresh / name)
        env = dict(self.env, GIT_ALLOW_PROTOCOL="none", BLOOD_OFFLINE="1")
        invoke(env, fresh, "blood", "pkg", "fetch", "--offline")
        self.assertEqual(invoke(env, fresh, "blood", "run"), "Revenue: 750 cents\n")

    def test_optional_adapters_and_parquet(self):
        self.add("pkg/duckdb", "--allow-ffi")
        self.blood("pkg", "add", "arrow")
        self.add("pkg/arrow", "--name", "duckdb.arrow", "--allow-ffi")
        self.blood("pkg", "add", "sql", "--caps", "Clock")
        self.add("pkg/sql-duckdb", "--name", "duckdb.sql", "--allow-ffi", "--caps", "Clock")
        self.info("duckdb", "pkg/duckdb")
        self.info("duckdb.arrow", "pkg/arrow")
        self.assertEqual(self.info("duckdb.sql", "pkg/sql-duckdb")["caps"], ["Clock"])
        shutil.copyfile(ROOT / "tests/consumer/main.blood", self.app / "main.blood")
        self.blood("run", "--release")
        self.assertTrue((self.app / "sales.parquet").read_bytes().startswith(b"PAR1"))

    def test_typed_cli_example(self):
        self.add("pkg/duckdb", "--allow-ffi")
        self.blood("pkg", "add", "sql", "--caps", "Clock")
        self.add("pkg/sql-duckdb", "--name", "duckdb.sql", "--allow-ffi", "--caps", "Clock")
        source = (ROOT / "examples/typed/main.blood").read_text(encoding="utf-8")
        (self.app / "main.blood").write_text(source.replace("namespace typed_sales", "namespace consumer"),
                                             encoding="utf-8")
        self.blood("check")
        self.assertRegex(self.blood("test"), r"picked=([1-9][0-9]*) executed=\1 passed=\1 failed=0 skipped=0 refused=0")
        output = self.blood("run")
        self.assertIn("2026-01-05 | O'Brien | $42.50 | paid", output)
        self.assertIn("3 sales, total $87.75", output)
        error = self.blood("run", "--", "2026-02-30", fails=True)
        self.assertIn("query failed: Conversion Error", error)

    def test_ffi_requires_explicit_permission(self):
        manifest = self.app / "package.blood"
        initial = manifest.read_bytes()
        self.assertIn("--allow-ffi", self.add("pkg/duckdb", fails=True))
        self.assertEqual(initial, manifest.read_bytes())
        self.assertFalse((self.app / "package.lock").exists())


if __name__ == "__main__":
    unittest.main()
