"""Run DuckDB's 22 TPC-H queries at SF1. This is not an official TPC-H score."""
import csv
import io
import json
import math
import os
from itertools import permutations
from pathlib import Path
from statistics import median
from subprocess import check_output
from tempfile import TemporaryDirectory

from compare import build, CLIENTS, ROOT


def cli(db, sql, fmt="-json"):
    return check_output(["duckdb", "-no-agent", "-batch", "-init", "/dev/null",
                         fmt, str(db), "-c", "SET threads=1; " + sql], text=True)


def queries(db):
    rows = json.loads(cli(db, """LOAD tpch;
        SELECT query_nr, query, answer FROM tpch_queries()
        JOIN tpch_answers() USING (query_nr) WHERE scale_factor=1 ORDER BY query_nr"""))
    if [row["query_nr"] for row in rows] != list(range(1, 23)):
        raise ValueError("Expected Q1 through Q22")
    return rows


def measure(work, db, rows):
    runs = []
    for order in permutations(CLIENTS):
        for client in order:
            output = check_output([work / client, db, *(r["query"] for r in rows)], text=True)
            lines = output.splitlines()
            if len(lines) != 44:
                raise ValueError(f"{client}: incomplete run")
            times = []
            for j, line in enumerate(lines):
                count, ns = map(int, line.split())
                row = rows[j % 22]
                if count != len(row["answer"].splitlines()) - 1 or ns <= 0:
                    raise ValueError(f"{client} Q{row['query_nr']}: {line}")
                times.append(ns)
            runs.append({"client": client, "ns": times[22:]})
            print(client, round(sum(times[22:]) / 1e9, 3), "s", flush=True)
    return runs


def report(runs):
    raw = ROOT / "build/tpch-ns.json"
    raw.parent.mkdir(exist_ok=True)
    raw.write_text("[\n" + ",\n".join(map(json.dumps, runs)) + "\n]\n")
    for client in CLIENTS:
        totals = [sum(r["ns"]) for r in runs if r["client"] == client]
        print(f"{client}: median {median(totals)/1e9:.3f} s")


def equal(actual, expected):
    if actual == expected:
        return True
    try:
        return math.isclose(float(actual), float(expected), rel_tol=1e-10, abs_tol=1e-10)
    except ValueError:
        return False


def verify(db, rows):
    for row in rows:
        output = cli(db, row["query"], "-csv")
        actual = list(csv.reader(io.StringIO(output)))[1:]
        expected = [line.split("|") for line in row["answer"].splitlines()[1:]]
        if len(actual) != len(expected):
            raise ValueError(f"Q{row['query_nr']}: wrong row count")
        for a, e in zip(actual, expected):
            if len(a) != len(e) or not all(map(equal, a, e)):
                raise ValueError(f"Q{row['query_nr']}: {a} != {e}")


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        db = work / "sf1.db"
        if json.loads(cli(db, "SELECT version() AS v")) != [{"v": "v2.0.1"}]:
            raise SystemExit("Use the DuckDB 2.0.1 CLI")
        build(work, "tpch")
        cli(db, "INSTALL tpch; LOAD tpch; CALL dbgen(sf=1)")
        rows = queries(db)
        verify(db, rows)
        print("All 22 CLI results match the SF1 reference answers.", flush=True)
        if "BENCH_CPU" in os.environ:
            os.sched_setaffinity(0, {int(os.environ["BENCH_CPU"])})
        report(measure(work, db, rows))
