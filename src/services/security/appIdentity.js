// App identity utilities for Native Messaging secure pairing
// Generates long-term Ed25519 (signing) and X25519 (ECDH) keypairs.
// Private keys are stored via pearpass client's encryption* APIs.

import sodium from 'sodium-native'

import { clearAllSessions } from './sessionStore.js'
import { PAIRING_STATES } from '../../constants/pairing.js'
import { SecurityErrorCodes } from '../../constants/securityErrors.js'
import { createErrorWithCode } from '../../utils/createErrorWithCode.js'
import { logger } from '../../utils/logger.js'

const ENC_KEY_ED25519 = 'nm.identity.ed25519'
const ENC_KEY_X25519 = 'nm.identity.x25519'
const ENC_KEY_CREATION_DATE = 'nm.identity.creationDate'
const ENC_KEY_CLIENT_DATA = 'nm.client.data'
const ENC_KEY_PAIRING_SECRET = 'nm.identity.pairingSecret'
const PAIRING_CODE_TAG = Buffer.from('pearpass/pairingcode/v1', 'utf8')

// In-memory fallback cache if persistence is unavailable (e.g., before unlock)
// Structure: { ed25519PublicKeyBytes, ed25519PrivateKeyBytes, x25519PublicKeyBytes, x25519PrivateKeyBytes, creationDate }
let MEMORY_IDENTITY = null

/**
 * @typedef {{ read: () => string[], write: (keys: string[]) => void }} ClientKeyStore
 * Where confirmed extension public keys live outside the vault, so the
 * extension can ask whether it is paired before unlock.
 */

/** @returns {ClientKeyStore} */
export const createMemoryClientKeyStore = () => {
  let keys = []
  return {
    read: () => keys,
    write: (next) => {
      keys = next
    }
  }
}

/** @type {ClientKeyStore} */
let clientKeyStore = createMemoryClientKeyStore()

/** @param {ClientKeyStore} store */
export const setClientKeyStore = (store) => {
  clientKeyStore = store
}

// Some bundlers/environments can fail to populate sodium-native's *BYTES
// constants on first import. Provide safe fallbacks using the known sizes
// from libsodium so Buffer.alloc(size) never sees `undefined`.
const ED25519_SECRETKEY_BYTES =
  sodium.crypto_sign_SECRETKEYBYTES || 64 /* crypto_sign_SECRETKEYBYTES */
const ED25519_PUBLICKEY_BYTES =
  sodium.crypto_sign_PUBLICKEYBYTES || 32 /* crypto_sign_PUBLICKEYBYTES */
const X25519_SECRETKEY_BYTES =
  sodium.crypto_box_SECRETKEYBYTES || 32 /* crypto_box_SECRETKEYBYTES */
const X25519_PUBLICKEY_BYTES =
  sodium.crypto_box_PUBLICKEYBYTES || 32 /* crypto_box_PUBLICKEYBYTES */

/**
 * Normalize encryptionGet return shape to base64 string or null
 * Some client implementations return a string, others { data: string|null }.
 * @param {any} val
 * @returns {string|null}
 */
const normalizeEncryptionGet = (val) => {
  if (val === null || val === undefined) return null
  if (typeof val === 'string') return val || null
  if (typeof val === 'object' && typeof val.data !== 'undefined') {
    return val.data || null
  }
  return null
}

/**
 * Read a value from the encryption store. Only a stored-but-empty or missing
 * value is null; a failed read throws, so callers never mistake it for
 * "nothing stored" and overwrite what is there.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @param {string} key
 * @returns {Promise<string|null>}
 */
const readEncrypted = async (client, key) => {
  try {
    // A desktop lock closes the store; opening it needs no password.
    await openEncryption(client)
    return normalizeEncryptionGet(await client.encryptionGet(key))
  } catch (err) {
    throw new Error(
      createErrorWithCode(
        SecurityErrorCodes.ENCRYPTION_READ_FAILED,
        `${key}: ${err?.message || 'Unknown error'}`
      )
    )
  }
}

