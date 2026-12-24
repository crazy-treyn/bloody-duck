#!/usr/bin/env python3
"""Install duckdb-blood and run Blood with the project's pinned DuckDB tools."""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import NamedTemporaryFile, TemporaryDirectory


REPOSITORY = "https://github.com/crazy-treyn/duckdb-blood.git"
PACKAGES = {"duckdb": "pkg/duckdb", "duckdb.arrow": "pkg/arrow", "duckdb.sql": "pkg/sql-duckdb"}


def executable(name):
    # Use absolute search paths. Windows may otherwise try the application's
    # own directory first. Mirror Blood's Git override and default locations.
    dirs = os.get_exec_path()
    if name == "git":
        override = os.environ.get("BLOOD_GIT", "").strip()
        if override:
            path = Path(override)
            if not path.is_absolute() or not path.is_file() or not os.access(path, os.X_OK):
                raise SystemExit("BLOOD_GIT must be an absolute path to an executable file")
            return str(path)
        if os.name == "posix":
            dirs = ["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin", *dirs]
    for directory in dirs:
        path = Path(directory) / (name + ".exe" if os.name == "nt" else name)
        if path.is_absolute() and path.is_file() and os.access(path, os.X_OK):
            return str(path)
    raise SystemExit(f"Install {name} and put it on PATH first")


def repository():
    url = os.environ.get("DUCKDB_BLOOD_REPO", REPOSITORY)
    fixture = os.environ.get("BLOOD_PKG_ALLOW_LOCAL") == "1" and re.fullmatch(
        r"file:///(?:[A-Za-z]:/)?[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*", url)
    if url != REPOSITORY and not fixture:
        raise SystemExit("DUCKDB_BLOOD_REPO only supports file:/// fixtures with BLOOD_PKG_ALLOW_LOCAL=1")
    return url


def pkg(*args, missing=None):
    # Keep Blood in charge of parsing manifests, resolving workspaces and granting capabilities.
    process = subprocess.run([executable("blood"), "pkg", *args, "--json"], stdout=subprocess.PIPE, encoding="utf-8")
    try:
        result = json.loads(process.stdout)
    except ValueError:
        raise SystemExit(process.stdout or "Expected JSON from blood pkg " + args[0])
    if process.returncode or not result.get("ok"):
        reason = result.get("error", result.get("message", process.stdout))
        if missing is not None and re.fullmatch(missing, reason):
            return None
        details = "".join("\n  " + item["snippet"] for item in result.get("required", []) if "snippet" in item)
        raise SystemExit(f"blood pkg {args[0]} failed: {reason}{details}")
    return result


def info(name):
    return pkg("info", name, missing=re.escape(f"package '{name}' not found in package.lock or workspace"))


def has_direct_dependency(name):
    # Re-adding an existing Dep can erase its comments. info alone is workspace-wide,
    # so look for a direct edge from this member rather than a sibling's lock entry.
    package = info(name)
    if not package:
        return False
    source = package["source"]
    if name in ("arrow", "sql") and (source.get("url") != "https://github.com/anomalyco/blood.git"
                                    or source.get("path") != "pkg/" + name):
        raise SystemExit(f"Expected the Blood {name} package. Refusing to replace the existing dependency.")
    root = Path(package["cache_path"]).resolve().parents[2]
    for chain in pkg("why", name)["chains"]:
        if not chain["test_only"] and len(chain["nodes"]) == 2:
            member = info(chain["nodes"][0])
            if member and root / member["source"]["path"] == Path.cwd():
                return True
    return False


def pinned(url, revision=None):
    core = None
    for name, path in PACKAGES.items():
        package = info(name)
        if not package:
            continue
        source = package["source"]
        commit = source.get("commit") or ""
        if (source.get("url") != url or source.get("path") != path or source.get("kind") != "git"
                or source.get("tag") or source.get("branch") or source.get("rev") != commit
                or not re.fullmatch("[0-9a-f]{40}", commit)
                or package["test_only"] or not package["allow_ffi"]):
            raise SystemExit(f"Expected {name} pinned by commit to {url} at {path} with allow_ffi")
        if revision and revision != commit:
            raise SystemExit(f"Conflicting {name} revision {commit}. Expected {revision}.")
        revision = commit
        if name == "duckdb":
            core = source
    return core


