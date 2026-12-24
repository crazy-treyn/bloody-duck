#!/usr/bin/env python3
"""Measure Blood builds and the final linker invocation in a scratch copy."""
import argparse
import os
from pathlib import Path
import shlex
import shutil
from statistics import median
import subprocess
from tempfile import TemporaryDirectory
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
WRAPPER = "./scripts/with-duckdb.sh"
# Clang may link directly or Blood can reuse its -### recipe to invoke ld.lld
# itself. Interpose only on the linker and pass through diagnostic probes.
SHIM = '''#!/usr/bin/env bash
linker=@LINKER@
case "${1:-}" in --version|-v|-V) exec "$linker" "$@" ;; esac
TIMEFORMAT=%3R
{ time "$linker" "$@" 2>&3; } 3>&2 2>>"${0%/*}/link.seconds"
'''


def run(command, cwd, env):
    start = perf_counter()
    result = subprocess.run(command, cwd=cwd, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True)
    elapsed = perf_counter() - start
    if result.returncode:
        raise SystemExit(f"{command} failed ({result.returncode})\n{result.stdout}")
    return elapsed, result.stdout


def prepare(work, env, modes):
    for name in ("workspace.blood", "package.lock"):
        shutil.copy2(ROOT / name, work / name)
    ignore = shutil.ignore_patterns(".blood", ".git", "__pycache__", work.name)
    for name in ("pkg", "examples", "bench", "scripts"):
        shutil.copytree(ROOT / name, work / name, ignore=ignore)
    for command in (["blood", "--version"], ["clang", "--version"]):
        print(run(command, work, env)[1].splitlines()[0], flush=True)
    run(["blood", "pkg", "fetch"], work, env)
    tools = work / ".blood" / "linkers"
    tools.mkdir(parents=True)
    for name in ("ld.lld", "ld"):
        linker = run(["clang", "-print-prog-name=" + name], work, env)[1].strip()
        if not Path(linker).is_absolute() or not Path(linker).is_file():
            continue
        shim = tools / name
        shim.write_text(SHIM.replace("@LINKER@", shlex.quote(linker)))
        shim.chmod(0o755)
    env["COMPILER_PATH"] = os.pathsep.join(filter(None, [str(tools), env.get("COMPILER_PATH")]))
    for mode in modes:
        setup = ["true"] if mode == "static" else [
            "bash", "-ec", 'cp "$DUCKDB_SHARED_LIBRARY" ./libduckdb.so']
        run([WRAPPER, *setup], work, dict(env, DUCKDB_LINK=mode))


def verify(work, exe, mode, expected, env):
    elf = run(["readelf", "-Wld", exe], work, env)[1]
    runtime = env.copy()
    if mode == "static":
        if "NEEDED" in elf or "INTERP" in elf:
            raise SystemExit("Static executable has dynamic dependencies")
        runtime.pop("LD_LIBRARY_PATH", None)
    else:
        if "[libduckdb.so]" not in elf:
            raise SystemExit("Shared executable does not depend on libduckdb.so")
        runtime["LD_LIBRARY_PATH"] = str(work)
    actual = run([exe], work, runtime)[1]
    if actual != expected:
        raise SystemExit(f"Expected {expected!r}, got {actual!r}")


def measure(work, env, mode, profile, samples):
    source = work / "examples/sales/main.blood"
    original = source.read_text()
    if original.count("Revenue:") != 1:
        raise SystemExit("Expected one output literal in sales.main")
    times = {phase: [] for phase in ("clean", "unchanged", "edit")}
    links = {phase: [] for phase in times}
    checking = profile == "check"
    log = work / ".blood/linkers/link.seconds"
    for index in range(samples):
        with TemporaryDirectory(dir=work / ".blood") as trial:
            tmp = Path(trial)
            exe = tmp / "sales"
            trial_env = dict(env, BLOOD_OBJ_CACHE=str(tmp / "objects"), DUCKDB_LINK=mode)
            blood = ["blood", "--db", str(tmp / "db")]
            command = [*blood, "check", "examples/sales"] if checking else [
                WRAPPER, *blood, "build", "sales.main", "--" + profile, "-o", exe]
            source.write_text(original)
            expected = "Revenue: 750 cents\n"
            for phase in times:
                if phase == "edit":
                    label = f"Revenue-{index}:"
                    source.write_text(original.replace("Revenue:", label))
                    expected = f"{label} 750 cents\n"
                log.write_text("")
                elapsed, _ = run(command, work, trial_env)
                times[phase].append(elapsed)
                if not checking:
                    records = log.read_text().splitlines()
                    if len(records) != 1:
                        raise SystemExit(f"{mode} {profile} {phase}: expected one ld/ld.lld invocation, got {records!r}")
                    links[phase].append(float(records[0]))
                    verify(work, exe, mode, expected, trial_env)
    source.write_text(original)
    for phase, values in times.items():
        link = "-" if checking else f"{median(links[phase]):.3f}"
        print(f"{mode:7} {profile:8} {phase:10} {median(values):8.3f} "
              f"{min(values):8.3f} {max(values):8.3f} {link:>9}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=3)
    parser.add_argument("--mode", choices=["static", "shared", "both"], default="both")
    parser.add_argument("--profile", choices=["dev", "release", "both"], default="both")
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be positive")
    modes = ["static", "shared"] if args.mode == "both" else [args.mode]
    profiles = ["dev", "release"] if args.profile == "both" else [args.profile]
    env = dict(os.environ, LC_ALL="C")
    env.pop("BLOOD_DB", None)
    with TemporaryDirectory(prefix="duckdb-blood-compile-") as scratch:
        work = Path(scratch).resolve()
        prepare(work, env, modes)
        print(f"sales.main, {args.samples} trials per row, seconds, link included in total")
        print("mode    profile  source        median      min      max  link p50", flush=True)
        measure(work, env, "-", "check", args.samples)
        for mode in modes:
            for profile in profiles:
                measure(work, env, mode, profile, args.samples)


if __name__ == "__main__":
    main()
