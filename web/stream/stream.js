import { attach, loadApplication } from './engine.js'

const limit = 64 * 1024 * 1024
const name = 'readings.parquet'
const sample = document.querySelector('#run')
const input = document.querySelector('#file')
const status = document.querySelector('#status')
const detail = document.querySelector('#detail')
const error = document.querySelector('#error')

function setStatus(text, state = '') {
  status.textContent = text
  status.dataset.state = state
}

function readError(app, state) {
  // Ask for the size first, then read the owned message from Blood.
  const size = app.stream_error(state, 0, 0) >>> 0
  if (!size) return ''
  const ptr = app.blood_alloc(size, 16) >>> 0
  if (!ptr) throw Error('Could not allocate an error buffer')
  try {
    app.stream_error(state, ptr, size)
    return new TextDecoder().decode(new Uint8Array(app.memory.buffer, ptr, size))
  } finally {
    app.blood_free(ptr, size)
  }
}

async function analyze(file) {
  const app = await loadApplication(new URL('./stream.wasm', import.meta.url))
  const state = app.stream_open(!file)
  if (!state) throw Error('Could not open the Blood app')
  try {
    const host = await attach(app, state, { files: true, extensions: ['parquet'], maxUploadBytes: limit })
    try {
      // The sample writes its own Parquet data into a registered output file.
      // An uploaded file goes straight to the worker, outside Blood memory.
      const bytes = file ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(1)
      await host.registerFile(name, bytes)
      setStatus('Streaming…', 'working')
      await host.drain()
      const message = readError(app, state)
      if (message || !app.stream_done(state)) throw Error(message || 'Stream ended before completion')
      await host.dropFile(name)
      return {
        rows: app.stream_rows(state),
        missing: app.stream_missing(state),
        batches: app.stream_batches(state),
        mean: app.stream_mean(state),
        latest: app.stream_has_time(state) ? app.stream_latest_ms(state) : null,
      }
    } finally {
      await host.close()
    }
  } finally {
    app.stream_close(state)
  }
}

function lastReading(ms) {
  if (ms === null) return 'No observation times'
  const date = new Date(Number(ms))
  return 'Latest observation · ' + (Number.isNaN(date.getTime()) ? ms + ' ms since epoch' : date.toISOString())
}

async function run(file) {
  if (input.disabled) return
  input.disabled = sample.disabled = true
  for (const field of document.querySelectorAll('dd')) field.textContent = '—'
  error.hidden = true
  detail.textContent = file?.name || 'Generating sample data…'
  setStatus('Loading…', 'working')
  try {
    if (file && !file.size) throw Error('The Parquet file is empty.')
    if (file && file.size > limit) throw Error('Choose a Parquet file up to 64 MiB.')
    const { rows, missing, batches, mean, latest } = await analyze(file)
    document.querySelector('#rows').textContent = rows.toLocaleString('en-US')
    document.querySelector('#missing').textContent = missing.toLocaleString('en-US')
    document.querySelector('#batches').textContent = batches.toLocaleString('en-US')
    if (rows > missing) document.querySelector('#mean').textContent = mean.toFixed(2) + ' °C'
    detail.textContent = lastReading(latest)
    setStatus(rows ? 'Done' : 'No rows', 'success')
  } catch (cause) {
    error.textContent = cause.message || String(cause)
    error.hidden = false
    detail.textContent = 'Check the file and the two column types above.'
    setStatus('Could not read file', 'error')
  } finally {
    input.value = ''
    input.disabled = sample.disabled = false
  }
}

sample.addEventListener('click', () => run(null))
input.addEventListener('change', () => {
  if (input.files.length) run(input.files[0])
})
input.disabled = sample.disabled = false
setStatus('Ready')
