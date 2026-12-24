// DuckDB registers a placeholder URL. The private worker receives the actual
// grant in a separate message and acknowledges it over a one-use port.

export const PRIVATE_URL_PREFIX = 'https://duckdb-blood.invalid/'
export const PRIVATE_TIMEOUT = 5000

class PrivateTimeout extends Error {
  constructor() {
    super('Private file authentication timed out')
  }
}

const authenticationFailed = () => Error('Private file authentication failed')
const safe = (fn) => {
  try {
    fn()
  } catch {
    /* cleanup is best effort */
  }
}
const thenable = (value) =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof value.then === 'function'

// Simultaneous authenticate() calls share one bounded prepare/publication
// attempt and one failure. A completed snapshot is cached so the steady-state
// path returns it without timers or MessageChannels. Publication transfers a
// fresh MessagePort and accepts only the literal boolean true as acknowledgement.
// Every failure is bounded, interruptible on worker termination and reported
// without the provider's error or cause.
export function createPrivateAuth({
  prepare,
  postMessage,
  onPublish = () => {},
  onStop = () => () => {},
  isStopped = () => false,
  failure = () => Error('DuckDB worker terminated'),
  timeout = PRIVATE_TIMEOUT,
} = {}) {
  if (typeof prepare !== 'function') throw TypeError('Expected a private file prepare function')
  if (typeof postMessage !== 'function') throw TypeError('Expected a private file worker publisher')
  if (typeof onPublish !== 'function') throw TypeError('Expected a private file publish observer')
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw TypeError('Expected a positive private authentication timeout')
  }

  const NONE = Symbol('no prepared snapshot')
  const UNPUBLISHED = Symbol('unpublished')
  let published = UNPUBLISHED
  let lastPromise = NONE
  let lastSnapshot
  let flight = null

  const stoppedNow = () => {
    try {
      return !!isStopped()
    } catch {
      return true
    }
  }
  const stopReason = () => {
    try {
      const reason = failure()
      if (reason instanceof Error) return reason
    } catch {
      /* fall through */
    }
    return Error('DuckDB worker terminated')
  }
  const failureReason = (error) => {
    if (stoppedNow()) return stopReason()
    if (error instanceof PrivateTimeout) return Error('Private file authentication timed out')
    return authenticationFailed()
  }

  function bounded(start) {
    if (stoppedNow()) return Promise.reject(stopReason())
    const controller = new AbortController()
    let cleanup = () => {}
    let result
    let isThenable
    try {
      result = start(controller.signal, (fn) => {
        if (typeof fn === 'function') cleanup = fn
      })
      isThenable = thenable(result)
    } catch (error) {
      safe(cleanup)
      return Promise.reject(error || authenticationFailed())
    }
    if (!isThenable) return Promise.resolve(result)

    let unsubscribe = () => {}
    let timer
    const abort = () => safe(() => controller.abort())
    const stopped = new Promise((_, reject) => {
      try {
        unsubscribe = onStop((reason) => {
          abort()
          reject(reason || stopReason())
        })
      } catch (error) {
        abort()
        reject(error || authenticationFailed())
      }
    })
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        abort()
        reject(new PrivateTimeout())
      }, timeout)
    })
    return Promise.race([Promise.resolve(result), stopped, timedOut]).finally(() => {
      clearTimeout(timer)
      safe(() => {
        if (typeof unsubscribe === 'function') unsubscribe()
      })
      safe(cleanup)
    })
  }

  function prepareSnapshot() {
    return bounded((signal) => {
      const pending = prepare(signal)
      if (pending === lastPromise) return lastSnapshot
      if (!thenable(pending)) return pending
      return Promise.resolve(pending).then((snapshot) => {
        if (!signal.aborted) {
          lastPromise = pending
          lastSnapshot = snapshot
        }
        return snapshot
      })
    })
  }

  function publish(snapshot) {
    return bounded(
      (_signal, setCleanup) =>
        new Promise((resolve, reject) => {
          const { port1, port2 } = new MessageChannel()
          let closed = false
          let transferred = false
          const close = () => {
            if (closed) return
            closed = true
            port1.onmessage = port1.onmessageerror = null
            safe(() => port1.close())
            if (!transferred) safe(() => port2.close())
          }
          const fail = () => {
            close()
            reject(authenticationFailed())
          }
          setCleanup(close)
          port1.onmessage = (event) => {
            close()
            if (event.data === true) resolve()
            else reject(authenticationFailed())
          }
          port1.onmessageerror = fail
          try {
            postMessage({ duckdbBloodPrivate: snapshot }, [port2])
            transferred = true
          } catch {
            fail()
          }
        })
    )
  }

  async function attempt() {
    if (stoppedNow()) throw stopReason()
    try {
      const snapshot = await prepareSnapshot()
      if (stoppedNow()) throw stopReason()
      if (snapshot === published) return
      await publish(snapshot)
      if (stoppedNow()) throw stopReason()
      published = snapshot
      safe(() => onPublish(snapshot))
    } catch (error) {
      throw failureReason(error)
    }
  }

  function authenticate() {
    if (stoppedNow()) return Promise.reject(stopReason())
    if (flight) return flight
    const result = attempt().finally(() => {
      if (flight === result) flight = null
    })
    flight = result
    return result
  }

  return { authenticate }
}
