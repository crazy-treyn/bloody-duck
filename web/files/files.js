import { attach, loadApplication } from './engine.js'

const MAX_BYTES = 16 * 1024 * 1024
const MAX_ROWS = 200
const decoder = new TextDecoder('utf-8', { fatal: true })
const sample = document.querySelector('#run')
const input = document.querySelector('#file')
const source = document.querySelector('#source')
const status = document.querySelector('#status')
const error = document.querySelector('#error')
const table = document.querySelector('table')
const rows = document.querySelector('#rows')

function setStatus(message, state = '') {
  status.textContent = message
  status.dataset.state = state
}

// Blood copies the input before this synchronous callback returns. A Wasm
// call can grow memory, so take a fresh view when reading its output.
function withBuffer(app, size, call) {
  const ptr = app.blood_alloc(size, 16) >>> 0
  if (!ptr) throw Error('Could not allocate a Blood buffer')
  try {
    return call(ptr, size)
  } finally {
    app.blood_free(ptr, size)
  }
}

function readText(app, copy) {
  // Each string export returns the required byte count for a short buffer.
  let capacity = 256
  for (let attempt = 0; attempt < 2; attempt++) {
    const value = withBuffer(app, capacity, (ptr, size) => {
      const length = copy(ptr, size) >>> 0
      if (length > size) return length
      return decoder.decode(new Uint8Array(app.memory.buffer, ptr, length))
    })
    if (typeof value === 'string') return value
    if (value > MAX_BYTES) throw Error('Blood text exceeds 16 MiB')
    capacity = value
  }
  throw Error('The string changed size during transfer')
}

async function analyze(bytes) {
  const app = await loadApplication(new URL('./files.wasm', import.meta.url))
  const state = app.files_open()
  if (!state) throw Error('Could not open the Blood app')
  try {
    const host = await attach(app, state, { files: true })
    try {
      await host.drain() // connect
      setStatus('Reading CSV…', 'working')
      const accepted = withBuffer(app, bytes.length, (ptr, size) => {
        new Uint8Array(app.memory.buffer, ptr, size).set(bytes)
        return app.files_upload(state, ptr, size)
      })
      if (accepted) await host.drain() // registration, then the query
      const message = readText(app, (ptr, size) => app.files_error(state, ptr, size))
      if (!accepted || message) throw Error(message || 'Blood rejected the upload')

      const count = Number(app.files_count(state))
      for (let i = 0; i < Math.min(count, MAX_ROWS); i++) {
        const row = BigInt(i) // Wasm u64 arguments and i64 results use BigInt.
        const name = readText(app, (ptr, size) => app.files_department(state, row, ptr, size))
        const tr = rows.insertRow()
        tr.insertCell().textContent = name
        tr.insertCell().textContent = app.files_cents(state, row).toString()
      }
      return count
    } finally {
      await host.close()
    }
  } finally {
    app.files_close(state)
  }
}

async function run(file) {
  if (!file || input.disabled) return
  input.disabled = sample.disabled = true
  table.hidden = error.hidden = true
  rows.replaceChildren()
  source.textContent = file.name
  setStatus('Loading DuckDB…', 'working')
  try {
    if (!file.size) throw Error('The CSV is empty.')
    if (file.size > MAX_BYTES) throw Error('Choose a CSV up to 16 MiB.')
    const count = await analyze(new Uint8Array(await file.arrayBuffer()))
    table.hidden = count === 0
    if (count > MAX_ROWS) source.textContent += ' · Showing the first ' + MAX_ROWS + ' of ' + count + ' departments'
    setStatus(count ? 'Done' : 'No data rows', 'success')
  } catch (cause) {
    rows.replaceChildren()
    error.textContent = cause.message || String(cause)
    error.hidden = false
    setStatus('Could not read CSV', 'error')
  } finally {
    input.value = '' // allow selecting the same path again after a correction
    input.disabled = sample.disabled = false
  }
}

sample.addEventListener('click', () => {
  const csv = document.querySelector('#example').textContent + '\n'
  run(new File([csv], 'sample.csv', { type: 'text/csv' }))
})
input.addEventListener('change', () => run(input.files[0]))
source.textContent = 'Run the sample or choose a file to see totals.'
input.disabled = sample.disabled = false
setStatus('Ready')