def verified_package(url, revision=None):
    source = pinned(url, revision)
    if not source:
        raise SystemExit("Run 'python duckdb-blood.py add' in the application directory first.")
    # info reads the lock and package metadata without checking file contents.
    # fetch verifies provenance and bytes and restores a clean clone's project mount.
    verified = pkg("fetch")["deps"]
    package = info("duckdb")
    if not package or package["source"] != source or not any(
            d["name"] == "duckdb" and d["hash"] == source["hash"] and d["rev"] == source["commit"]
            and d["allow_ffi"] for d in verified):
        raise SystemExit("DuckDB dependency changed during verification")
    mount = Path(os.path.abspath(package.get("cache_path", "")))
    expected = Path(".blood", "pkgs", source["hash"].removeprefix("blake3:"))
    root = mount.parent.parent.parent
    if (mount != root / expected or root not in (Path.cwd(), *Path.cwd().parents)
            or mount.resolve() != mount or not (root / "package.lock").is_file()):
        raise SystemExit("Expected a verified DuckDB package in the project's .blood/pkgs")
    # Blood's portable package hashes do not include the executable bits.
    tools = mount / "tools"
    required = ["with-duckdb.py"]
    if sys.platform == "linux":
        required += ["with-duckdb.sh", "static-clang", "shared-clang"]
    elif sys.platform == "darwin":
        required += ["shared-clang"]
    elif os.name == "nt":
        required += ["windows-clang.c"]
    for name in required:
        tool = tools / name
        if not tool.is_file() or tool.resolve() != tool:
            raise SystemExit(f"This DuckDB revision does not include the native build tools ({name})")
        if name != "with-duckdb.py" and os.name == "posix" and not os.access(tool, os.X_OK):
            raise SystemExit(f"Cannot execute {tool}. Restore its executable permissions or use an executable filesystem.")
    return mount


def snapshot(paths):
    files = {}
    for path in paths:
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise SystemExit(f"Expected a regular file: {path}")
        files[path] = (path.read_bytes(), path.stat().st_mode) if path.exists() else None
    return files


@contextmanager
def package_edits():
    # Blood commits a single add atomically. Restore the earlier successful
    # commands too if a later adapter fails. A member's lock belongs to its workspace.
    here = Path.cwd()
    if not (here / "package.blood").is_file():
        raise SystemExit("Run add from a Blood package directory containing package.blood")
    paths = {here / "package.blood", here / "package.lock"}
    for parent in (here, *here.parents):
        if (parent / "workspace.blood").is_file():
            paths.add(parent / "package.lock")
            break
    before = expected = snapshot(paths)

    def edit(*args):
        nonlocal expected
        if snapshot(paths) != expected:
            raise SystemExit("Project files changed during installation")
        result = pkg(*args)
        expected = snapshot(paths)
        if result.get("updated") or result.get("removed"):
            raise SystemExit("Refusing to change existing dependency pins")

    try:
        yield edit
    except BaseException:
        current = snapshot(paths)
        for path, original in before.items():
            if current[path] != expected[path] or original == expected[path]:
                continue
            if original is None:
                path.unlink()
            else:
                with NamedTemporaryFile(dir=path.parent, delete=False) as temp:
                    temp.write(original[0])
                try:
                    os.chmod(temp.name, original[1] & 0o777)
                    os.replace(temp.name, path)
                finally:
                    Path(temp.name).unlink(missing_ok=True)
        raise


