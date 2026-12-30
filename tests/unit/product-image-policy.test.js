import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import {
  MAX_PRODUCT_IMAGE_BYTES,
  MIN_RECOMMENDED_IMAGE_BYTES,
  validatePrimaryDesignation,
  validateProductImageCandidate,
  verifyImageBufferIntegrity,
} from '../../src/modules/products/product-image-policy.js'

async function makePng(width, height, { includeIend = true, padBytes = 0 } = {}) {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 242, g: 245, b: 240 },
    },
  })
    .png()
    .toBuffer()

  if (!includeIend) {
    return buf.subarray(0, buf.length - 12)
  }
  if (padBytes > 0) {
    // Append a valid PNG tEXt chunk before IEND so libvips decodes cleanly while hitting target size
    const textData = Buffer.concat([Buffer.from('comment\0'), Buffer.alloc(padBytes, 0x61)])
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32BE(textData.length, 0)
    const typeBuf = Buffer.from('tEXt')
    const crcBuf = Buffer.alloc(4)
    const iend = buf.subarray(buf.length - 12)
    return Buffer.concat([buf.subarray(0, buf.length - 12), lenBuf, typeBuf, textData, crcBuf, iend])
  }
  return buf
}

describe('Phase 3/4 product image policy validation with full decode', () => {
  it('accepts valid primary 1:1 >=1000x1000 PNG and flags <50KB as warning only', async () => {
    const smallPrimary = await makePng(1000, 1000)
    const res = await validateProductImageCandidate({ buffer: smallPrimary, isPrimary: true })
    expect(res.width).toBe(1000)
    expect(res.height).toBe(1000)
    expect(res.mimeType).toBe('image/png')
    expect(res.sizeWarning).toBe(true)

    const idealPrimary = await makePng(1600, 1600, { padBytes: MIN_RECOMMENDED_IMAGE_BYTES })
    const res2 = await validateProductImageCandidate({ buffer: idealPrimary, isPrimary: true })
    expect(res2.sizeWarning).toBe(false)
  })

  it('rejects primary image below 1000x1000 or non-1:1 aspect ratio', async () => {
    await expect(validateProductImageCandidate({ buffer: await makePng(900, 900), isPrimary: true })).rejects.toThrow(/1000×1000/)
    await expect(validateProductImageCandidate({ buffer: await makePng(1200, 1000), isPrimary: true })).rejects.toThrow(/1:1/)
  })

  it('accepts additional images in 1:1, 4:3, and 3:4 ratios >=800px and rejects invalid ratios/sizes', async () => {
    expect((await validateProductImageCandidate({ buffer: await makePng(800, 800), isPrimary: false })).width).toBe(800)
    expect((await validateProductImageCandidate({ buffer: await makePng(1200, 900), isPrimary: false })).width).toBe(1200)
    expect((await validateProductImageCandidate({ buffer: await makePng(900, 1200), isPrimary: false })).height).toBe(1200)

    await expect(validateProductImageCandidate({ buffer: await makePng(799, 799), isPrimary: false })).rejects.toThrow(/800×800/)
    await expect(validateProductImageCandidate({ buffer: await makePng(1600, 900), isPrimary: false })).rejects.toThrow(/1:1, 4:3, or 3:4/)
    await expect(validateProductImageCandidate({ buffer: await makePng(4001, 4001), isPrimary: false })).rejects.toThrow(/4000×4000|valid, uncorrupted/)
  })

  it('rejects oversized >1,500,000 byte files and corrupted/truncated images', async () => {
    const oversized = Buffer.alloc(MAX_PRODUCT_IMAGE_BYTES + 1, 0)
    await expect(validateProductImageCandidate({ buffer: oversized, isPrimary: false })).rejects.toThrow(/1,500,000/)

    const truncatedPng = await makePng(1000, 1000, { includeIend: false })
    expect(verifyImageBufferIntegrity(truncatedPng, { ext: 'png' })).toBe(false)
    await expect(validateProductImageCandidate({ buffer: truncatedPng, isPrimary: true })).rejects.toThrow(/uncorrupted/)
  })

  it('rejects animated WebP images and validates primary designation switches', async () => {
    const frame1 = await sharp({
      create: { width: 1000, height: 1000, channels: 3, background: { r: 10, g: 120, b: 100 } },
    }).png().toBuffer()
    const frame2 = await sharp({
      create: { width: 1000, height: 1000, channels: 3, background: { r: 20, g: 130, b: 110 } },
    }).png().toBuffer()
    const animatedWebp = await sharp([frame1, frame2], { join: { animated: true } }).webp().toBuffer()
    await expect(validateProductImageCandidate({ buffer: animatedWebp, isPrimary: true })).rejects.toThrow(/Animated/i)

    expect(() => validatePrimaryDesignation({ width: 1200, height: 1000 })).toThrow(/1:1/)
    expect(() => validatePrimaryDesignation({ width: 800, height: 800 })).toThrow(/1000×1000/)
    expect(() => validatePrimaryDesignation({ width: 1000, height: 1000 })).not.toThrow()
  })
})
