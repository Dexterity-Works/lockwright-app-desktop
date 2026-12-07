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
  let dir, bin, home, appImage, wrapper, extractLog

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-wrapper-'))
    bin = path.join(dir, 'bin')
    home = path.join(dir, 'home')
    extractLog = path.join(dir, 'extract.log')
    fs.mkdirSync(bin)
    fs.mkdirSync(home)
    // Only the tools the wrapper needs, so the host's own fusermount stays out.
    for (const tool of [
      'mkdir',
      'stat',
      'rm',
      'mktemp',
      'mv',
      'find',
      'chmod'
    ]) {
      const target = execFileSync('bash', ['-c', `command -v ${tool}`], {
        encoding: 'utf8'
      }).trim()
      fs.symlinkSync(target, path.join(bin, tool))
    }
    // Mounted, it prints "mounted" and its arguments. --appimage-extract
    // writes ./squashfs-root/AppRun, which prints how it was started.
    // FAKE_EXTRACT_FAIL makes the unpack fail; FAKE_RACE_ROOT has another
    // wrapper finish first by creating that directory mid-unpack.
    appImage = path.join(dir, 'Lockwright.AppImage')
    fs.writeFileSync(
      appImage,
      `#!/bin/bash
if [ "$1" = --appimage-extract ]; then
  echo "$PWD" >> "${extractLog}"
  echo squashfs-root/AppRun
  [ -z "\${FAKE_EXTRACT_FAIL:-}" ] || exit 1
  if [ -n "\${FAKE_RACE_ROOT:-}" ]; then
    mkdir -p "\${FAKE_RACE_ROOT}"
    printf '#!/bin/bash\\necho winner\\n' > "\${FAKE_RACE_ROOT}/AppRun"
    chmod +x "\${FAKE_RACE_ROOT}/AppRun"
  fi
  mkdir squashfs-root
  printf '#!/bin/bash\\necho "apprun=$0"\\necho "appdir=$APPDIR"\\nprintf "%%s\\\\n" "$@"\\n' > squashfs-root/AppRun
  chmod +x squashfs-root/AppRun
  exit 0
fi
echo mounted
printf "%s\\n" "$@"
`,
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
  const extracts = () =>
    fs.existsSync(extractLog)
      ? fs.readFileSync(extractLog, 'utf8').trim().split('\n').length
      : 0
  const buildRoot = (output) => path.dirname(output[0].slice('apprun='.length))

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
    'unpacks an AppImage with a new %s afresh and drops the old copy',
    (_, update) => {
      const firstRoot = buildRoot(run())
      update()
      const secondRoot = buildRoot(run())
      expect(secondRoot).not.toBe(firstRoot)
      expect(extracts()).toBe(2)
      expect(fs.readdirSync(cacheRoot())).toEqual([path.basename(secondRoot)])
    }
  )

  it('fails without leaving a partial copy when the unpack fails', () => {
    expect(() => run({ FAKE_EXTRACT_FAIL: '1' })).toThrow()
    expect(fs.readdirSync(cacheRoot())).toEqual([])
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
