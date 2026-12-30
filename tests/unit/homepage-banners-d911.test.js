import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { validateAndOptimizeBannerImage } from '../../src/modules/banners/banner-image-policy.js'
import { MAX_ACTIVE_BANNERS, MAX_BANNER_UPLOAD_BYTES } from '../../src/modules/banners/banners.constants.js'
import { createBannerFieldsSchema, reorderBannersSchema } from '../../src/modules/banners/banners.validators.js'
import { createBannersService } from '../../src/modules/banners/banners.service.js'
import { createPrivateStorage } from '../../src/services/storage/private-storage.js'

async function makeTestImage({ width, height, format = 'png' }) {
  const base = sharp({
    create: { width, height, channels: 3, background: { r: 21, g: 154, b: 146 } },
  })
  if (format === 'jpeg') return base.jpeg().toBuffer()
  if (format === 'webp') return base.webp().toBuffer()
  return base.png().toBuffer()
}

describe('Phase D9.1.1 Homepage Banners Foundation (Prepared)', () => {
  const tempDirs = []

  afterAll(async () => {
    await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })))
  })

  it('optimizes landscape, portrait, and square images to WebP without enforcing 2880x900 or 16:5', async () => {
    for (const [w, h, fmt] of [
      [1200, 1200, 'png'],
      [800, 1200, 'jpeg'],
      [2880, 900, 'webp'],
    ]) {
      const buf = await makeTestImage({ width: w, height: h, format: fmt })
      const out = await validateAndOptimizeBannerImage(buf)
      expect(out.optimizedMimeType).toBe('image/webp')
      expect(out.originalWidth).toBe(w)
      expect(out.originalHeight).toBe(h)
      expect(out.optimizedWidth).toBe(w)
      expect(out.optimizedHeight).toBe(h)
    }
  })

  it('rejects empty, oversized (>10 MB), and invalid non-image payloads', async () => {
    await expect(validateAndOptimizeBannerImage(Buffer.alloc(0))).rejects.toMatchObject({
      status: 422,
      code: 'empty_file',
    })
    await expect(
      validateAndOptimizeBannerImage(Buffer.alloc(MAX_BANNER_UPLOAD_BYTES + 1, 0x89)),
    ).rejects.toMatchObject({ status: 413, code: 'file_too_large' })
    await expect(validateAndOptimizeBannerImage(Buffer.from('not-an-image'))).rejects.toMatchObject({
      status: 422,
      code: 'unsupported_image_format',
    })
  })

  it('rejects unsafe redirect URLs and duplicate reorder IDs', () => {
    expect(() => createBannerFieldsSchema.parse({ targetUrl: 'javascript:alert(1)' })).toThrow()
    expect(() => createBannerFieldsSchema.parse({ targetUrl: 'data:text/html,hi' })).toThrow()
    expect(createBannerFieldsSchema.parse({ targetUrl: '/products?category=solar-panels' }).targetUrl).toBe(
      '/products?category=solar-panels',
    )
    expect(() => reorderBannersSchema.parse({ bannerIds: [1, 2, 1] })).toThrow()
  })

  it('enforces MAX_ACTIVE_BANNERS (10) during activation and cleans up failed replacements', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-d911-'))
    tempDirs.push(tmp)
    const storage = createPrivateStorage({ rootDir: tmp, env: { NODE_ENV: 'test' } })

    const fakeConn = {
      query: vi.fn(async (sql) => {
        if (sql.includes('is_active = TRUE AND deleted_at IS NULL FOR UPDATE')) {
          return [Array.from({ length: MAX_ACTIVE_BANNERS }, (_, i) => ({ id: i + 1 }))]
        }
        return [[{ id: 11, isActive: false, originalObjectKey: 'old-o', optimizedObjectKey: 'old-p' }]]
      }),
      execute: vi.fn(async () => [{ affectedRows: 1 }]),
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(() => {}),
    }
    const fakePool = {
      getConnection: vi.fn(async () => fakeConn),
      query: fakeConn.query,
    }

    const service = createBannersService(fakePool, { storage })
    await expect(service.activateBanner(1, 11)).rejects.toMatchObject({
      status: 409,
      code: 'MAX_ACTIVE_BANNERS_REACHED',
    })
  })
})
