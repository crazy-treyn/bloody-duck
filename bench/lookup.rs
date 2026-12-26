// Match the two lookup paths in workloads.blood on a single database connection.
use duckdb::{Connection, Result};
use std::time::Instant;

fn main() -> Result<()> {
    let conn = Connection::open_in_memory()?;
    conn.execute_batch(
        "SET threads=1;
        CREATE TABLE catalog(id BIGINT PRIMARY KEY, price BIGINT);
        INSERT INTO catalog SELECT i, i * 7 + 9 FROM range(8192) t(i)",
    )?;
    let sql = "SELECT price FROM catalog WHERE id = ?";
    let mut shared = conn.prepare(sql)?;
    let mut samples = Vec::with_capacity(48);
    for round in 0..27 {
        for pass in 0..2 {
            let reuse = (round + pass) % 2 == 0;
            let start = Instant::now();
            for i in 0..64_i64 {
                let key = (127 * i + 61) % 8192;
                let mut fresh;
                let stmt = if reuse {
                    &mut shared
                } else {
                    fresh = conn.prepare(sql)?;
                    &mut fresh
                };
                let price: i64 = stmt.query_row([key], |row| row.get(0))?;
                assert_eq!(price, key * 7 + 9);
            }
            let elapsed = start.elapsed();
            if round >= 3 {
                samples.push((if reuse { "reuse" } else { "prepare" }, elapsed.as_nanos()));
            }
        }
    }
    for (label, ns) in samples {
        println!("{label} {ns}");
    }
    Ok(())
}