/**
 * Convert bytes to base64 (URL-safe=false)
 * @param {Uint8Array} bytes
 * @returns {string}
 */
const toBase64 = (bytes) => Buffer.from(bytes).toString('base64')

/**
 * @param {string} base64String
 * @returns {Uint8Array}
 */
const fromBase64 = (base64String) =>
  new Uint8Array(Buffer.from(base64String, 'base64'))

/**
 * Generate and persist a fresh pairing secret, replacing any stored one.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<string>} base64-encoded secret
 */
const createPairingSecret = async (client) => {
  const secretBytes = new Uint8Array(32)
  sodium.randombytes_buf(secretBytes)
  const pairingSecretB64 = Buffer.from(secretBytes).toString('base64')
  try {
    await client.encryptionAdd(ENC_KEY_PAIRING_SECRET, pairingSecretB64)
  } catch (err) {
    throw new Error(
      `PairingSecretPersistenceFailed: ${err?.message || 'Unknown error'}`
    )
  }
  return pairingSecretB64
}

/**
 * Load or create the pairing secret used for pairing token derivation.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<string>} base64-encoded secret
 */
const getOrCreatePairingSecret = async (client) => {
  const pairingSecretB64 = await readEncrypted(client, ENC_KEY_PAIRING_SECRET)
  if (!pairingSecretB64) return createPairingSecret(client)

  const bytes = Buffer.from(pairingSecretB64, 'base64')
  if (bytes.length !== 32) {
    throw new Error(
      createErrorWithCode(
        SecurityErrorCodes.INVALID_PAIRING_SECRET,
        'Invalid pairing secret'
      )
    )
  }
  return pairingSecretB64
}

/**
 * Replace the pairing secret so the displayed pairing code changes.
 * Paired clients are unaffected; only a new pairing needs the new code.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 */
export const rotatePairingSecret = async (client) => {
  await createPairingSecret(client)
}

// The worklet's encryptionInit is not idempotent: a second call while one is
// in flight opens a second store on the same files and fails on the lock.
let encryptionOpening = null

const initEncryption = async (client) => {
  // The worklet returns { status: boolean }. A failed check means the channel
  // is down, so fail closed instead of initializing on an unknown state.
  const statusResponse = await client.encryptionGetStatus()
  if (statusResponse?.status === true) return

  logger.info('APP-IDENTITY', 'Encryption not initialized, initializing...')
  const initResult = await client.encryptionInit()
  logger.info(
    'APP-IDENTITY',
    `Encryption initialization result: ${JSON.stringify(initResult)}`
  )
}

/**
 * Open the encryption store if it is closed. Concurrent callers share one
 * attempt; a later call checks again, so a store closed since can reopen.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<void>}
 */
const openEncryption = (client) => {
  encryptionOpening ??= initEncryption(client).finally(() => {
    encryptionOpening = null
  })
  return encryptionOpening
}

/**
 * Ensure encryption is initialized on the client, logging a failure.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 */
const ensureEncryptionInitialized = (client) =>
  openEncryption(client).catch((err) => {
    logger.error(
      'APP-IDENTITY',
      `Failed to initialize encryption: ${err.message}`
    )
  })

/**
 * Generate new identity keys and persist them.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<{ ed25519PublicKey: string, x25519PublicKey: string, creationDate: string }>}
 */
