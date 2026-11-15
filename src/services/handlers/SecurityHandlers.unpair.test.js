// Unpairing against the real appIdentity and sessionStore, so the old pairing
// code is checked end to end. Only sodium and the handshake are stubbed.
let mockRandomFill = 0

jest.mock('sodium-native', () => ({
  crypto_sign_SECRETKEYBYTES: 64,
  crypto_sign_PUBLICKEYBYTES: 32,
  crypto_box_SECRETKEYBYTES: 32,
  crypto_box_PUBLICKEYBYTES: 32,
  crypto_sign_keypair: jest.fn((pk, sk) => {
    pk.fill(1)
    sk.fill(2)
  }),
  crypto_box_keypair: jest.fn((pk, sk) => {
    pk.fill(3)
    sk.fill(4)
  }),
  // Each call fills with a new byte, so a rotated secret differs.
  randombytes_buf: jest.fn((buf) => buf.fill((mockRandomFill += 1))),
  crypto_hash_sha256: jest.fn((out, input) => {
    let acc = 0
    for (let i = 0; i < input.length; i += 1) {
      acc = (acc + input[i] + i) % 256
    }
    for (let i = 0; i < out.length; i += 1) {
      out[i] = (acc + i) % 256
    }
  }),
  sodium_memcmp: jest.fn(
    (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0
  )
}))

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}))

jest.mock('../security/sessionManager', () => ({
  beginHandshake: jest.fn(async () => ({ sessionId: 'next' }))
}))

import { SecurityHandlers } from './SecurityHandlers'
import { SecurityErrorCodes } from '../../constants/securityErrors'
import {
  getOrCreateIdentity,
  getPairingToken,
  removeClientIdentity
} from '../security/appIdentity'
import { beginHandshake } from '../security/sessionManager'
import { createSession, getSession } from '../security/sessionStore'

const createStoreClient = () => {
  const store = new Map()
  return {
    encryptionGetStatus: jest.fn(async () => ({ status: true })),
    encryptionInit: jest.fn(),
    encryptionGet: jest.fn(async (key) => store.get(key) ?? null),
    encryptionAdd: jest.fn(async (key, value) => {
      store.set(key, value)
    })
  }
}

describe('SecurityHandlers after a browser is removed', () => {
  let client
  let handlers
  let oldCode

  beforeEach(async () => {
    client = createStoreClient()
    handlers = new SecurityHandlers(client, {
      emit: jest.fn(),
      preferences: { get: () => ({ nativeMessagingEnabled: true }) }
    })
    const id = await getOrCreateIdentity(client)
    oldCode = await getPairingToken(client, id.ed25519PublicKey)
    for (const key of ['chromePub', 'firefoxPub']) {
      await handlers.nmGetAppIdentity({
        pairingToken: oldCode,
        clientEd25519PublicKeyB64: key
      })
      await handlers.nmConfirmPairing({ clientEd25519PublicKeyB64: key })
    }
  })

  it('refuses the old pairing code', async () => {
    await removeClientIdentity(client, 'firefoxPub')

    await expect(
      handlers.nmGetAppIdentity({
        pairingToken: oldCode,
        clientEd25519PublicKeyB64: 'firefoxPub'
      })
    ).rejects.toThrow(SecurityErrorCodes.INVALID_PAIRING_TOKEN)
  })

  it('keeps the other browser connected and lets it reconnect', async () => {
    const { sessionId } = createSession(new Uint8Array(32), new Uint8Array(32))

    await removeClientIdentity(client, 'firefoxPub')

    expect(getSession(sessionId)).not.toBeNull()
    await expect(
      handlers.nmBeginHandshake({
        extEphemeralPubB64: 'eph',
        clientEd25519PublicKeyB64: 'chromePub'
      })
    ).resolves.toEqual({ sessionId: 'next' })
    expect(beginHandshake).toHaveBeenCalledWith(client, 'eph', 'chromePub')
  })
})
