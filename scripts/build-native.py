#!/usr/bin/env python3
"""Build, execute, inspect and package the standalone sales example."""
import hashlib
import os
from pathlib import Path
import platform
import re
import shutil
import struct
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import zipfile

ROOT = Path(__file__).resolve().parents[1]
LINK = (["pwsh", "-NoProfile", "-File", str(ROOT / "scripts/with-duckdb.ps1"), "blood"]
        if os.name == "nt" else [str(ROOT / "scripts/with-duckdb.sh"), "blood"])
VERSION = "0.2.3"
BLOOD_NOTICES = ("LICENSE", "THIRD-PARTY-NOTICES.md", "UNICODE-LICENSE.txt")


def capture(*args, **kwargs):
    result = subprocess.run(args, text=True, stdout=subprocess.PIPE, **kwargs)
    if result.returncode:
        print(result.stdout, flush=True)
        result.check_returncode()
    return result.stdout


def windows_imports(deps):
    # Collect whole names before checking them. A restricted filename pattern
    # would silently drop imports such as libstdc++-6.dll from dumpbin output.
    imports = [line.strip() for line in deps.splitlines() if line.strip().lower().endswith(".dll")]
    system = {"kernel32.dll", "rstrtmgr.dll", "bcrypt.dll", "advapi32.dll", "ws2_32.dll",
              "api-ms-win-core-synch-l1-2-0.dll"}
    if not imports or any(dep.lower() not in system for dep in imports):
        raise SystemExit(f"Unexpected Windows imports\n{deps}")
    return imports


def inspect(exe):
    if sys.platform == "win32":
        imports = windows_imports(capture("dumpbin.exe", "/nologo", "/dependents", exe))
        with exe.open("rb") as image:
            image.seek(60)
            image.seek(struct.unpack("<I", image.read(4))[0])
            if image.read(6) != b"PE\0\0\x64\x86":
                raise SystemExit("Expected an x64 Windows executable")
    elif sys.platform == "darwin":
        if capture("lipo", "-archs", exe).strip() != "arm64":
            raise SystemExit("Expected native Apple Silicon code")
        deps = capture("otool", "-L", exe)
        imports = [line.strip().split(" (", 1)[0] for line in deps.splitlines()[1:]]
        if not imports or any(not dep.startswith(("/usr/lib/", "/System/Library/")) for dep in imports):
            raise SystemExit(f"Unexpected macOS imports\n{deps}")
        subprocess.run(["codesign", "--verify", "--strict", exe], check=True)
    else:
        deps = capture("readelf", "-Wld", exe)
        if "NEEDED" in deps or "INTERP" in deps:
            raise SystemExit("Expected a static Linux executable")
        imports = []
    print("Dynamic dependencies", imports, flush=True)
    return imports


def package(work, host, exe, imports, blood):
    stem = f"bloody-duck-{VERSION}-{host}"
    app = ".\\" + exe.name if os.name == "nt" else "./" + exe.name
    licenses = {"LICENSE": ROOT / "LICENSE", "LICENSE-DuckDB": ROOT / "pkg/duckdb/src/duckdb/LICENSE",
                "DuckDB-THIRD-PARTY-NOTICES.txt": ROOT / "pkg/duckdb/DuckDB-THIRD-PARTY-NOTICES.txt"}
    for filename in BLOOD_NOTICES:
        licenses["Blood-" + filename] = blood / filename
    if set(work.iterdir()) != {exe} or not exe.is_file() or exe.is_symlink():
        raise SystemExit("Unexpected build output beside the sales binary")
    for name, path in licenses.items():
        shutil.copyfile(path, work / name)
    requirements = {
        "macos-arm64": "Apple Silicon, macOS 15 or newer. Ad hoc signed, without Developer ID or notarization.",
        "windows-x64": "Windows x64 with x86-64-v3 (AVX2). Tested in CI on Windows Server only; Windows 10/11 desktop is not yet verified. The executable has no publisher signature.",
        "linux-x64": "Linux x86-64 with x86-64-v3 (AVX2). The executable has no publisher signature.",
    }
    (work / "README.txt").write_text(
        f"{stem}\n\n"
        f"Open a terminal here and run {app}\nExpected output: Revenue: 750 cents\n\n"
        "This is the Bloody Duck sales example compiled with Blood 0.0.30 and embedded DuckDB 2.0.1.\n"
        "The client is experimental and uses unstable functions in the DuckDB v2 C API.\n"
        "It uses an in-memory database. No DuckDB installation or network access is needed.\n"
        f"Development build for local testing. {requirements[host]}\n\n"
        f"Dynamic dependencies: {', '.join(imports) or 'none'}\n", encoding="utf-8")
    checks = [f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in sorted(work.iterdir())]
    (work / "SHA256SUMS.txt").write_text("".join(checks), encoding="ascii")
    output = ROOT / "build/native"
    output.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        bundle = output / (stem + ".zip")
        with zipfile.ZipFile(bundle, "w", compression=zipfile.ZIP_DEFLATED) as z:
            for p in sorted(work.iterdir()):
                z.write(p, stem + "/" + p.name)
    else:
        bundle = output / (stem + ".tar.gz")
        with tarfile.open(bundle, "w:gz") as tar:
            for p in sorted(work.iterdir()):
                tar.add(p, arcname=stem + "/" + p.name)
    print(f"{hashlib.sha256(bundle.read_bytes()).hexdigest()}  {bundle.name}", flush=True)


def main():
    os.chdir(ROOT)
    host = {("win32", "amd64"): "windows-x64", ("darwin", "arm64"): "macos-arm64",
            ("linux", "x86_64"): "linux-x64"}.get((sys.platform, platform.machine().lower()))
    if not host:
        raise SystemExit("Unsupported host")
    os.environ.update(DUCKDB_LINK="static", BLOOD_NO_VERDICT_CACHE="1")
    tool = shutil.which("blood")
    if not tool:
        raise SystemExit("Put the Blood 0.0.30 release on PATH before building a bundle")
    compiler = Path(tool).resolve()
    blood = compiler.parent
    if os.name == "nt":
        blood = blood.parent
    # A workspace pin can select a different compiler from the one whose
    # license files we are about to ship. Check outside the workspace.
    if (not capture(compiler, "--version", cwd=compiler.parent).startswith("blood 0.0.30 ")
            or not all((blood / name).is_file() for name in BLOOD_NOTICES)):
        raise SystemExit(f"Found {compiler}. Put the unpacked Blood 0.0.30 compiler with its "
                         "license and notices first on PATH before building a bundle.")
    subprocess.run([tool, "pkg", "fetch"], check=True)
    with TemporaryDirectory(prefix="Bloody Duck ") as tmp:
        work = Path(tmp).resolve()
        exe = work / ("sales.exe" if os.name == "nt" else "sales")
        subprocess.run([*LINK, "build", "sales.main", "--release", "-o", exe], check=True)
        imports = inspect(exe)
        with TemporaryDirectory() as clean:
            if capture(exe, cwd=clean, timeout=30) != "Revenue: 750 cents\n":
                raise SystemExit("Incorrect sales output")
        print(f"Verified {host} sales example ({exe.stat().st_size:,} bytes)", flush=True)
        result = capture(*LINK, "test", "--release")
        print(result, end="", flush=True)
        if not re.search(r"(?m)^ok listed=0 picked=([1-9][0-9]*) executed=\1 passed=\1 failed=0 skipped=0 refused=0$", result):
            raise SystemExit("Missing or incomplete Blood test results")
        package(work, host, exe, imports, blood)


if __name__ == "__main__":
    main()
