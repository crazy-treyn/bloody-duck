#!/usr/bin/env python3
"""Forward checkout builds to the same helper that consumers install."""
from pathlib import Path
import runpy

if __name__ == "__main__":
    runpy.run_path(str(Path(__file__).resolve().parents[1] / "pkg/duckdb/tools/with-duckdb.py"),
                   run_name="__main__")
