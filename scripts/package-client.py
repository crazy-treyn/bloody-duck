#!/usr/bin/env python3
"""Prepare a native Git package. Nothing in this script runs in a consumer."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import runpy
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urljoin

ROOT = Path(__file__).resolve().parents[1]
HOST = {("linux", "x86_64"): "linux-x64", ("darwin", "arm64"): "macos-arm64",
        ("win32", "amd64"): "windows-x64"}.get((sys.platform, platform.machine().lower()))
PINS = json.loads((ROOT / "scripts/client-libraries.json").read_text())
PACKAGES = {"pkg/duckdb": "duckdb", "pkg/arrow": "duckdb.arrow", "pkg/sql-duckdb": "duckdb.sql",
            "examples/sales": "examples/sales"}
LIBS = ["duckdb_static", "core_functions_extension", "parquet_extension", "json_extension"]


def native_inputs(target, work):
    """Rebuild the Linux inputs for local release checks, or use pinned CI inputs."""
    if os.environ.get("DUCKDB_BLOOD_LIBRARIES"):
        return Path(os.environ["DUCKDB_BLOOD_LIBRARIES"])
    if target != HOST or target == "windows-x64":
        raise SystemExit("Supply the prepared native directory with --libraries")
    helpers = ROOT / "scripts"
    stock = Path(subprocess.check_output([helpers / "with-duckdb.sh", "--lib-dir"], text=True,
                                         env=dict(os.environ, DUCKDB_LINK="static")).strip())
    if target == "macos-arm64":
        return stock
    libs = work / "native"
    subprocess.run([helpers / "compact-linux.sh", stock, libs], check=True)
    return libs


def manifest(source, target):
    # Only the package-relative link inputs differ from the source workspace.
    # Keep all C sources, granted symbols, flags and system libraries unchanged.
    marker = "            libs: " + json.dumps(LIBS)
    if source.count(marker) != 1:
        raise SystemExit("Unexpected native library list in pkg/duckdb/package.blood")
    libs = LIBS
    if target == "windows-x64":
        libs = [f"duckdb_static_{n}" for n in range(3)] + LIBS[1:]
    macro = "BLOODDUCK_" + target.upper().replace("-", "_")
    return source.replace(marker, f'            c_flags: ["-D{macro}"]\n'
                          '            lib_dirs: ["native"]\n'
                          f'            libs: {json.dumps(libs)}')


def copy_libraries(src, dst, target):
    expected = PINS[target]
    if not expected or src.is_symlink() or {p.name for p in src.iterdir()} != expected.keys():
        raise SystemExit(f"Unexpected {target} library set in {src}")
    dst.mkdir()
    entries = []
    for name, digest in sorted(expected.items()):
        path = src / name
        if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size < 100 * 1024**2:
            raise SystemExit(f"Invalid static library or Git blob too large: {name}")
        copy = dst / name
        shutil.copyfile(path, copy)
        if hashlib.sha256(copy.read_bytes()).hexdigest() != digest:
            raise SystemExit(f"Checksum mismatch for {target}/{name}")
        entries.append(f"{digest}  native/{name}\n")
    (dst.parent / "SHA256SUMS").write_bytes("".join(entries).encode("ascii"))


def include_guides(source, driver, revision):
    # Use the same audited inputs as the driver. Keep the starters outside
    # src/ so consumers compile only the code they copy into their project.
    (driver / "starter").mkdir()
    for name in ("quickstart", "typed"):
        (driver / "starter" / f"{name}.blood").write_bytes(source[Path("examples", name, "main.blood")])

    guides = ("native-guide.md", "native-api.md", "adapters.md", "errors.md", "platforms.md")
    docs_url = f"https://github.com/crazy-treyn/bloody-duck/blob/{revision}/docs/"

    def resolve(match):
        href = match[1]
        if href.partition("#")[0] in guides:
            return match[0]
        return f"]({urljoin(docs_url, href)})"

    (driver / "docs").mkdir()
    for name in guides:
        page = source[Path("docs", name)].decode()
        content = re.sub(r"\]\((?!#)([^:)\s]+)\)", resolve, page)
        (driver / "docs" / name).write_bytes(content.encode())


def assemble(folder, target, libraries, revision):
    # Reuse the checked source-archive inventory. Exclude local stores, build
    # tools and client setup scripts, including any untracked package files.
    release = runpy.run_path(str(ROOT / "scripts/package-release.py"))
    source = release["sources"]()
    if revision != "master":
        # Match the actual bytes, including tracked files with local edits.
        # Do not use checkout filters to establish release provenance.
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        if revision != head:
            raise SystemExit("The requested source revision must be the checked-out commit")
        tree = subprocess.check_output(["git", "ls-tree", "-r", "-z", head], cwd=ROOT)
        tracked = {}
        for line in tree.split(b"\0"):
            if line:
                meta, name = line.split(b"\t", 1)
                tracked[Path(os.fsdecode(name))] = meta.split()[2].decode()
        for path, data in source.items():
            oid = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
            if tracked.get(path) != oid:
                raise SystemExit(f"Release input differs from the source commit: {path}")
    folder.mkdir()
    for src, dst in PACKAGES.items():
        for path, data in source.items():
            if Path(src) not in path.parents:
                continue
            out = folder / dst / path.relative_to(src)
            out.parent.mkdir(parents=True, exist_ok=True)
            if dst == "duckdb" and out.name == "package.blood":
                data = manifest(data.decode(), target).encode()
            if out.suffix in (".py", ".sh", ".ps1") or data.startswith(b"#!"):
                raise SystemExit(f"Unexpected executable in consumer package: {path}")
            out.write_bytes(data)
    include_guides(source, folder / "duckdb", revision)
    copy_libraries(libraries, folder / "duckdb/native", target)
    for name in ("LICENSE", "package.lock"):
        (folder / name).write_bytes(source[Path(name)])
    (folder / ".gitattributes").write_bytes(b"* text=auto eol=lf\n*.a binary\n*.lib binary\n")
    workspace = 'Workspace {\n    toolchain: "0.0.24"\n    members: ' + json.dumps(list(PACKAGES.values())) + '\n}\n'
    (folder / "workspace.blood").write_bytes(workspace.encode())
    command = f"blood pkg add github:crazy-treyn/bloody-duck --branch pkg/{target}"
    readme = f"""# Bloody Duck · {target}

