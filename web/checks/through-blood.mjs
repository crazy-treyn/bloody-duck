// Exercise the public Blood surface, including demand-driven Arrow reads.
export async function testClient() {
  const { attach, loadApplication } = await import(new URL('engine.js', location.href).href)
  const e = await loadApplication('./checks.wasm')
  const state = e.verify_open()
  if (!state) throw Error('Failed to initialize Blood client')
  const encoder = new TextEncoder()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const responses = []
  let checks = 0
  function check(ok, label) {
    if (!ok) throw Error('Blood check failed at ' + label)
    checks++
  }
  let host
  const alloc = (n, fn) => {
    const p = e.blood_alloc(n, 16) >>> 0
    if (!p) throw Error('Fixture allocation failed')
    try {
      return fn(p)
    } finally {
      e.blood_free(p, n)
    }
  }
  const status = () =>
    alloc(16384, (p) => {
      const len = e.verify_status(state, p, 16384)
      return decoder.decode(new Uint8Array(e.memory.buffer, p, len))
    })
  const submit = (op, arg = '') => {
    const key = encoder.encode(op)
    const bytes = encoder.encode(arg)
    return alloc(key.length + bytes.length, (p) => {
      const memory = new Uint8Array(e.memory.buffer)
      memory.set(key, p)
      memory.set(bytes, p + key.length)
      const id = e.verify_submit(state, p, key.length, p + key.length, bytes.length)
      if (!id) throw Error('Blood rejected ' + op)
      return id
    })
  }
  async function run(op, arg, expected = 'done') {
    const id = submit(op, arg)
    const before = responses.length
    await host.drain()
    const text = status()
    check(responses[before]?.id === id, op + ' response ID')
    check(typeof expected === 'string' ? text === expected : expected.test(text), op + ': ' + text)
  }
  const total = () => e.verify_result(state)
  const rows = () => e.verify_rows(state)
  const scalar = async (sql, expected) => {
    await run('query', sql, 'result')
    check(total() === expected, sql)
  }
  try {
    host = await attach(e, state, {
      files: true,
      maxUploadBytes: 17 * 1024 * 1024,
      extensions: ['json', 'parquet'],
      onEvent(id, status) {
        responses.push({ id, status })
      },
    })
    await Promise.all([host.drain(), host.drain()])
    check(status() === 'connected' && responses.length === 1, 'shared drain')
    await run('exec', 'CREATE TABLE sales(cents BIGINT)')
    await run('begin')
    await run('exec', 'INSERT INTO sales VALUES (999)')
    await run('rollback')
    await scalar('SELECT count(*) FROM sales', 0n)
    await run('begin')
    await run('exec', 'INSERT INTO sales VALUES (250), (500)')
    await run('commit')
    await scalar('SELECT sum(cents)::BIGINT AS cents FROM sales', 750n)
    await run('insert', 'from_arrow')
    await run('append', 'from_arrow')
    await scalar('SELECT sum(cents)::BIGINT FROM from_arrow', 1500n)
    await run(
      'prepare',
      "SELECT ?::BIGINT + IF(?::VARCHAR = 'Café 🦆 東京' AND ?::DOUBLE = 1.25 AND ?::BOOLEAN AND ?::INTEGER IS NULL, 500, 0)::BIGINT",
      'prepared'
    )
    await run('execute', '', 'result')
    check(total() === 750n, 'prepared bindings')
    await run('stream_prepared', '', 'opened')
    await run('next', '', 'batch')
    check(total() === 1000n && rows() === 1n, 'prepared stream')
    await run('next', '', 'end')
    await run('close_statement')
    await run('execute', '', /closed DuckDB statement/)
    await run('begin')
    await run('prepare', 'INSERT INTO sales VALUES (?::BIGINT) RETURNING cents', 'prepared')
    await run('exec_prepared')
    await run('exec_prepared')
    await run('close_statement')
    await run('exec_prepared', '', /closed DuckDB statement/)
    await scalar('SELECT sum(cents)::BIGINT FROM sales', 824n)
    await run('rollback')
    await scalar('SELECT sum(cents)::BIGINT FROM sales', 750n)
    await run('prepare', 'SELECT (?::DOUBLE = 4503599627370495.5::DOUBLE)::BIGINT', 'prepared')
    await run('lossy', '', /lossy DuckDB parameter/)
    await run('numeric_text', '4503599627370495.5', 'result')
    check(total() === 1n, 'exact text fallback for a lossy numeric bind')
    await run('close_statement')
    await run('prepare', 'SELECT ?::BIGINT', 'prepared')
    await run('numeric_text', '9223372036854775807', 'result')
    check(total() === 9223372036854775807n, 'exact BIGINT outside the safe integer range')
    await run('close_statement')
    await run('exec', 'SELECT * FROM missing_in_blood', /missing_in_blood/)
    await scalar('SELECT 9007199254740993::BIGINT', 9007199254740993n)
    await run(
      'bigint',
      'SELECT sum(i) FROM (VALUES (9223372036854775807::BIGINT), (1::BIGINT)) AS t(i)',
      '9223372036854775808'
    )
    await run(
      'bigint',
      "SELECT '340282366920938463463374607431768211455'::UHUGEINT",
      '340282366920938463463374607431768211455'
    )
    await run(
      'bigint',
      "SELECT '-170141183460469231731687303715884105728'::HUGEINT",
      '-170141183460469231731687303715884105728'
    )
    await run('bigint', 'SELECT true', /integer/i)
    const flags = 'SELECT CASE WHEN i % 4 = 3 THEN NULL ELSE i % 4 = 0 END AS flag FROM range(5000) t(i)'
    await run('aggregate', flags, 'result')
    check(total() === 1250n && rows() === 3750n, 'nullable BOOLEAN result')
    await run('scan', flags, 'end')
    check(total() === 1250n && rows() === 3750n, 'nullable BOOLEAN stream')
    await scalar('SELECT 1::BIGINT /*' + 'x'.repeat(8192) + '*/', 1n)
    await run('stream', 'SELECT i FROM range(10000) t(i)', 'opened')
    check(rows() === 0n, 'no prefetch')
    await run('next', '', 'batch')
    check(rows() > 0n && rows() < 10000n, 'bounded batch')
    await run('close_stream')
    await run('next', '', /closed DuckDB stream/)
    await run('cancel', '', 'refused')
    const start = responses.length
    await run('scan', 'SELECT i FROM range(100000) t(i)', 'end')
    check(rows() === 100000n && total() === 4999950000n, 'automatic stream sum')
    const batches = responses.length - start - 2
    check(batches > 1, 'streamed more than one batch')
    // Files registered on the host need not fit in a single Blood message.
    // Mutating the caller's bytes immediately must leave the worker snapshot intact.
    const row = encoder.encode('7,' + 'x'.repeat(1021) + '\n')
    const large = new Uint8Array(17 * 1024 * 1024)
    for (let i = 0; i < large.length; i += row.length) large.set(row, i)
    const upload = host.registerFile('large.csv', large)
    large.fill(0)
    await upload
    await scalar(
      "SELECT count(*)::BIGINT FROM read_csv('files/large.csv', header=false, columns={'n':'BIGINT','label':'VARCHAR'}) WHERE n=7",
      17408n
    )
    await run('read', 'large.csv', /maxBytes/)
    await host.dropFile('large.csv')
    await run('read', 'large.csv', /^No such DuckDB file: large[.]csv$/)
    await run('register', '[{"label":"東京","value":110},{"label":"🦆","value":640}]')
    await run(
      'exec',
      "COPY (SELECT * FROM read_json_auto('files/orders.json')) TO 'files/out.parquet' (FORMAT PARQUET, USE_TMP_FILE false)"
    )
    await run('read', 'out.parquet', 'file')
    await run('register_parquet')
    await scalar(
      "SELECT sum(value)::BIGINT FROM read_parquet('files/copy.parquet') WHERE label IN ('東京','🦆')",
      750n
    )
    for (const file of ['orders.json', 'out.parquet', 'copy.parquet']) await run('drop', file)
    await run('read', 'out.parquet', /^No such DuckDB file: out[.]parquet$/)
    await run('close_connection')
    await run('query', 'SELECT 1::BIGINT', /closed DuckDB connection/)
    check(
      responses.every((entry, i) => entry.id === i + 1),
      'ordered completions'
    )
    await Promise.all([host.close(), host.close()])
    check(
      await host.drain().then(
        () => false,
        () => true
      ),
      'closed host'
    )
    return { checks, batches, completed: responses.length, memory: e.memory.buffer.byteLength }
  } finally {
    try {
      await host?.close()
    } finally {
      if (!e.verify_close(state) || e.verify_close(state)) throw Error('Blood lifetime mismatch')
    }
  }
}
