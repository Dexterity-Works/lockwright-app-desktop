import { EncryptionHandlers } from './EncryptionHandlers'

describe('EncryptionHandlers', () => {
  let clientMock
  let handlers
  let emit

  beforeEach(() => {
    clientMock = {
      encryptionGetStatus: jest.fn(),
      encryptionGet: jest.fn(),
      encryptionAdd: jest.fn(),
      getMasterPasswordStatus: jest.fn()
    }
    emit = jest.fn()
    handlers = new EncryptionHandlers(clientMock, { emit })
  })

  it('allows masterPassword over encryptionGet and encryptionAdd', async () => {
    clientMock.encryptionGet.mockResolvedValueOnce({ salt: 's' })
    await expect(
      handlers.encryptionGet({ key: 'masterPassword' })
    ).resolves.toEqual({ salt: 's' })
    expect(clientMock.encryptionGet).toHaveBeenCalledWith('masterPassword')

    clientMock.encryptionAdd.mockResolvedValueOnce(undefined)
    await expect(
      handlers.encryptionAdd({ key: 'masterPassword', data: { salt: 's2' } })
    ).resolves.toEqual({ success: true })
    expect(clientMock.encryptionAdd).toHaveBeenCalledWith('masterPassword', {
      salt: 's2'
    })
  })

  it.each([
    'nm.identity.ed25519',
    'nm.identity.x25519',
    'nm.identity.pairingSecret',
    'nm.client.data',
    '',
    undefined
  ])(
    'rejects forbidden key %p on encryptionGet and encryptionAdd',
    async (key) => {
      await expect(handlers.encryptionGet({ key })).rejects.toThrow(
        'FORBIDDEN_ENCRYPTION_KEY'
      )
      await expect(
        handlers.encryptionAdd({ key, data: { forged: true } })
      ).rejects.toThrow('FORBIDDEN_ENCRYPTION_KEY')
      expect(clientMock.encryptionGet).not.toHaveBeenCalled()
      expect(clientMock.encryptionAdd).not.toHaveBeenCalled()
    }
  )

  it('emits extension-lock only when the master password is locked out', async () => {
    clientMock.getMasterPasswordStatus.mockResolvedValueOnce({
      isLocked: false
    })
    await handlers.getMasterPasswordStatus()
    expect(emit).not.toHaveBeenCalled()

    clientMock.getMasterPasswordStatus.mockResolvedValueOnce({
      isLocked: true
    })
    await expect(handlers.getMasterPasswordStatus()).resolves.toEqual({
      isLocked: true
    })
    expect(emit).toHaveBeenCalledWith('extension-lock')
  })

  it('should call client.encryptionGetStatus and return its result', async () => {
    const status = { enabled: true }
    clientMock.encryptionGetStatus.mockResolvedValue(status)

    const result = await handlers.encryptionGetStatus()

    expect(clientMock.encryptionGetStatus).toHaveBeenCalledTimes(1)
    expect(result).toBe(status)
  })

  it('should propagate errors from client.encryptionGetStatus', async () => {
    const error = new Error('Failed to get status')
    clientMock.encryptionGetStatus.mockRejectedValue(error)

    await expect(handlers.encryptionGetStatus()).rejects.toThrow(
      'Failed to get status'
    )
  })
})