const generateAndPersistIdentity = async (client) => {
  // Ed25519 signing
  // sodium-native expects Node Buffers, not plain Uint8Array instances.
  let ed25519PrivateKeyBytes = Buffer.alloc(ED25519_SECRETKEY_BYTES)
  let ed25519PublicKeyBytes = Buffer.alloc(ED25519_PUBLICKEY_BYTES)
  try {
    // Preferred path when running against sodium-native in a Node-like env.
    sodium.crypto_sign_keypair(ed25519PublicKeyBytes, ed25519PrivateKeyBytes)
  } catch {
    // Fallback: some sodium builds (or shims) expect plain Uint8Array
    const edSk = new Uint8Array(ED25519_SECRETKEY_BYTES)
    const edPk = new Uint8Array(ED25519_PUBLICKEY_BYTES)
    sodium.crypto_sign_keypair(edPk, edSk)
    ed25519PrivateKeyBytes = Buffer.from(edSk)
    ed25519PublicKeyBytes = Buffer.from(edPk)
  }

  // X25519 (Curve25519) for ECDH
  let x25519PrivateKeyBytes = Buffer.alloc(X25519_SECRETKEY_BYTES)
  let x25519PublicKeyBytes = Buffer.alloc(X25519_PUBLICKEY_BYTES)
  try {
    sodium.crypto_box_keypair(x25519PublicKeyBytes, x25519PrivateKeyBytes)
  } catch {
    const xSk = new Uint8Array(X25519_SECRETKEY_BYTES)
    const xPk = new Uint8Array(X25519_PUBLICKEY_BYTES)
    sodium.crypto_box_keypair(xPk, xSk)
    x25519PrivateKeyBytes = Buffer.from(xSk)
    x25519PublicKeyBytes = Buffer.from(xPk)
  }

  // Persist (private and public concatenated; client encrypts in storage)
  const payloadEd25519 = Buffer.concat([
    Buffer.from(ed25519PublicKeyBytes),
    Buffer.from(ed25519PrivateKeyBytes)
  ])
  const payloadX25519 = Buffer.concat([
    Buffer.from(x25519PublicKeyBytes),
    Buffer.from(x25519PrivateKeyBytes)
  ])

  const creationDate = new Date().toISOString()

  let persisted = true
  try {
    await client.encryptionAdd(
      ENC_KEY_ED25519,
      payloadEd25519.toString('base64')
    )
  } catch {
    persisted = false
  }
  try {
    await client.encryptionAdd(ENC_KEY_X25519, payloadX25519.toString('base64'))
  } catch {
    persisted = false
  }
  try {
    await client.encryptionAdd(ENC_KEY_CREATION_DATE, creationDate)
  } catch {
    persisted = false
  }

  // If we couldn't persist yet (e.g., locked), keep in-memory so UI can show pairing
  if (!persisted) {
    MEMORY_IDENTITY = {
      ed25519PublicKeyBytes,
      ed25519PrivateKeyBytes,
      x25519PublicKeyBytes,
      x25519PrivateKeyBytes,
      creationDate
    }
  }

  return {
    ed25519PublicKey: toBase64(ed25519PublicKeyBytes),
    x25519PublicKey: toBase64(x25519PublicKeyBytes),
    creationDate
  }
}

/**
 * Create or load the long-term identity key-pairs.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<{ ed25519PublicKey: string, x25519PublicKey: string, creationDate: string }>} base64-encoded public keys and creation date
 */
export const getOrCreateIdentity = async (client) => {
  await ensureEncryptionInitialized(client)

  // Create a pairing secret associated with this identity
  try {
    await getOrCreatePairingSecret(client)
  } catch {
    // Pairing token can be generated later via getPairingToken
  }

  const memoryIdentity = () => ({
    ed25519PublicKey: toBase64(MEMORY_IDENTITY.ed25519PublicKeyBytes),
    x25519PublicKey: toBase64(MEMORY_IDENTITY.x25519PublicKeyBytes),
    creationDate: MEMORY_IDENTITY.creationDate || new Date().toISOString()
  })

  // A failed read throws instead of looking like "nothing stored", so it can
  // never lead to a new identity that unpairs every browser.
  let ed25519BlobB64
  let x25519BlobB64
  let creationDate
  try {
    ed25519BlobB64 = await readEncrypted(client, ENC_KEY_ED25519)
    x25519BlobB64 = await readEncrypted(client, ENC_KEY_X25519)
    creationDate = await readEncrypted(client, ENC_KEY_CREATION_DATE)
  } catch (err) {
    // Locked store: the identity generated this session is still the one.
    if (MEMORY_IDENTITY) return memoryIdentity()
    throw err
  }

  // Fallback to in-memory cache if present
  if ((!ed25519BlobB64 || !x25519BlobB64) && MEMORY_IDENTITY) {
    return memoryIdentity()
  }

  // If missing, generate and store
  if (!ed25519BlobB64 || !x25519BlobB64) {
    return generateAndPersistIdentity(client)
  }

  // Decode
  const ed25519Buffer = Buffer.from(ed25519BlobB64, 'base64')
  const ed25519PublicKeyBytes = new Uint8Array(
    ed25519Buffer.subarray(0, sodium.crypto_sign_PUBLICKEYBYTES)
  )

  const x25519Buffer = Buffer.from(x25519BlobB64, 'base64')
  const x25519PublicKeyBytes = new Uint8Array(
    x25519Buffer.subarray(0, sodium.crypto_box_PUBLICKEYBYTES)
  )

  // Return only public keys (base64) and creation date
  return {
    ed25519PublicKey: toBase64(ed25519PublicKeyBytes),
    x25519PublicKey: toBase64(x25519PublicKeyBytes),
    creationDate: creationDate || new Date().toISOString()
  }
}

