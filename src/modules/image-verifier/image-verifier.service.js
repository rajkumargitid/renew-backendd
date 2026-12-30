import { createTransactionalEmailService, isTransactionalEmailEnabled } from '../../services/email/index.js'
import { detectSafeProductImageSignature } from '../../services/storage/private-storage.js'
import { recordAuditLog } from '../audit/audit.repository.js'
import { createNotification } from '../notifications/notifications.repository.js'
import { IMAGE_REJECTION_REASONS, validateProductImageCandidate } from '../products/product-image-policy.js'
import { findProductRowById } from '../products/products.repository.js'
import {
  findVerifierImageDetail,
  getVerifierDashboardMetrics,
  insertImageModerationEvent,
  listModerationHistoryPaginated,
  listVerifierFilterOptions,
  listVerifierImagesPaginated,
} from './image-verifier.repository.js'

function createError(status, code, publicMessage, details) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  if (details) err.details = details
  return err
}

async function withTransaction(pool, work) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const result = await work(conn)
    await conn.commit()
    return result
  } catch (err) {
    await conn.rollback()
    throw err
  } finally {
    conn.release()
  }
}

function buildMetadataSnapshot(image) {
  return {
    mimeType: image.mimeType,
    sizeBytes: image.sizeBytes,
    width: image.width,
    height: image.height,
    aspectRatio: image.aspectRatio,
    isPrimary: image.isPrimary,
    sizeWarning: image.sizeWarning,
    altText: image.altText,
  }
}

