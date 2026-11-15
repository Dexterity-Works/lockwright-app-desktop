import sodium from 'sodium-native'

import {
  getOrCreateIdentity,
  getPairingCode,
  getPairingToken,
  getFingerprint,
  verifyPairingToken,
  rotatePairingSecret,
  __getMemIdentity,
  setClientIdentityPublicKey,
  confirmClientPairing,
  removeClientIdentity,
  createMemoryClientKeyStore,
  getCachedClientIdentityPublicKeys,
  getPairedClients,
  setClientKeyStore
} from './appIdentity'
import { PAIRING_STATES } from '../../constants/pairing'
import { SecurityErrorCodes } from '../../constants/securityErrors'
import { logger } from '../../utils/logger'

// Mock dependencies
jest.mock('../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    error: jest.fn()
  }
}))

jest.mock('sodium-native', () => ({
  crypto_sign_SECRETKEYBYTES: 64,
  crypto_sign_PUBLICKEYBYTES: 32,
  crypto_box_SECRETKEYBYTES: 32,
  crypto_box_PUBLICKEYBYTES: 32,
  crypto_sign_keypair: jest.fn((pk, sk) => {
    // Mock keypair generation
    pk.fill(1)
    sk.fill(2)
  }),
  crypto_box_keypair: jest.fn((pk, sk) => {
    // Mock keypair generation
    pk.fill(3)
    sk.fill(4)
  }),
  crypto_hash_sha256: jest.fn((out, input) => {
    // Mock SHA256 - deterministic but sensitive to full input so different keys/secrets change output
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

describe('appIdentity', () => {
  let mockClient
  let clientKeys

  beforeEach(() => {
    jest.clearAllMocks()
    clientKeys = createMemoryClientKeyStore()
    setClientKeyStore(clientKeys)

    mockClient = {
      encryptionGetStatus: jest.fn(),
      encryptionInit: jest.fn(),
      encryptionGet: jest.fn(),
      encryptionAdd: jest.fn()
    }
  })

  describe('getOrCreateIdentity', () => {
    it('should initialize encryption if not initialized', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: false })
      mockClient.encryptionInit.mockResolvedValue({ success: true })
      mockClient.encryptionGet.mockResolvedValue(null)
      mockClient.encryptionAdd.mockResolvedValue()

      await getOrCreateIdentity(mockClient)

      expect(mockClient.encryptionGetStatus).toHaveBeenCalled()
      expect(mockClient.encryptionInit).toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledWith(
        'APP-IDENTITY',
        'Encryption not initialized, initializing...'
      )
    })

    it('should generate new keypairs when none exist', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: true })
      mockClient.encryptionGet.mockResolvedValue(null)
      mockClient.encryptionAdd.mockResolvedValue()

      const result = await getOrCreateIdentity(mockClient)

      expect(sodium.crypto_sign_keypair).toHaveBeenCalled()
      expect(sodium.crypto_box_keypair).toHaveBeenCalled()
      expect(mockClient.encryptionAdd).toHaveBeenCalledTimes(3) // ed25519, x25519, and creationDate (pairing secret is handled separately)
      expect(result).toHaveProperty('ed25519PublicKey')
      expect(result).toHaveProperty('x25519PublicKey')
      expect(result).toHaveProperty('creationDate')
      expect(typeof result.ed25519PublicKey).toBe('string')
      expect(typeof result.x25519PublicKey).toBe('string')
      expect(typeof result.creationDate).toBe('string')
    })

    it('should load existing keypairs from storage', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: true })

      // Create mock stored keypairs
      const ed25519Mock = Buffer.concat([
        Buffer.alloc(32, 5), // public key
        Buffer.alloc(64, 6) // private key
      ]).toString('base64')

      const x25519Mock = Buffer.concat([
        Buffer.alloc(32, 7), // public key
        Buffer.alloc(32, 8) // private key
      ]).toString('base64')

      const creationDate = '2024-01-01T00:00:00.000Z'

      mockClient.encryptionGet
        .mockResolvedValueOnce(null) // pairing secret missing initially
        .mockResolvedValueOnce(ed25519Mock)
        .mockResolvedValueOnce(x25519Mock)
        .mockResolvedValueOnce(creationDate)

      const result = await getOrCreateIdentity(mockClient)

      expect(sodium.crypto_sign_keypair).not.toHaveBeenCalled()
      expect(sodium.crypto_box_keypair).not.toHaveBeenCalled()
      expect(mockClient.encryptionAdd).not.toHaveBeenCalled()
      expect(result).toHaveProperty('ed25519PublicKey')
      expect(result).toHaveProperty('x25519PublicKey')
      expect(result).toHaveProperty('creationDate')
      expect(result.creationDate).toBe(creationDate)
    })

    it('should handle encryptionGet returning object with data property', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: true })

      const ed25519Mock = Buffer.concat([
        Buffer.alloc(32, 5),
        Buffer.alloc(64, 6)
      ]).toString('base64')

      const x25519Mock = Buffer.concat([
        Buffer.alloc(32, 7),
        Buffer.alloc(32, 8)
      ]).toString('base64')

      const creationDate = '2024-01-01T00:00:00.000Z'

      mockClient.encryptionGet
        .mockResolvedValueOnce({ data: null }) // pairing secret missing initially
        .mockResolvedValueOnce({ data: ed25519Mock })
        .mockResolvedValueOnce({ data: x25519Mock })
        .mockResolvedValueOnce({ data: creationDate })

      const result = await getOrCreateIdentity(mockClient)

      expect(result).toHaveProperty('ed25519PublicKey')
      expect(result).toHaveProperty('x25519PublicKey')
      expect(result).toHaveProperty('creationDate')
    })

    it('fails without writing a new identity when the read fails', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: true })
      mockClient.encryptionGet.mockImplementation(async (key) => {
        if (key === 'nm.identity.ed25519') throw new Error('channel closed')
        return null
      })
      mockClient.encryptionAdd.mockResolvedValue()

      await expect(getOrCreateIdentity(mockClient)).rejects.toThrow(
        SecurityErrorCodes.ENCRYPTION_READ_FAILED
      )
      const written = mockClient.encryptionAdd.mock.calls.map(([key]) => key)
      expect(written).not.toContain('nm.identity.ed25519')
      expect(written).not.toContain('nm.identity.x25519')
      expect(__getMemIdentity()).toBeNull()
    })

    it('should use in-memory cache when storage is unavailable', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: true })
      mockClient.encryptionGet.mockResolvedValue(null)
      mockClient.encryptionAdd.mockRejectedValue(new Error('Storage locked'))

      const result1 = await getOrCreateIdentity(mockClient)

      // Second call should use in-memory cache
      const result2 = await getOrCreateIdentity(mockClient)

      expect(result1.ed25519PublicKey).toBe(result2.ed25519PublicKey)
      expect(result1.x25519PublicKey).toBe(result2.x25519PublicKey)
      expect(__getMemIdentity()).not.toBeNull()
    })

    it('keeps serving the in-memory identity while reads fail', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: true })
      mockClient.encryptionGet.mockResolvedValue(null)
      mockClient.encryptionAdd.mockRejectedValue(new Error('Storage locked'))
      const first = await getOrCreateIdentity(mockClient)

      mockClient.encryptionGet.mockRejectedValue(new Error('Storage locked'))
      const again = await getOrCreateIdentity(mockClient)

      expect(again.ed25519PublicKey).toBe(first.ed25519PublicKey)
    })

    it('does not initialize when the status check fails', async () => {
      mockClient.encryptionGetStatus.mockRejectedValue(
        new Error('Status check failed')
      )
      mockClient.encryptionInit.mockResolvedValue({ success: true })
      mockClient.encryptionGet.mockResolvedValue(null)
      mockClient.encryptionAdd.mockResolvedValue()

      await expect(getOrCreateIdentity(mockClient)).resolves.toHaveProperty(
        'ed25519PublicKey'
      )
      await expect(getPairedClients(mockClient)).rejects.toThrow(
        `${SecurityErrorCodes.ENCRYPTION_READ_FAILED}: nm.client.data: Status check failed`
      )

      expect(logger.error).toHaveBeenCalledWith(
        'APP-IDENTITY',
        expect.stringContaining('Status check failed')
      )
      expect(mockClient.encryptionInit).not.toHaveBeenCalled()
    })
  })

  describe('getPairingCode', () => {
    it('should generate a pairing token from public key and secret', () => {
      const publicKeyB64 = Buffer.alloc(32, 42).toString('base64')
      const pairingSecretB64 = Buffer.alloc(32, 7).toString('base64')
      const token = getPairingCode(publicKeyB64, pairingSecretB64)

      expect(token).toMatch(/^\d{6}-[0-9A-F]{4}$/)
    })

    it('should generate consistent tokens for the same key and secret', () => {
      const publicKeyB64 = Buffer.alloc(32, 123).toString('base64')
      const pairingSecretB64 = Buffer.alloc(32, 9).toString('base64')
      const token1 = getPairingCode(publicKeyB64, pairingSecretB64)
      const token2 = getPairingCode(publicKeyB64, pairingSecretB64)

      expect(token1).toBe(token2)
    })

    it('should generate different tokens for different keys', () => {
      const key1 = Buffer.alloc(32, 1).toString('base64')
      const key2 = Buffer.alloc(32, 2).toString('base64')
      const pairingSecretB64 = Buffer.alloc(32, 11).toString('base64')

      const token1 = getPairingCode(key1, pairingSecretB64)
      const token2 = getPairingCode(key2, pairingSecretB64)

      expect(token1).not.toBe(token2)
    })

    it('hashes tag || secret || publicKey without overwriting the secret', () => {
      const secret = Buffer.alloc(32, 7)
      const publicKey = Buffer.alloc(32, 42)

      getPairingCode(publicKey.toString('base64'), secret.toString('base64'))

      const [, input] = sodium.crypto_hash_sha256.mock.calls[0]
      expect(Buffer.from(input)).toEqual(
        Buffer.concat([
          Buffer.from('pearpass/pairingcode/v1'),
          secret,
          publicKey
        ])
      )
    })
  })

  describe('verifyPairingToken', () => {
    const publicKeyB64 = Buffer.alloc(32, 42).toString('base64')
    const secretB64 = Buffer.alloc(32, 7).toString('base64')

    beforeEach(() => {
      mockClient.encryptionGet.mockResolvedValue(secretB64)
    })

    it('compares the token in constant time, case-insensitively', async () => {
      const expected = getPairingCode(publicKeyB64, secretB64)

      await expect(
        verifyPairingToken(mockClient, publicKeyB64, expected.toLowerCase())
      ).resolves.toBe(true)

      expect(sodium.sodium_memcmp).toHaveBeenCalledTimes(1)
      const [provided, stored] = sodium.sodium_memcmp.mock.calls[0]
      expect(provided.length).toBe(stored.length)
    })

    it('rejects a token of the wrong length without comparing', async () => {
      await expect(
        verifyPairingToken(mockClient, publicKeyB64, '123')
      ).resolves.toBe(false)

      expect(sodium.sodium_memcmp).not.toHaveBeenCalled()
    })
  })

  describe('rotatePairingSecret', () => {
    beforeEach(() => {
      sodium.randombytes_buf = jest.fn((buf) => buf.fill(5))
    })

    afterEach(() => {
      delete sodium.randombytes_buf
    })

    it('stores a fresh secret without reading the old one', async () => {
      mockClient.encryptionAdd.mockResolvedValue()

      await rotatePairingSecret(mockClient)

      expect(mockClient.encryptionGet).not.toHaveBeenCalled()
      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.identity.pairingSecret',
        Buffer.alloc(32, 5).toString('base64')
      )
    })
  })

  describe('getPairingToken', () => {
    const publicKeyB64 = Buffer.alloc(32, 42).toString('base64')

    beforeEach(() => {
      sodium.randombytes_buf = jest.fn((buf) => buf.fill(5))
    })

    afterEach(() => {
      delete sodium.randombytes_buf
    })

    it('creates a secret when none is stored', async () => {
      mockClient.encryptionGet.mockResolvedValue({ data: null })
      mockClient.encryptionAdd.mockResolvedValue()

      await getPairingToken(mockClient, publicKeyB64)

      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.identity.pairingSecret',
        Buffer.alloc(32, 5).toString('base64')
      )
    })

    it('fails without replacing the secret when the read fails', async () => {
      mockClient.encryptionGet.mockRejectedValue(new Error('CHANNEL_CLOSED'))
      mockClient.encryptionAdd.mockResolvedValue()

      await expect(getPairingToken(mockClient, publicKeyB64)).rejects.toThrow(
        `${SecurityErrorCodes.ENCRYPTION_READ_FAILED}: nm.identity.pairingSecret: CHANNEL_CLOSED`
      )
      expect(mockClient.encryptionAdd).not.toHaveBeenCalled()
    })
  })

  describe('getFingerprint', () => {
    it('should generate a hex SHA-256 fingerprint', () => {
      const publicKeyB64 = Buffer.alloc(32, 10).toString('base64')
      const fingerprint = getFingerprint(publicKeyB64)

      expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)
      expect(fingerprint.length).toBe(64)
    })

    it('should generate consistent fingerprints for the same key', () => {
      const publicKeyB64 = Buffer.alloc(32, 20).toString('base64')
      const fp1 = getFingerprint(publicKeyB64)
      const fp2 = getFingerprint(publicKeyB64)

      expect(fp1).toBe(fp2)
    })

    it('should generate different fingerprints for different keys', () => {
      const key1 = Buffer.alloc(32, 30).toString('base64')
      const key2 = Buffer.alloc(32, 40).toString('base64')

      const fp1 = getFingerprint(key1)
      const fp2 = getFingerprint(key2)

      expect(fp1).not.toBe(fp2)
    })
  })
  describe('setClientIdentityPublicKey', () => {
    it('should store client data in vault but NOT in the confirmed-key cache', async () => {
      const clientPub = 'clientPub123'
      mockClient.encryptionGet.mockResolvedValue(null)
      await setClientIdentityPublicKey(mockClient, clientPub)

      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.client.data',
        JSON.stringify({
          clients: [
            {
              publicKey: clientPub,
              pairingState: PAIRING_STATES.PENDING
            }
          ]
        })
      )

      expect(clientKeys.read()).toEqual([])
    })

    it('keeps a confirmed client when a second extension starts pairing', async () => {
      mockClient.encryptionGet.mockResolvedValue(
        JSON.stringify({
          clients: [
            {
              publicKey: 'chromePub',
              pairingState: PAIRING_STATES.CONFIRMED
            }
          ]
        })
      )

      await setClientIdentityPublicKey(
        mockClient,
        'firefoxPub',
        PAIRING_STATES.PENDING,
        'Firefox'
      )

      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.client.data',
        JSON.stringify({
          clients: [
            {
              publicKey: 'chromePub',
              pairingState: PAIRING_STATES.CONFIRMED
            },
            {
              publicKey: 'firefoxPub',
              pairingState: PAIRING_STATES.PENDING,
              browserName: 'Firefox'
            }
          ]
        })
      )
    })

    it('fails without rewriting the client list when the read fails', async () => {
      mockClient.encryptionGet.mockRejectedValue(new Error('CHANNEL_CLOSED'))
      mockClient.encryptionAdd.mockResolvedValue()

      await expect(
        setClientIdentityPublicKey(mockClient, 'firefoxPub')
      ).rejects.toThrow(
        `${SecurityErrorCodes.ENCRYPTION_READ_FAILED}: nm.client.data: CHANNEL_CLOSED`
      )
      expect(mockClient.encryptionAdd).not.toHaveBeenCalled()
    })
  })

  describe('getPairedClients', () => {
    it('opens a store the desktop lock closed before reading it', async () => {
      let open = false
      mockClient.encryptionGetStatus.mockImplementation(async () => ({
        status: open
      }))
      mockClient.encryptionInit.mockImplementation(async () => {
        open = true
      })
      mockClient.encryptionGet.mockImplementation(async () => {
        if (!open) throw new Error('Encryption not initialised')
        return JSON.stringify({
          clients: [
            { publicKey: 'chromePub', pairingState: PAIRING_STATES.CONFIRMED }
          ]
        })
      })

      await expect(getPairedClients(mockClient)).resolves.toEqual([
        { publicKey: 'chromePub', pairingState: PAIRING_STATES.CONFIRMED }
      ])
    })

    it('opens a closed store once for concurrent reads', async () => {
      let open = false
      mockClient.encryptionGetStatus.mockImplementation(async () => ({
        status: open
      }))
      mockClient.encryptionInit.mockImplementation(async () => {
        await Promise.resolve()
        open = true
      })
      mockClient.encryptionGet.mockResolvedValue(null)

      await expect(
        Promise.all([
          getPairedClients(mockClient),
          getPairedClients(mockClient)
        ])
      ).resolves.toEqual([[], []])
      expect(mockClient.encryptionInit).toHaveBeenCalledTimes(1)
    })

    it('reports why the store would not open', async () => {
      mockClient.encryptionGetStatus.mockResolvedValue({ status: false })
      mockClient.encryptionInit.mockRejectedValue(
        new Error('File descriptor could not be locked')
      )
      mockClient.encryptionGet.mockResolvedValue(null)

      await expect(getPairedClients(mockClient)).rejects.toThrow(
        `${SecurityErrorCodes.ENCRYPTION_READ_FAILED}: nm.client.data: File descriptor could not be locked`
      )
      expect(mockClient.encryptionGet).not.toHaveBeenCalled()
      // Identity loading still falls back instead of failing.
      await expect(getOrCreateIdentity(mockClient)).resolves.toHaveProperty(
        'ed25519PublicKey'
      )
    })

    describe('after an open settles', () => {
      // A fresh module, so no open still in flight leaks in from other tests.
      let isolatedGetPairedClients
      let open

      beforeEach(() => {
        jest.isolateModules(() => {
          isolatedGetPairedClients = require('./appIdentity').getPairedClients
        })
        open = false
        mockClient.encryptionGetStatus.mockImplementation(async () => ({
          status: open
        }))
        mockClient.encryptionGet.mockResolvedValue(null)
      })

      it('opens the store again after a lock closes it', async () => {
        mockClient.encryptionInit.mockImplementation(async () => {
          open = true
        })

        await isolatedGetPairedClients(mockClient)
        open = false
        await isolatedGetPairedClients(mockClient)

        expect(mockClient.encryptionInit).toHaveBeenCalledTimes(2)
      })

      it('tries again after a failed open', async () => {
        mockClient.encryptionInit
          .mockRejectedValueOnce(
            new Error('File descriptor could not be locked')
          )
          .mockImplementation(async () => {
            open = true
          })

        await expect(isolatedGetPairedClients(mockClient)).rejects.toThrow(
          'File descriptor could not be locked'
        )
        await expect(isolatedGetPairedClients(mockClient)).resolves.toEqual([])
      })
    })
  })

  describe('confirmClientPairing', () => {
    it('should update vault state and cache the confirmed key', async () => {
      const clientPub = 'clientPub123'

      mockClient.encryptionGet.mockResolvedValue(
        JSON.stringify({
          publicKey: clientPub,
          pairingState: PAIRING_STATES.PENDING
        })
      )

      await confirmClientPairing(mockClient, clientPub)

      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.client.data',
        JSON.stringify({
          clients: [
            {
              publicKey: clientPub,
              pairingState: PAIRING_STATES.CONFIRMED
            }
          ]
        })
      )

      expect(clientKeys.read()).toEqual([clientPub])
    })

    it('confirms a second client without dropping the first', async () => {
      clientKeys.write(['chromePub'])
      mockClient.encryptionGet.mockResolvedValue(
        JSON.stringify({
          clients: [
            {
              publicKey: 'chromePub',
              pairingState: PAIRING_STATES.CONFIRMED
            },
            {
              publicKey: 'firefoxPub',
              pairingState: PAIRING_STATES.PENDING
            }
          ]
        })
      )

      await confirmClientPairing(mockClient, 'firefoxPub')

      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.client.data',
        JSON.stringify({
          clients: [
            {
              publicKey: 'chromePub',
              pairingState: PAIRING_STATES.CONFIRMED
            },
            {
              publicKey: 'firefoxPub',
              pairingState: PAIRING_STATES.CONFIRMED
            }
          ]
        })
      )
      expect(clientKeys.read()).toEqual(['chromePub', 'firefoxPub'])
    })
  })

  describe('removeClientIdentity', () => {
    beforeEach(() => {
      sodium.randombytes_buf = jest.fn((buf) => buf.fill(5))
    })

    afterEach(() => {
      delete sodium.randombytes_buf
    })

    it('replaces the pairing secret, so the removed browser cannot pair again with the old code', async () => {
      clientKeys.write(['chromePub', 'firefoxPub'])
      mockClient.encryptionGetStatus.mockResolvedValue({ status: true })
      mockClient.encryptionGet.mockResolvedValue(
        JSON.stringify({
          clients: [
            { publicKey: 'chromePub', pairingState: PAIRING_STATES.CONFIRMED },
            { publicKey: 'firefoxPub', pairingState: PAIRING_STATES.CONFIRMED }
          ]
        })
      )

      await removeClientIdentity(mockClient, 'firefoxPub')

      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.identity.pairingSecret',
        Buffer.alloc(32, 5).toString('base64')
      )
    })

    it('removes nothing when the new pairing code cannot be stored', async () => {
      clientKeys.write(['chromePub', 'firefoxPub'])
      mockClient.encryptionGet.mockResolvedValue(
        JSON.stringify({
          clients: [
            { publicKey: 'chromePub', pairingState: PAIRING_STATES.CONFIRMED },
            { publicKey: 'firefoxPub', pairingState: PAIRING_STATES.CONFIRMED }
          ]
        })
      )
      mockClient.encryptionAdd.mockImplementation(async (key) => {
        if (key === 'nm.identity.pairingSecret') throw new Error('disk full')
      })

      await expect(
        removeClientIdentity(mockClient, 'firefoxPub')
      ).rejects.toThrow('PairingSecretPersistenceFailed')

      expect(mockClient.encryptionAdd).not.toHaveBeenCalledWith(
        'nm.client.data',
        expect.anything()
      )
      expect(clientKeys.read()).toEqual(['chromePub', 'firefoxPub'])
    })

    it('drops one paired client and leaves the other confirmed', async () => {
      clientKeys.write(['chromePub', 'firefoxPub'])
      mockClient.encryptionGet.mockResolvedValue(
        JSON.stringify({
          clients: [
            {
              publicKey: 'chromePub',
              pairingState: PAIRING_STATES.CONFIRMED,
              browserName: 'Chrome'
            },
            {
              publicKey: 'firefoxPub',
              pairingState: PAIRING_STATES.CONFIRMED,
              browserName: 'Firefox'
            }
          ]
        })
      )

      const remaining = await removeClientIdentity(mockClient, 'firefoxPub')

      expect(remaining).toEqual([
        {
          publicKey: 'chromePub',
          pairingState: PAIRING_STATES.CONFIRMED,
          browserName: 'Chrome'
        }
      ])
      expect(mockClient.encryptionAdd).toHaveBeenCalledWith(
        'nm.client.data',
        JSON.stringify({
          clients: [
            {
              publicKey: 'chromePub',
              pairingState: PAIRING_STATES.CONFIRMED,
              browserName: 'Chrome'
            }
          ]
        })
      )
      expect(clientKeys.read()).toEqual(['chromePub'])
    })
  })

  describe('getCachedClientIdentityPublicKeys', () => {
    it('reads through the injected store and drops non-string entries', () => {
      clientKeys.write(['chromePub', '', 7, null])
      expect(getCachedClientIdentityPublicKeys()).toEqual(['chromePub'])
    })
  })
})
