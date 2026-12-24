// Version 1 of the host exchange with duckdb.web. Only request metadata
// crosses JSON. Arrow IPC and local files stay binary in both directions.
const MiB = 1024 * 1024
export const HEADER_LIMIT = MiB
export const DATA_LIMIT = 16 * MiB
export const QUEUE_LIMIT = 32 * MiB
export const REQUEST_LIMIT = 256

const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const encode = new TextEncoder()
const empty = new Uint8Array()

function u32(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

function withBuffer(e, size, run) {
  const n = Math.max(1, size)
  const ptr = e.blood_alloc(n, 16) >>> 0
  if (!ptr || ptr + n > e.memory.buffer.byteLength) throw Error('Blood exchange allocation failed')
  try {
    return run(ptr)
  } finally {
    e.blood_free(ptr, n)
  }
}

function parse(bytes) {
  if (bytes.byteLength < 4) throw Error('Incomplete DuckDB request')
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)
  const start = length + 4
  if (!length || length > HEADER_LIMIT || start > bytes.byteLength || bytes.byteLength - start > DATA_LIMIT) {
    throw Error('Invalid DuckDB request length')
  }
  const head = JSON.parse(decode.decode(bytes.subarray(4, start)))
  if (
    !head ||
    !u32(head.id) ||
    !head.id ||
    typeof head.op !== 'string' ||
    !u32(head.target) ||
    typeof head.name !== 'string' ||
    typeof head.sql !== 'string' ||
    typeof head.create !== 'boolean' ||
    !Array.isArray(head.params)
  ) {
    throw Error('Invalid DuckDB request header')
  }
  if (start < bytes.byteLength && !['insert_arrow', 'register_file'].includes(head.op)) {
    throw Error('Unexpected binary data in DuckDB request')
  }
  // This copy outlives both the scratch allocation and subsequent memory.grow().
  return { ...head, data: bytes.slice(start), size: bytes.byteLength }
}

export function exchange(e, handle) {
  for (const key of ['blood_alloc', 'blood_free', 'duckdb_next', 'duckdb_receive']) {
    if (typeof e?.[key] !== 'function') throw TypeError('Missing Blood export ' + key)
  }
  // Wasm i64 crosses JS as a signed BigInt, even for an opaque Blood u64.
  // Accept both representations and preserve the bits, including the high bit.
  if (
    !(e.memory instanceof WebAssembly.Memory) ||
    typeof handle !== 'bigint' ||
    handle === 0n ||
    handle < -0x8000000000000000n ||
    handle > 0xffffffffffffffffn
  ) {
    throw TypeError('Invalid Blood memory or app handle')
  }
  handle = BigInt.asUintN(64, handle)
  return {
    take(available) {
      if (available <= 0) return null
      // A short first read leaves the command in the Blood queue. Never keep
      // a view across a call into the app (the allocator can grow memory).
      let capacity = Math.min(1024, available)
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = withBuffer(e, capacity, (ptr) => {
          const n = e.duckdb_next(handle, ptr, capacity) >>> 0
          if (n === 0 || n > capacity) return n
          return parse(new Uint8Array(e.memory.buffer, ptr, n))
        })
        if (typeof result !== 'number') return result
        if (result > 4 + HEADER_LIMIT + DATA_LIMIT) throw Error('DuckDB request exceeds the exchange limit')
        if (!result || result > available) return null
        capacity = result
      }
      throw Error('DuckDB request changed during transfer')
    },
    send(id, { status = 0, resource = 0, data = empty } = {}) {
      if (!(data instanceof Uint8Array) || data.byteLength > DATA_LIMIT)
        throw Error('Invalid DuckDB response body')
      withBuffer(e, data.byteLength, (ptr) => {
        new Uint8Array(e.memory.buffer, ptr, data.byteLength).set(data)
        if (!e.duckdb_receive(handle, id, status, resource, ptr, data.byteLength)) {
          throw Error('Blood refused completion for request ' + id)
        }
      })
    },
  }
}

export function failure(error) {
  // Limit diagnostics without cutting through a UTF-8 sequence.
  const text = String(error?.message || error || 'DuckDB request failed')
  return { status: 1, data: encode.encode(text.slice(0, 4096)) }
}
