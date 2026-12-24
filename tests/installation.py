"""Exercise the standalone launcher against a throwaway Git snapshot."""
from importlib.machinery import PathFinder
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


def invoke(env, cwd, *command, fails=False):
    result = subprocess.run(command, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            encoding="utf-8", timeout=180)
    if (result.returncode != 0) != fails:
        raise AssertionError(f"{command} exited {result.returncode}\n{result.stdout}\n{result.stderr}")
    return result.stderr if fails else result.stdout


class Installation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Local Git sources in Blood 0.0.22 cannot contain spaces or percent escapes.
        base = Path(os.environ.get("RUNNER_TEMP") or gettempdir()).resolve()
        if not re.fullmatch(r"(?:[A-Za-z]:)?/[a-zA-Z0-9._/-]+", base.as_posix()) or ROOT in (base, *base.parents):
            if os.name == "nt":
                raise RuntimeError("Set RUNNER_TEMP to a local directory without spaces outside the checkout")
            base = Path("/tmp")
        temp = TemporaryDirectory(dir=base)
        cls.addClassCleanup(temp.cleanup)
        cls.work = Path(temp.name)
        repo = cls.work / "fixture"
        repo.mkdir()
        cls.env = os.environ.copy()
        for name in subprocess.check_output(["git", "rev-parse", "--local-env-vars"], cwd=ROOT,
                                            text=True).splitlines():
            cls.env.pop(name, None)
        for name in ("BLOOD_DB", "BLOOD_DAEMON", "BLOOD_TEST_VM", "DUCKDB_LINK"):
            cls.env.pop(name, None)
        cls.env.update(BLOOD_PKG_ALLOW_LOCAL="1", DUCKDB_BLOOD_REPO=repo.as_uri(), GIT_TERMINAL_PROMPT="0",
                       BLOOD_NO_VERDICT_CACHE="1", BLOOD_PKG_CACHE=str(cls.work / "cache"))
        for name in ("workspace.blood", "package.lock"):
            shutil.copyfile(ROOT / name, repo / name)
        for name in ("pkg", "examples", "bench"):
            shutil.copytree(ROOT / name, repo / name, ignore=shutil.ignore_patterns(".blood", "__pycache__", ".git"))

        def git(*args):
            return invoke(cls.env, repo, "git", "-c", "core.hooksPath=/dev/null", *args).strip()

        git("init", "-q", "--template=", "--object-format=sha1", "--initial-branch=master")
        git("add", "-f", "--", ".")
        git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "-qm", "Installation fixture")
        cls.rev = git("rev-parse", "HEAD")

    def setUp(self):
        temp = TemporaryDirectory(dir=self.work)
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.app = self.base / "consumer"
        invoke(self.env, self.base, "blood", "new", "consumer")
        self.manifest = self.app / "package.blood"
        self.lock = self.app / "package.lock"

    def launch(self, *args, fails=False, **env):
        return invoke(dict(self.env, **env), self.app, sys.executable, ROOT / "duckdb-blood.py", *args, fails=fails)

    def info(self, name):
        return json.loads(invoke(self.env, self.app, "blood", "pkg", "info", name, "--json"))

    def test_native_project_and_clean_clone(self):
        source = (ROOT / "examples/sales/main.blood").read_text().replace("namespace sales", "namespace consumer")
        source += '\ntest "sales total" { provide { duckdb.Engine } { assert total()? == 750 } }\n'
        source += 'test "standalone pure test" { assert 1i64 + 2 == 3 }\n'
        (self.app / "main.blood").write_text(source)
        shutil.copyfile(ROOT / "duckdb-blood.py", self.app / "duckdb-blood.py")
        invoke(self.env, self.app, sys.executable, "duckdb-blood.py", "add")
        # Applications can also use DuckDB's Python package in the same directory.
        self.assertIsNone(PathFinder.find_spec("duckdb", [str(self.app)]))
        self.assertEqual(self.lock.read_text().count("LockedDep {"), 1)
        client = self.info("duckdb")
        self.assertEqual(client["source"]["commit"], self.rev)
        self.assertTrue(client["allow_ffi"])
        skill = Path(self.launch("skill", "--path", GIT_ALLOW_PROTOCOL="none").strip())
        self.assertTrue(skill.is_absolute() and skill.is_relative_to(self.app / ".blood" / "pkgs"))
        self.assertEqual(skill.read_bytes(), (ROOT / "pkg/duckdb/skills/duckdb-blood/SKILL.md").read_bytes())
        self.assertEqual(self.launch("skill", GIT_ALLOW_PROTOCOL="none"), skill.read_text(encoding="utf-8"))
        self.manifest.write_text(self.manifest.read_text().replace("Dep {", "Dep {\n        // Native driver\n       "))
        initial = self.manifest.read_bytes(), self.lock.read_bytes()
        self.lock.unlink()
        self.launch("add", GIT_ALLOW_PROTOCOL="none")
        self.assertEqual(initial, (self.manifest.read_bytes(), self.lock.read_bytes()))
        # With all dependencies cached, repeating add must not query the branch.
        self.launch("add", GIT_ALLOW_PROTOCOL="none")
        self.assertIn("Conflicting", self.launch("add", "--rev", "a" * 40, fails=True))
        self.assertIn("40-character", self.launch("add", "--rev", "master", fails=True))
        self.assertIn("passed=2 failed=0", self.launch("test", "--release"))
        self.assertIn("passed=2 failed=0", self.launch("test", "--release", DUCKDB_LINK="shared"))
        self.launch("build", "--release", "-o", "sales-dev", DUCKDB_LINK="shared")
        shared = invoke(self.env, self.app, "readelf", "-Wld", "sales-dev")
        self.assertIn("[libduckdb.so]", shared)
        self.assertNotRegex(shared, "RPATH|RUNPATH")
        self.launch("build", "--release", "-o", "sales")
        elf = invoke(self.env, self.app, "readelf", "-Wld", "sales")
        self.assertNotRegex(elf, "INTERP|NEEDED")
        self.assertEqual(invoke(self.env, self.app, "./sales"), "Revenue: 750 cents\n")
        self.assertEqual(initial, (self.manifest.read_bytes(), self.lock.read_bytes()))

        # Only version-controlled files travel to a different machine.
        fresh = self.base / "fresh checkout"
        fresh.mkdir()
        for name in ("package.blood", "package.lock", "main.blood", "duckdb-blood.py"):
            shutil.copyfile(self.app / name, fresh / name)
        env = dict(self.env, BLOOD_PKG_CACHE=str(self.base / "fresh-cache"))
        output = invoke(env, fresh, sys.executable, "duckdb-blood.py", "run", "--dev")
        self.assertEqual(output, "Revenue: 750 cents\n")
        self.assertEqual(initial, ((fresh / "package.blood").read_bytes(), (fresh / "package.lock").read_bytes()))

    def test_existing_app_with_optional_adapters(self):
        shutil.copyfile(ROOT / "tests/consumer/main.blood", self.app / "main.blood")
        self.manifest.write_text("// Existing consumer\n" + self.manifest.read_text())
        invoke(self.env, self.app, "blood", "pkg", "add", "sql", "--caps", "Clock")
        self.manifest.write_text(self.manifest.read_text().replace("Dep {", "Dep {\n        // Service provider\n       "))
        self.launch("add", "--arrow")
        self.assertNotIn("duckdb.sql", self.manifest.read_text())
        self.launch("add", "--rev", self.rev, "--sql")
        self.assertTrue(self.manifest.read_text().startswith("// Existing consumer\n"))
        self.assertIn("// Service provider", self.manifest.read_text())
        initial = self.manifest.read_bytes(), self.lock.read_bytes()
        self.launch("add", "--sql", "--arrow", GIT_ALLOW_PROTOCOL="none")
        self.assertEqual(initial, (self.manifest.read_bytes(), self.lock.read_bytes()))
        for name in ("duckdb", "duckdb.sql", "duckdb.arrow"):
            package = self.info(name)
            self.assertEqual(package["source"]["commit"], self.rev)
            self.assertTrue(package["allow_ffi"])
        self.assertEqual(self.info("duckdb.sql")["caps"], ["Clock"])
        self.assertFalse(self.info("arrow")["allow_ffi"])
        skill = Path(self.launch("skill", "--path").strip())
        self.assertEqual(self.launch("skill"), skill.read_text(encoding="utf-8"))
        self.launch("run", "--release")
        self.assertTrue((self.app / "sales.parquet").read_bytes().startswith(b"PAR1"))

    def test_workspace_and_failed_adapter_rollback(self):
        (self.base / "workspace.blood").write_text('Workspace { members: ["consumer"] }\n')
        self.lock = self.base / "package.lock"
        self.manifest.write_text(self.manifest.read_text().replace("Package {", "Package {\n    caps: []"))
        original = self.manifest.read_bytes()
        self.assertIn("Clock", self.launch("add", "--sql", fails=True))
        self.assertFalse(self.lock.exists())
        self.assertEqual(self.manifest.read_bytes(), original)
        self.launch("add")
        self.assertFalse((self.app / "package.lock").exists())
        initial = self.manifest.read_bytes(), self.lock.read_bytes()
        self.assertIn("Clock", self.launch("add", "--arrow", "--sql", fails=True))
        self.assertEqual(initial, (self.manifest.read_bytes(), self.lock.read_bytes()))
        script = 'import os,sys; assert os.environ["BLOOD_CC"]; print(sys.argv[1])'
        self.assertEqual(self.launch("exec", sys.executable, "-c", script, "with spaces"), "with spaces\n")

    def test_member_with_a_siblings_pin(self):
        invoke(self.env, self.base, "blood", "new", "sibling")
        (self.base / "workspace.blood").write_text('Workspace { members: ["consumer", "sibling"] }\n')
        self.launch("add")
        lock = (self.base / "package.lock").read_bytes()
        self.app = self.base / "sibling"
        self.launch("add", GIT_ALLOW_PROTOCOL="none")
        self.assertIn('name: "duckdb"', (self.app / "package.blood").read_text())
        self.assertEqual((self.base / "package.lock").read_bytes(), lock)

    @unittest.skipUnless(sys.platform == "linux", "uses the Linux toolchain layout")
    def test_git_override_and_helper_permissions(self):
        git = self.base / "git-override"
        log = self.base / "git-called"
        git.write_text('#!/bin/sh\nif [ "$1" = "ls-remote" ]; then pwd > "$TEST_GIT_LOG"; fi\n'
                       'exec "$TEST_REAL_GIT" "$@"\n')
        git.chmod(0o755)
        self.launch("add", BLOOD_GIT=str(git), TEST_GIT_LOG=str(log), TEST_REAL_GIT=shutil.which("git"))
        self.assertNotEqual(Path(log.read_text().strip()), self.app)
        tool = self.app / self.info("duckdb")["cache_path"] / "tools/static-clang"
        tool.chmod(0o444)
        self.assertIn("Cannot execute", self.launch("add", fails=True))
        self.assertIn("Cannot execute", self.launch("run", fails=True))

    def test_refuse_modified_skill(self):
        self.launch("add")
        skill = Path(self.launch("skill", "--path").strip())
        skill.chmod(0o644)
        skill.write_text("Unexpected replacement")
        skill.chmod(0o444)
        for args in [("skill",), ("skill", "--path")]:
            self.assertIn("differs from its locked tree", self.launch(*args, fails=True))

    def test_refuse_unverified_tools(self):
        self.launch("add")
        self.assertIn("BLOOD_PKG_ALLOW_LOCAL", self.launch("add", fails=True, BLOOD_PKG_ALLOW_LOCAL="0"))
        other = (self.base / "other").as_uri()
        self.assertIn("Expected duckdb pinned", self.launch("add", fails=True, DUCKDB_BLOOD_REPO=other))
        clean = self.lock.read_text()
        for field, replacement in ((self.rev, "b" * 40), ("pkg/duckdb", "pkg/fake"),
                                   (self.env["DUCKDB_BLOOD_REPO"], "https://example.invalid/untrusted.git")):
            self.lock.write_text(clean.replace(field, replacement))
            self.launch("exec", sys.executable, "-c", "pass", fails=True)
        self.lock.write_text(clean)
        helper = self.app / self.info("duckdb")["cache_path"] / "tools/with-duckdb.py"
        helper.chmod(0o755)
        helper.write_text('from pathlib import Path\nPath("executed").touch()\n')
        helper.chmod(0o555)
        self.assertIn("differs from its locked tree", self.launch("run", fails=True))
        self.assertFalse((self.app / "executed").exists())

    def test_refuse_branch_even_when_the_lock_matches(self):
        invoke(self.env, self.app, "blood", "pkg", "add", self.env["DUCKDB_BLOOD_REPO"],
               "--rev", "master", "--path", "pkg/duckdb", "--allow-ffi")
        initial = self.manifest.read_bytes(), self.lock.read_bytes()
        self.assertIn("Expected duckdb pinned", self.launch("add", "--rev", self.rev, fails=True))
        self.assertIn("Expected duckdb pinned", self.launch("build", fails=True))
        self.assertEqual(initial, (self.manifest.read_bytes(), self.lock.read_bytes()))


if __name__ == "__main__":
    unittest.main()
