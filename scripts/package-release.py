#!/usr/bin/env python3
"""Package the explicitly listed release sources, independent of Git state."""
import argparse
import gzip
from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import re
import tarfile
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
VERSION = "0.1.0"
NAME = f"bloody-duck-{VERSION}"

# Require a complete checkout, even when packaging before the first Git commit.
REQUIRED = {
    ".": ".gitattributes .gitignore README.md RELEASING.md SECURITY.md CONTRIBUTING.md CHANGELOG.md LICENSE workspace.blood package.lock",
    ".github/workflows": "browser.yml native.yml",
    "assets": "icon.svg",
    "bench": "README.md compare.py lookup.go lookup.rs lookup-ns.json compile.py main.blood native.c package.blood run.sh streaming.py tpch.blood tpch.go tpch.py tpch.rs tpch-ns.json workloads.blood workloads.sh",
    "docs": (
        "adapters.md browser.md deployment.md errors.md native-api.md "
        "native-guide.md platforms.md remote-data.md"
    ),
    "examples/quickstart": "README.md main.blood",
    "examples/typed": "main.blood",
    "examples/sales": "example_tests.blood main.blood package.blood",
    "pkg/arrow": (
        "LICENSE README.md package.blood append.blood columnar.blood dictionary.blood reader.blood temporal.blood "
        "nested_write.blood view.blood append_tests.blood dictionary_tests.blood reader_tests.blood temporal_tests.blood "
        "nested_read_tests.blood nested_write_tests.blood view_tests.blood"
    ),
    "pkg/duckdb": "LICENSE README.md package.blood DuckDB-THIRD-PARTY-NOTICES.txt",
    "pkg/duckdb/skills/bloody-duck": "SKILL.md",
    "pkg/duckdb/skills/bloody-duck/agents": "openai.yaml",
    "pkg/duckdb/src": (
        "arrow.c arrow_bridge.blood bridge.c bridge.h bulk.blood bulk.c client.blood columns.c control.blood "
        "describe.blood engine.blood extensions.blood json.c nested.blood nested.c params.c "
        "parquet.c pool.blood prepared.blood rows.blood transaction.blood values.blood "
        "affinity_tests.blood bulk_tests.blood client_tests.blood describe_tests.blood guard_tests.blood nested_tests.blood parallel_tests.blood pool_tests.blood "
        "prepared_tests.blood rows_tests.blood transaction_tests.blood values_tests.blood vector_tests.blood"
    ),
    "pkg/duckdb/src/duckdb": "LICENSE duckdb_static_extension.h duckdb_v2.h",
    "pkg/sql-duckdb": "LICENSE README.md package.blood adapter.blood adapter_tests.blood",
    "research": "architecture.md",
    "research/probe": ".gitignore lib.blood package.blood reference.c run.sh",
    "scripts": (
        "build-native.py build-windows-engine.ps1 check-abi.py compact-linux.sh measure-size.sh "
        "package-client.py package-release.py client-libraries.json repack_windows.py ci-linux.sh test-cache.sh "
        "test-consumer.sh test-docs.sh test-engine-tsan.sh test-native.sh test-ownership.sh test.sh verify-release.sh "
        "shared-clang static-clang windows-clang.c with-duckdb.ps1 with-duckdb.sh"
    ),
    "tests": "arrow_layout.c bulk.c control.c installation.py native_bundle.py native_stress.c vector_views.c windows-install.ps1",
    "tests/consumer": "main.blood package.blood.in",
    "web": "README.md package.json package-lock.json package.lock workspace.blood",
    "web/checks": (
        "bench.mjs bridge.mjs engine.mjs extensions.mjs grants.mjs install.mjs matrix.mjs "
        "presigned.mjs private-aws.mjs private-aws-input.mjs private-config.mjs private-runtime.mjs private-s3.sh "
        "reference.mjs remote.mjs server.mjs "
        "suite.mjs through-blood.mjs"
    ),
    "web/checks/private-s3": (
        "container.sh package-lock.json package.json run.mjs server.mjs store.mjs"
    ),
    "web/demo": "app.blood demo.js duck.svg index.html package.blood style.css",
    "web/duckdb.web": "LICENSE README.md package.blood",
    "web/duckdb.web/src": "arrow.blood arrow_tests.blood client.blood client_tests.blood types.blood wire.blood",
    "web/example": "app.blood package.blood sales.html sales.js",
    "web/files": "app.blood package.blood files.html files.js files.css",
    "web/stream": "app.blood package.blood stream.html stream.js",
    "web/extensions": "README.md extensions.mjs fetch.mjs",
    "web/fixture": "app.blood package.blood",
    "web/host": (
        "bridge.mjs build.mjs connection.mjs engine.mjs grants.mjs index.mjs package.mjs "
        "private.mjs private-runtime.mjs private-worker.mjs protocol.mjs resources.mjs wire.mjs"
    ),
    "web/notices": "README.md JavaScript.txt WebAssembly.txt",
}


