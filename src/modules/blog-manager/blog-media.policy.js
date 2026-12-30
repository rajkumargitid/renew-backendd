import sharp from 'sharp'
import { detectSafeProductImageSignature } from '../../services/storage/private-storage.js'
import { verifyImageBufferIntegrity } from '../products/product-image-policy.js'

export const MAX_BLOG_MEDIA_BYTES = 2 * 1024 * 1024
export const MIN_BLOG_MEDIA_DIMENSION = 100
export const MAX_BLOG_MEDIA_DIMENSION = 4000
export const MAX_BLOG_DECODE_PIXELS = MAX_BLOG_MEDIA_DIMENSION * MAX_BLOG_MEDIA_DIMENSION
export const RECOMMENDED_COVER_WIDTH = 1600
export const RECOMMENDED_COVER_HEIGHT = 900
export const COVER_ASPECT_RATIO = 16 / 9
export const COVER_ASPECT_TOLERANCE = 0.04

function createMediaPolicyError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

export function isRecommendedCoverAspectRatio(width, height) {
  if (!width || !height) return false
  return Math.abs(width / height - COVER_ASPECT_RATIO) <= COVER_ASPECT_TOLERANCE
}

export async function validateAndDecodeBlogMedia(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw createMediaPolicyError(422, 'missing_file', 'Please select an image file to upload.')
  }
  if (buffer.length > MAX_BLOG_MEDIA_BYTES) {
    throw createMediaPolicyError(413, 'file_too_large', 'Blog media image must not exceed 2 MB.')
  }

  const detected = detectSafeProductImageSignature(buffer)
  if (!detected || !['jpg', 'png', 'webp'].includes(detected.ext)) {
    throw createMediaPolicyError(
      422,
      'unsupported_image_format',
      'Only valid JPEG, PNG, and WebP images are supported.',
    )
  }

  if (!verifyImageBufferIntegrity(buffer, detected)) {
    throw createMediaPolicyError(422, 'corrupted_image', 'Uploaded image file appears truncated or corrupted.')
  }

  const expectedFormat = detected.ext === 'jpg' ? 'jpeg' : detected.ext
  let metadata
  try {
    const instance = sharp(buffer, {
      limitInputPixels: MAX_BLOG_DECODE_PIXELS,
      failOn: 'error',
      animated: false,
    })
    metadata = await instance.metadata()
    // Perform a bounded pixel decode pass to ensure full image integrity
    await instance.clone().raw().toBuffer({ resolveWithObject: true })
  } catch (err) {
    if (err?.status) throw err
    throw createMediaPolicyError(422, 'invalid_image_payload', 'Uploaded image could not be safely decoded.')
  }

  if (!metadata || metadata.format !== expectedFormat) {
    throw createMediaPolicyError(422, 'image_format_mismatch', 'Image contents do not match the declared signature.')
  }
  if (metadata.pages && metadata.pages > 1) {
    throw createMediaPolicyError(422, 'animated_image_not_supported', 'Animated images are not supported.')
  }
  if (
    !metadata.width ||
    !metadata.height ||
    metadata.width < MIN_BLOG_MEDIA_DIMENSION ||
    metadata.height < MIN_BLOG_MEDIA_DIMENSION
  ) {
    throw createMediaPolicyError(
      422,
      'image_dimensions_too_small',
      `Image dimensions must be at least ${MIN_BLOG_MEDIA_DIMENSION}x${MIN_BLOG_MEDIA_DIMENSION} pixels.`,
    )
  }
  if (metadata.width > MAX_BLOG_MEDIA_DIMENSION || metadata.height > MAX_BLOG_MEDIA_DIMENSION) {
    throw createMediaPolicyError(
      422,
      'image_dimensions_too_large',
      `Image dimensions must not exceed ${MAX_BLOG_MEDIA_DIMENSION}x${MAX_BLOG_MEDIA_DIMENSION} pixels.`,
    )
  }

  return {
    mimeType: detected.mimeType,
    ext: detected.ext,
    sizeBytes: buffer.length,
    width: metadata.width,
    height: metadata.height,
    recommendedAspectRatioMatch: isRecommendedCoverAspectRatio(metadata.width, metadata.height),
    meetsRecommendedCoverDimensions:
      metadata.width >= RECOMMENDED_COVER_WIDTH && metadata.height >= RECOMMENDED_COVER_HEIGHT,
  }
}
