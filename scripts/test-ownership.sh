#!/usr/bin/env bash
# Confirm the compiler refuses invalid client programs for the intended reason.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/fixture" "$work/pkg"
cp -R pkg/duckdb "$work/pkg/"
cp examples/sales/package.blood "$work/fixture/"
cd "$work"
unset BLOOD_DB
echo 'Workspace { toolchain: "0.0.22", members: ["pkg/duckdb", "fixture"] }' >workspace.blood

# Check a valid consumer first. A broken package is never a passing rejection.
cat >fixture/lib.blood <<'BLOOD'
namespace sales
pub fn valid(mut conn: duckdb.Connection) -> u64 needs { duckdb.Engine } fails { duckdb.Error } {
    conn.tx { tx: duckdb.Connection =>
        let rows: u64 = 0
        tx.each_chunk("SELECT * FROM range(42)") { c: duckdb.Cursor =>
            rows += c.row_count()
            true
        }?
        rows
    }?
}
BLOOD
blood check fixture
reject() {
    { echo 'namespace sales'; cat; } >fixture/lib.blood
    if blood check fixture >log 2>&1 || ! grep -Fq "rejected $1:" log; then
        echo "Expected rejection $1 for $2" >&2
        cat fixture/lib.blood log >&2
        exit 1
    fi
}

reject use_after_move double-close <<'BLOOD'
pub fn misuse(move conn: duckdb.Connection) needs { duckdb.Engine } {
    duckdb.Connection.close(move conn)
    duckdb.Connection.close(move conn)
}
BLOOD
reject sealed_field_write private-service <<'BLOOD'
pub fn misuse() needs { duckdb.Engine } {
    duckdb.Engine.release(0)
}
BLOOD
reject cannot_mutate_immutable_borrow swap-session <<'BLOOD'
pub fn misuse(mut conn: duckdb.Connection, mut spare: duckdb.Connection) -> u64 needs { duckdb.Engine } fails { duckdb.Error } {
    conn.tx { tx: duckdb.Connection =>
        std.mem.swap(mut tx, mut spare)
        1u64
    }?
}
BLOOD
reject cannot_mutate_immutable_borrow nested-transaction <<'BLOOD'
pub fn misuse(mut conn: duckdb.Connection) -> u64 needs { duckdb.Engine } fails { duckdb.Error } {
    conn.tx { tx: duckdb.Connection =>
        tx.tx { nested: duckdb.Connection => nested.exec("DELETE FROM t")? }?
    }?
}
BLOOD
reject cannot_mutate_immutable_borrow swap-cursor <<'BLOOD'
pub fn misuse(conn: duckdb.Connection, mut spare: duckdb.Cursor) needs { duckdb.Engine } fails { duckdb.Error } {
    conn.each_chunk("SELECT 1") { c: duckdb.Cursor =>
        std.mem.swap(mut c, mut spare)
        true
    }?
}
BLOOD
reject view_escapes close-borrow <<'BLOOD'
pub fn misuse(conn: duckdb.Connection) needs { duckdb.Engine } fails { duckdb.Error } {
    conn.each_chunk("SELECT 1") { c: duckdb.Cursor =>
        duckdb.Cursor.close(move c)
        true
    }?
}
BLOOD
echo 'Ownership checks passed (1 valid, 6 rejected)'
