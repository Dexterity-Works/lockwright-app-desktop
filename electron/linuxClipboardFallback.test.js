import childProcess from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'

describe('Linux clipboard fallback binary execution', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    jest.resetModules()
  })

  it('executes bundled xsel directly when executable, never copying to fixed /tmp/pearpass-xsel', () => {
    const existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(true)
    const accessSpy = jest.spyOn(fs, 'accessSync').mockReturnValue(undefined)
    const copySpy = jest.spyOn(fs, 'copyFileSync')
    const spawnSpy = jest
      .spyOn(childProcess, 'spawnSync')
      .mockReturnValue({ status: 0, stdout: 'clip', stderr: '', error: null })

    const fallback = require('./linuxX11ClipboardFallback.cjs')
    expect(fallback.readClipboardWithFallback()).toBe('clip')

    expect(existsSpy).toHaveBeenCalled()
    expect(accessSpy).toHaveBeenCalled()
    expect(copySpy).not.toHaveBeenCalled()
    const [executedPath] = spawnSpy.mock.calls[0]
    expect(executedPath).not.toBe(path.join(os.tmpdir(), 'pearpass-xsel'))
  })

  it('extracts wl-paste into a private 0o700 temp directory when source is not executable', () => {
    const privateDir = path.join(os.tmpdir(), 'lockwright-bin-test123')
    jest.spyOn(fs, 'existsSync').mockImplementation((p) => p !== privateDir)
    jest.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw new Error('EACCES')
    })
    const mkdtempSpy = jest.spyOn(fs, 'mkdtempSync').mockReturnValue(privateDir)
    const chmodSpy = jest.spyOn(fs, 'chmodSync').mockReturnValue(undefined)
    const copySpy = jest.spyOn(fs, 'copyFileSync').mockReturnValue(undefined)
    const spawnSpy = jest
      .spyOn(childProcess, 'spawnSync')
      .mockReturnValue({ status: 0, stdout: 'wl', stderr: '', error: null })

    const fallback = require('./linuxWaylandClipboardFallback.cjs')
    expect(fallback.readClipboardWithFallback()).toBe('wl')

    expect(mkdtempSpy).toHaveBeenCalledWith(
      path.join(os.tmpdir(), 'lockwright-bin-')
    )
    expect(chmodSpy).toHaveBeenCalledWith(privateDir, 0o700)
    const expectedDest = path.join(privateDir, 'lockwright-wl-paste')
    expect(copySpy).toHaveBeenCalledWith(expect.any(String), expectedDest)
    expect(chmodSpy).toHaveBeenCalledWith(expectedDest, 0o700)
    expect(spawnSpy.mock.calls[0][0]).toBe(expectedDest)
  })
})
