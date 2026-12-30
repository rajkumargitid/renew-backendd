import sharp from 'sharp'
import { detectSafeProductImageSignature } from '../../services/storage/private-storage.js'

export const MIN_PRODUCT_IMAGES = 2
export const MAX_PRODUCT_IMAGES = 5
export const MAX_PRODUCT_IMAGE_BYTES = 1_500_000
export const MAX_PRODUCT_TOTAL_IMAGE_BYTES = 7_500_000
export const MIN_RECOMMENDED_IMAGE_BYTES = 50_000

export const PRIMARY_MIN_DIMENSION = 1000
export const ADDITIONAL_MIN_DIMENSION = 800
export const MAX_IMAGE_DIMENSION = 4000
export const MAX_DECODE_PIXELS = MAX_IMAGE_DIMENSION * MAX_IMAGE_DIMENSION
export const ASPECT_RATIO_TOLERANCE = 0.03

export const IMAGE_REJECTION_REASONS = [
  'Blurry or pixelated image',
  'Incorrect product image',
  'Incorrect product category',
  'Poor lighting',
  'Unsuitable background',
  'Product is excessively cropped',
  'Unauthorized watermark',
  'Promotional content',
  'Misleading product information',
  'Duplicate image',
  'Brand or model mismatch',
  'Other',
]

const ALLOWED_ADDITIONAL_RATIOS = [
  { label: '1:1', value: 1 },
  { label: '4:3', value: 4 / 3 },
  { label: '3:4', value: 3 / 4 },
]

function matchesAspectRatio(width, height, targetRatio) {
  if (!width || !height) return false
  const actual = width / height
  return Math.abs(actual - targetRatio) <= ASPECT_RATIO_TOLERANCE
}

export function isPrimaryAspectRatioValid(width, height) {
  return matchesAspectRatio(width, height, 1)
}

export function isAdditionalAspectRatioValid(width, height) {
  return ALLOWED_ADDITIONAL_RATIOS.some((r) => matchesAspectRatio(width, height, r.value))
}

export function verifyImageBufferIntegrity(buffer, detected) {
  if (!Buffer.isBuffer(buffer) || !detected) return false
  if (detected.ext === 'png') {
    // Must contain IEND chunk marker (not truncated)
    return buffer.includes(Buffer.from('IEND'))
  }
  if (detected.ext === 'jpg') {
    // Must end with JPEG EOI marker FF D9 (allowing trailing padding bytes)
    const tail = buffer.subarray(Math.max(0, buffer.length - 16))
    for (let i = tail.length - 2; i >= 0; i -= 1) {
      if (tail[i] === 0xff && tail[i + 1] === 0xd9) return true
    }
    return false
  }
  if (detected.ext === 'webp') {
    if (buffer.length < 12) return false
    const riffSize = buffer.readUInt32LE(4)
    return riffSize >= 4 && riffSize + 8 <= buffer.length + 1
  }
  return false
}

function createPolicyError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

export async function decodeAndVerifyProductImage(buffer, detected) {
  if (!Buffer.isBuffer(buffer) || !detected) return null
  const expectedFormat = detected.ext === 'jpg' ? 'jpeg' : detected.ext
  try {
    const instance = sharp(buffer, {
      limitInputPixels: MAX_DECODE_PIXELS,
      failOn: 'error',
      animated: false,
    })
    const metadata = await instance.metadata()
    if (!metadata || metadata.format !== expectedFormat) {
      return null
    }
    if (metadata.pages && metadata.pages > 1) {
      throw createPolicyError(422, 'animated_image_not_supported', 'Animated product images are not allowed.')
    }
    if (!metadata.width || !metadata.height) {
      return null
    }
    if (metadata.width > MAX_IMAGE_DIMENSION || metadata.height > MAX_IMAGE_DIMENSION) {
      throw createPolicyError(
        422,
        'invalid_image_dimensions',
        `Image dimensions (${metadata.width}×${metadata.height}) exceed maximum allowed ${MAX_IMAGE_DIMENSION}×${MAX_IMAGE_DIMENSION} px.`,
      )
    }
    // Full raster decode with bounded memory via libvips stats()
    await sharp(buffer, {
      limitInputPixels: MAX_DECODE_PIXELS,
      failOn: 'error',
      animated: false,
    }).stats()
    return {
      width: metadata.width,
      height: metadata.height,
      format: metadata.format,
    }
  } catch (err) {
    if (err?.status && err?.code) throw err
    return null
  }
}