Experimental Blood 0.0.24 packages with DuckDB 2.0.1 linked into your app.
The client opts into unstable v2 C functions.

For a new project, run `blood toolchain use 0.0.24` in the package directory.
Install the driver and commit `package.blood` and `package.lock` together.

```sh
{command} --path duckdb --allow-ffi
```

Use ordinary `blood run`, `blood test` and `blood build --release`. No separate
DuckDB install is needed. For the optional adapters, add the driver first.

```sh
{command} --path duckdb.arrow --allow-ffi
blood pkg add sql --caps Clock
{command} --path duckdb.sql --allow-ffi --caps Clock
```

Keep all DuckDB packages at one revision. If the branch has advanced, review
the changes from `blood pkg update` before adding an adapter, or pin all three
to the driver's existing commit. See the [upgrade guide](https://github.com/crazy-treyn/bloody-duck/tree/{revision}#optional-adapters).

[Source and guide](https://github.com/crazy-treyn/bloody-duck/tree/{revision}) ·
[Native guide](duckdb/docs/native-guide.md) · [Quickstart](duckdb/starter/quickstart.blood) ·
[Sales example](examples/sales/main.blood) · [Typed CLI](duckdb/starter/typed.blood) ·
[Agent skill](duckdb/skills/bloody-duck/SKILL.md) ·
[Library checksums](duckdb/SHA256SUMS) · [Client license](LICENSE) ·
[DuckDB license](duckdb/src/duckdb/LICENSE) · [Third-party notices](duckdb/DuckDB-THIRD-PARTY-NOTICES.txt)
"""
    (folder / "README.md").write_bytes(readme.encode())
    size = sum(p.stat().st_size for p in (folder / "duckdb").rglob("*") if p.is_file())
    if size > 256 * 1024**2:
        raise SystemExit(f"Driver exceeds Blood's package limit ({size} bytes)")
    print(f"Prepared {target} driver ({size:,} bytes)", flush=True)


def test_package(folder, work):
    env = os.environ.copy()
    for name in ("BLOOD_CC", "BLOOD_WIN_DIRECT_LLD", "BLOOD_DIRECT_LD", "BLOOD_DB", "BLOOD_DAEMON",
                 "BLOOD_TEST_VM", "LIBRARY_PATH", "LD_LIBRARY_PATH", "DUCKDB_SHARED_LIBRARY", "DUCKDB_LINK"):
        env.pop(name, None)
    env.update(BLOOD_NO_VERDICT_CACHE="1", DUCKDB_BLOOD_PACKAGE=str(folder))
    # Never put a Blood store or the test caches into a published tree.
    app = work / "workspace"
    shutil.copytree(folder, app)
    subprocess.run(["blood", "pkg", "fetch"], cwd=app, env=env, check=True)
    result = subprocess.run(["blood", "test", "--release"], cwd=app, env=env, check=False,
                            text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    print(result.stdout, end="", flush=True)
    result.check_returncode()
    if not re.search(r"(?m)^ok listed=0 picked=([1-9][0-9]*) executed=\1 passed=\1 failed=0 skipped=0 refused=0$", result.stdout):
        raise SystemExit("Incomplete distribution suite")
    subprocess.run([sys.executable, ROOT / "tests/installation.py"], cwd=ROOT, env=env, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=PINS, default=HOST)
    parser.add_argument("--libraries", type=Path, help="prepared library directory for this target")
    parser.add_argument("--source", default="master", help="source commit to link from the package README")
    parser.add_argument("--test", action="store_true", help="run the distribution suite and clean external installs")
    parser.add_argument("-o", "--output", type=Path, help="new directory for the Git release tree")
    args = parser.parse_args()
    if not args.target or (args.test and args.target != HOST):
        parser.error("Tests require a matching native host")
    if not args.test and not args.output:
        parser.error("Specify --test and/or --output")
    if args.source != "master" and not re.fullmatch("[0-9a-f]{40}", args.source):
        parser.error("Expected a full Git source revision")
    if args.output and (args.output.exists() or args.output.is_symlink()):
        parser.error("The destination must not already exist")
    with TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        inputs = args.libraries or native_inputs(args.target, work)
        folder = work / "package"
        assemble(folder, args.target, inputs, args.source)
        if args.test:
            test_package(folder, work)
        if args.output:
            shutil.copytree(folder, args.output)


if __name__ == "__main__":
    main()
