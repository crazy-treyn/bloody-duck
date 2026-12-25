import { attach, loadApplication } from './engine.js'

const traffic = 'https://duckdb-wasm-test.s3.amazonaws.com/1e5.parquet'
const examples = [
  {
    name: 'sales.sql',
    context: 'In memory',
    label: 'Revenue (cents)',
    help: 'Add three sales in DuckDB. Blood reads both totals from one Arrow record batch.',
  },
  {
    name: 'stream.sql',
    context: 'Arrow stream',
    label: 'Sum of values',
    help: 'DuckDB generates one million integers. Blood sums each batch before requesting the next.',
  },
  {
    name: 'traffic.sql',
    context: 'Public Parquet',
    label: 'Vehicles involved',
    help: 'Running this query reads selected byte ranges directly from ',
  },
]
const byId = (id) => document.getElementById(id)
const modes = [...document.querySelectorAll('[data-mode]')]
const number = new Intl.NumberFormat('en-US')
const utf8 = new TextDecoder('utf-8', { fatal: true })
let app,
  mode = 0,
  running = false,
  worker
let copyTimer

function text(name, argument) {
  const capacity = 16 * 1024
  const p = app.blood_alloc(capacity, 16) >>> 0
  if (!p) throw Error('Blood could not allocate a text buffer')
  try {
    const n = app[name](argument, p, capacity) >>> 0
    if (n > capacity) throw Error('Invalid text length')
    return utf8.decode(new Uint8Array(app.memory.buffer, p, n))
  } finally {
    app.blood_free(p, capacity)
  }
}

function status(message, state = '') {
  byId('status').textContent = message
  byId('status').dataset.state = state
}

function fail(error) {
  status('Query failed', 'error')
  byId('error').hidden = false
  byId('error').textContent = error.message || String(error)
  byId('detail').textContent =
    mode === 2
      ? 'Check network access and the content security policy for the S3 origin.'
      : 'Serve all the app files together over HTTP or HTTPS with the Wasm MIME type.'
}

function select(index) {
  if (running) return
  mode = index
  const example = examples[mode]
  modes.forEach((button, i) => button.setAttribute('aria-pressed', String(mode === i)))
  byId('filename').textContent = example.name
  byId('action').textContent = mode === 2 ? 'Query S3' : 'Run query'
  byId('context').textContent = example.context
  byId('label').textContent = example.label
  byId('error').hidden = true
  byId('error').textContent = ''
  byId('detail').textContent = 'Results appear here after you run the query.'
  byId('description').textContent = example.help
  if (mode === 2) {
    const link = document.createElement('a')
    link.href = traffic
    link.rel = 'noreferrer'
    link.textContent = 'DuckDB’s public S3 test file'
    byId('description').append(link, '.')
  }
  const target = byId('sql')
  const sql = text('demo_sql', mode)
  target.replaceChildren()
  for (const token of sql.split(/(\b(?:SELECT|FROM|AS|VALUES|BIGINT)\b|'[^']*'|"[^"]*"|\b\d+\b)/g)) {
    const kind = /^\d/.test(token) ? 'num' : /^['"]/.test(token) ? 'lit' : /^[A-Z]+$/.test(token) ? 'kw' : ''
    if (kind) {
      const span = document.createElement('span')
      span.className = kind
      span.textContent = token
      target.append(span)
    } else target.append(token)
  }
  clearTimeout(copyTimer)
  byId('copy').textContent = 'Copy SQL'
  for (const id of ['rows', 'total', 'batches', 'time']) byId(id).textContent = '—'
  status('Ready')
}

async function run() {
  if (running || !app) return
  select(mode)
  running = true
  for (const button of [...modes, byId('run')]) button.disabled = true
  status('Loading DuckDB…', 'working')
  let handle, deadline
  let stopped = false
  let timedOut = false
  let failed = false
  const started = performance.now()
  try {
    handle = app.demo_open(mode)
    if (!handle) throw Error('Blood could not open the demo')
    const metric = (index) => BigInt.asUintN(64, app.demo_metric(handle, index))
    const display = () => {
      byId('rows').textContent = number.format(metric(0))
      byId('total').textContent = number.format(metric(1))
      byId('batches').textContent = number.format(metric(2))
    }
    let lastPaint = 0
    const options = mode === 2 ? { extensions: ['parquet'], remoteFiles: { 'traffic.parquet': traffic } } : {}
    worker = await attach(app, handle, {
      ...options,
      onEvent() {
        if (mode === 1 && performance.now() - lastPaint > 50) {
          lastPaint = performance.now()
          display()
        }
      },
    })
    const ready = performance.now()
    status(mode === 2 ? 'Reading S3…' : 'Running…', 'working')
    if (mode === 2) {
      // A stalled HTTP read can block the worker's own cancellation RPC.
      // Each demo run has a dedicated database, so it is safe to stop it.
      deadline = setTimeout(() => {
        timedOut = true
        worker.terminate()
      }, 60000)
      byId('run').hidden = true
      byId('stop').hidden = false
      byId('stop').onclick = () => {
        stopped = true
        worker.terminate()
      }
    }
    await worker.drain()
    const elapsed = performance.now() - ready
    const error = text('demo_error', handle)
    if (error) throw Error(error)
    if (!metric(2)) throw Error('No result batch received')
    display()
    byId('time').textContent = number.format(Math.round(elapsed * 10) / 10) + ' ms'
    byId('detail').textContent =
      number.format(metric(3)) +
      ' Arrow IPC bytes delivered to Blood. Worker startup took ' +
      Math.round(ready - started) +
      ' ms and is excluded from query time.'
    status('Complete', 'success')
  } catch (error) {
    if (stopped) {
      status('Stopped')
      byId('detail').textContent = 'The S3 query stopped. You can run another query.'
    } else {
      failed = true
      fail(timedOut ? Error('The S3 query timed out after 60 seconds.') : error)
    }
  } finally {
    clearTimeout(deadline)
    byId('stop').hidden = true
    byId('stop').onclick = null
    byId('run').hidden = false
    try {
      await worker?.close()
    } catch (error) {
      if (!stopped && !timedOut && !failed) fail(error)
    }
    worker = undefined
    if (handle) app.demo_close(handle)
    running = false
    for (const button of [...modes, byId('run')]) button.disabled = false
  }
}

async function start() {
  app = await loadApplication(new URL('./app.wasm', import.meta.url))
  modes.forEach((button, i) => {
    button.disabled = false
    button.onclick = () => select(i)
  })
  select(0)
  byId('run').disabled = false
  byId('run').onclick = run
  byId('copy').disabled = false
  byId('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(byId('sql').textContent)
      byId('copy').textContent = 'Copied'
    } catch {
      const range = document.createRange()
      range.selectNodeContents(byId('sql'))
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      byId('copy').textContent = 'SQL selected'
    }
    clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      byId('copy').textContent = 'Copy SQL'
    }, 1800)
  }
}
window.addEventListener('pagehide', () => worker?.terminate())
start().catch(fail)
