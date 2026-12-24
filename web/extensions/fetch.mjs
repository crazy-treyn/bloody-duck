// Maintainer build only. Browsers load these signed files from the app's origin.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

const directory = 'v2.0.1/wasm_eh/'
const pins = {
  'json.duckdb_extension.wasm': '01a1b18983a3515e606863c8cf284ec9ee988e7a7f578dbd1ef9c83c5b096389',
  'parquet.duckdb_extension.wasm': 'fa88a43aa7366f3ac3b6d0ea6b3a0292c8da45b06070aabcd56da1233078ebcf',
}

async function extension(name) {
  const path = directory + name
  try {
    return await readFile(new URL('assets/' + path, import.meta.url))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const response = await fetch('https://extensions.duckdb.org/' + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  if (response.status !== 200) throw Error('Download failed for ' + path + ' (' + response.status + ')')
  return new Uint8Array(await response.arrayBuffer())
}

export async function stageExtensions(site) {
  const output = new URL('extensions/' + directory, site)
  await mkdir(output, { recursive: true })
  for (const [name, sha256] of Object.entries(pins)) {
    const bytes = await extension(name)
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw Error('Checksum mismatch for ' + name)
    }
    await writeFile(new URL(name, output), bytes)
  }
}
