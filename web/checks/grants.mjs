import { test } from 'node:test'
import assert from 'node:assert/strict'
import { settleStreams } from '../host/engine.mjs'
import { createPrivateAuth } from '../host/grants.mjs'
import { connection, serial } from '../host/connection.mjs'

const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

test('private auth shares concurrent publication and publishes only changed snapshots', async () => {
  const snapshots = [{ secret: 'first' }, { secret: 'second' }]
  let prepared = 0
  const published = []
  const ports = []
  const auth = createPrivateAuth({
    prepare: async () => {
      prepared++
      return snapshots[0]
    },
    postMessage(message, transfer) {
      published.push(message)
      ports.push(transfer[0])
      queueMicrotask(() => transfer[0].postMessage(true))
    },
  })
  await Promise.all([auth.authenticate(), auth.authenticate()])
  assert.equal(prepared, 1)
  assert.equal(published.length, 1)
  assert.deepEqual(Object.keys(published[0]), ['duckdbBloodPrivate'])
  assert.equal(published[0].duckdbBloodPrivate, snapshots[0])
  await auth.authenticate()
  assert.equal(published.length, 1)
  snapshots[0] = snapshots[1]
  await auth.authenticate()
  assert.equal(published.length, 2)
  assert.equal(published[1].duckdbBloodPrivate, snapshots[1])
  for (const port of ports) port.close()
})

test('simultaneous calls share one wait while later calls publish refreshes', async () => {
  const first = deferred()
  const ports = []
  let prepared = 0
  const published = []
  const auth = createPrivateAuth({
    prepare() {
      prepared++
      if (prepared === 1) return first.promise
      return Promise.resolve('newer')
    },
    postMessage(message, transfer) {
      published.push(message.duckdbBloodPrivate)
      ports.push(transfer[0])
      setTimeout(() => transfer[0].postMessage(true), 5)
    },
  })
  const one = auth.authenticate()
  const two = auth.authenticate()
  assert.equal(one, two)
  await Promise.resolve()
  assert.equal(prepared, 1)
  first.resolve('older')
  await Promise.all([one, two])
  assert.deepEqual(published, ['older'])
  await auth.authenticate()
  assert.equal(prepared, 2)
  assert.deepEqual(published, ['older', 'newer'])
  for (const port of ports) port.close()
})

test('one concurrent outage is shared and later calls recover and refresh', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  let prepared = 0
  let offline = true
  let current = 'fresh'
  let hung
  const signals = []
  const ports = []
  const published = []
  const auth = createPrivateAuth({
    timeout: 5000,
    prepare(signal) {
      prepared++
      signals.push(signal)
      if (offline) {
        hung = deferred()
        return hung.promise
      }
      return Promise.resolve(current)
    },
    postMessage(message, transfer) {
      published.push(message.duckdbBloodPrivate)
      ports.push(transfer[0])
      queueMicrotask(() => {
        transfer[0].postMessage(true)
        transfer[0].close()
      })
    },
  })
  const waiting = Array.from({ length: 8 }, () => auth.authenticate())
  assert.equal(prepared, 1)
  assert.equal(signals.length, 1)
  t.mock.timers.tick(5000)
  const failures = await Promise.allSettled(waiting)
  assert(failures.every((item) => item.status === 'rejected'))
  assert(failures.every((item) => item.reason === failures[0].reason))
  assert.match(failures[0].reason.message, /timed out/)
  assert.equal(signals[0].aborted, true)
  assert.deepEqual(published, [])

  offline = false
  await auth.authenticate()
  assert.equal(prepared, 2)
  assert.deepEqual(published, ['fresh'])
  await auth.authenticate()
  assert.equal(prepared, 3)
  assert.deepEqual(published, ['fresh'])
  current = 'refreshed'
  await auth.authenticate()
  assert.equal(prepared, 4)
  assert.deepEqual(published, ['fresh', 'refreshed'])
  hung.resolve('stale')
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.deepEqual(published, ['fresh', 'refreshed'])
  await auth.authenticate()
  assert.equal(prepared, 5)
  assert.deepEqual(published, ['fresh', 'refreshed'])
  for (const port of ports) port.close()
})

