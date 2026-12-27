"""Maintainer tests for installing a prepared package with stock Blood."""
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
TARGET = {"linux": "linux-x64", "darwin": "macos-arm64", "win32": "windows-x64"}[sys.platform]
BRANCH = "pkg/" + TARGET


def invoke(env, cwd, *command, fails=False):
    result = subprocess.run(command, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            encoding="utf-8", timeout=180)
    if (result.returncode != 0) != fails:
        raise AssertionError(f"{command} exited {result.returncode}\n{result.stdout}\n{result.stderr}")
    return result.stdout + result.stderr if fails else result.stdout


def fixture_git(env, cwd, *args):
    return invoke(env, cwd, "git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture",
                  "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", *args).strip()


class Installation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not os.environ.get("DUCKDB_BLOOD_PACKAGE"):
            raise RuntimeError("Set DUCKDB_BLOOD_PACKAGE to the prepared distribution directory")
        # Blood's file:// fixture URLs cannot contain spaces or percent escapes.
        base = Path(os.environ.get("RUNNER_TEMP") or gettempdir()).resolve()
        if not re.fullmatch(r"(?:[A-Za-z]:)?/[a-zA-Z0-9._/-]+", base.as_posix()) or ROOT in (base, *base.parents):
            if os.name == "nt":
                raise RuntimeError("Set RUNNER_TEMP to a local directory without spaces outside the checkout")
            base = Path("/tmp")
        temp = TemporaryDirectory(dir=base)
        cls.addClassCleanup(temp.cleanup)
        cls.work = Path(temp.name)
        cls.env = os.environ.copy()
        for name in subprocess.check_output(["git", "rev-parse", "--local-env-vars"], cwd=ROOT,
                                            text=True).splitlines():
            cls.env.pop(name, None)
        for name in ("BLOOD_DB", "BLOOD_DAEMON", "BLOOD_TEST_VM", "BLOOD_CC", "BLOOD_DIRECT_LD",
                     "BLOOD_WIN_DIRECT_LLD", "LIBRARY_PATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH",
                     "DUCKDB_LINK", "DUCKDB_SHARED_LIBRARY", "LDFLAGS", "BLOOD_NO_VERDICT_CACHE"):
            cls.env.pop(name, None)
        cls.env.update(BLOOD_PKG_ALLOW_LOCAL="1", GIT_TERMINAL_PROMPT="0",
                       BLOOD_PKG_CACHE=str(cls.work / "cache"), BLOOD_OBJ_CACHE=str(cls.work / "objects"))

        repo = cls.work / "fixture"
        shutil.copytree(os.environ["DUCKDB_BLOOD_PACKAGE"], repo, ignore=shutil.ignore_patterns(".git", ".blood"))
        cls.url = repo.as_uri()

        git = partial(fixture_git, cls.env, repo)
        git("init", "-q", "--template=", "--object-format=sha1", "--initial-branch=" + BRANCH)
        git("add", "-f", "--", ".")
        git("commit", "-qm", "Installation fixture")
        cls.rev = git("rev-parse", "HEAD")

        # Restrict the Linux consumer to the ordinary compiler and Git tools.
        # macOS and Windows need the platform SDK's own tool directories.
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
        self.blood("toolchain", "use", "0.0.24")
        self.assertTrue(self.blood("--version").startswith("blood 0.0.24 "))

    def blood(self, *args, fails=False):
        return invoke(self.env, self.app, "blood", *args, fails=fails)

    def add(self, name, *flags, fails=False):
        return self.blood("pkg", "add", self.url, "--branch", BRANCH, "--path", name, *flags, fails=fails)

    def info(self, name):
        data = json.loads(self.blood("pkg", "info", name, "--json"))
        self.assertEqual(data["source"]["commit"], self.rev)
        self.assertEqual(data["source"]["path"], name)
        self.assertEqual(data["source"]["branch"], BRANCH)
        self.assertTrue(data["allow_ffi"])
        cache = (self.app / data["cache_path"]).resolve(strict=True)
        self.assertEqual(cache.parent, Path(self.env["BLOOD_PKG_CACHE"]).resolve())
        return data

    def test_native_project_and_clean_clone(self):
        self.add("duckdb", "--allow-ffi")
        source = (ROOT / "examples/sales/main.blood").read_text().replace("namespace sales", "namespace consumer")
        source += '\ntest "sales total" { provide { duckdb.Engine } { assert total()? == 750 } }\n'
        source += 'test "standalone pure test" { assert 1i64 + 2 == 3 }\n'
        (self.app / "main.blood").write_text(source)
        self.assertEqual((self.app / "package.lock").read_text().count("LockedDep {"), 1)
        mount = self.app / self.info("duckdb")["cache_path"]
        self.assertFalse((mount / "tools").exists())
        self.assertFalse(any(p.suffix in {".py", ".sh", ".ps1"} for p in mount.rglob("*")))
        skill = "skills/bloody-duck/SKILL.md"
        self.assertEqual((mount / skill).read_bytes(), (ROOT / "pkg/duckdb" / skill).read_bytes())
        for guide in ("native-guide.md", "native-api.md", "adapters.md", "errors.md", "platforms.md"):
            text = (mount / "docs" / guide).read_text(encoding="utf-8")
            for href in re.findall(r"\]\((?!#)([^:)\s]+)\)", text):
                self.assertTrue((mount / "docs" / href.partition("#")[0]).is_file(), href)

        self.assertEqual(self.blood("run"), "Revenue: 750 cents\n")
        self.assertIn("passed=2 failed=0 skipped=0 refused=0", self.blood("test"))
        self.blood("check")
        self.blood("lint")
        binary = self.app / ("sales.exe" if os.name == "nt" else "sales")
        self.blood("build", "--release", "-o", binary.name)
        inspector = {"linux": ("readelf", "-d"), "darwin": ("otool", "-L"),
                     "win32": ("dumpbin.exe", "/nologo", "/dependents")}[sys.platform]
        imports = invoke(self.env, self.app, *inspector, binary.name)
        self.assertNotRegex(imports, r"(?i)duckdb[^\s]*\.(?:dll|so|dylib)\b")
        self.assertNotIn(str(mount), imports)
        self.assertEqual(invoke(self.env, self.base, binary), "Revenue: 750 cents\n")

        # Only source, manifest and lock travel to the next checkout.
        fresh = self.base / "fresh checkout"
        fresh.mkdir()
        for name in ("package.blood", "package.lock", "main.blood"):
            shutil.copyfile(self.app / name, fresh / name)
        env = dict(self.env, GIT_ALLOW_PROTOCOL="none", BLOOD_OFFLINE="1")
        invoke(env, fresh, "blood", "pkg", "fetch", "--offline")
        self.assertEqual(invoke(env, fresh, "blood", "run"), "Revenue: 750 cents\n")
        for name in ("package.blood", "package.lock"):
            self.assertEqual((fresh / name).read_bytes(), (self.app / name).read_bytes())

    def test_existing_app_with_optional_adapters(self):
        self.add("duckdb", "--allow-ffi")
        self.add("duckdb.arrow", "--allow-ffi")
        self.blood("pkg", "add", "sql", "--caps", "Clock")
        self.add("duckdb.sql", "--allow-ffi", "--caps", "Clock")
        self.info("duckdb")
        self.info("duckdb.arrow")
        self.assertEqual(self.info("duckdb.sql")["caps"], ["Clock"])
        shutil.copyfile(ROOT / "tests/consumer/main.blood", self.app / "main.blood")
        self.blood("run", "--release")
        self.assertTrue((self.app / "sales.parquet").read_bytes().startswith(b"PAR1"))

    def check_starter(self, example, namespace):
        mount = self.app / json.loads(self.blood("pkg", "info", "duckdb", "--json"))["cache_path"]
        starter = mount / "starter" / f"{example}.blood"
        self.assertEqual(starter.read_bytes(), (ROOT / "examples" / example / "main.blood").read_bytes())
        source = starter.read_text(encoding="utf-8")
        (self.app / "main.blood").write_text(source.replace(f"namespace {namespace}", "namespace consumer"),
                                             encoding="utf-8")
        self.blood("check")
        self.assertRegex(self.blood("test"), r"picked=([1-9][0-9]*) executed=\1 passed=\1 failed=0 skipped=0 refused=0")

    def test_quickstart_with_driver_only(self):
        self.add("duckdb", "--allow-ffi")
        self.check_starter("quickstart", "quickstart")
        self.assertIn("Total: 750 cents\nBloody Duck OK\n", self.blood("run"))

    def test_typed_cli_with_pinned_driver_and_adapter(self):
        # Follow the skill's initial install with one immutable revision.
        for name in ("duckdb", "duckdb.sql"):
            flags = ["--caps", "Clock"] if name == "duckdb.sql" else []
            if flags:
                self.blood("pkg", "add", "sql", *flags)
            self.blood("pkg", "add", self.url, "--rev", self.rev, "--path", name, "--allow-ffi", *flags)
            info = json.loads(self.blood("pkg", "info", name, "--json"))
            self.assertEqual(info["source"]["commit"], self.rev)
            self.assertTrue(info["allow_ffi"])
        self.check_starter("typed", "typed_sales")
        output = self.blood("run")
        self.assertIn("2026-01-05 | O'Brien | $42.50 | paid", output)
        self.assertIn("2026-01-12 | Acme Co | $27.00 | -", output)
        self.assertIn("3 sales, total $87.75", output)
        self.assertIn("1 sale, total $42.50", self.blood("run", "--", "2026-01-10"))
        self.assertIn("0 sales, total $0.00", self.blood("run", "--", "2025-12-31"))
        error = self.blood("run", "--", "2026-02-30", fails=True)
        self.assertIn("query failed: Conversion Error", error)
        self.assertIn("2026-02-30", error)

    def test_add_adapter_after_branch_advances(self):
        # Move only this test's branch. An unchanged tree isolates the revision
        # check from version or API changes and reuses the large native blobs.
        repo = self.base / "revisions.git"
        fixture_git(self.env, self.base, "clone", "--bare", "--template=", "--local", self.work / "fixture", repo)
        self.url = repo.as_uri()
        self.add("duckdb", "--allow-ffi")
        self.add("duckdb.arrow", "--allow-ffi")
        git = partial(fixture_git, self.env, repo)
        new = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Next package revision")
        self.assertNotEqual(new, self.rev)
        git("update-ref", "refs/heads/" + BRANCH, new, self.rev)
        self.info("duckdb")
        self.info("duckdb.arrow")

        self.blood("pkg", "update")
        self.rev = new
        self.blood("pkg", "add", "sql", "--caps", "Clock")
        self.add("duckdb.sql", "--allow-ffi", "--caps", "Clock")
        self.info("duckdb")
        self.info("duckdb.arrow")
        self.assertEqual(self.info("duckdb.sql")["caps"], ["Clock"])

    def test_ffi_requires_explicit_permission(self):
        manifest = self.app / "package.blood"
        initial = manifest.read_bytes()
        self.assertIn("--allow-ffi", self.add("duckdb", fails=True))
        self.assertEqual(initial, manifest.read_bytes())
        self.assertFalse((self.app / "package.lock").exists())

    def test_modified_archive_is_refused(self):
        # Isolate the package cache so tampering does not poison sibling tests.
        self.env = dict(self.env, BLOOD_PKG_CACHE=str(self.base / "cache"))
        self.add("duckdb", "--allow-ffi")
        native = self.app / self.info("duckdb")["cache_path"] / "native"
        library = next(native.glob("*.lib" if os.name == "nt" else "*.a"))
        library.chmod(0o644)
        with library.open("ab") as out:
            out.write(b"changed")
        library.chmod(0o444)
        self.assertIn("package hash mismatch", self.blood("pkg", "fetch", "--offline", fails=True))


if __name__ == "__main__":
    unittest.main()
