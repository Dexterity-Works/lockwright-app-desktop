/**
 * @jest-environment node
 */
// Loads main.cjs against a fake Electron and fake services, then drives the
// quit and restart paths.

const mockOrder = []
const mockHandlers = {}
const mockAppListeners = {}
let mockWorklet
let mockNativeMessaging

const mockApp = {
  isPackaged: true,
  commandLine: { appendSwitch: jest.fn() },
  setAppUserModelId: jest.fn(),
  setName: jest.fn(),
  setPath: jest.fn(),
  getPath: jest.fn(() => '/tmp/lw-main-lifecycle'),
  getVersion: jest.fn(() => '0.0.0'),
  requestSingleInstanceLock: jest.fn(() => true),
  on: jest.fn((name, fn) => {
    ;(mockAppListeners[name] ||= []).push(fn)
  }),
  whenReady: jest.fn(() => new Promise(() => {})),
  relaunch: jest.fn(() => mockOrder.push('relaunch')),
  exit: jest.fn(() => mockOrder.push('exit')),
  quit: jest.fn(() => mockOrder.push('quit'))
}

jest.mock('electron', () => ({
  app: mockApp,
  // Any window method is a no-op that returns another no-op.
  BrowserWindow: Object.assign(
    jest.fn(function () {
      const sink = new Proxy(function () {}, {
        get: (_t, k) => (k === 'then' ? undefined : sink),
        apply: () => sink
      })
      return sink
    }),
    { getAllWindows: () => [] }
  ),
  ipcMain: {
    handle: (name, fn) => {
      mockHandlers[name] = fn
    },
    on: jest.fn()
  },
  nativeImage: {},
  shell: {},
  clipboard: {}
}))
jest.mock('pear-runtime', () => jest.fn())
jest.mock('pear-runtime-legacy-storage', () => jest.fn())
jest.mock('./migrateUserData.cjs', () => ({
  legacyUserDataDirs: () => [],
  migratePearPassUserData: () => ({ migrated: false })
}))
jest.mock('./nativeHostWrapper.cjs', () => ({
  refreshNativeHostWrapperIfPresent: jest.fn(),
  killNativeHostProcesses: jest.fn(async () => {
    mockOrder.push('killNativeHost')
  })
}))
jest.mock('../src/utils/logHelper.cjs', () => {
  const noop = () => {}
  return {
    getLogPaths: () => [],
    removeLogFiles: noop,
    setupLogging: () => ({
      logger: { info: noop, warn: noop, error: noop, setLogPath: noop },
      loggingForced: false,
      enableWorkletFileLogging: noop
    })
  }
})
jest.mock('./nativeMessaging.cjs', () => ({
  createNativeMessaging: () => mockNativeMessaging
}))
jest.mock('./workletSupervisor.cjs', () => ({
  createWorkletSupervisor: () => mockWorklet
}))

process.resourcesPath = __dirname

const flush = () => new Promise((resolve) => setImmediate(resolve))

/** A mockWorklet whose process takes a moment to exit after destroy(). */
function fakeWorklet() {
  let exited = false
  return {
    exitError: () => null,
    client: () => ({}),
    destroy: jest.fn(() => {
      mockOrder.push('worklet.destroy')
      return new Promise((resolve) =>
        setTimeout(() => {
          exited = true
          mockOrder.push('worklet.exited')
          resolve()
        }, 20)
      )
    }),
    hasExited: () => exited
  }
}

beforeEach(() => {
  jest.resetModules()
  mockOrder.length = 0
  for (const k of Object.keys(mockHandlers)) delete mockHandlers[k]
  for (const k of Object.keys(mockAppListeners)) delete mockAppListeners[k]
  mockWorklet = fakeWorklet()
  mockNativeMessaging = {
    register: jest.fn(),
    stop: jest.fn(async () => {
      await flush()
      mockOrder.push('nativeMessaging.stop')
    })
  }
  // registerIPC() runs inside whenReady; resolve it once so the mockHandlers exist.
  mockApp.whenReady.mockImplementationOnce(() => Promise.resolve())
  require('./main.cjs')
})

describe('runtime:restart', () => {
  it('stops the worklet before the process exits', async () => {
    await flush()
    expect(mockHandlers['runtime:restart']).toBeDefined()

    await mockHandlers['runtime:restart']()
    await new Promise((r) => setTimeout(r, 50))

    expect(mockOrder).toContain('exit')
    expect(mockOrder).toContain('worklet.destroy')
    expect(mockOrder.indexOf('worklet.destroy')).toBeLessThan(
      mockOrder.indexOf('exit')
    )
  })
})

describe('before-quit', () => {
  it('holds the quit until the worklet has exited', async () => {
    await flush()
    const event = { preventDefault: jest.fn() }
    for (const fn of mockAppListeners['before-quit']) fn(event)
    // Electron does not await the listener: the quit goes on unless it
    // called preventDefault() synchronously.
    expect(event.preventDefault).toHaveBeenCalled()

    await new Promise((r) => setTimeout(r, 50))
    expect(mockOrder).toContain('worklet.exited')
    const finish = Math.max(
      mockOrder.indexOf('quit'),
      mockOrder.indexOf('exit')
    )
    expect(finish).toBeGreaterThan(mockOrder.indexOf('worklet.exited'))
  })

  it('stops the native host, which would outlive the AppImage mount', async () => {
    await flush()
    mockOrder.length = 0
    const event = { preventDefault: jest.fn() }
    for (const fn of mockAppListeners['before-quit']) fn(event)

    await new Promise((r) => setTimeout(r, 50))
    expect(mockOrder).toContain('killNativeHost')
    expect(mockOrder.indexOf('killNativeHost')).toBeLessThan(
      mockOrder.indexOf('quit')
    )
  })

  it('tears down once when the quit comes back after the hold', async () => {
    await flush()
    const event = { preventDefault: jest.fn() }
    for (const fn of mockAppListeners['before-quit']) fn(event)
    await new Promise((r) => setTimeout(r, 50))

    const again = { preventDefault: jest.fn() }
    for (const fn of mockAppListeners['before-quit']) fn(again)

    expect(again.preventDefault).not.toHaveBeenCalled()
    expect(mockWorklet.destroy).toHaveBeenCalledTimes(1)
  })
})
