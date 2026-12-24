// Run in a clean browser process per implementation. Both paths read and
// sum every BIGINT, including the first batch, before reporting timings.
import { chromium, firefox, webkit } from 'playwright'
import { readFileSync, readdirSync } from 'node:fs'
import { serve } from './server.mjs'

const samples = Number(process.argv[2] || 5)
if (!Number.isSafeInteger(samples) || samples < 1) throw Error('Expected a positive sample count')

function memory(root) {
  // Approximate Linux proportional set size across the browser process tree.
  // Omit it if the environment does not allow reading the memory counters.
  const seen = new Set()
  function visit(pid) {
    if (seen.has(pid)) return 0
    seen.add(pid)
    const base = '/proc/' + pid + '/'
    let sum = 0
    try {
      const status = readFileSync(base + 'smaps_rollup', 'utf8')
      sum = Number(status.match(/^Pss:\s+(\d+)/m)[1])
      for (const tid of readdirSync(base + 'task')) {
        const file = base + 'task/' + tid + '/children'
        let children
        try {
          children = readFileSync(file, 'ascii').trim()
        } catch {
          continue
        }
        if (children) for (const child of children.split(' ')) sum += visit(Number(child))
      }
    } catch {
      /* child processes can exit during sampling */
    }
    return sum
  }
  return visit(root)
}

async function measure({ mode, samples }) {
  const sql = 'SELECT i FROM range(1, 1000001) t(i)'
  let client, firstBatch
  const started = performance.now()
  if (mode === 'official') {
    client = await (await import('./reference.js')).reference()
  } else {
    const { attach, loadApplication } = await import('./engine.js')
    const app = await loadApplication('./checks.wasm')
    const h = app.verify_open()
    let batches = 0
    const host = await attach(app, h, {
      onEvent(id, status) {
        if (status === 1) throw Error('Query failed')
        if (status === 0 && app.verify_rows(h) > 0n && !batches++) firstBatch = performance.now()
      },
    })
    await host.drain()
    client = {
      async scan(sql) {
        batches = 0
        const bytes = new TextEncoder().encode('scan' + sql)
        const p = app.blood_alloc(bytes.length, 16) >>> 0
        if (!p) throw Error('No test scratch memory')
        try {
          new Uint8Array(app.memory.buffer, p, bytes.length).set(bytes)
          if (!app.verify_submit(h, p, 4, p + 4, bytes.length - 4)) throw Error('Could not submit scan')
        } finally {
          app.blood_free(p, bytes.length)
        }
        await host.drain()
        return { sum: app.verify_result(h), rows: app.verify_rows(h), batches }
      },
      async close() {
        try {
          await host.close()
        } finally {
          app.verify_close(h)
        }
      },
    }
  }
  const startup = performance.now() - started
  const rows = []
  try {
    for (let i = 0; i <= samples; i++) {
      let ticks = 0,
        maxGap = 0
      const start = performance.now()
      firstBatch = null
      let last = start
      const tick = () => {
        const t = performance.now()
        maxGap = Math.max(maxGap, t - last)
        last = t
      }
      const timer = setInterval(() => {
        ticks++
        tick()
      }, 10)
      let result
      try {
        result = await client.scan(sql, () => {
          firstBatch = performance.now()
        })
      } finally {
        clearInterval(timer)
      }
      tick()
      if (result.sum !== 500000500000n || result.rows !== 1000000n || result.batches <= 1 || !firstBatch) {
        throw Error('Incorrect scan result: ' + result.sum + ', ' + result.rows + ', ' + result.batches)
      }
      rows.push({ first: firstBatch - start, elapsed: last - start, ticks, maxGap, batches: result.batches })
    }
  } finally {
    await client.close()
  }
  return { startup, rows }
}

const round = (value) => Number(value.toFixed(2))
const mid = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  return (sorted[n >> 1] + sorted[(n - 1) >> 1]) / 2
}
const site = await serve({ fixtures: true })
try {
  for (const type of [chromium, firefox, webkit]) {
    for (const mode of ['official', 'blood']) {
      const server = await type.launchServer()
      const browser = await type.connect(server.wsEndpoint())
      let timer
      try {
        const page = await browser.newPage()
        await page.goto(site.origin + '/blank.html')
        const baseline = memory(server.process().pid)
        let peak = baseline
        timer = setInterval(() => {
          peak = Math.max(peak, memory(server.process().pid))
        }, 100)
        const report = await page.evaluate(measure, { mode, samples })
        const [cold, ...warm] = report.rows
        const median = (key) => round(mid(warm.map((row) => row[key])))
        console.log(
          JSON.stringify({
            engine: type.name(),
            version: browser.version(),
            mode,
            samples,
            startupMs: round(report.startup),
            firstScanMs: round(cold.elapsed),
            firstBatchMs: median('first'),
            scanMs: median('elapsed'),
            millionRowsPerSec: round(1000 / median('elapsed')),
            batches: median('batches'),
            timerTicks: median('ticks'),
            worstGapMs: round(Math.max(...warm.map((row) => row.maxGap))),
            startPssMiB: baseline ? round(baseline / 1024) : null,
            peakPssMiB: peak ? round(peak / 1024) : null,
          })
        )
      } finally {
        clearInterval(timer)
        await browser.close()
        await server.close()
      }
    }
  }
} finally {
  site.close()
}
