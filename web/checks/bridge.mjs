import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bind, openEngine } from '../host/bridge.mjs'
import { exchange, HEADER_LIMIT, DATA_LIMIT } from '../host/protocol.mjs'
import { bindings } from '../host/wire.mjs'

const fakeApp = () => ({
  memory: new WebAssembly.Memory({ initial: 1 }),
  blood_alloc() {
    return 32
  },
  blood_free() {},
  duckdb_next() {
    return 0
  },
  duckdb_receive() {
    return true
  },
})

test('opaque Blood handles survive signed Wasm i64 and internal memory growth', () => {
  const app = fakeApp()
  const value = -7344440118209347583n
  const unsigned = BigInt.asUintN(64, value)
  let releases = 0
  app.blood_free = () => {
    releases++
  }
  const label = '🦆'.repeat(620)
  const body = new TextEncoder().encode(
    JSON.stringify({
      id: 1,
      op: 'query',
      target: 1,
      name: '',
      sql: label,
      params: [],
      create: false,
    })
  )
  app.duckdb_next = (handle, p, size) => {
    assert.equal(handle, unsigned)
    if (size >= body.length + 4) {
      app.memory.grow(1)
      new DataView(app.memory.buffer).setUint32(p, body.length, true)
      new Uint8Array(app.memory.buffer, p + 4, body.length).set(body)
    }
    return body.length + 4
  }
  app.duckdb_receive = (handle, id, status, resource, p, n) => {
    assert.equal(handle, unsigned)
    assert.deepEqual([id, status, resource, n], [1, 0, 0, 3])
    assert.deepEqual([...new Uint8Array(app.memory.buffer, p, n)], [1, 2, 3])
    return true
  }
  const channel = exchange(app, value)
  assert.equal(channel.take(DATA_LIMIT).sql, label)
  channel.send(1, { data: Uint8Array.of(1, 2, 3) })
  assert.equal(releases, 3)
  for (const bad of [0n, 0, 1, null, -(1n << 63n) - 1n, 1n << 64n]) {
    assert.throws(() => exchange(app, bad), /handle/)
  }
})

test('invalid, moving or oversized requests and rejected responses fail closed', () => {
  const app = fakeApp()
  const channel = exchange(app, 1n)
  app.duckdb_next = () => 3
  assert.throws(() => channel.take(DATA_LIMIT), /Incomplete/)
  app.duckdb_next = () => HEADER_LIMIT + DATA_LIMIT + 5
  assert.throws(() => channel.take(DATA_LIMIT), /limit/)
  app.duckdb_next = (handle, p, n) => n + 1
  assert.throws(() => channel.take(DATA_LIMIT), /changed/)
  app.duckdb_receive = () => false
  assert.throws(() => channel.send(1), /refused/)
  assert.throws(() => channel.send(1, { data: new Uint8Array(DATA_LIMIT + 1) }), /body/)
})

function harness(onEvent) {
  const commands = []
  const replies = []
  let stopped = 0
  let complete
  const db = {
    connect: async () => ({
      query: () =>
        new Promise((resolve) => {
          complete = resolve
        }),
      cancel: async () => {
        complete(Uint8Array.of(1))
        return true
      },
    }),
    terminate() {
      stopped++
    },
    async close() {
      stopped++
    },
  }
  const host = bind(
    db,
    {
      take: () => commands.shift(),
      send: (id, response) => replies.push({ id, ...response }),
    },
    onEvent
  )
  return {
    host,
    replies,
    stopped: () => stopped,
    issue: (id, op = 'connect', target = 0) => commands.push({ id, op, target, size: 80 }),
  }
}

test('a failed callback terminates the worker once, even for falsy thrown values', async () => {
  for (const callback of [
    () => {
      throw null
    },
    () => {
      throw false
    },
    () => {
      throw ''
    },
    () => {
      throw Error('Stop')
    },
    async () => {},
    async () => {
      throw Error('rejected')
    },
  ]) {
    const h = harness(callback)
    h.issue(1)
    h.issue(2)
    await assert.rejects(h.host.drain(), Error)
    await assert.rejects(h.host.drain(), Error)
    h.host.terminate()
    assert.equal(h.stopped(), 1)
    assert.equal(h.replies.length, 1)
  }
})

test(
  'a second drain can cancel active work without deadlock or duplicate delivery',
  { timeout: 2000 },
  async () => {
    const h = harness()
    h.issue(1)
    await h.host.drain()
    const connection = h.replies[0].resource
    h.issue(2, 'query', connection)
    const draining = h.host.drain()
    h.issue(3, 'cancel', connection)
    await Promise.all([draining, h.host.drain()])
    assert.deepEqual(h.replies.map((r) => r.id).sort(), [1, 2, 3])
    assert.equal(h.replies.find((r) => r.id === 3).status, 0)
    await Promise.all([h.host.close(), h.host.close()])
    assert.equal(h.stopped(), 1)
  }
)

test('draining in a callback cannot hide an error on the last response', async () => {
  for (const shouldThrow of [true, false]) {
    const h = harness(() => {
      const pending = h.host.drain()
      if (shouldThrow) throw Error('Rejected last response')
      return pending
    })
    h.issue(1)
    await assert.rejects(h.host.drain(), shouldThrow ? /last response/ : /synchronous/)
    assert.equal(h.stopped(), 1)
  }
})

test('unexpected command replay stops the host', async () => {
  const h = harness()
  h.issue(5)
  h.issue(5)
  await assert.rejects(h.host.drain(), /Replayed/)
  assert.equal(h.stopped(), 1)
})

test('remote input requires simple aliases and explicit HTTPS URLs', async () => {
  for (const remoteFiles of [
    null,
    [],
    { '../x': 'https://example.org/data' },
    { x: 'file:///etc/hosts' },
    { x: 'http://example.org/' },
    { x: 'https://a:b@example.org/' },
    { x: 'https://example.org/#frag' },
    { x: null },
  ]) {
    await assert.rejects(openEngine({ remoteFiles }), TypeError)
  }
})

test('ambiguous JSON numbers are rejected before the worker gets the values', () => {
  for (const v of [4503599627370495.5, -103.51648461073637, 1e-23, -0, Infinity]) {
    assert.throws(() => bindings([v]), /lossy/)
  }
  const args = [null, false, '-0', 1.25, 0.1, 1e-22, Number.MAX_SAFE_INTEGER]
  assert.deepEqual(bindings(args), args)
})
