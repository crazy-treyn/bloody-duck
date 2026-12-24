import { attach, loadApplication } from './engine.js'

async function revenue() {
  const app = await loadApplication(new URL('./sales.wasm', import.meta.url))
  const state = app.sales_open()
  if (!state) throw Error('Could not open the Blood app')
  try {
    const host = await attach(app, state)
    try {
      await host.drain()
      const total = app.sales_total(state)
      if (total < 0n) throw Error('Could not calculate sales')
      return total
    } finally {
      await host.close()
    }
  } finally {
    app.sales_close(state)
  }
}

const output = document.querySelector('output')
try {
  output.textContent = 'Revenue: ' + (await revenue()) + ' cents'
} catch (error) {
  output.textContent = error.message
}