/**
 * Compute a pairing token from Ed25519 public key and a secret
 * using SHA-256 over secret || publicKey.
 * Format: XXXXXX-YYYY where XXXXXX is a 6-digit code and YYYY is 4 hex chars.
 * @param {string} ed25519PublicKeyB64
 * @param {string} pairingSecretB64
 * @returns {string}
 */
export const getPairingCode = (ed25519PublicKeyB64, pairingSecretB64) => {
  const secret = fromBase64(pairingSecretB64)
  const publicKey = fromBase64(ed25519PublicKeyB64)
  // Compute H = SHA-256(tag || secret || publicKey) for domain separation
  const input = new Uint8Array(
    PAIRING_CODE_TAG.length + secret.length + publicKey.length
  )
  input.set(PAIRING_CODE_TAG, 0)
  input.set(secret, PAIRING_CODE_TAG.length)
  input.set(publicKey, PAIRING_CODE_TAG.length + secret.length)

  const out = new Uint8Array(32)
  sodium.crypto_hash_sha256(out, input)

  // First 4 bytes → 6-digit code
  const num = Buffer.from(out.subarray(0, 4)).readUInt32BE(0)
  const code = (num % 1000000).toString().padStart(6, '0')

  // Next 2 bytes → 4 hex chars as suffix
  const suffix = Buffer.from(out.subarray(4, 6)).toString('hex').toUpperCase()

  return `${code}-${suffix}`
}

/**
 * @param {string} ed25519PublicKeyB64
 * @returns {string} hex SHA-256 fingerprint
 */
export const getFingerprint = (ed25519PublicKeyB64) => {
  const publicKeyBytes = fromBase64(ed25519PublicKeyB64)
  const out = new Uint8Array(32)
  sodium.crypto_hash_sha256(out, publicKeyBytes)
  return Buffer.from(out).toString('hex')
}

/**
 * Derive the pairing token for the given identity from the stored pairing secret.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @param {string} ed25519PublicKeyB64
 * @returns {Promise<string>}
 */
export const getPairingToken = async (client, ed25519PublicKeyB64) => {
  const pairingSecretB64 = await getOrCreatePairingSecret(client)
  return getPairingCode(ed25519PublicKeyB64, pairingSecretB64)
}

/**
 * Verify a pairing token against the expected value derived from the stored secret.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @param {string} ed25519PublicKeyB64
 * @param {string} userProvidedToken
 * @returns {Promise<boolean>}
 */
export const verifyPairingToken = async (
  client,
  ed25519PublicKeyB64,
  userProvidedToken
) => {
  if (!userProvidedToken || typeof userProvidedToken !== 'string') {
    return false
  }

  const expectedToken = await getPairingToken(client, ed25519PublicKeyB64)

  // Case-insensitive, constant-time comparison
  const provided = Buffer.from(userProvidedToken.toUpperCase(), 'utf8')
  const expected = Buffer.from(expectedToken.toUpperCase(), 'utf8')
  if (provided.length !== expected.length) return false
  return sodium.sodium_memcmp(provided, expected)
}

