"""Check Blood FFI call shapes against the pinned headers and bridge definitions."""
import hashlib
import json
import pathlib
import re
import subprocess

root = pathlib.Path(__file__).resolve().parents[1] / "pkg" / "duckdb" / "src"
pins = {
    "duckdb_v2.h": "29da1359d15bb473faf14ceb781a2a2259ac3749311f79516588b13006772278",
    "duckdb_static_extension.h": "8821e71b077276184b667097fb84a8a93d099d7f8133b26dfd000214cfccff81",
}
for name, digest in pins.items():
    if hashlib.sha256((root / "duckdb" / name).read_bytes()).hexdigest() != digest:
        raise SystemExit(f"{name} differs from DuckDB v2.0.1")

# DuckDB's opaque pointers use one machine word on our supported target.
scalar = {
    "void": "void", "bool": "bool", "_Bool": "bool", "double": "f64",
    "int32_t": "i32", "int64_t": "i64", "idx_t": "u64", "size_t": "u64",
    "uint64_t": "u64", "uint8_t": "u8", "DUCKDB_V2_ERROR": "i32",
    "DUCKDB_V2_LOGICAL_TYPE_ID": "i32", "DUCKDB_V2_STATEMENT_TYPE": "i32",
}


# Synchronous Arrow visitor. Check the callback signature itself, including
# the buffer lengths and context, rather than treating it as an opaque word.
VISITOR = "void (*)(const uint8_t *, size_t, const uint8_t *, size_t, const uint8_t *, size_t, void *)"


def native(t):
    if t == VISITOR:
        return "arrow_visitor"
    if t == "void *":
        return "ctx"
    t = t.replace("const ", "").strip()
    if t in scalar:
        return scalar[t]
    if t.endswith("_handle"):
        return "u64"
    if t.endswith("*"):
        base = t[:-1].strip()
        if base in ("char", "duckdb_v2_identifier_t"):
            return "u64"
        if base in ("environment", "connection_owner", "batch", "arrow_reader", "bulk_writer"):
            return "u64"
        return native(base) + "*"
    raise ValueError(f"Unrecognized C type {t}")


def blood(params):
    params = params.replace("|[u8], [u8], [u8], std.ffi.Ctx| -> ()", "arrow_visitor")
    for p in params.split(","):
        if not p:
            continue
        name, t = p.strip().split(": ")
        if t == "std.ffi.Ctx":
            yield "ctx"
        elif t.startswith("["):
            yield t[1:-1] + "*"
            yield "u64"
        else:
            yield "u64" if t == "std.ffi.CStr" else t + ("*" if name.startswith("mut ") else "")


# Blood's case labels and the primitive column writer use the pinned v2 ids.
# Make an intentional upgrade fail here if any numeric representation changes.
logical_ids = {
    "BOOLEAN": 10, "TINYINT": 11, "SMALLINT": 12, "INTEGER": 13, "BIGINT": 14,
    "DATE": 15, "TIME": 16, "TIMESTAMP_SEC": 17, "TIMESTAMP_MS": 18, "TIMESTAMP": 19,
    "TIMESTAMP_NS": 20, "DECIMAL": 21, "FLOAT": 22, "DOUBLE": 23, "VARCHAR": 25,
    "BLOB": 26, "INTERVAL": 27, "UTINYINT": 28, "USMALLINT": 29, "UINTEGER": 30,
    "UBIGINT": 31, "TIMESTAMP_TZ": 32, "TIMESTAMP_TZ_NS": 33, "TIME_TZ": 34,
    "TIME_NS": 35, "BIT": 36, "BIGNUM": 39, "UHUGEINT": 49, "HUGEINT": 50,
    "UUID": 54, "GEOMETRY": 60, "STRUCT": 100, "LIST": 101, "MAP": 102,
    "ENUM": 104, "UNION": 107, "ARRAY": 108, "VARIANT": 109, "TUPLE": 110,
}

# Include the helpers as one translation unit so Clang also checks their calls.
source = "".join(f'#include "{p.name}"\n' for p in sorted(root.glob("*.c")))
source += "".join(f'_Static_assert(DUCKDB_V2_LOGICAL_TYPE_ID_{key} == {number}, "{key}");\n'
                  for key, number in logical_ids.items())
ast = json.loads(subprocess.check_output(
    ["clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-Xclang", "-ast-dump=json", "-fsyntax-only", "-xc", "-"],
    input=source, text=True, cwd=root))
functions = {f["name"]: f for f in ast["inner"] if f["kind"] == "FunctionDecl"}
count = 0
for line in (root / "engine.blood").read_text().splitlines():
    if not re.search(r"\bfn\s", line) or line.strip().startswith("//"):
        continue
    match = re.fullmatch(r'    priv fn \w+\((.*)\)(?: -> (\w+))? = "(\w+)"', line)
    if not match:
        raise SystemExit(f"Unexpected declaration: {line}")
    params, result, symbol = match.groups()
    fn = functions[symbol]
    actual = [native(a["type"]["qualType"]) for a in fn["inner"] if a["kind"] == "ParmVarDecl"]
    declared = list(blood(params))
    # Only statement_execute receives NULL instead of an array of value handles.
    if symbol == "duckdb_v2_statement_execute":
        actual[3] = "u64" if actual[3] == "u64*" else actual[3]
    actual_ret = native(fn["type"]["qualType"].split(" (")[0])
    if actual != declared or actual_ret != (result or "void"):
        raise SystemExit(f"{symbol}: C {actual} -> {actual_ret}, Blood {declared} -> {result}")
    count += 1
if not count:
    raise SystemExit("No FFI declarations found")
print(f"Verified {count} FFI call shapes and {len(logical_ids)} logical type IDs")