test('provider, acknowledgement and timeout failures never expose secrets or causes', async () => {
  const secret = 'AKIA-SECRET-TOKEN'
  let mode = 'throw'
  let calls = 0
  const auth = createPrivateAuth({
    timeout: 40,
    prepare: async () => {
      if (mode === 'throw') {
        throw Object.assign(Error('provider leaked ' + secret), { cause: Error(secret) })
      }
      return new Promise(() => {})
    },
    postMessage(message, transfer) {
      calls++
      queueMicrotask(() => transfer[0].postMessage(true))
    },
  })
  await assert.rejects(auth.authenticate(), (error) => {
    assert.match(error.message, /authentication failed/)
    assert(!error.message.includes(secret))
    assert.equal(error.cause, undefined)
    return true
  })
  let port
  const authReject = createPrivateAuth({
    timeout: 40,
    prepare: async () => 'snapshot-' + secret,
    postMessage(message, transfer) {
      port = transfer[0]
      calls++
      queueMicrotask(() => transfer[0].postMessage('true'))
    },
  })
  await assert.rejects(authReject.authenticate(), (error) => {
    assert.match(error.message, /authentication failed/)
    assert(!error.message.includes(secret))
    assert.equal(error.cause, undefined)
    return true
  })
  port?.close()

  // A failed publication leaves the old snapshot unpublished and a later
  // identical snapshot is retried rather than assumed installed.
  let ack = false
  const keys = []
  const retry = createPrivateAuth({
    timeout: 40,
    prepare: async () => 'same-snapshot',
    postMessage(message, transfer) {
      keys.push(message.duckdbBloodPrivate)
      const port = transfer[0]
      queueMicrotask(() => {
        port.postMessage(ack)
        port.close()
      })
    },
  })
  await assert.rejects(retry.authenticate(), /authentication failed/)
  ack = true
  await retry.authenticate()
  assert.deepEqual(keys, ['same-snapshot', 'same-snapshot'])

  mode = 'hang'
  const before = Date.now()
  await assert.rejects(auth.authenticate(), /timed out/)
  assert(Date.now() - before < 1000)
  assert.equal(calls, 1)
})

test('falsy provider and publication failures reject safely', async () => {
  for (const thrown of [null, undefined, false, 0, '', NaN]) {
    for (const sync of [true, false]) {
      const auth = createPrivateAuth({
        timeout: 40,
        prepare: sync
          ? () => {
              throw thrown
            }
          : async () => {
              throw thrown
            },
        postMessage() {},
      })
      await assert.rejects(auth.authenticate(), (error) => {
        assert(error instanceof Error)
        assert.match(error.message, /authentication failed/)
        assert.equal(error.cause, undefined)
        return true
      })
    }
  }
  for (const thrown of [null, false, 0, '']) {
    let port
    const auth = createPrivateAuth({
      timeout: 40,
      prepare: async () => 'snapshot',
      postMessage(message, transfer) {
        port = transfer[0]
        throw thrown
      },
    })
    await assert.rejects(auth.authenticate(), /authentication failed/)
    port?.close()
  }
})

test('stable snapshots reuse the prepared promise without timers or channels', async () => {
  let prepared = 0
  const stable = Promise.resolve('stable')
  const ports = []
  const auth = createPrivateAuth({
    timeout: 40,
    prepare() {
      prepared++
      return stable
    },
    postMessage(message, transfer) {
      ports.push(transfer[0])
      queueMicrotask(() => {
        transfer[0].postMessage(true)
        transfer[0].close()
      })
    },
  })
  await auth.authenticate()
  const originalSetTimeout = globalThis.setTimeout
  const OriginalChannel = globalThis.MessageChannel
  let timers = 0
  let channels = 0
  globalThis.setTimeout = (...args) => {
    timers++
    return originalSetTimeout(...args)
  }
  globalThis.MessageChannel = class extends OriginalChannel {
    constructor(...args) {
      super(...args)
      channels++
    }
  }
  try {
    await auth.authenticate()
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.MessageChannel = OriginalChannel
  }
  assert.equal(prepared, 2)
  assert.equal(timers, 0)
  assert.equal(channels, 0)
  for (const port of ports) port.close()
})

test('publication acknowledgement hangs are bounded', async () => {
  const ports = []
  const auth = createPrivateAuth({
    timeout: 25,
    prepare: async () => 'snapshot',
    postMessage(message, transfer) {
      ports.push(transfer[0])
    },
  })
  await assert.rejects(auth.authenticate(), /timed out/)
  for (const port of ports) port.close()
})

