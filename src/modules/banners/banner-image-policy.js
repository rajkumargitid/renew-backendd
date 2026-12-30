import sharp from 'sharp'
import { detectSafeProductImageSignature } from '../../services/storage/private-storage.js'
import { verifyImageBufferIntegrity } from '../products/product-image-policy.js'
import {
  BANNER_TARGET_MAX_HEIGHT,
  BANNER_TARGET_MAX_WIDTH,
  BANNER_WEBP_QUALITY,
  MAX_BANNER_DECODE_PIXELS,
  MAX_BANNER_DIMENSION,
  MAX_BANNER_UPLOAD_BYTES,
  MIN_BANNER_DIMENSION,
} from './banners.constants.js'

function createBannerImageError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

/**
 * Validates and optimizes an uploaded homepage banner image without enforcing
 * fixed dimensions or aspect ratios. Preserves aspect ratio and never crops.
 */
export async function validateAndOptimizeBannerImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createBannerImageError(422, 'empty_file', 'Uploaded banner image is empty.')
  }
  if (buffer.length > MAX_BANNER_UPLOAD_BYTES) {
    throw createBannerImageError(413, 'file_too_large', 'Banner image must not exceed 10 MB.')
  }

  const detected = detectSafeProductImageSignature(buffer, { maxDimension: MAX_BANNER_DIMENSION })
  if (!detected || !['jpg', 'png', 'webp'].includes(detected.ext)) {
    throw createBannerImageError(
      422,
      'unsupported_image_format',
      'Only valid JPEG, PNG, and WebP banner images are supported.',
    )
  }

  if (!verifyImageBufferIntegrity(buffer, detected)) {
    throw createBannerImageError(422, 'corrupted_image', 'Uploaded banner image appears truncated or corrupted.')
  }

  const expectedFormat = detected.ext === 'jpg' ? 'jpeg' : detected.ext
  let metadata
  try {
    const instance = sharp(buffer, {
      limitInputPixels: MAX_BANNER_DECODE_PIXELS,
      failOn: 'error',
      animated: false,
    })
    metadata = await instance.metadata()
    await instance.clone().raw().toBuffer({ resolveWithObject: true })
  } catch (err) {
    if (err?.status) throw err
    throw createBannerImageError(422, 'invalid_image_payload', 'Uploaded banner image could not be safely decoded.')
  }

  if (!metadata || metadata.format !== expectedFormat) {
    throw createBannerImageError(422, 'image_format_mismatch', 'Image contents do not match the declared format.')
  }
  if (metadata.pages && metadata.pages > 1) {
    throw createBannerImageError(422, 'animated_image_not_supported', 'Animated banner images are not supported.')
  }
  if (
    !metadata.width ||
    !metadata.height ||
    metadata.width < MIN_BANNER_DIMENSION ||
    metadata.height < MIN_BANNER_DIMENSION
  ) {
    throw createBannerImageError(
      422,
      'image_dimensions_too_small',
      `Banner image dimensions must be at least ${MIN_BANNER_DIMENSION}x${MIN_BANNER_DIMENSION} pixels.`,
    )
  }
  if (metadata.width > MAX_BANNER_DIMENSION || metadata.height > MAX_BANNER_DIMENSION) {
    throw createBannerImageError(
      422,
      'image_dimensions_too_large',
      `Banner image dimensions must not exceed ${MAX_BANNER_DIMENSION}x${MAX_BANNER_DIMENSION} pixels.`,
    )
  }

  try {
    const { data: optimizedBuffer, info } = await sharp(buffer, {
      limitInputPixels: MAX_BANNER_DECODE_PIXELS,
      failOn: 'error',
      animated: false,
    })
      .rotate()
      .resize({
        width: BANNER_TARGET_MAX_WIDTH,
        height: BANNER_TARGET_MAX_HEIGHT,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: BANNER_WEBP_QUALITY, effort: 4 })
      .toBuffer({ resolveWithObject: true })

    return {
      originalMimeType: detected.mimeType,
      originalExt: detected.ext,
      originalWidth: metadata.width,
      originalHeight: metadata.height,
      originalSizeBytes: buffer.length,
      optimizedBuffer,
      optimizedMimeType: 'image/webp',
      optimizedWidth: info.width,
      optimizedHeight: info.height,
      optimizedSizeBytes: optimizedBuffer.length,
    }
  } catch {
    throw createBannerImageError(500, 'banner_optimization_failed', 'Unable to optimize banner image.')
  }
}
