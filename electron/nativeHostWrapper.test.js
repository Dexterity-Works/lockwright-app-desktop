/* eslint-env jest */

jest.mock('fs/promises', () => ({
  access: jest.fn(),
  writeFile: jest.fn(),
  chmod: jest.fn(),
  rename: jest.fn()
}))

const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')

const {
  buildWrapperContent,
  writeWrapperAtomic,
  refreshNativeHostWrapperIfPresent,
  NATIVE_HOST_PROCESS_PATTERN,
  currentAppImagePath
} = require('./nativeHostWrapper.cjs')

const EXEC_PATH = '/mock/electron/Lockwright'
const BRIDGE_PATH = '/mock/dist/native-messaging-bridge.bundle.cjs'
const WRAPPER_PATH = '/mock/userData/native-messaging/lockwright-native-host.sh'

describe('buildWrapperContent', () => {
  it('emits a bash wrapper with ELECTRON_RUN_AS_NODE for darwin', () => {
    const content = buildWrapperContent({
      platform: 'darwin',
      isFlatpak: false,
      electronExecPath: EXEC_PATH,
      bridgeScriptPath: BRIDGE_PATH
    })
    expect(content).toContain('#!/bin/bash')
    expect(content).toContain('ELECTRON_RUN_AS_NODE=1')
    expect(content).toContain(EXEC_PATH)
    expect(content).toContain(BRIDGE_PATH)
  })

  it('emits a bash wrapper with ELECTRON_RUN_AS_NODE for linux', () => {
    const content = buildWrapperContent({
      platform: 'linux',
      isFlatpak: false,
      electronExecPath: EXEC_PATH,
      bridgeScriptPath: BRIDGE_PATH
    })
    expect(content).toContain('#!/bin/bash')
    expect(content).toContain('ELECTRON_RUN_AS_NODE=1')
    expect(content).toContain(EXEC_PATH)
  })

  it('starts the host through the AppImage file, not its /tmp mount', () => {
    const mountExec = '/tmp/.mount_LockwrDeGDe/lockwright-app-desktop.bin'
    const mountBridge =
      '/tmp/.mount_LockwrDeGDe/resources/app/dist/native-messaging-bridge.bundle.cjs'
    const content = buildWrapperContent({
      platform: 'linux',
      isFlatpak: false,
      electronExecPath: mountExec,
      bridgeScriptPath: mountBridge,
      appImagePath: '/home/user/Applications/Lockwright.AppImage'
    })
    expect(content).toContain('#!/bin/bash')
    expect(content).toContain(
      'exec "/home/user/Applications/Lockwright.AppImage" --lockwright-native-host'
    )
    expect(content).not.toContain('/tmp/.mount_')
    // The launcher inside the AppImage sets it; AppRun itself must not run as Node.
    expect(content).not.toContain('ELECTRON_RUN_AS_NODE')
  })

  it('emits a flatpak re-entry wrapper when isFlatpak is true', () => {
    const content = buildWrapperContent({
      platform: 'linux',
      isFlatpak: true,
      electronExecPath: EXEC_PATH,
      bridgeScriptPath: BRIDGE_PATH
    })
    expect(content).toContain('flatpak')
    expect(content).toContain('works.dexterity.lockwright')
    expect(content).toContain('--command=lockwright-native-host')
    // In-sandbox paths are resolved by `flatpak run`, not baked into the wrapper.
    expect(content).not.toContain(EXEC_PATH)
    expect(content).not.toContain(BRIDGE_PATH)
  })

  it('emits a cmd wrapper for win32', () => {
    const content = buildWrapperContent({
      platform: 'win32',
      isFlatpak: false,
      electronExecPath: EXEC_PATH,
      bridgeScriptPath: BRIDGE_PATH
    })
    expect(content).toContain('@echo off')
    expect(content).toContain('set ELECTRON_RUN_AS_NODE=1')
    expect(content).toContain(EXEC_PATH)
  })

  it('throws on unsupported platforms', () => {
    expect(() =>
      buildWrapperContent({
        platform: 'aix',
        isFlatpak: false,
        electronExecPath: EXEC_PATH,
        bridgeScriptPath: BRIDGE_PATH
      })
    ).toThrow('Unsupported platform: aix')
  })
})

describe('currentAppImagePath', () => {
  const env = {
    APPIMAGE: '/home/user/Lockwright.AppImage',
    APPDIR: '/tmp/.mount_LockwrDeGDe'
  }

  it('returns the AppImage this process runs from', () => {
    expect(
      currentAppImagePath(
        env,
        '/tmp/.mount_LockwrDeGDe/lockwright-app-desktop.bin'
      )
    ).toBe('/home/user/Lockwright.AppImage')
  })

  it('ignores an APPIMAGE inherited from another AppImage', () => {
    expect(
      currentAppImagePath(
        env,
        '/home/user/src/node_modules/electron/dist/electron'
      )
    ).toBeNull()
  })

  it('returns null outside an AppImage', () => {
    expect(currentAppImagePath({}, '/usr/bin/lockwright')).toBeNull()
  })
})

