// Red loop: run with `node --test electron/redloops/clipboardTokenSharedTmp.cjs`
// On Linux app.getPath('temp') is /tmp, shared by every local user. The
// clear-after token file has one fixed name there. A copy of that file that
// this user cannot open for writing (another user's leftover, or one planted;
// fs.protected_regular=1 refuses O_CREAT on it in sticky /tmp) makes every
// clipboard clear fail to schedule. A read-only file we own stands in for it.
const cp = require('child_process')
const fs = require('fs')
const assert = require('node:assert')
const test = require('node:test')
const os = require('os')
const path = require('path')

const spawned = []
cp.spawn = (...args) => {
  spawned.push(args)
  return { on() {}, stdin: { on() {}, end() {} }, unref() {} }
}
const { scheduleClipboardCleanup } = require('../clipboardCleanup.cjs')

test('a token file another user left in /tmp does not stop the clipboard clear', async () => {
  const sharedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-shared-tmp-'))
  const tokenPath = path.join(
    sharedTmp,
    'pearpass-clipboard-cleanup-current.token'
  )
  fs.writeFileSync(tokenPath, 'someone-elses-token')
  fs.chmodSync(tokenPath, 0o444)
  // The user's own app data dir (private, 0700 like Electron's userData).
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-user-data-'))
  const warnings = []
  try {
    const scheduled = await scheduleClipboardCleanup({
      app: {
        getPath: (n) =>
          n === 'temp' ? sharedTmp : n === 'userData' ? userData : '/nowhere'
      },
      clipboard: { readText: async () => 'hunter2' },
      logger: { warn: (...a) => warnings.push(a.join(' ')) },
      isWindows: false,
      text: 'hunter2',
      delayMs: 30000
    })
    assert.strictEqual(
      scheduled,
      true,
      `clear not scheduled: ${warnings.join('; ')}`
    )
    assert.strictEqual(spawned.length, 1, 'no cleanup helper spawned')
  } finally {
    fs.chmodSync(tokenPath, 0o644)
    fs.rmSync(sharedTmp, { recursive: true, force: true })
    fs.rmSync(userData, { recursive: true, force: true })
  }
})
