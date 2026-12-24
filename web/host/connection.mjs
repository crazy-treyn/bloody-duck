import { tableFromIPC } from 'apache-arrow'
import { bindings, checkSize, checkStream, copyInput, frame, schemaSize, text } from './wire.mjs'

// Rejections belong to individual operations. A failed SQL statement must
// not prevent the next command, e.g. a ROLLBACK, from running.
export function serial() {
  let idle = Promise.resolve()
  return {
    get idle() {
      return idle
    },
    add(work) {
      const result = idle.then(work)
      idle = result.then(
        () => {},
        () => {}
      )
      return result
    },
  }
}

export function connection({ db, id, limit, run, available, control, exclusive, onClose }) {
  const queue = serial()
  let closing
  let active
  let pending = false
  let insertFailed = false

  function schedule(work, cursor) {
    if (closing || !available()) return Promise.reject(Error('DuckDB connection is closed'))
    const barrier = control.idle
    return queue.add(async () => {
      await barrier
      if (active && active !== cursor) throw Error('Close the active DuckDB stream first')
      return run(work)
    })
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

  function cursor(header, prefix) {
    let reading = false
    let ending
    const result = {
      schema: frame(header, [], prefix),
      async next() {
        if (active !== result || ending) return null
        if (reading) throw Error('Only one DuckDB stream read may be pending')
        reading = true
        try {
          return await schedule(async () => {
            try {
              const batch = await fetchBatch()
              if (!batch) {
                active = undefined
                return null
              }
              checkSize(prefix + batch.length, limit)
              return frame(header, [batch], prefix + batch.length)
            } catch (error) {
              active = undefined
              await discard().catch(() => {})
              throw error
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
            active = undefined
            await discard()
          }
        }, result)
        return ending
      },
    }
    active = result
    return result
  }

  // Even materialized calls use the streaming API. Stop asking the worker
  // for batches once the total would exceed maxBytes. The worker may still
  // allocate an individual oversized batch before we can measure it.
  async function execute(begin, mode) {
    const header = await begin()
    try {
      if (mode === 'exec') {
        // DDL and DML can return data even when no output was requested.
        // Drain it without applying the delivery limit to an executed write.
        while (await fetchBatch()) {
          /* discard one batch at a time */
        }
        return
      }
      let size = schemaSize(header, limit)
      if (mode === 'stream') return cursor(header, size)
      const chunks = []
      for (;;) {
        const chunk = await fetchBatch()
        if (!chunk) return frame(header, chunks, size)
        size += chunk.length
        checkSize(size, limit)
        chunks.push(chunk)
      }
    } catch (error) {
      await discard().catch(() => {})
      throw error
    }
  }

  function prepared(statement) {
    let ending
    async function submit(params, mode) {
      if (ending) throw Error('DuckDB statement is closed')
      const args = bindings(params)
      return schedule(() => execute(() => db.sendPrepared(id, statement, args), mode))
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

  const api = {
    async exec(sql) {
      text(sql, 'SQL')
      return schedule(() => execute(() => start(sql), 'exec'))
    },
    async query(sql) {
      text(sql, 'SQL')
      return schedule(() => execute(() => start(sql), 'query'))
    },
    async stream(sql) {
      text(sql, 'SQL')
      return schedule(() => execute(() => start(sql), 'stream'))
    },
    async prepare(sql) {
      text(sql, 'SQL')
      return schedule(async () => prepared(await db.createPrepared(id, sql)))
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
      closing ??= queue
        .add(async () => {
          await barrier
          active = undefined
          await run(() => db.disconnect(id))
        })
        .finally(onClose)
      return closing
    },
  }
  return {
    api,
    get idle() {
      return queue.idle
    },
    get busy() {
      return !!active
    },
  }
}
