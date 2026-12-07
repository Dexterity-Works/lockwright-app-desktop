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

const {
  buildWrapperContent,
  currentAppImage
} = require('./nativeHostWrapper.cjs')

// The wrapper is written only on Linux and uses GNU stat and find.
const describeLinux = process.platform === 'linux' ? describe : describe.skip

describeLinux('AppImage wrapper', () => {
  let dir, bin, home, appImage, wrapper, extractLog, seenLog, fingerprint

  // Mounted, the fake prints "mounted" and its arguments. --appimage-extract
  // writes ./squashfs-root (AppRun, which prints how it was started, a
  // payload and a symlink) and logs the cache entries it saw. Like the real
  // runtime, it exits 0 when the payload comes out short (FAKE_SHORT).
  // FAKE_EXTRACT_FAIL makes it exit 1 after a full unpack; FAKE_RACE_ROOT has another
  // wrapper finish first by creating that directory mid-unpack.
  const fakeAppImage = () => `#!/bin/bash
if [ "$1" = --appimage-extract ]; then
  echo "$PWD" >> "${extractLog}"
  printf '%s\\n' ../* > "${seenLog}"
  echo squashfs-root/AppRun
  if [ -n "\${FAKE_RACE_ROOT:-}" ]; then
    mkdir -p "\${FAKE_RACE_ROOT}"
    printf '#!/bin/bash\\necho winner\\n' > "\${FAKE_RACE_ROOT}/AppRun"
    chmod +x "\${FAKE_RACE_ROOT}/AppRun"
  fi
  mkdir -p squashfs-root/resources
  printf '#!/bin/bash\\necho "apprun=$0"\\necho "appdir=$APPDIR"\\nprintf "%%s\\\\n" "$@"\\n' > squashfs-root/AppRun
  chmod +x squashfs-root/AppRun
  ln -s AppRun squashfs-root/link
  if [ -n "\${FAKE_SHORT:-}" ]; then
    printf 'short' > squashfs-root/resources/app.bin
  else
    printf 'the whole payload' > squashfs-root/resources/app.bin
  fi
  [ -z "\${FAKE_EXTRACT_FAIL:-}" ] || exit 1
  exit 0
fi
echo mounted
printf "%s\\n" "$@"
`

  const writeWrapper = (appImageFingerprint) =>
    fs.writeFileSync(
      wrapper,
      buildWrapperContent({
        platform: 'linux',
        isFlatpak: false,
        electronExecPath: '/tmp/.mount_LockwrDeGDe/lockwright-app-desktop.bin',
        bridgeScriptPath:
          '/tmp/.mount_LockwrDeGDe/resources/app/dist/native-messaging-bridge.bundle.cjs',
        appImagePath: appImage,
        appImageFingerprint
      }),
      { mode: 0o755 }
    )

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-wrapper-'))
    bin = path.join(dir, 'bin')
    home = path.join(dir, 'home')
    extractLog = path.join(dir, 'extract.log')
    seenLog = path.join(dir, 'seen.log')
    fs.mkdirSync(bin)
    fs.mkdirSync(home)
    // Only the tools the wrapper needs, so the host's own fusermount stays out.
    const tools = [
      'mkdir',
      'stat',
      'rm',
      'mktemp',
      'mv',
      'find',
      'awk',
      'chmod'
    ]
    for (const tool of [...tools, 'ln']) {
      const target = execFileSync('bash', ['-c', `command -v ${tool}`], {
        encoding: 'utf8'
      }).trim()
      fs.symlinkSync(target, path.join(bin, tool))
    }
    appImage = path.join(dir, 'Lockwright.AppImage')
    fs.writeFileSync(appImage, fakeAppImage(), { mode: 0o755 })
    // The desktop fingerprints its own mount; here, a reference unpack.
    const reference = path.join(dir, 'reference')
    fs.mkdirSync(reference)
    execFileSync(appImage, ['--appimage-extract'], {
      cwd: reference,
      env: { PATH: bin }
    })
    const referenceRoot = path.join(reference, 'squashfs-root')
    ;({ appImageFingerprint: fingerprint } = await currentAppImage(
      { APPIMAGE: appImage, APPDIR: referenceRoot },
      path.join(referenceRoot, 'AppRun')
    ))
    fs.rmSync(extractLog)
    wrapper = path.join(dir, 'lockwright-native-host.sh')
    writeWrapper(fingerprint)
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
  const extracts = () =>
    fs.existsSync(extractLog)
      ? fs.readFileSync(extractLog, 'utf8').trim().split('\n').length
      : 0
  const buildRoot = (output) => path.dirname(output[0].slice('apprun='.length))

  it('fingerprints entries and file bytes, not symlink targets', () => {
    // AppRun, link, resources, resources/app.bin; the two files' bytes.
    const appRun = fs.statSync(
      path.join(dir, 'reference', 'squashfs-root', 'AppRun')
    ).size
    expect(fingerprint.tree).toBe(`4:${appRun + 'the whole payload'.length}`)
  })

  it('unpacks once into a private cache and runs the host from it', () => {
    const output = run()
    const root = buildRoot(output)
    // AppRun is exec'd, so the browser's process becomes the host and its
    // signals reach it. Unpack output never reaches the browser.
    expect(output).toEqual([
      `apprun=${root}/AppRun`,
      `appdir=${root}`,
      '--lockwright-native-host'
    ])
    expect(path.dirname(root)).toBe(cacheRoot())
    expect(path.basename(root)).toMatch(/^\d+-\d+$/)
    expect(fs.statSync(cacheRoot()).mode & 0o777).toBe(0o700)
    expect(fs.readdirSync(cacheRoot())).toEqual([path.basename(root)])
    expect(extracts()).toBe(1)
  })

  it('uses XDG_CACHE_HOME when set', () => {
    const xdgCache = path.join(dir, 'xdg-cache')
    expect(path.dirname(buildRoot(run({ XDG_CACHE_HOME: xdgCache })))).toBe(
      path.join(xdgCache, 'lockwright-native-host')
    )
  })

  it('reuses the copy while the AppImage is unchanged and drops other builds', () => {
    const first = run()
    const stale = path.join(cacheRoot(), 'older-appimage')
    fs.mkdirSync(path.join(stale, 'resources'), { recursive: true })
    expect(run()).toEqual(first)
    expect(extracts()).toBe(1)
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
    'unpacks an AppImage with a new %s afresh and drops the old copy first',
    (_, update) => {
      const firstRoot = buildRoot(run())
      update()
      const secondRoot = buildRoot(run())
      expect(secondRoot).not.toBe(firstRoot)
      expect(extracts()).toBe(2)
      expect(fs.readdirSync(cacheRoot())).toEqual([path.basename(secondRoot)])
      // Removed before the unpack, so an update never holds two copies.
      expect(fs.readFileSync(seenLog, 'utf8')).not.toContain(
        path.basename(firstRoot)
      )
    }
  )

  it.each([
    ['fails', { FAKE_EXTRACT_FAIL: '1' }],
    ['comes out short', { FAKE_SHORT: '1' }]
  ])(
    'fails without keeping a copy when the unpack %s, and retries next start',
    (_, env) => {
      expect(() => run(env)).toThrow()
      expect(fs.readdirSync(cacheRoot())).toEqual([])
      expect(path.dirname(buildRoot(run()))).toBe(cacheRoot())
      expect(extracts()).toBe(2)
    }
  )

  it('says on stderr when an unpack comes out short', () => {
    let stderr = ''
    try {
      run({ FAKE_SHORT: '1' })
    } catch (error) {
      stderr = error.stderr
    }
    expect(stderr).toContain('the unpacked AppImage is incomplete')
  })

  it('keeps an unchecked copy of an AppImage swapped in after the desktop started', () => {
    // The desktop fingerprinted the build it runs; the file is now another.
    fs.appendFileSync(appImage, '\n')
    const output = run({ FAKE_SHORT: '1' })
    expect(output[2]).toBe('--lockwright-native-host')
  })

  it('keeps a short copy when the desktop could not fingerprint itself', () => {
    writeWrapper(null)
    const output = run({ FAKE_SHORT: '1' })
    expect(output[2]).toBe('--lockwright-native-host')
  })

  it('runs the copy another wrapper finished first', () => {
    const { size, mtimeMs } = fs.statSync(appImage)
    const root = path.join(cacheRoot(), `${size}-${Math.floor(mtimeMs / 1000)}`)
    expect(run({ FAKE_RACE_ROOT: root })).toEqual(['winner'])
    expect(fs.readdirSync(root)).toEqual(['AppRun'])
    expect(fs.readdirSync(cacheRoot())).toEqual([path.basename(root)])
  })

  it('removes an unpack abandoned long ago but not one in progress', () => {
    run()
    const abandoned = path.join(cacheRoot(), '.unpack.abandoned')
    const inProgress = path.join(cacheRoot(), '.unpack.inprogress')
    fs.mkdirSync(path.join(abandoned, 'squashfs-root'), { recursive: true })
    fs.mkdirSync(inProgress)
    const old = new Date(Date.now() - 60 * 60 * 1000)
    fs.utimesSync(abandoned, old, old)
    run()
    expect(fs.existsSync(abandoned)).toBe(false)
    expect(fs.existsSync(inProgress)).toBe(true)
  })

  it.each(['fusermount', 'fusermount3'])(
    'mounts as before when %s is on PATH',
    (tool) => {
      fs.writeFileSync(path.join(bin, tool), '#!/bin/bash\n', { mode: 0o755 })
      expect(run()).toEqual(['mounted', '--lockwright-native-host'])
      expect(fs.existsSync(cacheRoot())).toBe(false)
    }
  )
})

describe('currentAppImage', () => {
  let appDir

  let appImageFile

  beforeEach(() => {
    appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-appdir-'))
    fs.writeFileSync(path.join(appDir, 'lockwright-app-desktop.bin'), 'binary')
    appImageFile = `${appDir}.AppImage`
    fs.writeFileSync(appImageFile, 'twelve bytes')
    fs.utimesSync(appImageFile, new Date(1e12 + 999), new Date(1e12 + 999))
  })

  afterEach(() => {
    fs.rmSync(appDir, { recursive: true, force: true })
    fs.rmSync(appImageFile, { force: true })
  })

  it('returns the AppImage, its build key and its mount tree', async () => {
    expect(
      await currentAppImage(
        { APPIMAGE: appImageFile, APPDIR: appDir },
        path.join(appDir, 'lockwright-app-desktop.bin')
      )
    ).toEqual({
      appImagePath: appImageFile,
      // stat -c %s-%Y: whole seconds, rounded down.
      appImageFingerprint: { build: '12-1000000000', tree: '1:6' }
    })
  })

  it('returns the AppImage without a fingerprint when the mount is unreadable', async () => {
    const execPath = path.join(appDir, 'lockwright-app-desktop.bin')
    fs.rmSync(appDir, { recursive: true })
    expect(
      await currentAppImage(
        { APPIMAGE: appImageFile, APPDIR: appDir },
        execPath
      )
    ).toEqual({ appImagePath: appImageFile })
  })

  it('returns the AppImage without a fingerprint when the file is gone', async () => {
    fs.rmSync(appImageFile)
    expect(
      await currentAppImage(
        { APPIMAGE: appImageFile, APPDIR: appDir },
        path.join(appDir, 'lockwright-app-desktop.bin')
      )
    ).toEqual({ appImagePath: appImageFile })
  })

  it('returns nothing outside an AppImage', async () => {
    expect(await currentAppImage({}, '/usr/bin/lockwright')).toEqual({})
  })
})
