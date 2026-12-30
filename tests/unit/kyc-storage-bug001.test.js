import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createPrivateStorage } from '../../src/services/storage/private-storage.js'

const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'ascii')
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
])
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
])
const VALID_HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

describe('BUG-001 Seller KYC Storage & Encryption Safeguards', () => {
  const tempDirs = []

  afterAll(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  })

  it('fails fast in production assertReady when KYC_ENCRYPTION_KEY is missing', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-bug001-'))
    tempDirs.push(tmp)
    const storage = createPrivateStorage({
      rootDir: tmp,
      env: { NODE_ENV: 'production', STORAGE_ROOT_DIR: tmp, KYC_ENCRYPTION_KEY: '' },
    })
    await expect(storage.assertReady({ requireConfiguredInProduction: true })).rejects.toThrow(
      /KYC_ENCRYPTION_KEY/i,
    )
  })

  it('encrypts and decrypts PDF, PNG, and JPEG KYC documents with valid 32-byte key', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-bug001-ok-'))
    tempDirs.push(tmp)
    const storage = createPrivateStorage({
      rootDir: tmp,
      env: { NODE_ENV: 'production', STORAGE_ROOT_DIR: tmp, KYC_ENCRYPTION_KEY: VALID_HEX_KEY },
    })
    await storage.assertReady({ requireConfiguredInProduction: true })

    for (const [ext, buf] of [['pdf', VALID_PDF], ['png', VALID_PNG], ['jpg', VALID_JPEG]]) {
      const key = await storage.saveKycDocument({ sellerId: 42, buffer: buf, ext })
      expect(key).toMatch(new RegExp(`^private/kyc/42/.*\\.${ext}$`))
      const read = await storage.readByPurpose({ purpose: 'seller_kyc', objectKey: key })
      expect(read.encrypted).toBe(true)
      expect(read.buffer.equals(buf)).toBe(true)
    }
  })

  it('rejects empty, oversized, and non-document payloads with controlled 4xx status codes', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-bug001-val-'))
    tempDirs.push(tmp)
    const storage = createPrivateStorage({
      rootDir: tmp,
      env: { NODE_ENV: 'production', STORAGE_ROOT_DIR: tmp, KYC_ENCRYPTION_KEY: VALID_HEX_KEY },
    })

    await expect(storage.saveKycDocument({ sellerId: 1, buffer: Buffer.alloc(0), ext: 'pdf' })).rejects.toMatchObject({
      status: 422,
      code: 'empty_file',
    })
    await expect(storage.saveKycDocument({ sellerId: 1, buffer: Buffer.alloc(2 * 1024 * 1024 + 1, 0x25), ext: 'pdf' })).rejects.toMatchObject({
      status: 413,
      code: 'file_too_large',
    })
    await expect(storage.saveKycDocument({ sellerId: 1, buffer: Buffer.from('plain text'), ext: 'pdf' })).rejects.toMatchObject({
      status: 422,
      code: 'invalid_file_type',
    })
  })
})
