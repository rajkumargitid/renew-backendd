import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'
import request from 'supertest'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { validateProductImageCandidate } from '../../src/modules/products/product-image-policy.js'
import { createPrivateStorage } from '../../src/services/storage/private-storage.js'

const ORIGIN = 'http://127.0.0.1:5173'
const SELLER_TOKEN = 'f'.repeat(64)
const SELLER_COOKIE = `aminoweb_sid=${SELLER_TOKEN}`

async function makeImage({ width, height, format = 'png' }) {
  const img = sharp({
    create: { width, height, channels: 3, background: { r: 21, g: 154, b: 146 } },
  })
  if (format === 'jpeg') return img.jpeg({ quality: 90 }).toBuffer()
  if (format === 'webp') return img.webp({ quality: 90 }).toBuffer()
  return img.png().toBuffer()
}

describe('BUG-003 Product Image Policy & Multipart Upload Reproduction', () => {
  const tempDirs = []

  afterAll(async () => {
    await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })))
  })

  it('validates all 14 synthetic fixtures against the approved product image policy', async () => {
    // 1–3. Valid 1600x1600 JPEG, PNG, WebP
    for (const fmt of ['jpeg', 'png', 'webp']) {
      const buf = await makeImage({ width: 1600, height: 1600, format: fmt })
      const res = await validateProductImageCandidate({ buffer: buf, isPrimary: true })
      expect(res.width).toBe(1600)
      expect(res.height).toBe(1600)
    }

    // 4. Valid primary 1000x1000 (also < 50 KB solid PNG triggers sizeWarning: true without rejection)
    const primary1000 = await makeImage({ width: 1000, height: 1000, format: 'png' })
    const primaryRes = await validateProductImageCandidate({ buffer: primary1000, isPrimary: true })
    expect(primaryRes.width).toBe(1000)
    expect(primaryRes.sizeWarning).toBe(primary1000.length < 50_000)

    // 5–6. Valid additional 4:3 (1200x900) and 3:4 (900x1200)
    const add43 = await makeImage({ width: 1200, height: 900, format: 'jpeg' })
    expect((await validateProductImageCandidate({ buffer: add43, isPrimary: false })).width).toBe(1200)

    const add34 = await makeImage({ width: 900, height: 1200, format: 'webp' })
    expect((await validateProductImageCandidate({ buffer: add34, isPrimary: false })).height).toBe(1200)

    // 7. Below minimum resolution (700x700 additional, 900x900 primary)
    const tooSmallAdd = await makeImage({ width: 700, height: 700 })
    await expect(validateProductImageCandidate({ buffer: tooSmallAdd, isPrimary: false })).rejects.toMatchObject({
      status: 422,
      code: 'invalid_image_dimensions',
    })
    const tooSmallPrimary = await makeImage({ width: 900, height: 900 })
    await expect(validateProductImageCandidate({ buffer: tooSmallPrimary, isPrimary: true })).rejects.toMatchObject({
      status: 422,
      code: 'invalid_primary_image',
    })

    // 8. Above maximum resolution (4100x4100)
    const tooLargeDim = await makeImage({ width: 4100, height: 4100 })
    await expect(validateProductImageCandidate({ buffer: tooLargeDim, isPrimary: true })).rejects.toMatchObject({
      status: 422,
    })

    // 9. Exceeding 1.5 MB
    await expect(
      validateProductImageCandidate({ buffer: Buffer.alloc(1_500_001, 0x89), isPrimary: true }),
    ).rejects.toMatchObject({ status: 413, code: 'file_too_large' })

    // 11. Invalid aspect ratio (16:9 = 1600x900 for additional, 1600x1000 for primary)
    const badRatioAdd = await makeImage({ width: 1600, height: 900 })
    await expect(validateProductImageCandidate({ buffer: badRatioAdd, isPrimary: false })).rejects.toMatchObject({
      status: 422,
      code: 'invalid_aspect_ratio',
    })
    const badRatioPrimary = await makeImage({ width: 1600, height: 1000 })
    await expect(validateProductImageCandidate({ buffer: badRatioPrimary, isPrimary: true })).rejects.toMatchObject({
      status: 422,
      code: 'invalid_aspect_ratio',
    })

    // 12. Corrupted image
    await expect(
      validateProductImageCandidate({ buffer: primary1000.subarray(0, 40), isPrimary: true }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_image_file' })

    // 13. Empty file
    await expect(validateProductImageCandidate({ buffer: Buffer.alloc(0), isPrimary: true })).rejects.toMatchObject({
      status: 422,
      code: 'missing_file',
    })

    // 14. Unsupported format
    await expect(
      validateProductImageCandidate({ buffer: Buffer.from('GIF89a..........'), isPrimary: true }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_image_file' })
  })

  it('reproduces 422 on non-square first upload and succeeds on compliant 1:1 + 4:3 multipart uploads without orphan files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-bug003-'))
    tempDirs.push(tmp)
    const storage = createPrivateStorage({ rootDir: tmp, env: { NODE_ENV: 'test' } })
    const tokenHash = crypto.createHash('sha256').update(SELLER_TOKEN).digest('hex')

    const imagesStore = []
    let nextImageId = 1

    const conn = {
      beginTransaction: vi.fn(async () => {}),
      commit: vi.fn(async () => {}),
      rollback: vi.fn(async () => {}),
      release: vi.fn(() => {}),
      query: vi.fn(async (sql) => {
        if (sql.includes('FROM products p') && sql.includes('FOR UPDATE')) {
          return [[{ id: 58, sellerId: 7, categoryId: 1, title: 'Solar Kit 58', status: 'draft', publishedAt: null }]]
        }
        if (sql.includes('FROM product_images')) {
          return [imagesStore]
        }
        return [[]]
      }),
      execute: vi.fn(async (sql, params) => {
        if (sql.includes('INSERT INTO product_images')) {
          const id = nextImageId++
          imagesStore.push({
            id,
            productId: 58,
            objectKey: params[1],
            altText: params[2],
            sortOrder: params[3],
            status: 'pending',
            isPrimary: Boolean(params[4]),
            version: 1,
            sizeBytes: params[7],
            width: params[8],
            height: params[9],
          })
          return [{ insertId: id, affectedRows: 1 }]
        }
        return [{ affectedRows: 1 }]
      }),
    }

    const pool = {
      getConnection: vi.fn(async () => conn),
      query: vi.fn(async (sql, params) => {
        if (sql.includes('FROM sessions s') && params?.[0] === tokenHash) {
          return [[{
            sessionId: 1,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            userId: 10,
            email: 'seller58@example.com',
            fullName: 'Seller 58',
            role: 'seller',
            status: 'active',
            userStatus: 'active',
            sellerProfileId: 7,
            sellerId: 7,
            storeName: 'Store 7',
            kycStatus: 'approved',
          }]]
        }
        if (sql.includes('FROM seller_profiles')) {
          return [[{ id: 7, userId: 10, storeName: 'Store 7', kycStatus: 'approved' }]]
        }
        if (sql.includes('FROM products p')) {
          return [[{ id: 58, sellerId: 7, categoryId: 1, title: 'Solar Kit 58', status: 'draft', pricePaise: 10000 }]]
        }
        if (sql.includes('FROM product_specifications')) return [[]]
        if (sql.includes('FROM product_images')) return [imagesStore]
        if (sql.includes('FROM product_subsidies')) return [[]]
        if (sql.includes('FROM seller_categories')) return [[{ id: 1 }]]
        if (sql.includes('FROM categories')) return [[{ id: 1, active: 1 }]]
        return [[]]
      }),
      execute: vi.fn(async () => [{ affectedRows: 1 }]),
    }

    const app = createApp({ pool, storage, appOrigin: ORIGIN })

    // Non-square 1600x1000 as first image (even with isPrimary='false') -> HTTP 422 invalid_aspect_ratio, 0 orphan files
    const badFirst = await makeImage({ width: 1600, height: 1000, format: 'jpeg' })
    const res422 = await request(app)
      .post('/api/v1/seller/products/58/images')
      .set('Origin', ORIGIN)
      .set('Cookie', SELLER_COOKIE)
      .field('altText', '')
      .field('isPrimary', 'false')
      .attach('file', badFirst, { filename: 'wide.jpg', contentType: 'image/jpeg' })

    expect(res422.status).toBe(422)
    expect(res422.body.error.code).toBe('invalid_aspect_ratio')
    expect(imagesStore).toHaveLength(0)

    // Compliant 1000x1000 first image -> HTTP 201, promoted to isPrimary=true & status='pending'
    const goodFirst = await makeImage({ width: 1000, height: 1000, format: 'png' })
    const res201Primary = await request(app)
      .post('/api/v1/seller/products/58/images')
      .set('Origin', ORIGIN)
      .set('Cookie', SELLER_COOKIE)
      .field('isPrimary', 'false')
      .attach('file', goodFirst, { filename: 'primary.png', contentType: 'image/png' })

    expect(res201Primary.status).toBe(201)
    expect(imagesStore).toHaveLength(1)
    expect(imagesStore[0].isPrimary).toBe(true)
    expect(imagesStore[0].status).toBe('pending')

    // Compliant 4:3 additional image (1200x900) -> HTTP 201
    const goodAdd = await makeImage({ width: 1200, height: 900, format: 'webp' })
    const res201Add = await request(app)
      .post('/api/v1/seller/products/58/images')
      .set('Origin', ORIGIN)
      .set('Cookie', SELLER_COOKIE)
      .field('altText', 'Side angle')
      .field('isPrimary', 'false')
      .attach('file', goodAdd, { filename: 'side.webp', contentType: 'image/webp' })

    expect(res201Add.status).toBe(201)
    expect(imagesStore).toHaveLength(2)
  })
})
