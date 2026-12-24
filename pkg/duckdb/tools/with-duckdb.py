#!/usr/bin/env python3
"""Run one command with the pinned native DuckDB libraries on its link path."""
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory


HERE = Path(__file__).resolve().parent
VERSION = "v2.0.1"
# Both archive and individual library pins come from the official release.
# Check the actual link inputs on cache hits as well as on first use.
TARGETS = {
    "osx-arm64": (
        "adaada35202db67d010b06277320aa700f1313d9997b549a948349c9fd749a41",
        {
            "libduckdb_static.a": "f2a263301f663ce554fae98f68692f23e6569d505ac801f3b613ad0ac93c3ced",
            "libcore_functions_extension.a": "04afa455403f58b47049305d214b67f09c7ef6f8f1df31e0444b831d35b08c00",
            "libjson_extension.a": "012af7566f8768a7653eb1271fb3b0bbbec43b5d8817f2d711ed6788b32e6d36",
            "libparquet_extension.a": "865d22fd26f135cd18d2c80796a58b41d64d1d268bd5010f632976eb708ddfbe",
        },
    ),
    "windows-amd64": (
        "5dc279579e87ae657bc7b5e2988742a6fd6ca3cd1c326990c05bb0a0f9939bf0",
        {
            "duckdb_static.lib": "a706a4e3f41060caa4f07b874c584d5cb8461c03eb4efe25061d163b51b145fb",
            "core_functions_extension.lib": "e21b85b59fea3e5e66706d9e1bd848772fa1f52432f03c676d23b43fb2b92e03",
            "json_extension.lib": "4557cea2cb761b3620036bca52bc9c28115c9fc40309e3936ec6a76c97e8749e",
            "parquet_extension.lib": "78f54292a5342f2cb6acbfe5077a950a9adddc55115ae3820dee823016f298ca",
        },
    ),
}


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def verified(folder, pins):
    if folder.is_symlink() or not folder.is_dir():
        return False
    if {p.name for p in folder.iterdir()} != pins.keys():
        return False
    return all(not p.is_symlink() and p.is_file() and digest(p) == pins[p.name]
               for p in (folder / name for name in pins))


def program(name):
    # Use an absolute path so Windows does not search the project directory.
    for directory in os.get_exec_path():
        path = Path(directory) / (name + ".exe" if os.name == "nt" else name)
        if path.is_absolute() and path.is_file() and os.access(path, os.X_OK):
            return path
    raise SystemExit(f"Put {name} on PATH before building.")


def install(cache, target):
    expected, pins = TARGETS[target]
    cache.mkdir(parents=True, mode=0o700, exist_ok=True)
    libs = cache / f"static-{target}-{expected}"
    if verified(libs, pins):
        return libs
    if libs.exists() or libs.is_symlink():
        raise SystemExit(f"Unexpected files or invalid checksum in {libs}. Move it aside and retry.")
    asset = f"duckdb-static-libs-{target}.tar.gz"
    url = f"https://github.com/duckdb/duckdb/releases/download/{VERSION}/{asset}"
    with TemporaryDirectory(dir=cache) as tmp:
        archive = Path(tmp) / asset
        subprocess.run([program("curl"), "-fsSL", "--retry", "3",
                        "--proto", "=https", "--output", str(archive), url], check=True)
        if digest(archive) != expected:
            raise SystemExit(f"Checksum mismatch for {asset}")
        stage = Path(tmp) / "lib"
        stage.mkdir()
        with tarfile.open(archive, "r|gz") as stream:
            for item in stream:
                if item.name in pins and item.isfile():
                    with stream.extractfile(item) as src, (stage / item.name).open("xb") as dest:
                        shutil.copyfileobj(src, dest)
        if not verified(stage, pins):
            raise SystemExit(f"Missing or incorrect libraries in {asset}")
        # Publish only a complete set. A simultaneous installer may have won.
        try:
            stage.rename(libs)
        except OSError:
            if not verified(libs, pins):
                raise
    return libs


def windows_cc(cache):
    """Build one local compiler adapter for this Clang and this wrapper."""
    compiler = program("clang").resolve()
    define = "#define CLANG_PATH L" + json.dumps(str(compiler), ensure_ascii=False) + "\n"
    source = define.encode() + (HERE / "windows-clang.c").read_bytes()
    stat = compiler.stat()
    key = hashlib.sha256(source + f"{stat.st_size}:{stat.st_mtime_ns}".encode()).hexdigest()
    folder = cache / ("clang-" + key)
    exe = folder / "static-clang.exe"
    receipt = folder / "sha256"
    if not folder.exists() and not folder.is_symlink():
        with TemporaryDirectory(dir=cache) as tmp:
            stage = Path(tmp) / "tool"
            stage.mkdir()
            src = Path(tmp) / "driver.c"
            src.write_bytes(source)
            binary = stage / exe.name
            subprocess.run([compiler, "-std=c11", "-O2", "-fms-runtime-lib=static",
                            "-fuse-ld=lld", src, "-o", binary], check=True, cwd=tmp)
            (stage / receipt.name).write_text(digest(binary), encoding="ascii")
            try:
                stage.rename(folder)
            except FileExistsError:
                pass  # Another process published its complete copy first.
    if (folder.is_symlink() or receipt.is_symlink() or not receipt.is_file()
            or exe.is_symlink() or not exe.is_file() or digest(exe) != receipt.read_text(encoding="ascii")
            or set(folder.iterdir()) != {exe, receipt}):
        raise SystemExit(f"Invalid local compiler cache in {folder}. Move it aside and retry.")
    return str(exe)


def main(argv):
    if not argv:
        raise SystemExit("Usage: with-duckdb.py COMMAND [ARGS...]")
    if sys.platform == "linux":
        wrapper = str(HERE / "with-duckdb.sh")
        os.execv(wrapper, [wrapper, *argv])
    machine = platform.machine().lower()
    if sys.platform == "darwin" and machine == "arm64":
        target = "osx-arm64"
        base = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / "Library" / "Caches")
        key = "LIBRARY_PATH"
    elif sys.platform == "win32" and machine in ("amd64", "x86_64"):
        target = "windows-amd64"
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        key = "LIB"
    else:
        raise SystemExit("Expected native Apple Silicon macOS, Windows x64 or Linux x86-64.")
    if os.environ.get("DUCKDB_LINK", "static") != "static":
        raise SystemExit("Only static DuckDB linking is supported on macOS and Windows.")
    cache = base.resolve() / "duckdb-blood" / VERSION
    if cache.is_symlink() or cache.parent.is_symlink() or os.pathsep in str(cache):
        raise SystemExit(f"Invalid library cache path {cache}")
    libs = install(cache, target)
    env = os.environ.copy()
    env.pop("DUCKDB_SHARED_LIBRARY", None)
    env[key] = os.pathsep.join(filter(None, [str(libs), env.get(key)]))
    if sys.platform == "darwin":
        # Apple's system libraries remain dynamic. Prioritize our static archives.
        env["BLOOD_CC"] = str(HERE / "shared-clang")
        os.execvpe(argv[0], argv, env)
    env["BLOOD_CC"] = windows_cc(cache)
    env["BLOOD_WIN_DIRECT_LLD"] = "0"
    return subprocess.run(argv, env=env).returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