test('worker termination interrupts provider and acknowledgement waits promptly', async () => {
  for (const kind of ['prepare', 'publish']) {
    let stopped = false
    const callbacks = new Set()
    const stoppedError = Error('DuckDB worker failed')
    const ports = []
    const auth = createPrivateAuth({
      timeout: 10000,
      prepare: () => (kind === 'prepare' ? new Promise(() => {}) : Promise.resolve('snapshot')),
      postMessage(message, transfer) {
        ports.push(transfer[0])
      },
      onStop(callback) {
        callbacks.add(callback)
        return () => callbacks.delete(callback)
      },
      isStopped: () => stopped,
      failure: () => stoppedError,
    })
    const pending = auth.authenticate()
    await Promise.resolve()
    await Promise.resolve()
    stopped = true
    for (const callback of Array.from(callbacks)) callback(stoppedError)
    await assert.rejects(pending, (error) => error === stoppedError)
    assert.equal(callbacks.size, 0)
    for (const port of ports) port.close()
  }
})

function fakeDatabase(log) {
  const db = {
    current: '',
    streamBatches: [],
    detached: false,
    header: Uint8Array.of(1, 2, 3),
    async startPendingQuery(id, sql) {
      log.push(['start', sql])
      db.current = sql
      return db.header
    },
    async pollPendingQuery() {
      return db.header
    },
    async fetchQueryResults(id) {
      log.push(['fetch', db.current])
      if (db.current === 'SELECT 0 LIMIT 0') return new Uint8Array()
      if (db.current.includes('stream')) return db.streamBatches.shift() ?? new Uint8Array()
      return new Uint8Array()
    },
    isDetached: () => db.detached,
    async createPrepared(id, sql) {
      log.push(['prepare', sql])
      return { id, sql }
    },
    async sendPrepared(id, statement, args) {
      log.push(['sendPrepared', statement.sql, args])
      db.current = statement.sql
      return db.header
    },
    async closePrepared(id, statement) {
      log.push(['closePrepared', statement.sql])
    },
    async disconnect(id) {
      log.push(['disconnect', id])
    },
    async cancelPendingQuery(id) {
      log.push(['cancel', id])
      return true
    },
  }
  return db
}

const flushTurn = () => new Promise((resolve) => setImmediate(resolve))

async function withTimeout(promise, ms = 1000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Timed out')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function settledHarness() {
  const log = []
  const control = serial()
  const connections = new Set()
  let generation = 1
  let available = () => true
  let onAuth = async () => {}
  const authenticate = async (name) => {
    log.push(['auth', name])
    await onAuth(name)
  }
  const settle = () => settleStreams(connections, generation)
  const exclusive = (work) => {
    const earlier = Promise.all(Array.from(connections, (conn) => conn.idle))
    return control.add(async () => {
      await earlier
      log.push(['exclusive'])
      return work ? work() : undefined
    })
  }
  const make = (name, db = fakeDatabase(log)) => {
    const conn = connection({
      db,
      id: name,
      limit: 1024,
      run: (work) => Promise.resolve().then(work),
      available: () => available(),
      control,
      exclusive,
      authenticate: () => authenticate(name),
      generation: () => generation,
      settleStreams: settle,
      onClose: () => connections.delete(conn),
    })
    connections.add(conn)
    return { conn, api: conn.api, db }
  }
  return {
    log,
    control,
    connections,
    make,
    settle,
    exclusive,
    get generation() {
      return generation
    },
    set generation(value) {
      generation = value
    },
    bump() {
      generation++
    },
    setAvailable(value) {
      available = typeof value === 'function' ? value : () => value
    },
    setAuth(callback) {
      onAuth = callback
    },
  }
}

function connectionHarness() {
  const log = []
  const db = fakeDatabase(log)
  const control = serial()
  let calls = 0
  let failNext = false
  const authenticate = async () => {
    calls++
    log.push(['auth'])
    if (failNext) {
      failNext = false
      throw Error('renewal failed')
    }
  }
  const conn = connection({
    db,
    id: 7,
    limit: 1024,
    run: (work) => Promise.resolve().then(work),
    available: () => true,
    control,
    exclusive: (work) => Promise.resolve().then(work),
    authenticate,
    onClose: () => {},
  })
  return {
    db,
    log,
    api: conn.api,
    conn,
    authCalls: () => calls,
    failNextAuth: () => {
      failNext = true
    },
  }
}

