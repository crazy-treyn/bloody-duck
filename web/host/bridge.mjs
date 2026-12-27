import { openEngine } from './engine.mjs'
import { DATA_LIMIT, QUEUE_LIMIT, REQUEST_LIMIT, exchange, failure } from './protocol.mjs'
import { resources } from './resources.mjs'

export { openEngine }

/** Instantiate a Blood cdylib with exported memory, without imports or WASI. */
export async function loadApplication(url) {
  const response = await fetch(url)
  if (!response.ok) throw Error('Could not fetch Blood Wasm (' + response.status + ')')
  const { instance } = await WebAssembly.instantiateStreaming(response, {})
  const e = instance.exports
  e.__wasm_call_ctors?.()
  return e
}

/** Bind a Blood app's request queue to its own in-memory database.
 * Call drain() after each app event that can enqueue work. Completions are
 * delivered to Blood before the synchronous onEvent callback. A completion
 * may enqueue more work. */
export async function attach(exports, handle, options = {}) {
  const { onEvent, ...config } = options
  if (onEvent !== undefined && typeof onEvent !== 'function') throw TypeError('onEvent must be a function')
  if (config.maxBytes > DATA_LIMIT) throw RangeError('The Blood bridge supports at most 16 MiB per response')
  const channel = exchange(exports, handle)
  const engine = await openEngine(config)
  return bind(engine, channel, onEvent)
}

// Keep ordinary work in submission order. Cancellation must be able to
// interrupt the current pending query, so it has a separate path.
export function bind(engine, channel, onEvent) {
  const execute = resources(engine)
  const queue = []
  let cycle, closing, fatal
  let lastId = 0
  let count = 0
  let bytes = 0
  let busy = false
  let pumping = false
  let fileBusy = false

  function stop(error) {
    if (fatal) return
    fatal = error instanceof Error ? error : Error('DuckDB host stopped', { cause: error })
    queue.length = 0
    engine.terminate()
    cycle?.reject(fatal)
    cycle = undefined
  }

  async function perform(request) {
    let response
    try {
      response = await execute(request)
    } catch (error) {
      response = failure(error)
    }
    if (fatal) return
    try {
      channel.send(request.id, response)
      // Keep the completion pending until its callback succeeds. A reentrant
      // drain must not resolve the cycle before a callback error reaches stop.
      const returned = onEvent?.(request.id, response?.status ?? 0)
      if (typeof returned?.then === 'function') {
        Promise.resolve(returned).catch(() => {})
        throw TypeError('onEvent must be synchronous')
      }
      count--
      bytes -= request.size
      if (request.op !== 'cancel') busy = false
      pump()
    } catch (error) {
      stop(error)
    }
  }

  function pump() {
    if (pumping || !cycle || fatal) return
    pumping = true
    try {
      while (count < REQUEST_LIMIT && bytes < QUEUE_LIMIT) {
        const request = channel.take(QUEUE_LIMIT - bytes)
        if (!request) break
        if (request.id <= lastId) throw Error('Replayed or reordered DuckDB request')
        lastId = request.id
        count++
        bytes += request.size
        if (request.op === 'cancel') void perform(request)
        else queue.push(request)
      }
      if (!busy && queue.length) {
        busy = true
        void perform(queue.shift())
      }
      if (count === 0) {
        cycle.resolve()
        cycle = undefined
      }
    } catch (error) {
      stop(error)
    } finally {
      pumping = false
    }
  }

  // The engine snapshots an upload immediately, outside the Blood queue.
  // Keep a single direct file operation in flight between drains.
  async function directFile(work) {
    if (fatal) throw fatal
    if (closing) throw Error('DuckDB host closed')
    if (cycle) throw Error('Cannot access files during an active drain')
    if (fileBusy) throw Error('Await the active file operation before continuing')
    fileBusy = true
    try {
      return await work()
    } finally {
      fileBusy = false
    }
  }

  return {
    version: engine.version,
    platform: engine.platform,
    registerFile(name, bytes) {
      return directFile(() => engine.registerFile(name, bytes))
    },
    dropFile(name) {
      return directFile(() => engine.dropFile(name))
    },
    drain() {
      if (fatal || closing) return Promise.reject(fatal || Error('DuckDB host closed'))
      if (fileBusy) return Promise.reject(Error('Await the active file operation before continuing'))
      if (!cycle) {
        let resolve, reject
        const promise = new Promise((yes, no) => {
          resolve = yes
          reject = no
        })
        cycle = { promise, resolve, reject }
      }
      const pending = cycle.promise
      pump()
      return pending
    },
    // Graceful close finishes active work, including dependent commands.
    // Use terminate for a stuck worker or an application being torn down.
    close() {
      closing ??= (async () => {
        await cycle?.promise
        if (!fatal) await engine.close()
      })()
      return closing
    },
    terminate() {
      stop(Error('DuckDB host terminated'))
    },
  }
}
