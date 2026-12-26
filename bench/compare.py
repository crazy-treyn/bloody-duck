#!/usr/bin/env python3
"""Build three clients with one shared DuckDB and time verified point lookups."""
from itertools import permutations
from math import ceil
from pathlib import Path
from statistics import median
from subprocess import check_output, run
from tempfile import TemporaryDirectory
import json
import os
import shutil

ROOT = Path(__file__).resolve().parents[1]
CLIENTS = ("Blood", "Go", "Rust")


def build(work, suite="lookup"):
    os.chdir(ROOT)
    os.environ["DUCKDB_LINK"] = "shared"
    wrapper = "./scripts/with-duckdb.sh"
    libs = check_output([wrapper, "--lib-dir"], text=True).strip()
    os.environ["LD_LIBRARY_PATH"] = libs
    run(["blood", "pkg", "fetch"], check=True)
    entry = "workloads" if suite == "lookup" else suite
    run([wrapper, "blood", "build", f"duckbench.{entry}.main", "--release",
         "--opt", "3", "-o", work / "Blood"], check=True)

    shutil.copy(f"bench/{suite}.go", work)
    run(["go", "mod", "init", "ducklookup"], cwd=work, check=True)
    run(["go", "get", "github.com/duckdb/duckdb-go/v2@v2.20001.0"], cwd=work, check=True)
    run(["go", "build", "-tags=duckdb_use_lib", "-o", "Go", "."], cwd=work,
        env=dict(os.environ, CGO_LDFLAGS=f"-L{libs} -lduckdb"), check=True)

    (work / "src").mkdir()
    shutil.copy(f"bench/{suite}.rs", work / "src/main.rs")
    (work / "Cargo.toml").write_text("""[package]
name="ducklookup"
version="0.1.0"
edition="2021"
[dependencies]
duckdb="=1.20001.0"
""")
    target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "build/lookup-target")).resolve()
    run(["cargo", "build", "--release", "--target-dir", target], cwd=work,
        env=dict(os.environ, DUCKDB_LIB_DIR=libs), check=True)
    shutil.copy(target / "release/ducklookup", work / "Rust")
    for client in CLIENTS:
        links = check_output(["ldd", work / client], text=True)
        if f"libduckdb.so => {libs}/libduckdb.so " not in links:
            raise RuntimeError(f"{client} did not link the pinned shared engine")


def measure(work):
    runs = []
    for order in permutations(CLIENTS):
        for client in order:
            args = ["lookups"] if client == "Blood" else []
            output = check_output([work / client, *args], text=True)
            samples = {"reuse": [], "prepare": []}
            for line in output.splitlines():
                label, elapsed = line.split()
                if label in samples:
                    samples[label].append(int(elapsed))
            for values in samples.values():
                if len(values) != 24 or min(values) <= 0:
                    raise ValueError(f"Invalid {client} measurements")
            runs.append({"client": client, **samples})
    return runs


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        build(work)
        if "BENCH_CPU" in os.environ:
            os.sched_setaffinity(0, {int(os.environ["BENCH_CPU"])})
        runs = measure(work)
    raw = ROOT / "build/lookup-ns.json"
    raw.parent.mkdir(exist_ok=True)
    raw.write_text("[\n" + ",\n".join(map(json.dumps, runs)) + "\n]\n")
    print(f"Nanoseconds per 64 lookups saved to {raw}")
    for client in CLIENTS:
        for path in ("reuse", "prepare"):
            ns = sorted(n for r in runs if r["client"] == client for n in r[path])
            p95 = ns[ceil(.95 * len(ns)) - 1]
            print(f"{client} {path}: median {median(ns)/1e6:.3f} ms, p95 {p95/1e6:.3f} ms")
