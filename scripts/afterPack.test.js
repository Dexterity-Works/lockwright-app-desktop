/**
 * @jest-environment node
 */
// Runs the generated Linux launcher with bash against a fake Electron binary
// that records how it was started.
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { buildLinuxLauncher } = require('./afterPack.cjs')

const EXEC_NAME = 'lockwright-app-desktop'

describe('buildLinuxLauncher', () => {
  let dir

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-launcher-'))
    fs.writeFileSync(path.join(dir, EXEC_NAME), buildLinuxLauncher(EXEC_NAME), {
      mode: 0o755
    })
    // Prints the run-as-node flag and its argv, one per line.
    fs.writeFileSync(
      path.join(dir, `${EXEC_NAME}.bin`),
      '#!/bin/bash\necho "node=${ELECTRON_RUN_AS_NODE:-}"\nprintf "%s\\n" "$@"\n',
      { mode: 0o755 }
    )
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const run = (...args) =>
    execFileSync(path.join(dir, EXEC_NAME), args, {
      encoding: 'utf8',
      env: { PATH: process.env.PATH }
    })
      .trim()
      .split('\n')

  it('starts the app with --no-sandbox', () => {
    expect(run('lockwright://open')).toEqual([
      'node=',
      '--no-sandbox',
      'lockwright://open'
    ])
  })

  it('runs the native host as Node from its own mount', () => {
    // AppRun may put --no-sandbox in front; Node would reject it.
    expect(run('--no-sandbox', '--lockwright-native-host')).toEqual([
      'node=1',
      path.join(dir, 'resources/app/dist/native-messaging-bridge.bundle.cjs')
    ])
  })
})
