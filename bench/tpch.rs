use duckdb::{Connection, Result};
use std::{env, time::Instant};

fn drain(conn: &Connection, sql: &str) -> Result<usize> {
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query([])?;
    let mut count = 0;
    while rows.next()?.is_some() {
        count += 1;
    }
    Ok(count)
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().collect();
    let conn = Connection::open(&args[1])?;
    conn.execute_batch("SET threads = 1")?;
    for _ in 0..2 {
        for sql in &args[2..] {
            let start = Instant::now();
            let count = drain(&conn, sql)?;
            println!("{} {}", count, start.elapsed().as_nanos());
        }
    }
    Ok(())
}
