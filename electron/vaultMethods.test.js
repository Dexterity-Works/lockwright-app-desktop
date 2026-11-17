/* eslint-env jest */

const { assertVaultMethod, VAULT_METHODS } = require('./vaultMethods.cjs')

describe('vault method allowlist', () => {
  it('lets a listed vault client method through', () => {
    expect(() => assertVaultMethod('vaultsList')).not.toThrow()
    expect(VAULT_METHODS).toContain('vaultsList')
  })

  it.each(['emit', 'removeAllListeners', 'constructor', '__proto__', ''])(
    'refuses %p, which is not a vault client method',
    (method) => {
      expect(() => assertVaultMethod(method)).toThrow(
        `Unknown vault method: ${method}`
      )
    }
  )
})

// The renderer's proxy defines only the listed methods, so a client method
// lib-vault calls that is missing here is undefined on desktop.
describe('vault method allowlist against the vault libraries', () => {
  const EventEmitter = require('events')
  const fs = require('fs')
  const path = require('path')

  const libVaultCalls = () => {
    const root = path.join(
      path.dirname(require.resolve('lockwright-lib-vault/package.json')),
      'src'
    )
    const calls = new Set()
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(file)
        else if (/\.js$/.test(entry.name) && !/\.test\.js$/.test(entry.name)) {
          const source = fs.readFileSync(file, 'utf8')
          for (const [, method] of source.matchAll(
            /pearpassVaultClient\.(\w+)\(/g
          )) {
            calls.add(method)
          }
        }
      }
    }
    walk(root)
    return [...calls]
  }

  it('lists every vault client method lib-vault calls', () => {
    const missing = libVaultCalls().filter(
      (method) =>
        !VAULT_METHODS.includes(method) &&
        typeof EventEmitter.prototype[method] !== 'function'
    )
    expect(missing).toEqual([])
  })

  it('lists only methods the vault client has', async () => {
    const { PearpassVaultClient } = await import('lockwright-lib-vault-core')
    const stale = VAULT_METHODS.filter(
      (method) => typeof PearpassVaultClient.prototype[method] !== 'function'
    )
    expect(stale).toEqual([])
  })
})
