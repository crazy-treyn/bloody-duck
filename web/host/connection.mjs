import { tableFromIPC } from 'apache-arrow'
import { bindings, checkSize, checkStream, copyInput, frame, schemaSize, text } from './wire.mjs'

// Rejections belong to individual operations. A failed SQL statement must
// not prevent the next command, e.g. a ROLLBACK, from running.
export function serial() {
  let idle = Promise.resolve()
  let version = 0
  return {
    get idle() {
      return idle
    },
    // Increases once per add. A connection records it to tell work requested
    // before a control operation from work that must wait for it.
    get version() {
      return version
    },
    add(work) {
      version++
      const result = idle.then(work)
      idle = result.then(
        () => {},
        () => {}
      )
      return result
    },
  }
}

// A rollback never reads a remote file, so it must remain usable even while
// private file authentication is unavailable.
const rollback = /^\s*ROLLBACK(?:\s+TRANSACTION)?\s*;?\s*$/i

export function connection({
  db,
  id,
  limit,
  run,
  available,
  control,
  exclusive,
  onClose,
  authenticate,
  generation = () => 0,
  settleStreams,
}) {
  const queue = serial()
  const pendingSchedules = new Set()
  let closing
  let active
  let activeStream
  let inflight
  let wakeInflight = () => {}
  let pending = false
  let insertFailed = false

  function release(result) {
    if (active === result) active = undefined
    if (activeStream && activeStream.result === result) {
      const stream = activeStream
      activeStream = undefined
      return stream.finish
    }
    return () => {}
  }

  function clearInflight() {
    if (!inflight) return
    inflight = undefined
    wakeInflight()
    wakeInflight = () => {}
  }

  function beginStatement() {
    let resolveWake
    const wake = new Promise((resolve) => {
      resolveWake = resolve
    })
    const ticket = { generation: generation(), interrupt: null, wake }
    inflight = ticket
    let woken = false
    const wakeUp = () => {
      if (woken) return
      woken = true
      resolveWake()
    }
    wakeInflight = wakeUp
    return {
      ticket,
      stream(interrupt) {
        ticket.interrupt = interrupt
        wakeUp()
      },
      finish() {
        if (inflight === ticket) {
          inflight = undefined
          wakeInflight = () => {}
        }
        wakeUp()
      },
    }
  }

  function schedule(work, cursor, waitForControl = true) {
    // A call accepted now runs, also when close() follows before it reaches
    // the FIFO: close() waits for the schedules accepted before it.
    if (closing || !available()) return Promise.reject(Error('DuckDB connection is closed'))
    const at = control.version
    const barrier = waitForControl ? control.idle : Promise.resolve()
    // Await the control barrier BEFORE adding work to this connection's FIFO.
    // A FIFO item must never wait on control.idle: an exclusive operation on
    // the control queue may be waiting for this connection to become idle,
    // while settle() must be able to enqueue a stale-stream interrupt behind
    // only worker RPCs. Ordering is kept through the control version: work
    // requested before exclusive() is part of idleAt(that version), while
    // work requested later waits for control.idle and is left out of it.
    const result = barrier.then(() =>
      queue.add(async () => {
        if (active && active !== cursor) throw Error('Close the active DuckDB stream first')
        return run(work)
      })
    )
    const tracked = result.then(
      () => {},
      () => {}
    )
    const entry = { at, tracked }
    pendingSchedules.add(entry)
    tracked.then(() => pendingSchedules.delete(entry))
    return result
  }

  // Work accepted no later than a control version, enqueued or still waiting
  // for its barrier. Never include later work: it waits for the control
  // operation that is waiting for this, which would never finish.
  function idleAt(version) {
    const earlier = [...pendingSchedules]
      .filter((entry) => entry.at <= version)
      .map((entry) => entry.tracked)
    return Promise.all([queue.idle, ...earlier]).then(() => {})
  }

  async function start(sql, cancellable = true) {
    pending = cancellable
    try {
      let header = await db.startPendingQuery(id, sql, true)
      while (header == null) {
        if (db.isDetached()) throw Error('DuckDB worker terminated')
        header = await db.pollPendingQuery(id)
      }
      return header
    } finally {
      pending = false
    }
  }

  // Null means retry and an empty buffer means EOF in this API version.
  async function fetchBatch() {
    let batch
    do {
      if (db.isDetached()) throw Error('DuckDB worker terminated')
      batch = await db.fetchQueryResults(id)
    } while (batch == null)
    return batch.length ? batch : null
  }

  async function discard() {
    // There is no close-result RPC. PendingQuery destroys its previous
    // stream before submitting the replacement statement. A zero-row
    // SELECT releases the stream without draining an unbounded result.
    if (db.isDetached()) return
    await start('SELECT 0 LIMIT 0', false)
    await fetchBatch()
  }

  function cursor(header, prefix, statement) {
    let reading = false
    let ending
    let interrupted
    const result = {
      schema: frame(header, [], prefix),
      async next() {
        if (interrupted) throw interrupted
        if (active !== result || ending) return null
        if (reading) throw Error('Only one DuckDB stream read may be pending')
        reading = true
        try {
          return await schedule(async () => {
            if (interrupted) throw interrupted
            // Authenticate before the try block: a renewal failure leaves the
            // cursor active so it can either retry or be discarded safely.
            if (authenticate) await authenticate()
            if (interrupted) throw interrupted
            try {
              const batch = await fetchBatch()
              if (interrupted) throw interrupted
              if (!batch) {
                release(result)()
                return null
              }
              checkSize(prefix + batch.length, limit)
              return frame(header, [batch], prefix + batch.length)
            } catch (error) {
              const finish = release(result)
              await discard().catch(() => {})
              finish()
              throw interrupted ?? error
            }
          }, result)
        } finally {
          reading = false
        }
      },
      close() {
        if (active !== result || closing) return closing ?? ending ?? Promise.resolve()
        ending ??= schedule(async () => {
          if (active === result) {
            const finish = release(result)
            try {
              await discard()
            } finally {
              finish()
            }
          }
        }, result)
        return ending
      },
    }
    const interrupt = () => {
      interrupted ??= Error('DuckDB stream was closed because private file access changed')
      return schedule(async () => {
        if (active === result) {
          const finish = release(result)
          try {
            await discard()
          } finally {
            finish()
          }
        }
      }, result, false)
    }
    active = result
    activeStream = {
      result,
      generation: statement.ticket.generation,
      finish: statement.finish,
      interrupt,
    }
    statement.stream(interrupt)
    return result
  }

  // Even materialized calls use the streaming API. Stop asking the worker
  // for batches once the total would exceed maxBytes. The worker may still
  // allocate an individual oversized batch before we can measure it.
  async function execute(begin, mode) {
    const statement = beginStatement()
    let dispatched = false
    let streamed = false
    try {
      const header = await begin()
      dispatched = true
      if (mode === 'exec') {
        // DDL and DML can return data even when no output was requested.
        // Drain it without applying the delivery limit to an executed write.
        while (await fetchBatch()) {
          /* discard one batch at a time */
        }
        return
      }
      let size = schemaSize(header, limit)
      if (mode === 'stream') {
        const result = cursor(header, size, statement)
        streamed = true
        return result
      }
      const chunks = []
      for (;;) {
        const chunk = await fetchBatch()
        if (!chunk) return frame(header, chunks, size)
        size += chunk.length
        checkSize(size, limit)
        chunks.push(chunk)
      }
    } catch (error) {
      if (dispatched) await discard().catch(() => {})
      throw error
    } finally {
      if (!streamed) statement.finish()
    }
  }

  function prepared(statement) {
    let ending
    async function submit(params, mode) {
      if (ending) throw Error('DuckDB statement is closed')
      const args = bindings(params)
      return schedule(async () => {
        if (authenticate) await authenticate()
        if (settleStreams) await settleStreams()
        return execute(() => db.sendPrepared(id, statement, args), mode)
      })
    }
    return {
      exec(params = []) {
        return submit(params, 'exec')
      },
      query(params = []) {
        return submit(params, 'query')
      },
      stream(params = []) {
        return submit(params, 'stream')
      },
      close() {
        if (closing) return closing
        ending ??= schedule(() => db.closePrepared(id, statement)).catch((error) => {
          ending = undefined
          throw error
        })
        return ending
      },
    }
  }

  async function submitSql(sql, mode) {
    text(sql, 'SQL')
    return schedule(async () => {
      if (authenticate && !rollback.test(sql)) await authenticate()
      if (settleStreams) await settleStreams()
      return execute(() => start(sql), mode)
    })
  }

  const api = {
    exec(sql) {
      return submitSql(sql, 'exec')
    },
    query(sql) {
      return submitSql(sql, 'query')
    },
    stream(sql) {
      return submitSql(sql, 'stream')
    },
    async prepare(sql) {
      text(sql, 'SQL')
      return schedule(async () => {
        if (authenticate) await authenticate()
        // Binding a table function such as read_parquet reads the private file,
        // so older work on other connections must release its cached bytes first.
        if (settleStreams) await settleStreams()
        return prepared(await db.createPrepared(id, sql))
      })
    },
    async insertArrow(name, bytes, create = true) {
      if (!text(name, 'Table name') || typeof create !== 'boolean')
        throw TypeError('Invalid Arrow insert options')
      const data = copyInput(bytes, limit)
      const schema = checkStream(data)
      if (closing || !available()) throw Error('DuckDB connection is closed')
      // Hold the control queue across both calls so that another connection
      // cannot replace the table between checking its schema and appending.
      return exclusive(async () => {
        if (active) throw Error('Close the active DuckDB stream first')
        if (insertFailed) throw Error('Open a fresh connection after a malformed Arrow stream')
        if (!create) {
          // The pinned worker executes INSERT ... SELECT * by position. Refuse
          // an accidental permutation before it can write valid but wrong data.
          const table = '"' + name.replaceAll('"', '""') + '"'
          const result = await db.runQuery(id, 'SELECT * FROM ' + table + ' LIMIT 0')
          const columns = tableFromIPC(result).schema.fields
          const fields = schema.header().fields
          if (columns.length !== fields.length || fields.some((field, i) => field.name !== columns[i].name)) {
            throw Error('Arrow append requires matching column names in table order')
          }
        }
        try {
          await db.insertArrowFromIPCStream(id, data, { name, create })
        } catch (error) {
          // Header verification failures can leave a partial stream buffered
          // in the upstream connection. Do not append a later insert to it.
          if (/Invalid Arrow IPC stream/i.test(error.message)) insertFailed = true
          throw error
        }
      })
    },
    async cancel() {
      // Cancel goes around the queue, only while SQL is awaiting its
      // header. Prepared statements and open result streams cannot cancel.
      return pending && !closing && available() ? run(() => db.cancelPendingQuery(id)) : false
    },
    close() {
      // The worker connection owns its statements and outstanding result.
      // Destroying it releases both, including a partially consumed cursor.
      const barrier = control.idle
      const accepted = [...pendingSchedules].map((entry) => entry.tracked)
      // Wait for calls accepted before close() outside the FIFO, then join it:
      // waiting inside would hold the queue on work queued behind this close.
      closing ??= Promise.allSettled(accepted)
        .then(() =>
          queue.add(async () => {
            await barrier
            active = undefined
            activeStream = undefined
            clearInflight()
            await run(() => db.disconnect(id))
          })
        )
        .finally(onClose)
      return closing
    },
  }
  return {
    api,
    get idle() {
      return idleAt(control.version)
    },
    get busy() {
      return !!active
    },
    async settle(currentGeneration) {
      // A dispatched statement or open stream may still hold a pending worker
      // query from an older grant. Wait for it to finish, or interrupt a stale
      // cursor, before another statement can reuse cached private files.
      while (inflight && inflight.generation < currentGeneration) {
        if (closing || !available()) throw Error('DuckDB connection is closed')
        if (inflight.interrupt) {
          // Interrupt through the queue without the control barrier: an
          // exclusive operation may already be waiting for this connection.
          await inflight.interrupt()
          return
        }
        // A running statement only awaits worker RPCs after dispatch and never
        // calls settle itself, so waiting here cannot form a cycle.
        await inflight.wake
      }
    },
  }
}
