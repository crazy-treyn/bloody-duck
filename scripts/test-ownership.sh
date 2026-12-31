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
echo 'Workspace { toolchain: "0.0.28", members: ["pkg/duckdb", "pkg/arrow", "pkg/sql-duckdb", "fixture"] }' >workspace.blood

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
pub fn valid_fork(db: duckdb.Database, pool: duckdb.Pool, control: duckdb.Control) needs { duckdb.Engine, std.tasks.Tasks } fails { duckdb.Error } {
    let _ = all { valid_worker(db)?, valid_checkout(pool)?, control.interrupt()? }
}
priv fn valid_checkout(pool: duckdb.Pool) -> i64 needs { duckdb.Engine } fails { duckdb.Error } {
    pool.with { mut c: duckdb.Connection => c.scalar_i64("SELECT 42::BIGINT")? }?
}
priv fn valid_worker(db: duckdb.Database) -> i64 needs { duckdb.Engine } fails { duckdb.Error } {
    let conn = db.connect()?
    defer duckdb.Connection.close(move conn)
    conn.scalar_i64("SELECT 42::BIGINT")?
}
pub fn valid_channel(ch: std.sync.Channel<duckdb.Connection>, move conn: duckdb.Connection) needs { duckdb.Engine } {
    match ch.send(move conn) {
        .Ok(_) => ()
        .Err(.Full { item }) | .Err(.Closed { item }) => duckdb.Connection.close(move item)
    }
}
BLOOD
blood pkg fetch
blood check fixture
rejected=0
reject() {
    rejected=$((rejected + 1))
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
reject type_argument return-raw-buffer <<'BLOOD'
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
reject type_argument return-typed-view <<'BLOOD'
pub fn escape(col: duckdb.arrow.ColumnView) -> duckdb.arrow.ArrayView needs { duckdb.Engine } fails { duckdb.Error } {
    col.visit { x: duckdb.arrow.ArrayView => x.clone() }?
}
BLOOD
reject type_argument return-checked-view <<'BLOOD'
pub fn escape(col: duckdb.arrow.ColumnView) -> duckdb.arrow.ArrayView
    needs { duckdb.Engine } fails { duckdb.Error, arrow.Error } {
    col.try_visit { x: duckdb.arrow.ArrayView =>
        Result<duckdb.arrow.ArrayView, arrow.Error>.Ok(x.clone())
    }?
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
# Parallel tasks may borrow Database, Pool and Control only. par_map accepts a plain
# linear struct, so check it separately from fork for every other handle.
for pair in "Connection:(try x.scalar_i64(\"SELECT 1::BIGINT\")).is_ok()" "Statement:x.parameter_count() == 0" \
    "Cursor:x.row_count() == 0" "ColumnBatch:x.capacity() == 0" "ArrowStream:x.column_count() == 0"; do
    handle=${pair%%:*} use=${pair#*:}
    reject worker_violation "fork-borrows-$handle" <<BLOOD
pub fn misuse(x: duckdb.$handle) needs { duckdb.Engine, std.tasks.Tasks } {
    let (a, b) = all { $use, $use }
}
BLOOD
    reject worker_violation "par_map-borrows-$handle" <<BLOOD
pub fn misuse(x: duckdb.$handle) needs { duckdb.Engine, std.tasks.Tasks } {
    let _ = std.tasks.par_map([1u64, 2], |i: u64| $use)
}
BLOOD
    reject worker_violation "par_map_dynamic-borrows-$handle" <<BLOOD
pub fn misuse(x: duckdb.$handle) needs { duckdb.Engine, std.tasks.Tasks } {
    let _ = std.tasks.par_map_dynamic([1u64, 2], 1, |i: u64| $use)
}
BLOOD
    reject trait_impl "share-$handle" <<BLOOD
pub fn misuse(move x: duckdb.$handle) -> std.sync.Shared<duckdb.$handle> { std.sync.Shared.new(move x) }
BLOOD
    if [[ $handle != Connection ]]; then
        reject trait_impl "channel-moves-$handle" <<BLOOD
pub fn misuse() -> std.sync.Channel<duckdb.$handle> { std.sync.Channel.new<duckdb.$handle>(1) }
BLOOD
    fi
done
reject worker_violation par_map-borrows-reader <<'BLOOD'
pub fn misuse(x: duckdb.arrow.ColumnView) needs { std.tasks.Tasks } {
    let _ = std.tasks.par_map([1u64, 2], |i: u64| x.len())
}
BLOOD
reject linear_not_consumed leak-database <<'BLOOD'
pub fn misuse(move x: duckdb.Database) {}
BLOOD
reject use_after_move double-close-database <<'BLOOD'
pub fn misuse(move x: duckdb.Database) needs { duckdb.Engine } {
    duckdb.Database.close(move x)
    duckdb.Database.close(move x)
}
BLOOD
reject live_view close-during-fork <<'BLOOD'
pub fn misuse(move x: duckdb.Database) needs { duckdb.Engine, std.tasks.Tasks } {
    scope {
        let task = fork { valid_worker(x) }
        duckdb.Database.close(move x)
        let _ = std.tasks.Task.join_ok(move task)
    }
}
priv fn valid_worker(db: duckdb.Database) -> bool needs { duckdb.Engine } {
    match move (try db.connect()) { .Ok(c) => { c.close(); true }, .Err(_) => false }
}
BLOOD
reject trait_impl send-a-view <<'BLOOD'
pub fn misuse(ch: std.sync.Channel<view duckdb.Database>, x: duckdb.Database) {
    let v: view duckdb.Database = x
    let _ = ch.try_send(v)
}
BLOOD
reject type_argument return-pooled-statement <<'BLOOD'
pub fn leak(pool: duckdb.Pool) -> duckdb.Statement needs { duckdb.Engine } fails { duckdb.Error } {
    pool.with { mut c: duckdb.Connection => c.prepare("SELECT 1")? }?
}
BLOOD
reject use_after_move close-pooled-connection <<'BLOOD'
pub fn misuse(pool: duckdb.Pool) needs { duckdb.Engine } fails { duckdb.Error } {
    pool.with { mut c: duckdb.Connection => duckdb.Connection.close(move c) }?
}
BLOOD
reject linear_not_consumed forget-pool <<'BLOOD'
pub fn leak() needs { duckdb.Engine } fails { duckdb.Error } {
    let pool = duckdb.Pool.open(":memory:", duckdb.PoolConfig {})?
    let _ = pool.stats()
}
BLOOD
reject live_view close-pool-under-task <<'BLOOD'
priv fn work(pool: duckdb.Pool) { let _ = pool.stats() }
pub fn misuse(move pool: duckdb.Pool) needs { duckdb.Engine, std.tasks.Tasks } {
    scope {
        let t = fork { work(pool) }
        duckdb.Pool.close(move pool)
        std.tasks.Task.join_ok(move t)
    }
}
BLOOD
reject privacy_violation forge-control <<'BLOOD'
pub fn forge() -> duckdb.Control { duckdb.Control { id: 1 } }
BLOOD
reject worker_violation par_map-borrows-checkout <<'BLOOD'
pub fn misuse(pool: duckdb.Pool) needs { duckdb.Engine, std.tasks.Tasks } fails { duckdb.Error } {
    pool.with { mut c: duckdb.Connection => let _ = share(c) }?
}
priv fn share(c: duckdb.Connection) -> u64 needs { duckdb.Engine, std.tasks.Tasks } {
    std.tasks.par_map([1u64, 2], |i: u64| c.exec("SELECT 1") ?? 0).len()
}
BLOOD
echo "Ownership checks passed (6 valid, $rejected rejected)"
