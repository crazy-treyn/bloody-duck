#!/usr/bin/env bash
# Confirm the compiler refuses invalid client programs for the intended reason.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/fixture" "$work/pkg"
cp -R pkg/duckdb pkg/arrow pkg/sql-duckdb "$work/pkg/"
cp package.lock "$work/"
cat >"$work/fixture/package.blood" <<'BLOOD'
Package {
    name: "sales"
    deps: [
        Dep { name: "duckdb", allow_ffi: true }
        Dep { name: "duckdb.arrow", allow_ffi: true }
        Dep { name: "arrow", source: .Blood }
    ]
}
BLOOD
cd "$work"
unset BLOOD_DB
echo 'Workspace { toolchain: "0.0.22", members: ["pkg/duckdb", "pkg/arrow", "pkg/sql-duckdb", "fixture"] }' >workspace.blood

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
pub fn valid_borrow(mut reader: duckdb.arrow.Reader) -> i64 needs { duckdb.Engine } fails { duckdb.Error } {
    let .Some(batch) = reader.next_view()? else { return 0 }
    let number = batch.column(0)?
    let result = number.visit { a: duckdb.arrow.ArrayView =>
        let .Primitive(p) = a else { return 0i64 }
        p.i64_at(0)
    }?
    let _ = reader.next_view()?
    result
}
BLOOD
blood pkg fetch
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
reject view_escapes return-raw-buffer <<'BLOOD'
pub fn leak(s: duckdb.ArrowStream) -> [u8] needs { duckdb.Engine } fails { duckdb.Error } {
    s.with_buffers([0]) { valid: [u8], values: [u8], data: [u8] => values }?
}
BLOOD
reject view_escapes retain-raw-buffer <<'BLOOD'
pub fn misuse(s: duckdb.ArrowStream) -> u64 needs { duckdb.Engine } fails { duckdb.Error } {
    let saved: Option<[u8]> = .None
    s.with_buffers([0]) { valid: [u8], values: [u8], data: [u8] => saved = .Some(values) }?
    let .Some(values) = saved else { return 0 }
    values.len
}
BLOOD
reject view_escapes return-typed-view <<'BLOOD'
pub fn escape(col: duckdb.arrow.ColumnView) -> duckdb.arrow.ArrayView needs { duckdb.Engine } fails { duckdb.Error } {
    col.visit { x: duckdb.arrow.ArrayView => x.clone() }?
}
BLOOD
reject live_view retain-column-across-advance <<'BLOOD'
pub fn leak(mut reader: duckdb.arrow.Reader) -> u64 needs { duckdb.Engine } fails { duckdb.Error } {
    let .Some(batch) = reader.next_view()? else { return 0 }
    let first = batch.column(0)?.clone()
    let _ = reader.next_view()?
    first.len()
}
BLOOD
reject live_view retain-batch-after-close <<'BLOOD'
pub fn close(move reader: duckdb.arrow.Reader) -> u64 needs { duckdb.Engine } fails { duckdb.Error } {
    errdefer duckdb.arrow.Reader.close(move reader)
    let .Some(batch) = reader.next_view()? else { duckdb.arrow.Reader.close(move reader); return 0 }
    duckdb.arrow.Reader.close(move reader)
    batch.num_rows()
}
BLOOD
reject live_view advance-inside-visitor <<'BLOOD'
pub fn misuse(mut reader: duckdb.arrow.Reader) needs { duckdb.Engine } fails { duckdb.Error } {
    let .Some(batch) = reader.next_view()? else { return }
    let col = batch.column(0)?
    col.visit { a: duckdb.arrow.ArrayView => let _ = try reader.next_view() }?
}
BLOOD
echo 'Ownership checks passed (2 valid, 12 rejected)'
