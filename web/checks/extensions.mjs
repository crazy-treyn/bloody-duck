// Pass this self-contained function to page.evaluate after navigating to the demo.
export async function checkExtensions() {
  const { openEngine } = await import(new URL('engine.js', location.href).href)
  const db = await openEngine({ files: true, extensions: ['json', 'parquet'] })
  try {
    const conn = await db.connect()
    try {
      await conn.query(`
        SELECT IF(NOT current_setting('enable_external_access')
                  AND NOT current_setting('allow_unsigned_extensions')
                  AND NOT current_setting('allow_community_extensions')
                  AND NOT current_setting('autoload_known_extensions')
                  AND NOT current_setting('autoinstall_known_extensions'),
                  1, error('Expected local signed extensions only'))`)
      const data = new TextEncoder().encode('[{"cents":250,"city":"🍇"},{"cents":500,"city":"東京"}]')
      await db.registerFile('orders.json', data)
      await db.registerFile('result.parquet', new Uint8Array(1))
      // Avoid relying on filesystem renames when overwriting a registered file.
      await conn.query(`
        COPY (SELECT city, cents FROM read_json_auto('files/orders.json'))
        TO 'files/result.parquet' (FORMAT PARQUET, USE_TMP_FILE false)`)
      const parquet = await db.readFile('result.parquet')
      if (new TextDecoder().decode(parquet.slice(0, 4)) !== 'PAR1') throw Error('Invalid Parquet header')
      await db.registerFile('orders.parquet', parquet)
      const ipc = await conn.query(`
        SELECT IF(count(*) = 2 AND sum(cents) = 750
                  AND min_by(city, cents) = '🍇' AND max_by(city, cents) = '東京',
                  sum(cents)::BIGINT, error('Failed JSON to Parquet round trip')) AS total
        FROM read_parquet('files/orders.parquet')`)
      if (!ipc.byteLength) throw Error('Expected an Arrow result')
      let denied = false
      try {
        await conn.query("SELECT * FROM read_json_auto('outside.json')")
      } catch (error) {
        denied = /Permission Error|file system operations are disabled/.test(String(error))
      }
      if (!denied) throw Error('Expected a path outside files/ to be refused')
      for (const name of ['orders.json', 'orders.parquet', 'result.parquet']) await db.dropFile(name)
      return { parquetBytes: parquet.byteLength, ipcBytes: ipc.byteLength }
    } finally {
      await conn.close()
    }
  } finally {
    await db.close()
  }
}
