// This module is bundled into the browser host. DuckDB appends the engine
// version, platform and filename when it loads a signed extension.
function requested(extensions) {
  if (!Array.isArray(extensions)) throw TypeError('Expected an array of DuckDB extensions')
  const names = [...new Set(extensions)]
  for (const name of names) {
    if (name !== 'json' && name !== 'parquet') throw TypeError('Expected "json" or "parquet"')
  }
  return names
}

export function extensionConfig(extensions = []) {
  const names = requested(extensions)
  const repo = new URL('./extensions', import.meta.url)
  if (names.length && (!/^https?:$/.test(repo.protocol) || repo.origin !== globalThis.location?.origin)) {
    throw Error('Serve the DuckDB host and extensions from the page origin')
  }
  return { extensionRepository: repo.href, allowUnsignedExtensions: false }
}

export async function loadExtensions(db, conn, extensions = []) {
  const names = requested(extensions)
  await db.runQuery(conn, 'SET allow_community_extensions = false')
  await db.runQuery(conn, "SET allow_extension_repositories = 'forbidden'")
  for (const name of names) {
    await db.runQuery(conn, name === 'json' ? 'LOAD json' : 'LOAD parquet')
  }
}
