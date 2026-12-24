// Browser conformance checks. Compare deterministic IPC to independently
// generated SQL results and read whole batches back through DuckDB itself.
export async function testEngine(openEngine) {
  openEngine ??= (await import(new URL('engine.js', location.href).href)).openEngine
  let checks = 0
  const check = (condition, label) => {
    if (!condition) throw Error('DuckDB browser check failed: ' + label)
    checks++
  }
  const same = (actual, expected, label) => {
    check(
      actual instanceof Uint8Array &&
        actual.length === expected.length &&
        expected.every((value, i) => actual[i] === value),
      label
    )
  }
  const rejects = async (promise, pattern) => {
    try {
      await promise
    } catch (error) {
      check(pattern.test(error.message), 'unexpected error: ' + error.message)
      return
    }
    throw Error('Expected a rejection matching ' + pattern)
  }

  for (const maxBytes of [0, -1, 0.5, NaN, 64 * 1024 * 1024 + 1]) {
    await rejects(openEngine({ maxBytes }), /maxBytes/)
  }

  let batches = 0
  let cancelled = false
  const db = await openEngine()
  try {
    check(db.version === 'v2.0.1' && db.platform === 'wasm_eh', 'matched engine')
    await rejects(db.readFile('data.csv'), /files/)
    const a = await db.connect()
    const b = await db.connect()
    const expected = await a.query('SELECT 750::BIGINT AS amount')
    await rejects(a.query('SELECT 1\0; SELECT 2'), /NUL/)
    await rejects(a.query('SELECT \ud800'), /Unicode/)
    await rejects(a.query('SELECT * FROM missing_demo_table'), /missing_demo_table/)
    same(await a.query('SELECT (500 + 250)::BIGINT AS amount'), expected, 'recovery after SQL error')

    const stmt = await a.prepare(
      'SELECT ?::BIGINT AS amount, ?::VARCHAR AS label, ?::BOOLEAN AS ok, ?::DOUBLE AS x, ?::INT IS NULL AS empty'
    )
    const args = ['9007199254740993', 'Café 🦆 東京', false, 1.25, null]
    const reference = await a.query(
      "SELECT 9007199254740993::BIGINT AS amount, 'Café 🦆 東京' AS label, false AS ok, 1.25::DOUBLE AS x, true AS empty"
    )
    const snapshot = [...args]
    const bound = stmt.query(snapshot)
    snapshot[0] = 1
    same(await bound, reference, 'exact integer as text and snapshot of parameters')
    for (const bad of [
      NaN,
      Infinity,
      -Infinity,
      -0,
      2 ** 53,
      1n,
      undefined,
      [1],
      {},
      new Date(),
      new Uint8Array(1),
      4503599627370495.5,
      -103.51648461073637,
      1e-23,
    ]) {
      await rejects(stmt.query([bad]), /parameter/)
    }
    await rejects(stmt.query(['x\0y']), /NUL/)
    await rejects(stmt.query(['\ud800']), /Unicode/)
    const prepared = await stmt.stream(args)
    same(await prepared.next(), reference, 'prepared stream')
    check((await prepared.next()) === null, 'prepared end of stream')
    await prepared.close()
    await Promise.all([stmt.close(), stmt.close()])
    await rejects(stmt.query(args), /closed/)

    // The upstream default aliases the largest UHUGEINT to -1. Exercise
    // both signed limits and the exact UUID and decimal via real Arrow IPC.
    const exact = await a.query(`
      SELECT '340282366920938463463374607431768211455'::UHUGEINT AS umax,
             '170141183460469231731687303715884105727'::HUGEINT AS imax,
             '-170141183460469231731687303715884105728'::HUGEINT AS imin,
             '42e32fff-e601-4cc7-b61c-a5b1605a551a'::UUID AS uuid_value,
             123456789123456789.123456789::DECIMAL(38,9) AS price`)
    await b.insertArrow('exact_values', exact)
    same(
      await b.query(`
      SELECT typeof(umax) AS u, typeof(imax) AS i, typeof(uuid_value) AS id, typeof(price) AS d,
             umax::VARCHAR AS umax, imax::VARCHAR AS imax, imin::VARCHAR AS imin,
             uuid_value::VARCHAR AS uuid_value, price::VARCHAR AS price
      FROM exact_values`),
      await a.query(`
      SELECT 'UHUGEINT' AS u, 'HUGEINT' AS i, 'UUID' AS id, 'DECIMAL(38,9)' AS d,
             '340282366920938463463374607431768211455' AS umax,
             '170141183460469231731687303715884105727' AS imax,
             '-170141183460469231731687303715884105728' AS imin,
             '42e32fff-e601-4cc7-b61c-a5b1605a551a' AS uuid_value,
             '123456789123456789.123456789' AS price`),
      'exact Arrow extension types'
    )

    const cursor = await a.stream('SELECT i::BIGINT AS i FROM range(5000) t(i)')
    same(cursor.schema, await b.query('SELECT 0::BIGINT AS i LIMIT 0'), 'standalone schema')
    await rejects(a.query('SELECT 1'), /stream/)
    check((await a.cancel()) === false, 'no cancellation after header')
    const first = cursor.next()
    await rejects(cursor.next(), /one DuckDB stream read/)
    for (let chunk = await first; chunk; chunk = await cursor.next()) {
      check(chunk.length > cursor.schema.length, 'nonempty stream batch')
      await b.insertArrow('stream_rows', chunk, batches === 0)
      check(chunk.length > 0, 'caller bytes stay attached')
      batches++
    }
    check(batches >= 2 && (await cursor.next()) === null, 'multi-batch stream and stable EOF')
    same(
      await b.query('SELECT count(*) AS n, sum(i)::BIGINT AS total FROM stream_rows'),
      await a.query('SELECT 5000::BIGINT AS n, 12497500::BIGINT AS total'),
      'stream reassembly'
    )
    await cursor.close()

    const enums = await a.stream("SELECT (i%2)::VARCHAR::ENUM('0','1') AS k FROM range(5000) t(i)")
    let firstEnum = true
    for (let part = await enums.next(); part; part = await enums.next()) {
      await b.insertArrow('enum_rows', part, firstEnum)
      firstEnum = false
    }
    same(
      await b.query("SELECT count(*) AS n, count(*) FILTER (k='1') AS n1 FROM enum_rows"),
      await a.query('SELECT 5000::BIGINT AS n, 2500::BIGINT AS n1'),
      'standalone dictionary batches'
    )

    await rejects(b.insertArrow('broken', expected.subarray(0, expected.length - 8)), /stream/)
    await rejects(b.insertArrow('broken', new Uint8Array([...expected, 0])), /stream/)
    const upload = expected.slice()
    const inserting = b.insertArrow('snapshot', upload)
    upload.fill(0)
    await inserting
    same(await b.query('SELECT * FROM snapshot'), expected, 'input snapshot')

    await b.exec('CREATE TABLE "a""b" (k BIGINT, amount BIGINT)')
    const swapped = await a.query('SELECT 750::BIGINT AS amount, 1::BIGINT AS k')
    await rejects(b.insertArrow('a"b', swapped, false), /matching column names/)
    await rejects(b.insertArrow('a"b', expected, false), /matching column names/)
    await b.insertArrow('a"b', await a.query('SELECT 1::BIGINT AS k, 750::BIGINT AS amount'), false)
    await b.insertArrow('staging', swapped)
    await b.exec('INSERT INTO "a""b" BY NAME SELECT * FROM staging')
    same(
      await b.query('SELECT sum(k)::BIGINT AS k, sum(amount)::BIGINT AS total FROM "a""b"'),
      await a.query('SELECT 2::BIGINT AS k, 1500::BIGINT AS total'),
      'reject reordered columns, then append by name'
    )
    // The table replacement must execute entirely before or after the
    // two-step name check and insert, including on separate connections.
    await a.exec('CREATE TABLE changes(amount BIGINT, k BIGINT)')
    const replacing = 'CREATE OR REPLACE TABLE changes(k BIGINT, amount BIGINT)'
    await Promise.all([a.insertArrow('changes', swapped, false), b.exec(replacing)])
    same(
      await a.query('SELECT count(*) AS n FROM changes'),
      await b.query('SELECT 0::BIGINT AS n'),
      'schema replacement waits for append'
    )
    const restore = b.exec('CREATE OR REPLACE TABLE changes(amount BIGINT, k BIGINT)')
    await Promise.all([restore, a.insertArrow('changes', swapped, false)])
    same(await b.query('SELECT * FROM changes'), swapped, 'append observes preceding schema change')
    const active = await a.stream('SELECT * FROM changes')
    await rejects(a.insertArrow('changes', swapped, false), /stream/)
    await active.close()

    await a.query('BEGIN')
    await a.query('CREATE TABLE rolled_back (i INTEGER)')
    const early = await a.stream('SELECT i FROM range(10000000) t(i)')
    check((await early.next()).length > 0, 'read one chunk')
    await Promise.all([early.close(), early.close()])
    check((await early.next()) === null, 'closed cursor')
    await a.query('INSERT INTO rolled_back VALUES (1)')
    await a.query('ROLLBACK')
    same(
      await a.query("SELECT count(*) AS n FROM duckdb_tables() WHERE table_name = 'rolled_back'"),
      await b.query('SELECT 0::BIGINT AS n'),
      'explicit transaction survived cursor cleanup'
    )

    check((await a.cancel()) === false, 'idle cancel')
    const outcome = a.query('SELECT sum(i)::BIGINT FROM range(100000000) t(i)').then(
      () => null,
      (error) => error
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    cancelled = await a.cancel()
    const error = await outcome
    check(cancelled ? /cancel/i.test(error?.message) : error === null, 'honest pending cancellation')
    same(await a.query('SELECT 750::BIGINT AS amount'), expected, 'usable after pending query')
    const last = a.query('SELECT 750::BIGINT AS amount')
    const closed = a.close()
    same(await last, expected, 'accepted SQL finishes before close')
    await Promise.all([closed, a.close()])
    await rejects(a.query('SELECT 1'), /closed/)
    await b.stream('SELECT 1')
  } finally {
    await Promise.all([db.close(), db.close()])
  }
  await rejects(db.connect(), /closed/)

  const tiny = await openEngine({ maxBytes: 1 })
  try {
    const c = await tiny.connect()
    await c.exec('CREATE TABLE tally(n BIGINT)')
    await c.exec('BEGIN')
    await c.exec('INSERT INTO tally SELECT i FROM range(10000) t(i) RETURNING n')
    await c.exec('COMMIT')
    await c.exec('BEGIN')
    await c.exec('DELETE FROM tally')
    await c.exec('ROLLBACK')
    await c.exec("SELECT IF(count(*) = 10000 AND sum(n) = 49995000, 1, error('Lost rows')) FROM tally")
    const insert = await c.prepare('INSERT INTO tally SELECT ?::BIGINT FROM range(300) RETURNING n')
    await insert.exec([5])
    await insert.exec([6])
    await c.exec(
      "SELECT IF(count(*) = 10600 AND sum(n) = 49998300, 1, error('Lost prepared rows')) FROM tally"
    )
    await rejects(insert.exec(['invalid']), /convert|conversion/i)
    await insert.close()
    await rejects(insert.exec([5]), /closed/)
    await rejects(
      c.exec("SELECT IF(i>8000, error('late failure'), i) FROM range(10000) t(i)"),
      /late failure/
    )
    await rejects(c.query('SELECT * FROM tally'), /maxBytes/)
    await rejects(c.exec('SELECT * FROM no_such_tally'), /no_such_tally/)
  } finally {
    await tiny.close()
  }

  const limited = await openEngine({
    maxBytes: 16384,
    files: true,
    remoteFiles: { 'named.csv': 'https://example.invalid/data.csv' },
  })
  try {
    const c = await limited.connect()
    await rejects(c.query('SELECT i::INTEGER AS i FROM range(5000) t(i)'), /maxBytes/)
    const bounded = await c.stream('SELECT i::INTEGER AS i FROM range(5000) t(i)')
    await rejects(limited.readFile('test.csv'), /stream/)
    let parts = 0
    for (let chunk = await bounded.next(); chunk; chunk = await bounded.next()) {
      check(chunk.length <= 16384, 'bounded chunk')
      parts++
    }
    check(parts > 1, 'larger result can still stream')
    const wide = await c.stream("SELECT repeat('x', 16384) AS x")
    await rejects(wide.next(), /maxBytes/)
    await wide.close()
    const csv = new TextEncoder().encode('n\n10\n20\n')
    const registration = limited.registerFile('data.csv', csv)
    csv.fill(0)
    const read = c.query("SELECT sum(n)::BIGINT AS n FROM read_csv('files/data.csv')")
    await registration
    same(await read, await c.query('SELECT 30::BIGINT AS n'), 'registered bytes and file barrier')
    await c.query("COPY (SELECT 7 AS n) TO 'files/out.csv' (FORMAT CSV, HEADER)")
    check(new TextDecoder().decode(await limited.readFile('out.csv')).trim() === 'n\n7', 'in-memory output')
    for (const path of ['../x', 'a/b', 'a\\b', 'https://example.invalid', '.hidden', '..', 'x\0']) {
      await rejects(limited.readFile(path), /file name/)
    }
    await rejects(limited.registerFile('wide.csv', new Uint8Array(16385)), /maxBytes/)
    await rejects(c.query('SET enable_external_access = true'), /external access/)
    for (const path of ['remote/unlisted.csv', 'https://example.invalid/data.csv', 'remote/../data.csv']) {
      await rejects(
        c.query("SELECT * FROM read_csv('" + path + "')"),
        /disabled by configuration|Permission Error/
      )
    }
    await rejects(c.query("SELECT * FROM read_csv('files/../data.csv')"), /disabled by configuration/)
    await c.query("COPY (SELECT i FROM range(5000) t(i)) TO 'files/large.csv' (FORMAT CSV)")
    await rejects(limited.readFile('large.csv'), /maxBytes/)
    await limited.dropFile('large.csv')
    await limited.dropFile('data.csv')
    await rejects(limited.readFile('data.csv'), /No such DuckDB file/)
    await limited.dropFile('out.csv')
    const waiting = c.query('SELECT sum(i)::BIGINT FROM range(100000000) t(i)')
    limited.terminate()
    await rejects(waiting, /terminated|closed/)
    await rejects(c.query('SELECT 1'), /closed/)
  } finally {
    await limited.close()
  }

  // Offline private-file integration against the real private worker. The
  // synthetic providers can never succeed over the network: their credentials,
  // URLs and S3 paths are markers that must stay out of DuckDB and errors.
  const marker = {
    accessKeyId: 'AKIA-SYNTHETIC-ACCESS',
    secretAccessKey: 'synthetic-secret-access',
    sessionToken: 'synthetic-session-token',
    signature: 'synthetic-signature',
  }
  const privateMarkers = [
    marker.accessKeyId,
    marker.secretAccessKey,
    marker.sessionToken,
    marker.signature,
    'some-bucket',
    'example.invalid',
    'duckdb-blood.invalid',
  ]
  const clean = (text) => !privateMarkers.some((value) => String(text).includes(value))
  const rejectsClean = async (operation, pattern, label) => {
    let failure
    try {
      await operation()
    } catch (error) {
      failure = error
    }
    check(
      failure instanceof Error && pattern.test(failure.message),
      label + ': ' + (failure instanceof Error ? failure.message : String(failure))
    )
    check(clean(failure?.message) && clean(failure?.stack), label + ' without leaking private data')
  }
  const authRejects = (operation, label) =>
    rejectsClean(operation, /Private file authentication failed/, label)

  // Startup failures from either provider are generic and still tear down.
  await authRejects(
    () =>
      openEngine({
        extensions: ['parquet'],
        presignedFiles: {
          'secret.parquet': async () => {
            throw Error('provider rejected with ' + marker.signature)
          },
        },
      }),
    'startup presigned rejection fails safely'
  )
  await authRejects(
    () =>
      openEngine({
        remoteFiles: { 'secret.parquet': 's3://some-bucket/secret.parquet' },
        s3: {
          region: 'us-east-1',
          credentials: async () => {
            throw Error('credential rejection ' + marker.secretAccessKey)
          },
        },
      }),
    'startup credential rejection fails safely'
  )

  // Synthetic Date makes rotating both kinds of grants deterministic without
  // waiting for real expiry. The private worker uses its own real clock when
  // validating grants, so keep synthetic expirations far enough ahead.
  const realNow = Date.now
  let clock = realNow()
  let s3Calls = 0
  let presignedCalls = 0
  let rejectProviders = false
  Date.now = () => clock
  let privateDb
  try {
    privateDb = await openEngine({
      files: true,
      extensions: ['parquet'],
      presignedFiles: {
        'sales.parquet': async () => {
          presignedCalls++
          if (rejectProviders) throw Error('presigned rejection ' + marker.signature)
          return {
            url:
              'https://example.invalid/bucket/sales.parquet?X-Amz-Signature=' +
              marker.signature +
              '-' +
              presignedCalls,
            expiration: new Date(clock + 60_000),
          }
        },
      },
      remoteFiles: {
        'another.parquet': 's3://some-bucket/obj.parquet',
        'public.parquet': 'https://example.invalid/public.parquet',
      },
      s3: {
        region: 'us-east-1',
        credentials: async () => {
          s3Calls++
          if (rejectProviders) {
            throw Error(
              'credential rejection ' + marker.accessKeyId + ' ' + marker.secretAccessKey
            )
          }
          return {
            accessKeyId: marker.accessKeyId,
            secretAccessKey: marker.secretAccessKey,
            sessionToken: marker.sessionToken,
            expiration: new Date(clock + 60_000),
          }
        },
      },
    })
    const local = await privateDb.connect()
    try {
      check(
        privateDb.version === 'v2.0.1' && privateDb.platform === 'wasm_eh',
        'private worker matched engine'
      )
      check(s3Calls === 1 && presignedCalls === 1, 'initial private grant prepared once')

      const localResult = await local.query('SELECT 750::BIGINT AS amount')
      same(
        localResult,
        await local.query('SELECT 750::BIGINT AS amount'),
        'private worker local query'
      )
      same(
        await local.query(`
          SELECT IF(bool_or(loaded), true, error('Parquet extension is not loaded')) AS ok
          FROM duckdb_extensions() WHERE extension_name = 'parquet'`),
        await local.query('SELECT true AS ok'),
        'private worker loads Parquet extension'
      )
      await local.exec(
        "COPY (SELECT 30::BIGINT AS n) TO 'files/private.parquet' (FORMAT PARQUET, USE_TMP_FILE false)"
      )
      same(
        await local.query(
          "SELECT sum(n)::BIGINT AS total FROM read_parquet('files/private.parquet')"
        ),
        await local.query('SELECT 30::BIGINT AS total'),
        'private worker Parquet round trip'
      )
      same(
        await local.query(`
          SELECT IF(len(current_setting('allowed_paths')) = 3
                    AND list_contains(current_setting('allowed_paths'), 'remote/sales.parquet')
                    AND list_contains(current_setting('allowed_paths'), 'remote/another.parquet')
                    AND list_contains(current_setting('allowed_paths'), 'remote/public.parquet'),
                    true, error('unexpected allowed_paths')) AS ok`),
        await local.query('SELECT true AS ok'),
        'private and public aliases share allowed_paths'
      )
      same(
        await local.query(`
          SELECT IF(count(*) = 0, true, error('private material in DuckDB settings')) AS ok
          FROM duckdb_settings()
          WHERE lower(value) LIKE '%synthetic%' OR lower(value) LIKE '%x-amz%'
             OR lower(value) LIKE '%some-bucket%' OR lower(value) LIKE '%example.invalid%'
             OR lower(value) LIKE '%duckdb-blood.invalid%'`),
        await local.query('SELECT true AS ok'),
        'DuckDB settings hold no credentials or remote URLs'
      )
      await rejectsClean(
        () => local.query("SELECT * FROM read_parquet('remote/unlisted.parquet')"),
        /Permission Error|disabled by configuration/,
        'unlisted alias is denied'
      )
      await rejectsClean(
        () => local.query("SELECT * FROM read_parquet('remote/../sales.parquet')"),
        /Permission Error|disabled by configuration/,
        'alias traversal is denied'
      )

      // Jump past both providers' refresh window: the next operation must
      // publish fresh grants before executing SQL.
      clock += 120_000
      same(await local.query('SELECT 750::BIGINT AS amount'), localResult, 'rotated grants query')
      check(s3Calls === 2 && presignedCalls === 2, 'expired grants refreshed once')
      same(
        await local.query(`
          SELECT IF(count(*) = 0, true, error('rotated private material in settings')) AS ok
          FROM duckdb_settings()
          WHERE lower(value) LIKE '%synthetic%' OR lower(value) LIKE '%x-amz%'`),
        await local.query('SELECT true AS ok'),
        'rotated grants stay out of DuckDB settings'
      )

      // Failed renewal must not execute SQL, must keep ROLLBACK usable, and
      // must not strand a prepared statement or transaction.
      await local.exec('BEGIN')
      await local.exec('CREATE TABLE guarded(n BIGINT)')
      await local.exec('INSERT INTO guarded VALUES (7)')
      const statement = await local.prepare('SELECT ?::BIGINT AS n')
      rejectProviders = true
      clock += 120_000
      await authRejects(() => local.query('SELECT 1'), 'failed refresh blocks query')
      await authRejects(() => statement.query([9]), 'failed refresh blocks prepared query')
      await statement.close()
      await local.exec('ROLLBACK')
      rejectProviders = false
      clock += 120_000
      same(
        await local.query(
          "SELECT count(*)::BIGINT AS n FROM duckdb_tables() WHERE table_name = 'guarded'"
        ),
        await local.query('SELECT 0::BIGINT AS n'),
        'rollback and recovery after failed refresh'
      )

      // A failed renewal during a stream leaves the cursor discardable without
      // requiring another provider call.
      const cursor = await local.stream('SELECT i::BIGINT AS i FROM range(5000) t(i)')
      check((await cursor.next()).length > 0, 'private worker stream chunk')
      rejectProviders = true
      clock += 120_000
      await authRejects(() => cursor.next(), 'failed refresh interrupts stream')
      await cursor.close()
      rejectProviders = false
      clock += 120_000
      same(await local.query('SELECT 750::BIGINT AS amount'), localResult, 'stream teardown recovery')

      // Close must succeed immediately after a failed refresh, without waiting
      // for or retrying the provider.
      rejectProviders = true
      clock += 120_000
      await authRejects(() => local.query('SELECT 1'), 'final failed refresh blocks query')
      const callsBeforeClose = [s3Calls, presignedCalls]
      await local.close()
      await privateDb.close()
      privateDb = null
      check(
        s3Calls === callsBeforeClose[0] && presignedCalls === callsBeforeClose[1],
        'teardown after failed refresh does not retry provider'
      )
    } finally {
      await local.close()
    }
  } finally {
    Date.now = realNow
    if (privateDb) await privateDb.close()
  }
  return { checks, batches, cancelled }
}
