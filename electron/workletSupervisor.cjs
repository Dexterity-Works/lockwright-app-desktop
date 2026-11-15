/* eslint-disable no-underscore-dangle */
/**
 * Keeps one vault worklet connected. When it exits on its own, the exit and
 * its last stderr lines go to stderr (the main logger writes nowhere with
 * logging off), native messaging stops, a new worklet is spawned the same
 * way, and the window reloads: the unlocked vault died with the old worklet,
 * and a fresh renderer boots to the lock screen against the new one. Vault
 * calls in between fail with WORKLET_EXITED. An exit while the app quits
 * changes nothing. Respawns stop after a few per launch, so a worklet that
 * keeps crashing does not loop.
 */

const MAX_RESPAWNS = 3
const STDERR_TAIL_LINES = 20
const STDERR_TAIL_CHARS = 8192
// Ctrl-C under `pnpm dev` or a session shutdown signals the whole process
// group, so the worklet can see one before Electron's before-quit. So do
// `kill`, a task manager, an OOM helper, and bare-sidecar's own destroy.
// After one, wait this long for a quit before treating it as a crash.
const SHUTDOWN_SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGHUP'])
const SHUTDOWN_GRACE_MS = 1500
/** How long destroy() waits for the worklet to close before SIGKILL. */
const DESTROY_TIMEOUT_MS = 5000

/**
 * @param {object} deps
 * @param {(sidecar: object) => Promise<object>} deps.connect wait for the
 *   worklet and build its vault client
 * @param {() => boolean} deps.isQuitting
 * @param {{ stop: () => Promise<void> }} deps.nativeMessaging
 * @param {{ send: (channel: string, data?: unknown) => void, reload: () => void }} deps.window
 *   no-ops without a window
 * @param {(name: string, detail?: string) => void} deps.emitMarker to stderr
 * @param {{ log: Function, error: Function }} deps.logger
 * @param {(ms: number) => Promise<void>} [deps.wait] test seam for the grace
 *   period after a shutdown signal
 */
function createWorkletSupervisor({
  connect,
  isQuitting,
  nativeMessaging,
  window,
  emitMarker,
  logger,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  /** @type {(() => object) | null} */
  let spawn = null
  /** @type {object | null} the newest worklet, the one cleanup must kill */
  let sidecar = null
  /** Resolves once the newest worklet's process has closed. */
  let sidecarClosed = Promise.resolve()
  /** @type {object | null} */
  let client = null
  /** `code=… signal=…` of the worklet that exited, until a new one connects */
  let exitStatus = null
  let respawns = 0

  /**
   * Spawn one worklet and connect to it.
   * @returns {Promise<boolean>} false when it exited before it connected
   */
  async function connectOnce() {
    const current = spawn()
    sidecar = current
    const proc = current._process
    sidecarClosed = proc?.once
      ? new Promise((resolve) => proc.once('close', resolve))
      : Promise.resolve()
    let connected = false
    let closed = false
    let closeSignal = null
    let stderrTail = ''

    current.on('error', (err) => {
      logger.error('MAIN', '[worklet IPC error]', err.code || err.message, err)
    })
    current._process?.stdio?.[3]?.on('error', (err) => {
      logger.error(
        'MAIN',
        '[worklet IPC pipe error]',
        err.code || err.message,
        err
      )
    })
    current.stderr?.on('data', (d) => {
      const text = d?.toString?.() || d
      logger.error('MAIN', '[worklet stderr]', text)
      stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS)
    })
    current.stdout?.on('data', (d) =>
      logger.log('MAIN', '[worklet stdout]', d?.toString?.() || d)
    )
    current._process?.on?.('error', (err) => {
      logger.error('MAIN', '[worklet process error]', err)
    })
    // `close`, not `exit`: it fires once stdio has drained, so the tail
    // holds the crash reason.
    current._process?.on?.('close', (code, sig) => {
      closed = true
      closeSignal = sig
      const status = `code=${code} signal=${sig}`
      logger.error('MAIN', '[worklet exit]', status)
      emitMarker('WORKLET_EXIT', status)
      const lines = stderrTail.split('\n').filter(Boolean)
      for (const line of lines.slice(-STDERR_TAIL_LINES)) {
        emitMarker('WORKLET_STDERR', line)
      }
      if (current !== sidecar) return
      exitStatus = status
      if (connected) void afterExit(sig)
    })

    const next = await connect(current)
    if (isQuitting()) {
      current.destroy()
      return false
    }
    if (closed) {
      await graceAfter(closeSignal)
      return false
    }

    next.on('update', () => window.send('vault:update'))
    next.on('master-update', () => window.send('vault:master-update'))
    next.on('personal-swarm-envelope', (msg) =>
      window.send('vault:personal-swarm-envelope', msg)
    )
    client = next
    exitStatus = null
    connected = true
    return true
  }

  /**
   * Connect, spawning again within the respawn cap while worklets exit
   * before they connect.
   * @param {boolean} respawn whether the first spawn already counts as one
   * @returns {Promise<boolean>} whether a worklet is connected
   */
  async function connectWithRespawns(respawn) {
    for (let again = respawn; ; again = true) {
      if (isQuitting()) return false
      if (again) {
        if (respawns >= MAX_RESPAWNS) {
          emitMarker('WORKLET_RESPAWN_SKIPPED', `attempts=${respawns}`)
          return false
        }
        respawns += 1
      }
      if (await connectOnce()) {
        if (again) emitMarker('WORKLET_RESPAWNED', `attempt=${respawns}`)
        return true
      }
    }
  }

  async function graceAfter(sig) {
    if (SHUTDOWN_SIGNALS.has(sig)) await wait(SHUTDOWN_GRACE_MS)
  }

  async function afterExit(sig) {
    await graceAfter(sig)
    if (!isQuitting()) await recover()
  }

  async function recover() {
    // The server holds the dead client. The reloaded window's first
    // nm:prefs push starts it again on the new one.
    try {
      await nativeMessaging.stop()
    } catch (err) {
      logger.error('MAIN', 'Failed to stop native messaging:', err)
    }
    try {
      await connectWithRespawns(true)
    } catch (err) {
      emitMarker(
        'WORKLET_RESPAWN_ERROR',
        (err && (err.stack || err.message)) || String(err)
      )
    }
    if (!isQuitting()) window.reload()
  }

  const api = {
    /** @param {() => object} spawnWorklet */
    async start(spawnWorklet) {
      spawn = spawnWorklet
      if (!(await connectWithRespawns(false)) && !isQuitting()) {
        throw api.exitError()
      }
    },
    client: () => client,
    /** Why vault calls fail while no worklet runs, or null. */
    exitError() {
      if (!exitStatus) return null
      const err = new Error(`Vault worklet exited (${exitStatus})`)
      err.code = 'WORKLET_EXITED'
      return err
    },
    /** SIGTERM the worklet; resolve once it has closed, SIGKILL after a timeout. */
    async destroy() {
      if (!sidecar) return
      const current = sidecar
      let timer
      const killed = new Promise((resolve) => {
        timer = setTimeout(() => {
          try {
            current._process?.kill?.('SIGKILL')
          } catch {}
          resolve()
        }, DESTROY_TIMEOUT_MS)
      })
      current.destroy()
      await Promise.race([sidecarClosed, killed])
      clearTimeout(timer)
    }
  }
  return api
}

module.exports = { createWorkletSupervisor }
