/**
 * @jest-environment node
 */
// Runs the generated AppImage wrapper with bash against a fake AppImage that
// records how it was started. A Flatpak browser runs the wrapper in its
// sandbox, where there is no fusermount and the AppImage cannot mount.
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { buildWrapperContent } = require('./nativeHostWrapper.cjs')

// The wrapper is written only on Linux and uses GNU stat.
const describeLinux = process.platform === 'linux' ? describe : describe.skip

describeLinux('AppImage wrapper', () => {
  let dir, bin, home, appImage, wrapper

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-wrapper-'))
    bin = path.join(dir, 'bin')
    home = path.join(dir, 'home')
    fs.mkdirSync(bin)
    fs.mkdirSync(home)
    // Only the tools the wrapper needs, so the host's own fusermount stays out.
    for (const tool of ['mkdir', 'stat', 'rm']) {
      const target = execFileSync('bash', ['-c', `command -v ${tool}`], {
        encoding: 'utf8'
      }).trim()
      fs.symlinkSync(target, path.join(bin, tool))
    }
    appImage = path.join(dir, 'Lockwright.AppImage')
    fs.writeFileSync(
      appImage,
      '#!/bin/bash\n' +
        'echo "extract=${APPIMAGE_EXTRACT_AND_RUN:-}"\n' +
        'echo "keep=${NO_CLEANUP:-}"\n' +
        'echo "tmp=${TMPDIR:-}"\n' +
        'printf "%s\\n" "$@"\n',
      { mode: 0o755 }
    )
    wrapper = path.join(dir, 'lockwright-native-host.sh')
    fs.writeFileSync(
      wrapper,
      buildWrapperContent({
        platform: 'linux',
        isFlatpak: false,
        electronExecPath: '/tmp/.mount_LockwrDeGDe/lockwright-app-desktop.bin',
        bridgeScriptPath:
          '/tmp/.mount_LockwrDeGDe/resources/app/dist/native-messaging-bridge.bundle.cjs',
        appImagePath: appImage
      }),
      { mode: 0o755 }
    )
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // Browsers start hosts with the usual umask, not the test runner's.
  const run = (env) =>
    execFileSync(
      '/bin/bash',
      [
        '-c',
        'umask 022; exec "$@"',
        'bash',
        wrapper,
        'chrome-extension://abc/'
      ],
      {
        encoding: 'utf8',
        env: { PATH: bin, HOME: home, ...env }
      }
    )
      .trim()
      .split('\n')

  const cacheRoot = () => path.join(home, '.cache', 'lockwright-native-host')

  it('unpacks into a private cache when the sandbox has no fusermount', () => {
    const [extract, keep, tmp, ...args] = run()
    expect(extract).toBe('extract=1')
    expect(keep).toBe('keep=1')
    const tmpDir = tmp.slice('tmp='.length)
    expect(path.dirname(tmpDir)).toBe(cacheRoot())
    expect(fs.statSync(tmpDir).mode & 0o777).toBe(0o700)
    expect(args).toEqual(['--lockwright-native-host'])
  })

  it('uses XDG_CACHE_HOME when set', () => {
    const xdgCache = path.join(dir, 'xdg-cache')
    const [, , tmp] = run({ XDG_CACHE_HOME: xdgCache })
    expect(path.dirname(tmp.slice('tmp='.length))).toBe(
      path.join(xdgCache, 'lockwright-native-host')
    )
  })

  it('reuses the copy while the AppImage is unchanged', () => {
    const [, , first] = run()
    // Stand in for unpacked files: this build's must survive, another's not.
    const kept = path.join(first.slice('tmp='.length), 'appimage_extracted_1')
    fs.mkdirSync(kept)
    const stale = path.join(cacheRoot(), 'older-appimage')
    fs.mkdirSync(path.join(stale, 'appimage_extracted_0'), { recursive: true })
    const [, , second] = run()
    expect(second).toBe(first)
    expect(fs.existsSync(kept)).toBe(true)
    expect(fs.existsSync(stale)).toBe(false)
  })

  it.each([
    ['mtime', () => fs.utimesSync(appImage, new Date(1e12), new Date(1e12))],
    [
      'size',
      () => {
        const { atime, mtime } = fs.statSync(appImage)
        fs.appendFileSync(appImage, '\n')
        fs.utimesSync(appImage, atime, mtime)
      }
    ]
  ])(
    'unpacks an AppImage with a new %s afresh and drops the old copy',
    (_, update) => {
      const [, , first] = run()
      const firstDir = first.slice('tmp='.length)
      fs.mkdirSync(path.join(firstDir, 'appimage_extracted_0'))
      update()
      const [, , second] = run()
      expect(second).not.toBe(first)
      expect(fs.existsSync(firstDir)).toBe(false)
      expect(fs.readdirSync(cacheRoot())).toEqual([
        path.basename(second.slice('tmp='.length))
      ])
    }
  )

  it('removes the unpacked copies once the AppImage is gone', () => {
    run()
    const neighbour = path.join(home, '.cache', 'other-app')
    fs.writeFileSync(neighbour, '')
    fs.rmSync(appImage)
    expect(() => run()).toThrow()
    expect(fs.existsSync(cacheRoot())).toBe(false)
    expect(fs.existsSync(neighbour)).toBe(true)
  })

  it.each(['fusermount', 'fusermount3'])(
    'mounts as before when %s is on PATH',
    (tool) => {
      fs.writeFileSync(path.join(bin, tool), '#!/bin/bash\n', { mode: 0o755 })
      expect(run({ TMPDIR: '/custom/tmp' })).toEqual([
        'extract=',
        'keep=',
        'tmp=/custom/tmp',
        '--lockwright-native-host'
      ])
      expect(fs.existsSync(cacheRoot())).toBe(false)
    }
  )
})
