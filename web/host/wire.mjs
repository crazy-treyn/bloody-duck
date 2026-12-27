import { Message } from 'apache-arrow'

const EOS = Uint8Array.of(255, 255, 255, 255, 0, 0, 0, 0)

export function text(value, label) {
  if (typeof value !== 'string' || /[\0\ud800-\udfff]/u.test(value)) {
    throw TypeError(label + ' must be well-formed Unicode without NUL')
  }
  return value
}

// The worker parses JSON with RapidJSON's normal precision mode. Decimal
// tokens with a large coefficient or divisor can change by an ULP. Only
// allow the fast path where both integer operands are exactly representable.
function exactNumber(value) {
  if (!Number.isFinite(value) || Object.is(value, -0)) return false
  if (Number.isInteger(value)) return Number.isSafeInteger(value)
  const [digits, exponent = '0'] = Math.abs(value).toString().split('e')
  const [whole, fraction = ''] = digits.split('.')
  const coefficient = Number(whole + fraction)
  const scale = fraction.length - Number(exponent)
  return (
    Number.isSafeInteger(coefficient) &&
    scale >= 1 &&
    scale <= 22 &&
    coefficient / 10 ** scale === Math.abs(value)
  )
}

// DuckDB-Wasm uses JSON and binds numbers as DOUBLE. Do not let stringify
// silently replace nullish values, round integers, or convert objects.
export function bindings(params) {
  if (!Array.isArray(params)) throw TypeError('Expected an array of parameters')
  return Array.from(params, (value) => {
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'string') return text(value, 'Parameter')
    if (exactNumber(value)) return value
    throw TypeError(
      'Unsupported or lossy DuckDB parameter. Bind exact numeric text and cast it in SQL, e.g. ?::DOUBLE'
    )
  })
}

export function checkSize(size, limit, option = 'maxBytes') {
  if (size > limit) throw RangeError('DuckDB data exceeds ' + option + ' (' + limit + ')')
}

export function frame(header, chunks, size) {
  // The pinned engine emits a schema once and repeats any dictionaries
  // before each batch. A batch can therefore stand alone with schema + EOS.
  const out = new Uint8Array(size)
  out.set(header)
  let pos = header.length
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.length
  }
  out.set(EOS, pos)
  return out
}

export function schemaSize(header, limit) {
  const size = header.length + EOS.length
  checkSize(size, limit)
  return size
}

export function copyInput(bytes, limit, option) {
  if (!(bytes instanceof Uint8Array)) throw TypeError('Expected Uint8Array data')
  checkSize(bytes.byteLength, limit, option)
  // Worker transfers detach the entire backing store, including unrelated
  // views. Snapshot now, before the request joins the connection queue.
  return new Uint8Array(bytes)
}

// Accept exactly one complete, modern Arrow IPC stream. The worker buffers
// an unterminated upload and would append the next call to it. This checks
// message framing, not the semantic validity of untrusted Arrow data.
export function checkStream(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 0
  let schema
  while (pos + 8 <= bytes.length && view.getInt32(pos, true) === -1) {
    const length = view.getInt32(pos + 4, true)
    const start = pos + 8
    if (length === 0 && pos > 0 && start === bytes.length) return schema
    if (length < 8 || length % 8 || start + length > bytes.length) break
    const message = Message.decode(bytes.subarray(start, start + length))
    if (pos === 0 ? !message.isSchema() : !(message.isRecordBatch() || message.isDictionaryBatch())) break
    if (pos === 0) schema = message
    const body = message.bodyLength
    if (!Number.isSafeInteger(body) || body < 0 || body % 8 || body > bytes.length - start - length) break
    pos = start + length + body
  }
  throw TypeError('Expected one complete Arrow IPC stream with an end marker')
}