def add(url, argv):
    parser = argparse.ArgumentParser(prog="duckdb-blood.py add", allow_abbrev=False,
                                     description="Add the native DuckDB dependency with FFI.")
    parser.add_argument("--rev", type=str.lower, help="40-character Git revision, defaults to existing pin or master")
    parser.add_argument("--arrow", action="store_true", help="add Blood Arrow and duckdb.arrow with FFI")
    parser.add_argument("--sql", action="store_true", help="add Blood SQL and duckdb.sql with Clock and FFI")
    args = parser.parse_args(argv)
    if args.rev is not None and not re.fullmatch("[0-9a-f]{40}", args.rev):
        parser.error("--rev requires a full 40-character Git revision")
    with package_edits() as edit:
        existing = pinned(url, args.rev)
        if pkg("fetch", missing=r"manifest missing: (?:\.\.[/\\])*package\.lock") is None:
            edit("lock")
            existing = pinned(url, args.rev)
        rev = args.rev or (existing and existing["commit"])
        if not rev:
            with TemporaryDirectory() as work:
                head = subprocess.check_output(
                    [executable("git"), "ls-remote", "--exit-code", "--refs", url, "refs/heads/master"],
                    cwd=work, text=True, timeout=60, env=dict(os.environ, GIT_TERMINAL_PROMPT="0"))
            rev = head.split("\t", 1)[0]
            if not re.fullmatch("[0-9a-f]{40}", rev):
                raise SystemExit("Could not resolve DuckDB client revision")

        def client(name, *flags):
            if not has_direct_dependency(name):
                edit("add", url, "--rev", rev, "--path", PACKAGES[name], "--name", name, "--allow-ffi", *flags)

        client("duckdb")
        if args.arrow:
            if not has_direct_dependency("arrow"):
                edit("add", "arrow")
            client("duckdb.arrow")
        if args.sql:
            if not has_direct_dependency("sql"):
                edit("add", "sql", "--caps", "Clock")
            client("duckdb.sql", "--caps", "Clock")
        verified_package(url, rev)
    print(f"Ready with duckdb-blood at {rev}")


def skill(url, argv):
    parser = argparse.ArgumentParser(prog="duckdb-blood.py skill", allow_abbrev=False,
                                     description="Show the agent skill shipped with this client.")
    parser.add_argument("--path", action="store_true", help="print the absolute path to SKILL.md")
    args = parser.parse_args(argv)
    here = Path.cwd()
    if (here == Path(__file__).resolve().parent and (here / "workspace.blood").is_file()
            and not (here / "package.blood").exists() and (here / "pkg/duckdb/package.blood").is_file()):
        package = here / "pkg/duckdb"
    else:
        package = verified_package(url)
    source = package / "skills/duckdb-blood/SKILL.md"
    if not source.is_file() or source.resolve() != source:
        raise SystemExit("This DuckDB revision does not include an agent skill")
    if args.path:
        print(source)
    else:
        sys.stdout.buffer.write(source.read_bytes())


def main(argv):
    if not argv or argv[0] in ("--help", "-h"):
        print("Usage: python duckdb-blood.py add [--arrow] [--sql] [--rev SHA]\n"
              "       python duckdb-blood.py run|build|test [BLOOD_ARGS...]\n"
              "       python duckdb-blood.py exec COMMAND [ARGS...]\n"
              "       python duckdb-blood.py skill [--path]")
        return 0 if argv else 2
    url = repository()
    if argv[0] == "skill":
        return skill(url, argv[1:])
    if argv[0] == "add":
        return add(url, argv[1:])
    if argv[0] in ("run", "build", "test"):
        command = [executable("blood"), *argv]
    elif argv[0] == "exec" and len(argv) > 1:
        command = argv[1:]
    else:
        raise SystemExit("Expected add, run, build, test, exec COMMAND or skill. See --help.")
    tool = verified_package(url) / "tools/with-duckdb.py"
    args = [sys.executable, "-I", "-B", tool, *command]
    if os.name == "posix":
        os.execv(sys.executable, args)
    return subprocess.run(args).returncode


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
