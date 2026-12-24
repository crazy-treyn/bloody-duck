#!/usr/bin/env python3
"""Compare peak process memory for a checked, single-threaded Blood scan."""
import argparse
import os
from pathlib import Path
import re
import resource
from statistics import median
import subprocess
from tempfile import TemporaryDirectory, TemporaryFile


ROOT = Path(__file__).resolve().parents[1]


def scan(exe, mode):
    # getrusage(RUSAGE_CHILDREN) would retain the largest earlier build or scan.
    with TemporaryFile() as output:
        pid = os.posix_spawn(exe, [exe, mode], os.environ,
                             file_actions=[(os.POSIX_SPAWN_DUP2, output.fileno(), 1)])
        _, status, usage = os.wait4(pid, 0)
        if status:
            raise SystemExit(f"Scan with {mode} buffer failed ({os.waitstatus_to_exitcode(status)})")
        # Linux can carry the launcher's pre-exec high-water mark into wait4.
        # Be conservative when we cannot distinguish it from the scan's peak.
        if usage.ru_maxrss <= resource.getrusage(resource.RUSAGE_SELF).ru_maxrss:
            raise SystemExit("Peak RSS may include the Python launcher. Run directly from a lightweight shell.")
        output.seek(0)
        record = output.read(22)
        if not re.fullmatch(rb"[1-9][0-9]{0,19}\n", record) or int(record) >= 1 << 64:
            raise SystemExit(f"Expected one positive nanosecond duration for {mode}")
        # Linux reports peak resident set size in KiB.
        return int(record) / 1e6, usage.ru_maxrss / 1024


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    results = {"default": [], "256KB": []}
    with TemporaryDirectory() as tmp:
        exe = str(Path(tmp).resolve() / "streaming")
        subprocess.run(["./scripts/with-duckdb.sh", "blood", "build", "duckbench.main",
                        "--release", "--opt", "3", "-o", exe],
                       cwd=ROOT, env=dict(os.environ, DUCKDB_LINK="static"), check=True)
        elf = subprocess.check_output(["readelf", "-Wld", exe], text=True)
        if "NEEDED" in elf or "INTERP" in elf:
            raise SystemExit("Unexpected dynamic dependencies in streaming benchmark")
        for mode in ("default", "256KB", "256KB", "default") * 2:
            results[mode].append(scan(exe, mode))

    print("Blood cursor, 100,000,000 BIGINT rows, one thread, 32MB memory_limit, four processes per setting")
    print("Buffer       Scan p50 (ms)   Peak RSS p50 (MiB)   Peak RSS range (MiB)")
    for mode, samples in results.items():
        times, peaks = zip(*samples)
        print(f"{mode:10} {median(times):15.2f} {median(peaks):20.2f} {min(peaks):11.2f} - {max(peaks):.2f}")


if __name__ == "__main__":
    main()