/**
 * Reset the app identity by deleting existing keys and generating new ones
 * This will unpair any connected extensions
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<{ ed25519PublicKey: string, x25519PublicKey: string, creationDate: string }>} new base64-encoded public keys and creation date
 */
export const resetIdentity = async (client) => {
  // First, clear all active sessions to immediately disconnect extension
  const clearedSessions = clearAllSessions()

  logger.info('APP-IDENTITY', `Cleared ${clearedSessions} active sessions`)

  try {
    // Clear existing keys from storage by overwriting with empty values
    // This removes them since getOrCreateIdentity will regenerate when missing
    await client.encryptionAdd(ENC_KEY_ED25519, '').catch(() => {})
    await client.encryptionAdd(ENC_KEY_X25519, '').catch(() => {})
    await client.encryptionAdd(ENC_KEY_CREATION_DATE, '').catch(() => {})
    await client.encryptionAdd(ENC_KEY_CLIENT_DATA, '').catch(() => {})
    await client.encryptionAdd(ENC_KEY_PAIRING_SECRET, '').catch(() => {})

    // Also forget the confirmed client keys cached outside the vault
    persistCachedClientIdentityPublicKeys([])

    logger.info('APP-IDENTITY', 'Cleared existing identity keys')
  } catch (err) {
    logger.error(
      'APP-IDENTITY',
      `Failed to clear existing keys: ${err.message}`
    )
  }

  // Clear in-memory cache
  MEMORY_IDENTITY = null

  // Generate new identity
  const newIdentity = await getOrCreateIdentity(client)

  logger.info('APP-IDENTITY', 'Generated new identity for pairing')

  return newIdentity
}

// Internal: expose in-memory identity for session fallback
// eslint-disable-next-line no-underscore-dangle
export const __getMemIdentity = () => MEMORY_IDENTITY

/**
 * Store client (extension) Ed25519 public key with pairing state.
 * Adds or updates this client without dropping other paired extensions.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @param {string} ed25519PublicKeyB64
 * @param {string} state - PAIRING_STATES.PENDING or PAIRING_STATES.CONFIRMED
 */
export const setClientIdentityPublicKey = async (
  client,
  ed25519PublicKeyB64,
  state = PAIRING_STATES.PENDING,
  browserName
) => {
  if (!ed25519PublicKeyB64) {
    throw new Error(
      createErrorWithCode(
        SecurityErrorCodes.MISSING_CLIENT_PUBLIC_KEY,
        'Client public key is required'
      )
    )
  }

  const clients = await getPairedClients(client)
  const index = clients.findIndex(
    (entry) => entry.publicKey === ed25519PublicKeyB64
  )
  const label =
    typeof browserName === 'string' && browserName.trim()
      ? browserName.trim()
      : index >= 0
        ? clients[index].browserName
        : undefined
  const next = {
    publicKey: ed25519PublicKeyB64,
    pairingState: state,
    ...(label ? { browserName: label } : {})
  }
  if (index >= 0) {
    clients[index] = {
      ...clients[index],
      ...next
    }
  } else {
    clients.push(next)
  }

  await persistPairedClients(client, clients)
}

/**
 * Normalize vault client-data JSON to a list of paired clients.
 * Accepts the current `{ clients: [...] }` shape and the legacy
 * single `{ publicKey, pairingState }` record.
 * @param {unknown} data
 * @returns {{ publicKey: string, pairingState: string }[]}
 */
const parseClientRecords = (data) => {
  if (!data || typeof data !== 'object') return []
  if (Array.isArray(data.clients)) {
    return data.clients.filter(
      (entry) => entry && typeof entry.publicKey === 'string'
    )
  }
  if (typeof data.publicKey === 'string') {
    return [
      {
        publicKey: data.publicKey,
        pairingState: data.pairingState || PAIRING_STATES.PENDING
      }
    ]
  }
  return []
}

/**
 * Helper to get parsed client data from vault
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 */
const getClientData = async (client) => {
  const data = await readEncrypted(client, ENC_KEY_CLIENT_DATA)
  if (!data) return null
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}

