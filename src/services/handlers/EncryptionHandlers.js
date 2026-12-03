import { stringToBuffer } from 'lockwright-lib-vault/src/utils/buffer'

import { SecurityErrorCodes } from '../../constants/securityErrors.js'
import { HANDLER_EVENTS } from '../../constants/services'
import { createErrorWithCode } from '../../utils/createErrorWithCode.js'
import { logger } from '../../utils/logger'

// Only vault-bootstrap keys are reachable over extension IPC; internal desktop
// keys (nm.identity.*, nm.client.data, etc.) stay off-limits to IPC callers.
const ALLOWED_ENCRYPTION_KEYS = new Set(['masterPassword'])

const assertAllowedEncryptionKey = (key) => {
  if (typeof key !== 'string' || !ALLOWED_ENCRYPTION_KEYS.has(key)) {
    throw new Error(
      createErrorWithCode(
        SecurityErrorCodes.FORBIDDEN_ENCRYPTION_KEY,
        'Encryption key is not accessible over IPC'
      )
    )
  }
}

/**
 * Handles encryption-related IPC operations
 */
export class EncryptionHandlers {
  /**
   * @param {object} client
   * @param {{ emit: (type: string, payload?: object) => void }} deps
   */
  constructor(client, { emit }) {
    this.client = client
    this.emit = emit
  }

  async encryptionInit() {
    await this.client.encryptionInit()
    return { initialized: true }
  }

  async encryptionGetStatus() {
    return await this.client.encryptionGetStatus()
  }

  async encryptionGet(params) {
    assertAllowedEncryptionKey(params?.key)
    const result = await this.client.encryptionGet(params.key)
    logger.debug('ENCRYPTION-HANDLER', `encryptionGet for key: ${params.key}`)
    return result
  }

  async encryptionAdd(params) {
    assertAllowedEncryptionKey(params?.key)
    await this.client.encryptionAdd(params.key, params.data)
    return { success: true }
  }

  async hashPassword(params) {
    return await this.client.hashPassword(params.password)
  }

  async encryptVaultKeyWithHashedPassword(params) {
    return await this.client.encryptVaultKeyWithHashedPassword(
      params.hashedPassword
    )
  }

  async encryptVaultWithKey(params) {
    return await this.client.encryptVaultWithKey(
      params.hashedPassword,
      params.key
    )
  }

  async getDecryptionKey(params) {
    logger.info('ENCRYPTION-HANDLER', `Getting decryption key`)
    const result = await this.client.getDecryptionKey({
      salt: params.salt,
      password: params.password
    })
    logger.info('ENCRYPTION-HANDLER', `Decryption key obtained`)
    return result
  }

  async decryptVaultKey(params) {
    logger.debug('ENCRYPTION-HANDLER', `Decrypting vault key`)
    const result = await this.client.decryptVaultKey({
      ciphertext: params.ciphertext,
      nonce: params.nonce,
      hashedPassword: params.hashedPassword
    })

    return result
  }

  async recordFailedMasterPassword() {
    logger.info('ENCRYPTION-HANDLER', `Recording failed attempt`)
    return await this.client.recordFailedMasterPassword()
  }

  async getMasterPasswordStatus() {
    const status = await this.client.getMasterPasswordStatus()

    if (status?.isLocked) {
      this.emit(HANDLER_EVENTS.extensionLock)
    }

    return status
  }

  async resetFailedAttempts() {
    logger.info('ENCRYPTION-HANDLER', `Resetting failed attempts`)
    return await this.client.resetFailedAttempts()
  }

  async initWithPassword(params) {
    logger.info('ENCRYPTION-HANDLER', `Initializing with password`)
    if (!params.password) {
      throw new Error('Password is required')
    }
    const result = await this.client.initWithPassword(
      stringToBuffer(params.password)
    )
    logger.info('ENCRYPTION-HANDLER', `Initialized with password`)
    return result
  }
}
