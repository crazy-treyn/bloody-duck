import { AsyncDuckDB, DuckDBDataProtocol, VoidLogger } from '@duckdb/duckdb-wasm'
import { tableFromIPC } from 'apache-arrow'
import { extensionConfig, loadExtensions } from '../extensions/extensions.mjs'
import { connection, serial } from './connection.mjs'
import { checkSize, copyInput } from './wire.mjs'

const WASM = new URL('duckdb-base.wasm', import.meta.url)
const WORKER = new URL('duckdb-browser-base.worker.js', import.meta.url)
const MiB = 1024 * 1024

// Only metadata is decoded on the JS side. Application queries
// deliver Arrow IPC without materializing rows in JavaScript.
function scalar(bytes) {
  const table = tableFromIPC(bytes)
  if (table.numCols !== 1 || table.numRows !== 1) throw Error('Expected one metadata value')
  return table.getChildAt(0).get(0)
}

// The upstream worker clears pending tasks on error without rejecting the
// corresponding promises. Reject every outstanding operation on failure,
// including concurrent connections and out-of-band cancellation.
function startWorker() {
  const worker = new Worker(WORKER)
  const db = new AsyncDuckDB(new VoidLogger(), worker)
  const waiting = new Set()
  let failure

  function terminate(reason = Error('DuckDB worker terminated')) {
    if (failure) return
    failure = reason
    worker.removeEventListener('error', fail)
    worker.removeEventListener('messageerror', fail)
    db.detach()
    worker.terminate()
    for (const reject of waiting) reject(failure)
    waiting.clear()
  }

  function fail(event) {
    terminate(Error(event.message || 'DuckDB worker failed'))
  }

  worker.addEventListener('error', fail)
  worker.addEventListener('messageerror', fail)

  async function run(operation) {
    if (failure) throw failure
    let interrupt
    const stopped = new Promise((_, reject) => {
      interrupt = reject
    })
    waiting.add(interrupt)
    try {
      return await Promise.race([operation(), stopped])
    } finally {
      waiting.delete(interrupt)
    }
  }

  return {
    db,
    run,
    terminate,
    get stopped() {
      return !!failure
    },
  }
}

function filePath(name, prefix = 'files/') {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(name)) {
    throw TypeError('Expected a simple file name without a path or URL')
  }
  return prefix + name
}

// The host names each remote object up front. SQL gets access to these
// aliases, never a general HTTP filesystem or any credentials. Use the
// read-only HTTP protocol for public S3 object URLs as well.
function remoteEntries(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw TypeError('remoteFiles must map names to HTTPS URLs')
  }
  return Object.entries(files).map(([name, value]) => {
    if (typeof value !== 'string') throw TypeError('Expected an HTTPS URL')
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw TypeError('Expected an HTTPS URL without user information or fragment')
    }
    return [filePath(name, 'remote/'), url.href]
  })
}