export function createImageVerifierService(pool, { storage, env = process.env, emailService = null }) {
  const activeEmailService = emailService || createTransactionalEmailService({ env })
  return {
    async getDashboard(auth) {
      const [metrics, filterOptions] = await Promise.all([
        getVerifierDashboardMetrics(pool, auth.user.id),
        listVerifierFilterOptions(pool),
      ])
      return {
        ...metrics,
        rejectionReasons: IMAGE_REJECTION_REASONS,
        filterOptions,
      }
    },

    async listImages(filters) {
      const [result, filterOptions] = await Promise.all([
        listVerifierImagesPaginated(pool, filters),
        listVerifierFilterOptions(pool),
      ])
      return {
        ...result,
        filterOptions,
        rejectionReasons: IMAGE_REJECTION_REASONS,
      }
    },

    async getImageDetail(imageId) {
      const image = await findVerifierImageDetail(pool, imageId)
      if (!image || image.deletedAt) {
        throw createError(404, 'image_not_found', 'Product image not found.')
      }
      if (image.status === 'pending' && image.productStatus !== 'pending_review') {
        throw createError(404, 'image_not_found', 'Draft product images are not available in the verification queue.')
      }
      const { objectKey: _omitted, sellerUserId: _omittedSeller, ...safeImage } = image
      return {
        image: safeImage,
        rejectionReasons: IMAGE_REJECTION_REASONS,
      }
    },

    async getImageContent(imageId) {
      const image = await findVerifierImageDetail(pool, imageId)
      if (!image) {
        throw createError(404, 'image_not_found', 'Product image not found.')
      }
      if (image.status === 'pending' && image.productStatus !== 'pending_review') {
        throw createError(404, 'image_not_found', 'Draft product images are not accessible.')
      }
      const buffer = await storage.readDocument(image.objectKey)
      const detected = detectSafeProductImageSignature(buffer)
      return {
        buffer,
        mimeType: detected?.mimeType || image.mimeType || 'application/octet-stream',
      }
    },

    async approveImage(auth, imageId, { expectedVersion, note = null }, requestMeta = {}) {
      const updated = await withTransaction(pool, async (conn) => {
        const image = await findVerifierImageDetail(conn, imageId, { forUpdate: true })
        if (!image || image.deletedAt) {
          throw createError(404, 'image_not_found', 'Active product image not found.')
        }
        const product = await findProductRowById(conn, image.productId, { forUpdate: true })
        if (!product || product.status !== 'pending_review') {
          throw createError(409, 'invalid_state', 'Only images of products submitted for review can be moderated.')
        }
        if (expectedVersion !== undefined && Number(image.version) !== Number(expectedVersion)) {
          throw createError(409, 'stale_image_version', 'Image has been replaced with a newer version. Refresh the queue.')
        }
        if (image.status !== 'pending') {
          throw createError(409, 'stale_moderation_decision', `Image is already ${image.status} and cannot be re-approved.`)
        }

        // Revalidate stored image buffer integrity & policy before approval
        const buffer = await storage.readDocument(image.objectKey)
        await validateProductImageCandidate({ buffer, isPrimary: image.isPrimary })

        const [res] = await conn.execute(
          `UPDATE product_images
           SET status = 'approved', rejection_reason = NULL, review_note = ?, reviewed_by = ?, reviewed_at = NOW(3)
           WHERE id = ? AND version = ? AND status = 'pending' AND deleted_at IS NULL`,
          [note || null, auth.user.id, image.id, image.version],
        )
        if (res.affectedRows === 0) {
          throw createError(409, 'stale_moderation_decision', 'Image moderation state changed concurrently. Refresh and retry.')
        }

        await insertImageModerationEvent(conn, {
          productImageId: image.id,
          imageVersion: image.version,
          objectKey: image.objectKey,
          productId: product.id,
          productTitleSnapshot: product.title,
          sellerId: product.sellerId,
          sellerBusinessNameSnapshot: product.businessName || product.storeName,
          categoryId: product.categoryId,
          categoryNameSnapshot: product.categoryName,
          verifierId: auth.user.id,
          verifierNameSnapshot: auth.user.fullName,
          verifierRole: auth.user.role,
          previousStatus: 'pending',
          newStatus: 'approved',
          decision: 'approved',
          rejectionReason: null,
          comments: note || null,
          imageMetadataSnapshot: buildMetadataSnapshot(image),
        })

        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'image_verifier.image_approved',
          entityType: 'product_image',
          entityId: String(image.id),
          metadata: {
            productId: product.id,
            version: image.version,
            isPrimary: image.isPrimary,
          },
          ipAddress: requestMeta.ipAddress,
          userAgent: requestMeta.userAgent,
        })

        return findVerifierImageDetail(conn, image.id)
      })

      const { objectKey: _omitted, sellerUserId: _omittedSeller, ...safeImage } = updated
      return { image: safeImage }
    },

    async rejectImage(auth, imageId, { expectedVersion, reason, comments = '' }, requestMeta = {}) {
      const updated = await withTransaction(pool, async (conn) => {
        const image = await findVerifierImageDetail(conn, imageId, { forUpdate: true })
        if (!image || image.deletedAt) {
          throw createError(404, 'image_not_found', 'Active product image not found.')
        }
        const product = await findProductRowById(conn, image.productId, { forUpdate: true })
        if (!product || product.status !== 'pending_review') {
          throw createError(409, 'invalid_state', 'Only images of products submitted for review can be moderated.')
        }
        if (expectedVersion !== undefined && Number(image.version) !== Number(expectedVersion)) {
          throw createError(409, 'stale_image_version', 'Image has been replaced with a newer version. Refresh the queue.')
        }
        if (image.status !== 'pending') {
          throw createError(409, 'stale_moderation_decision', `Image is already ${image.status} and cannot be rejected.`)
        }

        const trimmedComments = comments.trim() || null
        const [res] = await conn.execute(
          `UPDATE product_images
           SET status = 'rejected', rejection_reason = ?, review_note = ?, reviewed_by = ?, reviewed_at = NOW(3)
           WHERE id = ? AND version = ? AND status = 'pending' AND deleted_at IS NULL`,
          [reason, trimmedComments, auth.user.id, image.id, image.version],
        )
        if (res.affectedRows === 0) {
          throw createError(409, 'stale_moderation_decision', 'Image moderation state changed concurrently. Refresh and retry.')
        }

        await insertImageModerationEvent(conn, {
          productImageId: image.id,
          imageVersion: image.version,
          objectKey: image.objectKey,
          productId: product.id,
          productTitleSnapshot: product.title,
          sellerId: product.sellerId,
          sellerBusinessNameSnapshot: product.businessName || product.storeName,
          categoryId: product.categoryId,
          categoryNameSnapshot: product.categoryName,
          verifierId: auth.user.id,
          verifierNameSnapshot: auth.user.fullName,
          verifierRole: auth.user.role,
          previousStatus: 'pending',
          newStatus: 'rejected',
          decision: 'rejected',
          rejectionReason: reason,
          comments: trimmedComments,
          imageMetadataSnapshot: buildMetadataSnapshot(image),
        })

        await createNotification(conn, {
          userId: product.sellerUserId,
          type: 'product_image_rejected',
          title: 'Product image requires replacement',
          body: `An image for "${product.title}" was rejected: ${reason}${trimmedComments ? ` (${trimmedComments})` : ''}.`,
          entityType: 'product',
          entityId: product.id,
        })

        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'image_verifier.image_rejected',
          entityType: 'product_image',
          entityId: String(image.id),
          metadata: {
            productId: product.id,
            version: image.version,
            reason,
          },
          ipAddress: requestMeta.ipAddress,
          userAgent: requestMeta.userAgent,
        })

        if (isTransactionalEmailEnabled(env)) {
          const [[ownerRow]] = await conn.query(
            `SELECT email FROM users WHERE id = ? LIMIT 1`,
            [product.sellerUserId],
          )
          if (ownerRow?.email) {
            await activeEmailService.enqueueEmail(conn, {
              eventType: 'seller_product_image_rejected',
              dedupeKey: `product_image:${image.id}:version:${image.version}:rejected`,
              recipientUserId: product.sellerUserId,
              recipientEmail: ownerRow.email,
              templateKey: 'seller_product_image_rejected',
              templateVersion: 'v1',
              relatedEntityType: 'product_image',
              relatedEntityId: image.id,
              payload: {
                productId: product.id,
                productTitle: product.title,
                sku: product.sku || null,
                imageId: image.id,
                imageVersion: Number(image.version),
                isPrimary: Boolean(image.isPrimary),
                customerSafeReason: reason,
              },
            })
          }
        }

        return findVerifierImageDetail(conn, image.id)
      })

      const { objectKey: _omitted, sellerUserId: _omittedSeller, ...safeImage } = updated
      return { image: safeImage }
    },

    async listOwnHistory(auth, filters) {
      return listModerationHistoryPaginated(
        pool,
        {
          ...filters,
          verifierId: auth.user.id,
        },
        { imageContentBase: '/api/v1/image-verifier/images' },
      )
    },
  }
}