describe('writeWrapperAtomic', () => {
  beforeEach(() => jest.clearAllMocks())

  it('writes to a tmp path, chmods, then renames into place on unix', async () => {
    await writeWrapperAtomic(WRAPPER_PATH, 'content', 'linux')
    const tmpPath = fsp.writeFile.mock.calls[0][0]
    expect(tmpPath.startsWith(`${WRAPPER_PATH}.tmp-`)).toBe(true)
    expect(fsp.chmod).toHaveBeenCalledWith(tmpPath, 0o755)
    expect(fsp.rename).toHaveBeenCalledWith(tmpPath, WRAPPER_PATH)
  })

  it('skips chmod on win32', async () => {
    await writeWrapperAtomic(WRAPPER_PATH, 'content', 'win32')
    expect(fsp.chmod).not.toHaveBeenCalled()
    expect(fsp.rename).toHaveBeenCalled()
  })
})

describe('refreshNativeHostWrapperIfPresent', () => {
  beforeEach(() => jest.clearAllMocks())

  const noAppImage = async () => ({})

  it('returns not-present and does not write when wrapper is absent', async () => {
    fsp.access.mockRejectedValueOnce(new Error('ENOENT'))
    const getAppImage = jest.fn(noAppImage)
    const result = await refreshNativeHostWrapperIfPresent({
      executablePath: WRAPPER_PATH,
      electronExecPath: EXEC_PATH,
      bridgeScriptPath: BRIDGE_PATH,
      platform: 'linux',
      isFlatpak: false,
      getAppImage
    })
    expect(result).toEqual({ refreshed: false, reason: 'not-present' })
    // No mount walk at start-up for users without browser integration.
    expect(getAppImage).not.toHaveBeenCalled()
    expect(fsp.writeFile).not.toHaveBeenCalled()
    expect(fsp.rename).not.toHaveBeenCalled()
  })

  it('rewrites atomically when wrapper exists', async () => {
    fsp.access.mockResolvedValueOnce()
    const result = await refreshNativeHostWrapperIfPresent({
      executablePath: WRAPPER_PATH,
      electronExecPath: EXEC_PATH,
      bridgeScriptPath: BRIDGE_PATH,
      platform: 'linux',
      isFlatpak: false,
      getAppImage: noAppImage
    })
    expect(result).toEqual({ refreshed: true })
    const writeCall = fsp.writeFile.mock.calls[0]
    expect(writeCall[0].startsWith(`${WRAPPER_PATH}.tmp-`)).toBe(true)
    expect(writeCall[1]).toContain(EXEC_PATH)
    expect(fsp.rename).toHaveBeenCalledWith(writeCall[0], WRAPPER_PATH)
  })

  it('rewrites an AppImage wrapper to the AppImage file', async () => {
    fsp.access.mockResolvedValueOnce()
    await refreshNativeHostWrapperIfPresent({
      executablePath: WRAPPER_PATH,
      electronExecPath: EXEC_PATH,
      bridgeScriptPath: BRIDGE_PATH,
      platform: 'linux',
      isFlatpak: false,
      getAppImage: async () => ({
        appImagePath: '/home/user/Lockwright.AppImage',
        appImageFingerprint: {
          build: '159992087-1796345616',
          tree: '9088:444149831'
        }
      })
    })
    const content = fsp.writeFile.mock.calls[0][1]
    expect(content).toContain('/home/user/Lockwright.AppImage')
    expect(content).not.toContain(EXEC_PATH)
    // The unpack check carries the running build's fingerprint.
    expect(content).toContain('[ "${build}" != "159992087-1796345616" ]')
    expect(content).toContain('= "9088:444149831" ]')
  })
})

describe('NATIVE_HOST_PROCESS_PATTERN', () => {
  // Live AppImage host argv from a Fedora session where the previous
  // squashfs had already unmounted. pkill -f must match this, not the
  // unbundled package name.
  const packagedHostArgv =
    '/tmp/.mount_LockwrhaMfmP/lockwright-app-desktop.bin /tmp/.mount_LockwrhaMfmP/resources/app/dist/native-messaging-bridge.bundle.cjs'
  const appArgv =
    '/tmp/.mount_LockwrKGKfJf/lockwright-app-desktop.bin --no-sandbox'

  it('matches a packaged native-host argv and not the desktop app', () => {
    expect(packagedHostArgv).toContain(NATIVE_HOST_PROCESS_PATTERN)
    expect(appArgv).not.toContain(NATIVE_HOST_PROCESS_PATTERN)
  })

  it('is what main.cjs kills after rewriting the AppImage wrapper', () => {
    const main = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8')
    const afterRefresh = main.slice(
      main.indexOf('await refreshNativeHostWrapper()')
    )
    expect(afterRefresh).toMatch(/await killNativeHostProcesses\(\)/)
  })
})