test('SQL, prepare, prepared execution and stream next authenticate ahead of use', async () => {
  const h = connectionHarness()
  await h.api.query('SELECT 1')
  assert.deepEqual(h.log.slice(0, 2), [['auth'], ['start', 'SELECT 1']])
  h.log.length = 0
  const stmt = await h.api.prepare('SELECT ?')
  assert.deepEqual(h.log, [['auth'], ['prepare', 'SELECT ?']])
  h.log.length = 0
  await stmt.query([5])
  assert.deepEqual(h.log, [['auth'], ['sendPrepared', 'SELECT ?', [5]], ['fetch', 'SELECT ?']])
  h.log.length = 0
  await stmt.close()
  assert.deepEqual(h.log, [['closePrepared', 'SELECT ?']])
  assert.equal(h.authCalls(), 3)

  h.log.length = 0
  h.db.streamBatches = [Uint8Array.of(9)]
  const cursor = await h.api.stream('SELECT stream')
  assert.deepEqual(h.log, [['auth'], ['start', 'SELECT stream']])
  h.log.length = 0
  const batch = await cursor.next()
  assert.deepEqual([...batch], [1, 2, 3, 9, 255, 255, 255, 255, 0, 0, 0, 0])
  assert.deepEqual(h.log, [['auth'], ['fetch', 'SELECT stream']])
  h.log.length = 0
  assert.equal(await cursor.next(), null)
  assert.deepEqual(h.log, [['auth'], ['fetch', 'SELECT stream']])
  await cursor.close()
})

test('authentication failure does not replay SQL or send prepared statements', async () => {
  const h = connectionHarness()
  h.failNextAuth()
  await assert.rejects(h.api.query('SELECT private'), /renewal failed/)
  assert.equal(h.log.filter(([kind, sql]) => kind === 'start' && sql === 'SELECT private').length, 0)
  assert.equal(h.log.filter(([kind]) => kind === 'start').length, 0)
  const stmt = await h.api.prepare('SELECT private')
  h.log.length = 0
  h.failNextAuth()
  await assert.rejects(stmt.query([]), /renewal failed/)
  assert.equal(h.log.filter(([kind]) => kind === 'sendPrepared').length, 0)
  assert.equal(h.log.filter(([kind]) => kind === 'fetch').length, 0)
  await stmt.close()
  await h.api.query('SELECT public')
  assert.equal(h.log.filter(([kind, sql]) => kind === 'start' && sql === 'SELECT public').length, 1)
})

test('rollback, cancel, close and discard never authenticate', async () => {
  const h = connectionHarness()
  const before = h.authCalls()
  await h.api.exec('ROLLBACK;')
  assert.equal(h.authCalls(), before)
  assert.equal(await h.api.cancel(), false)
  assert.equal(h.authCalls(), before)
  await h.api.exec('BEGIN TRANSACTION')
  await h.api.exec('COMMIT')
  assert.equal(h.authCalls(), before + 2)
  assert.deepEqual(
    h.log.filter(([kind]) => kind === 'start').map(([, sql]) => sql),
    ['ROLLBACK;', 'BEGIN TRANSACTION', 'COMMIT']
  )

  h.db.streamBatches = [Uint8Array.of(1)]
  const cursor = await h.api.stream('SELECT stream')
  await cursor.next()
  h.log.length = 0
  const calls = h.authCalls()
  h.failNextAuth()
  await assert.rejects(cursor.next(), /renewal failed/)
  const afterFailedNext = h.authCalls()
  assert.equal(afterFailedNext, calls + 1)
  await cursor.close()
  assert.equal(h.authCalls(), afterFailedNext)
  assert(h.log.some(([kind, sql]) => kind === 'start' && sql === 'SELECT 0 LIMIT 0'))
  assert.equal(h.conn.busy, false)

  h.log.length = 0
  const closedCalls = h.authCalls()
  await h.api.close()
  assert.equal(h.authCalls(), closedCalls)
  assert(h.log.some(([kind]) => kind === 'disconnect'))
})

