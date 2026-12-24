// Benchmark control. Use DuckDB-Wasm's public Arrow async iterator directly.
// Only included in the local benchmark harness.
import { AsyncDuckDB, VoidLogger } from '@duckdb/duckdb-wasm'

export async function reference() {
  const worker = new Worker(new URL('./duckdb-browser-base.worker.js', import.meta.url))
  const db = new AsyncDuckDB(new VoidLogger(), worker)
  const terminate = () => {
    db.detach()
    worker.terminate()
  }
  try {
    await db.instantiate(new URL('./duckdb-base.wasm', import.meta.url).href)
    await db.open({
      path: ':memory:',
      maximumThreads: 1,
      opfs: { disabled: true },
      arrowLosslessConversion: true,
      query: { castBigIntToDouble: false, queryPollingInterval: 4 },
    })
    const conn = await db.connect()
    await conn.query('SET autoinstall_known_extensions = false')
    await conn.query('SET autoload_known_extensions = false')
    await conn.query('SET enable_external_access = false')
    if ((await conn.query('SELECT version()')).getChildAt(0).get(0) !== 'v2.0.1')
      throw Error('Wrong baseline')
    return {
      async scan(sql, first) {
        const reader = await conn.send(sql, true)
        let sum = 0n,
          rows = 0n,
          batches = 0
        for await (const batch of reader) {
          const values = batch.getChildAt(0).toArray()
          for (let i = 0; i < values.length; i++) sum += values[i]
          rows += BigInt(values.length)
          if (!batches++) first()
        }
        return { sum, rows, batches }
      },
      async close() {
        try {
          await conn.close()
        } finally {
          terminate()
        }
      },
    }
  } catch (error) {
    terminate()
    throw error
  }
}
