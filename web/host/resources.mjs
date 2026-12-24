// Allocate opaque resource IDs independently of DuckDB's connection IDs.
// Never reuse one in this JS realm, including after a close and reattach.
let next = 1
const MAX_RESOURCES = 1024
const transaction = { begin: 'BEGIN TRANSACTION', commit: 'COMMIT', rollback: 'ROLLBACK' }

export function resources(db) {
  const handles = new Map()

  function lookup(kind, id) {
    const entry = handles.get(id)
    if (entry?.kind !== kind) throw Error('Invalid or closed DuckDB ' + kind)
    return entry
  }

  function reserve() {
    if (handles.size >= MAX_RESOURCES || next > 0xffffffff) throw Error('DuckDB resource limit reached')
    return next++
  }

  function forget(id) {
    for (const [child, entry] of handles) {
      if (entry.parent === id) forget(child)
    }
    handles.delete(id)
  }

  return async function execute({ op, target, sql, name, params, create, data }) {
    const conn = () => lookup('connection', target).value
    const stmt = () => lookup('statement', target).value
    switch (op) {
      case 'connect': {
        const resource = reserve()
        handles.set(resource, { kind: 'connection', value: await db.connect() })
        return { resource }
      }
      case 'query':
        return { data: await conn().query(sql) }
      case 'exec':
        return conn().exec(sql)
      case 'begin':
      case 'commit':
      case 'rollback':
        return conn().exec(transaction[op])
      case 'prepare': {
        const resource = reserve()
        handles.set(resource, { kind: 'statement', parent: target, value: await conn().prepare(sql) })
        return { resource }
      }
      case 'execute':
        return { data: await stmt().query(params) }
      case 'exec_prepared':
        return stmt().exec(params)
      case 'stream':
      case 'stream_prepared': {
        const resource = reserve()
        const cursor = op === 'stream' ? await conn().stream(sql) : await stmt().stream(params)
        handles.set(resource, { kind: 'stream', parent: target, value: cursor })
        return { resource, data: cursor.schema }
      }
      case 'next': {
        const cursor = lookup('stream', target).value
        try {
          const batch = await cursor.next()
          if (batch !== null) return { data: batch }
          forget(target)
          return { status: 2 }
        } catch (error) {
          forget(target)
          await cursor.close().catch(() => {})
          throw error
        }
      }
      case 'cancel':
        return { status: (await conn().cancel()) ? 0 : 3 }
      case 'close_connection':
      case 'close_statement':
      case 'close_stream': {
        await lookup(op.slice(6), target).value.close()
        forget(target)
        return
      }
      case 'insert_arrow':
        await conn().insertArrow(name, data, create)
        return
      case 'register_file':
        await db.registerFile(name, data)
        return
      case 'read_file':
        return { data: await db.readFile(name) }
      case 'drop_file':
        await db.dropFile(name)
        return
      default:
        throw Error('Unsupported DuckDB operation ' + op)
    }
  }
}