test('an active stream recovers after a renewal failure without replaying the failed next', async () => {
  const h = connectionHarness()
  h.db.streamBatches = [Uint8Array.of(1), Uint8Array.of(2)]
  const cursor = await h.api.stream('SELECT stream')
  assert.equal(h.conn.busy, true)
  const first = await cursor.next()
  assert.equal(first.at(-9), 1)
  h.failNextAuth()
  await assert.rejects(cursor.next(), /renewal failed/)
  assert.equal(h.conn.busy, true)
  const second = await cursor.next()
  assert.equal(second.at(-9), 2)
  assert.equal(await cursor.next(), null)
  assert.equal(h.conn.busy, false)
  await cursor.close()
})

test('onPublish observes only newly acknowledged snapshot publications', async () => {
  let current = 'first'
  let prepared = 0
  let ack = true
  const observed = []
  const ports = []
  const auth = createPrivateAuth({
    prepare: async () => {
      prepared++
      return current
    },
    onPublish(snapshot) {
      observed.push(snapshot)
    },
    postMessage(message, transfer) {
      ports.push(transfer[0])
      queueMicrotask(() => {
        transfer[0].postMessage(ack)
        if (!ack) transfer[0].close()
      })
    },
  })
  await auth.authenticate()
  assert.equal(prepared, 1)
  assert.deepEqual(observed, ['first'])
  await auth.authenticate()
  assert.equal(prepared, 2)
  assert.deepEqual(observed, ['first'], 'reused snapshot is not published again')
  current = 'second'
  ack = false
  await assert.rejects(auth.authenticate(), /authentication failed/)
  assert.equal(prepared, 3)
  assert.deepEqual(observed, ['first'], 'failed publish is not observed')
  ack = true
  await auth.authenticate()
  assert.equal(prepared, 4)
  assert.deepEqual(observed, ['first', 'second'])
  await auth.authenticate()
  assert.equal(prepared, 5)
  assert.deepEqual(observed, ['first', 'second'])
  for (const port of ports) port.close()
})

test('new statements settle stale streams before executing SQL', async () => {
  const log = []
  const control = serial()
  let generation = 1
  let settleCount = 0
  let failAuth = false
  const authenticate = async (name) => {
    log.push(['auth', name])
    if (failAuth) throw Error('renewal failed')
    if (name === 'B') generation++
  }
  const connections = new Set()
  const settle = () => {
    settleCount++
    return settleStreams(connections, generation)
  }
  const make = (name, db) => {
    const conn = connection({
      db,
      id: name,
      limit: 1024,
      run: (work) => Promise.resolve().then(work),
      available: () => true,
      control,
      exclusive: (work) => Promise.resolve().then(work),
      authenticate: () => authenticate(name),
      generation: () => generation,
      settleStreams: settle,
      onClose: () => {},
    })
    connections.add(conn)
    return conn
  }
  const dbA = fakeDatabase(log)
  const dbB = fakeDatabase(log)
  const a = make('A', dbA)
  const b = make('B', dbB)
  dbA.streamBatches = [Uint8Array.of(1), Uint8Array.of(2)]
  const cursor = await a.api.stream('SELECT stream')
  assert.equal((await cursor.next()).at(-9), 1)
  // An open stream keeps reading with the fresh grant view until a new
  // statement needs the worker cache invalidated.
  generation++
  assert.equal((await cursor.next()).at(-9), 2)

  log.length = 0
  await b.api.query('SELECT public')
  const discardAt = log.findIndex(([kind, sql]) => kind === 'start' && sql === 'SELECT 0 LIMIT 0')
  const queryAt = log.findIndex(([kind, sql]) => kind === 'start' && sql === 'SELECT public')
  assert(discardAt >= 0, 'stale stream was discarded')
  assert(queryAt > discardAt, 'discard completed before the new statement')
  await assert.rejects(cursor.next(), /private file access changed/)
  await cursor.close()
  assert.equal(a.busy, false)

  const beforeFailure = settleCount
  failAuth = true
  await assert.rejects(b.api.query('SELECT 1'), /renewal failed/)
  assert.equal(settleCount, beforeFailure, 'failed authentication does not settle')
  failAuth = false

  const statement = await b.api.prepare('SELECT ?')
  assert.equal(settleCount, beforeFailure + 1, 'binding a statement settles older work first')
  await statement.query([5])
  assert.equal(settleCount, beforeFailure + 2)
  await statement.exec([6])
  assert.equal(settleCount, beforeFailure + 3)
  await statement.close()
})