/**
 * Load all registered extension clients from the vault.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<{ publicKey: string, pairingState: string }[]>}
 */
export const getPairedClients = async (client) =>
  parseClientRecords(await getClientData(client))

const persistPairedClients = async (client, clients) => {
  await client.encryptionAdd(ENC_KEY_CLIENT_DATA, JSON.stringify({ clients }))
}

/**
 * Load client (extension) Ed25519 public key from vault.
 * When several clients are paired, returns the first confirmed key
 * (legacy callers that still expect a single identity).
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<string|null>}
 */
export const getClientIdentityPublicKey = async (client) => {
  const clients = await getPairedClients(client)
  const confirmed = clients.find(
    (entry) => entry.pairingState === PAIRING_STATES.CONFIRMED
  )
  return confirmed?.publicKey || clients[0]?.publicKey || null
}

/**
 * Load confirmed client public keys from the cache outside the vault.
 * @returns {string[]}
 */
export const getCachedClientIdentityPublicKeys = () => {
  const keys = clientKeyStore.read()
  return Array.isArray(keys)
    ? keys.filter((key) => typeof key === 'string' && key.length > 0)
    : []
}

/**
 * Load client (extension) Ed25519 public key from the cache outside the vault.
 * @returns {string|null}
 */
export const getCachedClientIdentityPublicKey = () =>
  getCachedClientIdentityPublicKeys()[0] || null

const persistCachedClientIdentityPublicKeys = (keys) => {
  clientKeyStore.write(keys)
}

/**
 * Get the current pairing state.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @returns {Promise<string|null>} - PAIRING_STATES.PENDING, PAIRING_STATES.CONFIRMED, or null
 */
export const getClientPairingState = async (client) => {
  const clients = await getPairedClients(client)
  const confirmed = clients.find(
    (entry) => entry.pairingState === PAIRING_STATES.CONFIRMED
  )
  return confirmed?.pairingState || clients[0]?.pairingState || null
}

/**
 * Confirm pairing after extension successfully encrypted its keypair.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @param {string} clientEd25519PublicKeyB64
 */
export const confirmClientPairing = async (
  client,
  clientEd25519PublicKeyB64
) => {
  const clients = await getPairedClients(client)
  const index = clients.findIndex(
    (entry) => entry.publicKey === clientEd25519PublicKeyB64
  )

  if (index < 0) {
    throw new Error(
      createErrorWithCode(
        SecurityErrorCodes.NO_PENDING_PAIRING,
        'No pending pairing found'
      )
    )
  }

  clients[index] = {
    ...clients[index],
    publicKey: clientEd25519PublicKeyB64,
    pairingState: PAIRING_STATES.CONFIRMED
  }

  const cached = getCachedClientIdentityPublicKeys()
  if (!cached.includes(clientEd25519PublicKeyB64)) {
    cached.push(clientEd25519PublicKeyB64)
  }
  persistCachedClientIdentityPublicKeys(cached)

  await persistPairedClients(client, clients)
}

/**
 * Remove one extension client without resetting desktop identity. The pairing
 * code rotates, so whoever typed the old one cannot pair again with it.
 * @param {import('lockwright-lib-vault-core').PearpassVaultClient} client
 * @param {string} clientEd25519PublicKeyB64
 * @returns {Promise<{ publicKey: string, pairingState: string, browserName?: string }[]>}
 */
export const removeClientIdentity = async (
  client,
  clientEd25519PublicKeyB64
) => {
  // Rotate first: if it fails, nothing is removed and the caller can retry.
  // Removing first would leave the old code valid and skip the session close.
  await rotatePairingSecret(client)
  const remaining = (await getPairedClients(client)).filter(
    (entry) => entry.publicKey !== clientEd25519PublicKeyB64
  )
  await persistPairedClients(client, remaining)
  persistCachedClientIdentityPublicKeys(
    getCachedClientIdentityPublicKeys().filter(
      (key) => key !== clientEd25519PublicKeyB64
    )
  )
  return remaining
}