/** Open an isolated in-memory database. Use trusted SQL and Arrow data. */
export async function openEngine({
  maxBytes = 16 * MiB,
  files = false,
  extensions = [],
  remoteFiles = {},
  allowFullReads = false,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * MiB) {
    throw RangeError('maxBytes must be an integer between 1 and 67108864')
  }
  if (typeof files !== 'boolean') throw TypeError('files must be a boolean')
  if (typeof allowFullReads !== 'boolean') throw TypeError('allowFullReads must be a boolean')
  const remote = remoteEntries(remoteFiles)
  const config = extensionConfig(extensions)
  const requested = [...extensions]
  const worker = startWorker()
  const { db, run, terminate } = worker
  const timer = setTimeout(() => terminate(Error('DuckDB startup timed out')), 60000)
  let version, platform
  try {
    await run(async () => {
      await db.instantiate(WASM.href)
      await db.open({
        ...config,
        path: ':memory:',
        maximumThreads: 1,
        // The default DECIMAL(38,0) mapping cannot represent every
        // HUGEINT / UHUGEINT. Retain the original 16 bytes and type.
        arrowLosslessConversion: true,
        opfs: { disabled: true },
        filesystem: {
          reliableHeadRequests: true,
          forceFullHTTPReads: false,
          allowFullHTTPReads: allowFullReads,
        },
        query: {
          queryPollingInterval: 4,
          castBigIntToDouble: false,
          castDecimalToDouble: false,
          castTimestampToDate: false,
          castDurationToTime64: false,
        },
      })
      const id = await db.connectInternal()
      await db.runQuery(id, 'SET autoinstall_known_extensions = false')
      await db.runQuery(id, 'SET autoload_known_extensions = false')
      version = scalar(await db.runQuery(id, 'SELECT version()'))
      platform = scalar(await db.runQuery(id, 'PRAGMA platform'))
      if (version !== 'v2.0.1' || platform !== 'wasm_eh') {
        throw Error('Unexpected DuckDB engine: ' + version + ' / ' + platform)
      }
      await loadExtensions(db, id, requested)
      if (files) await db.runQuery(id, "SET allowed_directories = ['files/']")
      if (remote.length) {
        for (const [path, url] of remote) {
          await db.registerFileURL(path, url, DuckDBDataProtocol.HTTP, false)
        }
        // Each path contains only the checked ASCII file name and our prefix.
        const paths = remote.map(([path]) => "'" + path + "'").join(',')
        await db.runQuery(id, 'SET allowed_paths = [' + paths + ']')
      }
      await db.runQuery(id, 'SET enable_external_access = false')
      await db.disconnect(id)
    })
  } catch (error) {
    terminate()
    throw error
  } finally {
    clearTimeout(timer)
  }

  const control = serial()
  const connections = new Set()
  let closing
  const available = () => !closing && !worker.stopped

  // Snapshot earlier SQL on every connection before queuing a multi-step
  // operation. Later SQL sees the new control.idle promise and waits for it.
  function exclusive(work) {
    const earlier = Promise.all(Array.from(connections, (conn) => conn.idle))
    return control.add(async () => {
      await earlier
      return run(work)
    })
  }

  // An open cursor keeps its input files live.
  async function fileOperation(name, work) {
    if (!available()) throw Error('DuckDB is closed')
    if (!files) throw Error('Enable files to use in-memory file buffers')
    const path = filePath(name)
    return exclusive(() => {
      for (const conn of connections) {
        if (conn.busy) throw Error('Close active DuckDB streams before accessing files')
      }
      return work(path)
    })
  }

  return {
    version,
    platform,
    async connect() {
      if (!available()) throw Error('DuckDB is closed')
      return control.add(async () => {
        const id = await run(() => db.connectInternal())
        const conn = connection({
          db,
          id,
          limit: maxBytes,
          run,
          available,
          control,
          exclusive,
          onClose: () => connections.delete(conn),
        })
        connections.add(conn)
        return conn.api
      })
    },
    async registerFile(name, bytes) {
      const data = copyInput(bytes, maxBytes)
      return fileOperation(name, (path) => db.registerFileBuffer(path, data))
    },
    readFile(name) {
      return fileOperation(name, async (path) => {
        // copyFileToBuffer alone can create a missing file. Stat the exact
        // virtual key first and reject large output before it crosses threads.
        const file = (await db.globFiles(path)).find((item) => item.fileName === path)
        if (!file) throw Error('No such DuckDB file: ' + name)
        if (!Number.isSafeInteger(file.fileSize) || file.fileSize < 0) throw Error('Invalid DuckDB file size')
        checkSize(file.fileSize, maxBytes)
        const data = await db.copyFileToBuffer(path)
        if (data.length !== file.fileSize) throw Error('DuckDB file size changed while reading')
        return data
      })
    },
    dropFile(name) {
      return fileOperation(name, (path) => db.dropFile(path))
    },
    close() {
      if (worker.stopped && !closing) return Promise.resolve()
      closing ??= control.idle
        .then(async () => {
          const all = await Promise.allSettled(Array.from(connections, (conn) => conn.api.close()))
          const failed = all.find((result) => result.status === 'rejected')
          if (failed) throw failed.reason
        })
        .finally(() => terminate())
      return closing
    },
    terminate() {
      terminate()
    },
  }
}