test('a stale stream interrupt drains behind an exclusive operation without deadlock', async () => {
  const h = settledHarness()
  const a = h.make('A')
  const b = h.make('B')
  const cursor = await b.api.stream('SELECT stream')
  h.generation = 2
  const pending = (async () => {
    const statement = a.api.query('SELECT A')
    const exclusive = h.exclusive(() => 'exclusive')
    const next = cursor.next().then(
      () => 'next',
      (error) => error
    )
    const close = cursor.close()
    return Promise.all([statement, exclusive, next, close])
  })()
  const [, exclusive, next] = await withTimeout(pending)
  assert.equal(exclusive, 'exclusive')
  assert(next instanceof Error)
  assert.match(next.message, /private file access changed/)
  assert.equal(a.conn.busy, false)
  assert.equal(b.conn.busy, false)
})

test('a generation published during statement startup settles the resulting stream', async () => {
  const h = settledHarness()
  const a = h.make('A')
  const b = h.make('B')
  const start = b.db.startPendingQuery
  b.db.startPendingQuery = async (...args) => {
    const header = await start(...args)
    if (args[1] === 'SELECT stream') h.bump()
    return header
  }
  b.db.streamBatches = [Uint8Array.of(1)]
  const cursor = await b.api.stream('SELECT stream')
  assert.equal(h.generation, 2)
  h.log.length = 0
  await a.api.query('SELECT A')
  const discardAt = h.log.findIndex(([kind, sql]) => kind === 'start' && sql === 'SELECT 0 LIMIT 0')
  const queryAt = h.log.findIndex(([kind, sql]) => kind === 'start' && sql === 'SELECT A')
  assert(discardAt >= 0, 'stale stream was discarded')
  assert(queryAt > discardAt, 'discard completed before the new statement')
  await assert.rejects(cursor.next(), /private file access changed/)
  await cursor.close()
  assert.equal(b.conn.busy, false)
})

test('a new statement waits for another connection to finish a running statement after a grant change', async () => {
  const h = settledHarness()
  const a = h.make('A')
  const b = h.make('B')
  const started = deferred()
  const gate = deferred()
  const start = b.db.startPendingQuery
  b.db.startPendingQuery = async (id, sql, cancellable) => {
    if (sql !== 'SELECT B') return start(id, sql, cancellable)
    h.log.push(['start', sql])
    b.db.current = sql
    started.resolve()
    await gate.promise
    return b.db.header
  }
  const statement = b.api.query('SELECT B')
  await started.promise
  h.generation = 2
  const next = a.api.query('SELECT A')
  await flushTurn()
  assert(
    !h.log.some(([kind, sql]) => kind === 'start' && sql === 'SELECT A'),
    'A must not dispatch while B statement is in flight'
  )
  gate.resolve()
  await Promise.all([statement, next])
  const fetched = h.log.findIndex(([kind, sql]) => kind === 'fetch' && sql === 'SELECT B')
  const dispatched = h.log.findIndex(([kind, sql]) => kind === 'start' && sql === 'SELECT A')
  assert(fetched >= 0, 'B fetched its result')
  assert(dispatched > fetched, 'A dispatched only after B finished')
})

test('active streams block their own connection and current streams survive settles', async () => {
  const h = settledHarness()
  const a = h.make('A')
  const b = h.make('B')
  a.db.streamBatches = [Uint8Array.of(1), Uint8Array.of(2)]
  const cursor = await a.api.stream('SELECT stream')
  await assert.rejects(a.api.query('SELECT same'), /Close the active DuckDB stream first/)
  h.log.length = 0
  await b.api.query('SELECT B')
  assert.equal(
    h.log.some(([kind, sql]) => kind === 'start' && sql === 'SELECT 0 LIMIT 0'),
    false,
    'a current stream is not interrupted'
  )
  assert.equal((await cursor.next()).at(-9), 1)
  assert.equal((await cursor.next()).at(-9), 2)
  await cursor.close()
  assert.equal(a.conn.busy, false)
})