export async function validateProductImageCandidate({ buffer, isPrimary = false }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createPolicyError(422, 'missing_file', 'Please select a valid image file to upload.')
  }
  if (buffer.length > MAX_PRODUCT_IMAGE_BYTES) {
    throw createPolicyError(413, 'file_too_large', 'Product image must not exceed 1.5 MB (1,500,000 bytes).')
  }

  const detected = detectSafeProductImageSignature(buffer)
  if (!detected || !verifyImageBufferIntegrity(buffer, detected)) {
    throw createPolicyError(
      422,
      'invalid_image_file',
      'Image must be a valid, uncorrupted JPG, JPEG, PNG, or WebP file.',
    )
  }

  const decoded = await decodeAndVerifyProductImage(buffer, detected)
  if (!decoded) {
    throw createPolicyError(
      422,
      'invalid_image_file',
      'Image file could not be decoded cleanly and may be corrupted or malformed.',
    )
  }

  const { mimeType, ext } = detected
  const { width, height } = decoded
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw createPolicyError(
      422,
      'invalid_image_dimensions',
      `Image dimensions (${width}×${height}) exceed maximum allowed ${MAX_IMAGE_DIMENSION}×${MAX_IMAGE_DIMENSION} px.`,
    )
  }

  if (isPrimary) {
    if (width < PRIMARY_MIN_DIMENSION || height < PRIMARY_MIN_DIMENSION) {
      throw createPolicyError(
        422,
        'invalid_primary_image',
        `Primary image must be at least ${PRIMARY_MIN_DIMENSION}×${PRIMARY_MIN_DIMENSION} px (received ${width}×${height}).`,
      )
    }
    if (!isPrimaryAspectRatioValid(width, height)) {
      throw createPolicyError(
        422,
        'invalid_aspect_ratio',
        `Primary image must have a 1:1 square aspect ratio (received ${width}×${height}).`,
      )
    }
  } else {
    if (width < ADDITIONAL_MIN_DIMENSION || height < ADDITIONAL_MIN_DIMENSION) {
      throw createPolicyError(
        422,
        'invalid_image_dimensions',
        `Additional images must be at least ${ADDITIONAL_MIN_DIMENSION}×${ADDITIONAL_MIN_DIMENSION} px (received ${width}×${height}).`,
      )
    }
    if (!isAdditionalAspectRatioValid(width, height)) {
      throw createPolicyError(
        422,
        'invalid_aspect_ratio',
        `Additional images must use a 1:1, 4:3, or 3:4 aspect ratio (received ${width}×${height}).`,
      )
    }
  }

  return {
    mimeType,
    ext,
    width,
    height,
    sizeBytes: buffer.length,
    sizeWarning: buffer.length < MIN_RECOMMENDED_IMAGE_BYTES,
  }
}

export function validatePrimaryDesignation(image) {
  if (!image) {
    throw createPolicyError(404, 'image_not_found', 'Product image not found.')
  }
  if (image.width && image.height) {
    if (image.width < PRIMARY_MIN_DIMENSION || image.height < PRIMARY_MIN_DIMENSION) {
      throw createPolicyError(
        422,
        'invalid_primary_image',
        `Primary image must be at least ${PRIMARY_MIN_DIMENSION}×${PRIMARY_MIN_DIMENSION} px (image is ${image.width}×${image.height}).`,
      )
    }
    if (!isPrimaryAspectRatioValid(image.width, image.height)) {
      throw createPolicyError(
        422,
        'invalid_aspect_ratio',
        `Primary image must have a 1:1 square aspect ratio (image is ${image.width}×${image.height}).`,
      )
    }
  }
}
