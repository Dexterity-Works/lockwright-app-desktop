const { exec } = require('child_process')
const fsp = require('fs/promises')
const path = require('path')

const FLATPAK_APP_ID = 'works.dexterity.lockwright'
const FLATPAK_NATIVE_HOST_COMMAND = 'lockwright-native-host'
// Packaged host argv is `.../native-messaging-bridge.bundle.cjs`, not the
// unbundled package name. pkill -f must match that argv or AppImage remounts
// leave a zombie host on the previous /tmp/.mount_* path.
const NATIVE_HOST_PROCESS_PATTERN = 'native-messaging-bridge.bundle'
// Tells the AppImage's launcher (scripts/afterPack.cjs) to run the bridge.
const APPIMAGE_NATIVE_HOST_ARG = '--lockwright-native-host'

// Wrappers emit diagnostics to stderr only: Chrome reads stdout as framed
// native-messaging payloads, so any plain text there drops the port with
// "Native host has exited".
function buildWrapperContent({
  platform,
  isFlatpak,
  electronExecPath,
  bridgeScriptPath,
  appImagePath,
  appImageFingerprint
}) {
  if (platform === 'linux' && isFlatpak) {
    // Chrome runs outside the flatpak sandbox; the wrapper re-enters via
    // `flatpak run` so the in-sandbox /app/* paths resolve correctly.
    return `#!/bin/bash
# Lockwright Native Messaging Host (flatpak)
# Chrome launches this on the host; re-enter the sandbox to run the bridge.
set -u

FLATPAK_BIN="$(command -v flatpak 2>/dev/null || true)"
if [ -z "\${FLATPAK_BIN}" ]; then
  for candidate in /usr/bin/flatpak /usr/local/bin/flatpak /var/lib/flatpak/exports/bin/flatpak; do
    if [ -x "\${candidate}" ]; then
      FLATPAK_BIN="\${candidate}"
      break
    fi
  done
fi
if [ -z "\${FLATPAK_BIN}" ]; then
  echo "lockwright-native-host: flatpak binary not found on PATH" >&2
  exit 127
fi

exec "\${FLATPAK_BIN}" run --command=${FLATPAK_NATIVE_HOST_COMMAND} ${FLATPAK_APP_ID} "$@"
`
  }

  if (platform === 'linux' && appImagePath) {
    // Paths inside the AppImage's /tmp/.mount_* die with the app, and another
    // local user can recreate them. The AppImage file is the user's own and
    // mounts itself afresh for the host. A sandboxed browser that runs this
    // wrapper itself (a Flatpak browser given access to the AppImage) has no
    // fusermount, so the AppImage cannot mount there. The wrapper unpacks it
    // once into the user's cache instead, one directory per AppImage build
    // (size and mtime), after removing older builds' copies (about 450 MB
    // each). The unpacker exits 0 on a full disk, so an unpack of the build
    // the desktop runs is renamed into place only when it matches the
    // fingerprint the desktop took of its own mount. A build swapped in while
    // the desktop runs has no fingerprint yet and is kept unchecked. AppRun is exec'd rather than the AppImage's extract-and-run,
    // whose runtime forks the host and leaves it running when the browser
    // stops the process it started.
    const checkUnpack = appImageFingerprint
      ? `
      { [ "\${build}" != "${appImageFingerprint.build}" ] ||
        [ "$(find "\${unpack}/squashfs-root" -mindepth 1 -printf '%y %s\\n' | awk '{ n++ } $1 == "f" { b += $2 } END { printf "%d:%d", n, b }')" = "${appImageFingerprint.tree}" ] ||
        { echo "lockwright-native-host: the unpacked AppImage is incomplete (disk full?)" >&2; false; }; } &&`
      : ''
    return `#!/bin/bash
# Lockwright Native Messaging Host (AppImage)
# Runs the native messaging bridge from a fresh mount of the AppImage.
# Without fusermount (a sandboxed browser), it runs an unpacked copy of
# the AppImage kept in a private cache instead.

if ! command -v fusermount3 >/dev/null 2>&1 && ! command -v fusermount >/dev/null 2>&1; then
  cache="\${XDG_CACHE_HOME:-\${HOME}/.cache}/lockwright-native-host"
  build="$(stat -c %s-%Y "${appImagePath}")" || exit 1
  root="\${cache}/\${build}"
  mkdir -p -m 700 "\${cache}" || exit 1
  for old in "\${cache}"/*; do
    [ "\${old}" = "\${root}" ] || rm -rf -- "\${old}"
  done
  find "\${cache}" -mindepth 1 -maxdepth 1 -name '.unpack.*' -mmin +30 -exec rm -rf -- {} +
  if [ ! -x "\${root}/AppRun" ]; then
    unpack="$(mktemp -d "\${cache}/.unpack.XXXXXX")" || exit 1
    (cd "\${unpack}" && "${appImagePath}" --appimage-extract >/dev/null) &&${checkUnpack}
      mv -T -- "\${unpack}/squashfs-root" "\${root}" 2>/dev/null
    rm -rf -- "\${unpack}"
  fi
  export APPDIR="\${root}"
  exec "\${root}/AppRun" ${APPIMAGE_NATIVE_HOST_ARG}
fi

exec "${appImagePath}" ${APPIMAGE_NATIVE_HOST_ARG}
`
  }

  if (platform === 'darwin' || platform === 'linux') {
    return `#!/bin/bash
# Lockwright Native Messaging Host
# Runs the native messaging bridge via Electron's embedded Node.js

export ELECTRON_RUN_AS_NODE=1
exec "${electronExecPath}" "${bridgeScriptPath}"
`
  }

  if (platform === 'win32') {
    return `@echo off
REM Lockwright Native Messaging Host
REM Runs the native messaging bridge via Electron's embedded Node.js

set ELECTRON_RUN_AS_NODE=1
"${electronExecPath}" "${bridgeScriptPath}"
`
  }

  throw new Error(`Unsupported platform: ${platform}`)
}