def walk_error(error):
    raise error  # Never silently omit unreadable directories.


def sources():
    required = {Path(d, f) for d, files in REQUIRED.items() for f in files.split()}
    files = {}
    for directory, dirs, names in os.walk(ROOT, onerror=walk_error):
        parent = Path(directory).relative_to(ROOT)
        dirs[:] = [d for d in dirs if d not in (".git", ".blood", "__pycache__")
                   and parent / d not in (Path("build"), Path("web/node_modules"), Path("web/extensions/assets"))]
        for name in dirs + names:
            path = parent / name
            source = ROOT / path
            if source.is_symlink():
                raise SystemExit(f"Refusing a symlink in the source tree: {path}")
            if name in dirs:
                continue
            if path not in required:
                if name == "AGENTS.md":
                    continue
                if name == "LICENSE" or name.endswith((
                    ".md", ".go", ".rs", ".blood", ".blood.in", ".c", ".h", ".py", ".sh", ".ps1", ".svg", ".yml", ".yaml", "-clang",
                    ".js", ".mjs", ".html", ".css", ".json", ".lock",
                )):
                    raise SystemExit(f"Source outside the release allowlist: {path}")
                continue
            if not source.is_file() or not source.stat().st_size:
                raise SystemExit(f"Expected a nonempty regular file: {path}")
            files[path] = source.read_bytes()
    missing = required - files.keys()
    if missing:
        raise SystemExit("Missing release files: " + ", ".join(map(str, sorted(missing))))
    for package in ("pkg/duckdb", "pkg/arrow", "pkg/sql-duckdb", "web/duckdb.web"):
        if files[Path(package, "LICENSE")] != files[Path("LICENSE")]:
            raise SystemExit(f"License mismatch in {package}")
        manifest = files[Path(package, "package.blood")].decode()
        versions = re.findall(r'(?m)^[ \t]*version[ \t]*:[ \t]*"([^"\n]+)"[ \t]*,?[ \t]*(?://.*)?$', manifest)
        if versions != [VERSION]:
            raise SystemExit(f"Release version mismatch in {package}")
    vendor = files[Path("pkg/duckdb/src/duckdb/LICENSE")]
    if sha256(vendor).hexdigest() != "075c33400ffcb0c586dd106a029d3e733e9da3693f8fcb9cebfc651c8a2f14e3":
        raise SystemExit("Expected the original DuckDB v2.0.1 license")
    notices = files[Path("pkg/duckdb/DuckDB-THIRD-PARTY-NOTICES.txt")]
    if sha256(notices).hexdigest() != "1dc8e1064d36247dcd04b5e40fcae95b12f3fb857da7a7034702499115cd6777":
        raise SystemExit("Expected the verified DuckDB v2.0.1 third-party notices")
    return files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, nargs="?", default=ROOT / "build")
    output = parser.parse_args().output
    files = sources()
    if output.is_symlink():
        raise SystemExit(f"Refusing a symlink as the output directory: {output}")
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output) as tmp:
        archive = Path(tmp, NAME + ".tar.gz")
        with archive.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tar:
                for path, data in sorted(files.items()):
                    # Fresh TarInfo leaves uid, gid and mtime zero and both names empty.
                    member = tarfile.TarInfo(f"{NAME}/{path}")
                    member.mode = 0o755 if data.startswith(b"#!") else 0o644
                    member.size = len(data)
                    tar.addfile(member, BytesIO(data))
        checksum = archive.with_name(archive.name + ".sha256")
        checksum.write_text(f"{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n")
        archive.replace(output / archive.name)
        checksum.replace(output / checksum.name)
        print((output / archive.name).absolute())


if __name__ == "__main__":
    main()