test('stream reads stay single-flight and close is idempotent', async () => {
  const h = settledHarness()
  const a = h.make('A')
  a.db.streamBatches = [Uint8Array.of(1), Uint8Array.of(2)]
  const gate = deferred()
  let gateFirst = true
  const fetch = a.db.fetchQueryResults
  a.db.fetchQueryResults = async (id) => {
    if (gateFirst && a.db.current === 'SELECT stream') {
      gateFirst = false
      await gate.promise
      return a.db.streamBatches.shift() ?? new Uint8Array()
    }
    return fetch(id)
  }
  const cursor = await a.api.stream('SELECT stream')
  const first = cursor.next()
  const second = cursor.next()
  await assert.rejects(second, /Only one DuckDB stream read may be pending/)
  gate.resolve()
  assert.equal((await first).at(-9), 1)
  const closing = cursor.close()
  assert.equal(cursor.close(), closing)
  await closing
  assert.equal(cursor.close(), closing)
  assert.equal(a.conn.busy, false)
})

test('earlier SQL precedes an exclusive operation, later SQL waits for it and accepted SQL finishes before close', async () => {
  const h = settledHarness()
  const a = h.make('A')
  const blocker = deferred()
  const first = a.api.query('SELECT first')
  // Requested after `first`: the exclusive operation waits for it.
  const exclusive = h.exclusive(async () => {
    await blocker.promise
    return 'exclusive'
  })
  // Requested after the exclusive operation: it must wait, and the exclusive
  // operation must not wait for it in turn.
  const later = a.api.query('SELECT later')
  await flushTurn()
  await flushTurn()
  assert(!h.log.some(([kind, sql]) => kind === 'start' && sql === 'SELECT later'))
  blocker.resolve()
  const [, result] = await withTimeout(Promise.all([first, exclusive, later]))
  assert.equal(result, 'exclusive')
  assert.deepEqual(
    h.log.filter(([kind]) => kind === 'start' || kind === 'exclusive'),
    [
      ['start', 'SELECT first'],
      ['exclusive'],
      ['start', 'SELECT later'],
    ]
  )
  // Accepted immediately before close(): it still runs, then the disconnect.
  const last = a.api.query('SELECT last')
  const closed = a.api.close()
  await withTimeout(Promise.all([last, closed]))
  const kinds = h.log.map(([kind, sql]) => [kind, sql])
  const started = kinds.findIndex(([kind, sql]) => kind === 'start' && sql === 'SELECT last')
  const disconnected = kinds.findIndex(([kind, id]) => kind === 'disconnect' && id === 'A')
  assert(started >= 0 && disconnected >= 0 && started < disconnected)
  await assert.rejects(a.api.query('SELECT after'), /DuckDB connection is closed/)
})

test('a statement settling while the engine is closing rejects', async () => {
  const h = settledHarness()
  const b = h.make('B')
  await b.api.stream('SELECT stream')
  h.generation = 2
  const authStarted = deferred()
  const authGate = deferred()
  let gated = true
  h.setAuth(async (name) => {
    if (gated && name === 'A') {
      gated = false
      authStarted.resolve()
      await authGate.promise
    }
  })
  const a = h.make('A')
  const pending = a.api.query('SELECT A')
  await authStarted.promise
  h.setAvailable(false)
  authGate.resolve()
  await assert.rejects(pending, /DuckDB connection is closed/)
  assert(!h.log.some(([kind, sql]) => kind === 'start' && sql === 'SELECT A'))
})

test('a statement settling against a closing connection rejects', async () => {
  const h = settledHarness()
  const b = h.make('B')
  await b.api.stream('SELECT stream')
  h.generation = 2
  const authStarted = deferred()
  const authGate = deferred()
  let gated = true
  h.setAuth(async (name) => {
    if (gated && name === 'A') {
      gated = false
      authStarted.resolve()
      await authGate.promise
    }
  })
  const a = h.make('A')
  const pending = a.api.query('SELECT A')
  await authStarted.promise
  // Keep B's close work waiting on the control barrier so its stale pending
  // query is still present when A reaches settle.
  const blocker = deferred()
  const held = h.control.add(async () => {
    await blocker.promise
  })
  const closing = b.api.close()
  authGate.resolve()
  await assert.rejects(pending, /DuckDB connection is closed/)
  assert(!h.log.some(([kind, sql]) => kind === 'start' && sql === 'SELECT A'))
  blocker.resolve()
  await held
  await closing
})