/**
 * The AppImage file this process runs from, or null. A process started from
 * another AppImage inherits its APPIMAGE, so the exec path must sit in the
 * mount (APPDIR) too.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 * @returns {string | null}
 */
function currentAppImagePath(env = process.env, execPath = process.execPath) {
  const { APPIMAGE, APPDIR } = env
  if (!APPIMAGE || !APPDIR) return null
  return execPath.startsWith(`${APPDIR}/`) ? APPIMAGE : null
}

/**
 * Entry count and regular-file bytes under dir, as `<entries>:<bytes>`. The
 * AppImage wrapper computes the same over an unpacked copy with find and awk.
 * @param {string} dir
 * @returns {Promise<string>}
 */
async function appDirFingerprint(dir) {
  let entries = 0
  let bytes = 0
  const walk = async (current) => {
    for (const name of await fsp.readdir(current)) {
      const entry = path.join(current, name)
      const stats = await fsp.lstat(entry)
      entries++
      if (stats.isDirectory()) await walk(entry)
      else if (stats.isFile()) bytes += stats.size
    }
  }
  await walk(dir)
  return `${entries}:${bytes}`
}

/**
 * The AppImage this process runs from and a fingerprint of it for
 * buildWrapperContent: its build key as the wrapper reads it (`stat -c
 * %s-%Y`) and its mount's tree. No fingerprint when either can't be read.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 * @returns {Promise<{ appImagePath?: string, appImageFingerprint?: { build: string, tree: string } }>}
 */
async function currentAppImage(env = process.env, execPath = process.execPath) {
  const appImagePath = currentAppImagePath(env, execPath)
  if (!appImagePath) return {}
  try {
    const { size, mtimeMs } = await fsp.stat(appImagePath)
    return {
      appImagePath,
      appImageFingerprint: {
        build: `${size}-${Math.floor(mtimeMs / 1000)}`,
        tree: await appDirFingerprint(env.APPDIR)
      }
    }
  } catch {
    return { appImagePath }
  }
}

// Atomic so Chrome can't read a half-written wrapper while spawning the host.
async function writeWrapperAtomic(executablePath, content, platform) {
  const tmpPath = `${executablePath}.tmp-${process.pid}`
  await fsp.writeFile(tmpPath, content, 'utf8')
  if (platform !== 'win32') {
    await fsp.chmod(tmpPath, 0o755)
  }
  await fsp.rename(tmpPath, executablePath)
}

function killNativeHostProcesses() {
  return new Promise((resolve) => {
    const cmd =
      process.platform === 'win32'
        ? `powershell -NoProfile -Command "Get-WmiObject Win32_Process | Where-Object {$_.CommandLine -like '*${NATIVE_HOST_PROCESS_PATTERN}*'} | ForEach-Object { taskkill /PID $_.ProcessId /F }"`
        : `pkill -f "${NATIVE_HOST_PROCESS_PATTERN}"`
    exec(cmd, () => resolve())
  })
}

async function refreshNativeHostWrapperIfPresent({
  executablePath,
  electronExecPath,
  bridgeScriptPath,
  platform,
  isFlatpak,
  getAppImage = currentAppImage
}) {
  try {
    await fsp.access(executablePath)
  } catch {
    return { refreshed: false, reason: 'not-present' }
  }
  // Fingerprinting walks the whole AppImage mount: only for a wrapper to write.
  const { appImagePath, appImageFingerprint } = await getAppImage()

  const content = buildWrapperContent({
    platform,
    isFlatpak,
    electronExecPath,
    bridgeScriptPath,
    appImagePath,
    appImageFingerprint
  })
  await writeWrapperAtomic(executablePath, content, platform)
  return { refreshed: true }
}

module.exports = {
  NATIVE_HOST_PROCESS_PATTERN,
  APPIMAGE_NATIVE_HOST_ARG,
  currentAppImagePath,
  currentAppImage,
  appDirFingerprint,
  buildWrapperContent,
  writeWrapperAtomic,
  refreshNativeHostWrapperIfPresent,
  killNativeHostProcesses
}
