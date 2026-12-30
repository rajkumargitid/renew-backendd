import crypto from 'node:crypto'
import { recordAuditLog } from '../audit/audit.repository.js'

async function withTransaction(pool, work) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const result = await work(conn)
    await conn.commit()
    return result
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}
import { validateAndOptimizeBannerImage } from './banner-image-policy.js'
import { MAX_ACTIVE_BANNERS } from './banners.constants.js'
import {
  countActiveBannersForUpdate,
  findBannerById,
  findExistingNonDeletedIds,
  findPublicBannerAssetRow,
  getNextBannerSortOrder,
  insertBanner,
  listAdminBannersPaginated,
  listPublicLandingBannersRows,
  setBannerActiveRow,
  softDeleteBannerRow,
  updateBannerImageRow,
  updateBannerMetadataRow,
  updateBannerSortOrders,
} from './banners.repository.js'

function createError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

function defaultTitleFromFilename(filename) {
  const base = String(filename || 'Homepage Banner')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim()
  return (base || 'Homepage Banner').slice(0, 160)
}

function toAdminBannerDto(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    title: row.title,
    altText: row.altText || '',
    targetUrl: row.targetUrl || null,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    optimizedMimeType: row.optimizedMimeType,
    originalSizeBytes: Number(row.originalSizeBytes),
    optimizedSizeBytes: Number(row.optimizedSizeBytes),
    originalWidth: Number(row.originalWidth),
    originalHeight: Number(row.originalHeight),
    optimizedWidth: Number(row.optimizedWidth),
    optimizedHeight: Number(row.optimizedHeight),
    version: row.assetVersion,
    isActive: Boolean(row.isActive),
    sortOrder: Number(row.sortOrder),
    previewUrl: `/api/v1/admin/banners/${row.id}/preview?v=${encodeURIComponent(row.assetVersion)}`,
    publicImageUrl: row.isActive
      ? `/api/v1/banners/${row.id}/image?v=${encodeURIComponent(row.assetVersion)}`
      : null,
    createdBy: Number(row.createdBy),
    updatedBy: row.updatedBy ? Number(row.updatedBy) : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function createBannersService(pool, { storage }) {
  return {
    async listAdminBanners(filters) {
      const res = await listAdminBannersPaginated(pool, filters)
      return {
        items: res.items.map(toAdminBannerDto),
        activeCount: res.activeCount,
        maxActiveBanners: MAX_ACTIVE_BANNERS,
        pagination: res.pagination,
      }
    },

    async getAdminBanner(bannerId) {
      const row = await findBannerById(pool, bannerId)
      if (!row) throw createError(404, 'banner_not_found', 'Homepage banner not found.')
      return { banner: toAdminBannerDto(row) }
    },

    async uploadBanners(adminId, { fields, files }) {
      const prepared = []
      const writtenKeys = []

      try {
        for (const file of files) {
          const processed = await validateAndOptimizeBannerImage(file.buffer)
          const origKey = await storage.saveBannerOriginal({
            bannerGroupId: adminId,
            buffer: file.buffer,
            ext: processed.originalExt,
          })
          writtenKeys.push(origKey)

          const optKey = await storage.saveBannerOptimized({
            bannerGroupId: adminId,
            buffer: processed.optimizedBuffer,
            ext: 'webp',
          })
          writtenKeys.push(optKey)

          prepared.push({
            file,
            processed,
            origKey,
            optKey,
            assetVersion: crypto.randomUUID().replace(/-/g, '').slice(0, 12),
          })
        }

        const created = await withTransaction(pool, async (conn) => {
          if (fields.isActive) {
            const activeCount = await countActiveBannersForUpdate(conn)
            if (activeCount + prepared.length > MAX_ACTIVE_BANNERS) {
              throw createError(
                409,
                'MAX_ACTIVE_BANNERS_REACHED',
                'Maximum 10 active banners allowed. Deactivate an existing banner before activating another.',
              )
            }
          }

          let nextSortOrder = await getNextBannerSortOrder(conn)
          const rows = []
          for (let i = 0; i < prepared.length; i += 1) {
            const { file, processed, origKey, optKey, assetVersion } = prepared[i]
            const title =
              fields.title && prepared.length === 1
                ? fields.title
                : fields.title
                  ? `${fields.title} (${i + 1})`.slice(0, 160)
                  : defaultTitleFromFilename(file.originalFilename)
            const bannerId = await insertBanner(conn, {
              title,
              altText: fields.altText || title,
              targetUrl: fields.targetUrl || null,
              originalObjectKey: origKey,
              optimizedObjectKey: optKey,
              originalFilename: file.originalFilename || 'banner',
              mimeType: processed.originalMimeType,
              optimizedMimeType: processed.optimizedMimeType,
              originalSizeBytes: processed.originalSizeBytes,
              optimizedSizeBytes: processed.optimizedSizeBytes,
              originalWidth: processed.originalWidth,
              originalHeight: processed.originalHeight,
              optimizedWidth: processed.optimizedWidth,
              optimizedHeight: processed.optimizedHeight,
              assetVersion,
              isActive: Boolean(fields.isActive),
              sortOrder: nextSortOrder,
              createdBy: adminId,
            })
            nextSortOrder += 1

            await recordAuditLog(conn, {
              actorId: adminId,
              action: 'admin.banner_created',
              entityType: 'homepage_banner',
              entityId: bannerId,
              metadata: {
                isActive: Boolean(fields.isActive),
                originalWidth: processed.originalWidth,
                originalHeight: processed.originalHeight,
                optimizedSizeBytes: processed.optimizedSizeBytes,
              },
            })
            const row = await findBannerById(conn, bannerId)
            rows.push(toAdminBannerDto(row))
          }
          return rows
        })

        return { items: created, banner: created[0] || null }
      } catch (err) {
        await Promise.all(writtenKeys.map((k) => storage.deleteDocument(k).catch(() => {})))
        throw err
      }
    },

    async updateBannerMetadata(adminId, bannerId, patch) {
      const updated = await withTransaction(pool, async (conn) => {
        const existing = await findBannerById(conn, bannerId, { forUpdate: true })
        if (!existing) throw createError(404, 'banner_not_found', 'Homepage banner not found.')
        await updateBannerMetadataRow(conn, bannerId, { ...patch, updatedBy: adminId })
        await recordAuditLog(conn, {
          actorId: adminId,
          action: 'admin.banner_updated',
          entityType: 'homepage_banner',
          entityId: bannerId,
          metadata: { fields: Object.keys(patch) },
        })
        return findBannerById(conn, bannerId)
      })
      return { banner: toAdminBannerDto(updated) }
    },

    async replaceBannerImage(adminId, bannerId, { file }) {
      const existingCheck = await findBannerById(pool, bannerId)
      if (!existingCheck) throw createError(404, 'banner_not_found', 'Homepage banner not found.')

      const processed = await validateAndOptimizeBannerImage(file.buffer)
      const newOrigKey = await storage.saveBannerOriginal({
        bannerGroupId: adminId,
        buffer: file.buffer,
        ext: processed.originalExt,
      })
      let newOptKey = null
      try {
        newOptKey = await storage.saveBannerOptimized({
          bannerGroupId: adminId,
          buffer: processed.optimizedBuffer,
          ext: 'webp',
        })
      } catch (err) {
        await storage.deleteDocument(newOrigKey).catch(() => {})
        throw err
      }

      const newVersion = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      let oldOrigKey = null
      let oldOptKey = null
      try {
        const updated = await withTransaction(pool, async (conn) => {
          const existing = await findBannerById(conn, bannerId, { forUpdate: true })
          if (!existing) throw createError(404, 'banner_not_found', 'Homepage banner not found.')
          oldOrigKey = existing.originalObjectKey
          oldOptKey = existing.optimizedObjectKey

          await updateBannerImageRow(conn, bannerId, {
            originalObjectKey: newOrigKey,
            optimizedObjectKey: newOptKey,
            originalFilename: file.originalFilename || existing.originalFilename,
            mimeType: processed.originalMimeType,
            optimizedMimeType: processed.optimizedMimeType,
            originalSizeBytes: processed.originalSizeBytes,
            optimizedSizeBytes: processed.optimizedSizeBytes,
            originalWidth: processed.originalWidth,
            originalHeight: processed.originalHeight,
            optimizedWidth: processed.optimizedWidth,
            optimizedHeight: processed.optimizedHeight,
            assetVersion: newVersion,
            updatedBy: adminId,
          })
          await recordAuditLog(conn, {
            actorId: adminId,
            action: 'admin.banner_image_replaced',
            entityType: 'homepage_banner',
            entityId: bannerId,
            metadata: {
              originalWidth: processed.originalWidth,
              originalHeight: processed.originalHeight,
              optimizedSizeBytes: processed.optimizedSizeBytes,
              version: newVersion,
            },
          })
          return findBannerById(conn, bannerId)
        })

        if (oldOrigKey && oldOrigKey !== newOrigKey) {
          await storage.deleteDocument(oldOrigKey).catch(() => {})
        }
        if (oldOptKey && oldOptKey !== newOptKey) {
          await storage.deleteDocument(oldOptKey).catch(() => {})
        }
        return { banner: toAdminBannerDto(updated) }
      } catch (err) {
        await storage.deleteDocument(newOrigKey).catch(() => {})
        if (newOptKey) await storage.deleteDocument(newOptKey).catch(() => {})
        throw err
      }
    },

    async activateBanner(adminId, bannerId) {
      const updated = await withTransaction(pool, async (conn) => {
        const existing = await findBannerById(conn, bannerId, { forUpdate: true })
        if (!existing) throw createError(404, 'banner_not_found', 'Homepage banner not found.')
        if (existing.isActive) return existing

        const activeCount = await countActiveBannersForUpdate(conn)
        if (activeCount >= MAX_ACTIVE_BANNERS) {
          throw createError(
            409,
            'MAX_ACTIVE_BANNERS_REACHED',
            'Maximum 10 active banners allowed. Deactivate an existing banner before activating another.',
          )
        }

        await setBannerActiveRow(conn, bannerId, { isActive: true, updatedBy: adminId })
        await recordAuditLog(conn, {
          actorId: adminId,
          action: 'admin.banner_activated',
          entityType: 'homepage_banner',
          entityId: bannerId,
          metadata: { activeCountBefore: activeCount },
        })
        return findBannerById(conn, bannerId)
      })
      return { banner: toAdminBannerDto(updated) }
    },

    async deactivateBanner(adminId, bannerId) {
      const updated = await withTransaction(pool, async (conn) => {
        const existing = await findBannerById(conn, bannerId, { forUpdate: true })
        if (!existing) throw createError(404, 'banner_not_found', 'Homepage banner not found.')
        if (existing.isActive) {
          await setBannerActiveRow(conn, bannerId, { isActive: false, updatedBy: adminId })
          await recordAuditLog(conn, {
            actorId: adminId,
            action: 'admin.banner_deactivated',
            entityType: 'homepage_banner',
            entityId: bannerId,
            metadata: {},
          })
        }
        return findBannerById(conn, bannerId)
      })
      return { banner: toAdminBannerDto(updated) }
    },

    async reorderBanners(adminId, { bannerIds }) {
      await withTransaction(pool, async (conn) => {
        const existingSet = await findExistingNonDeletedIds(conn, bannerIds)
        const missing = bannerIds.filter((id) => !existingSet.has(id))
        if (missing.length > 0) {
          throw createError(422, 'invalid_reorder_ids', 'One or more banner IDs do not exist or were deleted.')
        }
        await updateBannerSortOrders(conn, bannerIds, adminId)
        await recordAuditLog(conn, {
          actorId: adminId,
          action: 'admin.banner_reordered',
          entityType: 'homepage_banner',
          entityId: bannerIds[0],
          metadata: { count: bannerIds.length },
        })
      })
      return { reordered: true, count: bannerIds.length }
    },

    async deleteBanner(adminId, bannerId) {
      const keysToDelete = await withTransaction(pool, async (conn) => {
        const existing = await findBannerById(conn, bannerId, { forUpdate: true })
        if (!existing) throw createError(404, 'banner_not_found', 'Homepage banner not found.')

        await softDeleteBannerRow(conn, bannerId, adminId)
        await recordAuditLog(conn, {
          actorId: adminId,
          action: 'admin.banner_deleted',
          entityType: 'homepage_banner',
          entityId: bannerId,
          metadata: { wasActive: Boolean(existing.isActive) },
        })
        return [existing.originalObjectKey, existing.optimizedObjectKey].filter(Boolean)
      })

      await Promise.all(keysToDelete.map((k) => storage.deleteDocument(k).catch(() => {})))
      return { deleted: true, id: Number(bannerId) }
    },

    async getAdminBannerPreview(bannerId) {
      const row = await findBannerById(pool, bannerId)
      if (!row || !row.optimizedObjectKey) {
        throw createError(404, 'banner_not_found', 'Homepage banner not found.')
      }
      try {
        const buffer = await storage.readDocument(row.optimizedObjectKey)
        return { buffer, mimeType: row.optimizedMimeType || 'image/webp', version: row.assetVersion }
      } catch {
        throw createError(404, 'banner_image_not_found', 'Banner image asset is unavailable.')
      }
    },

    async listPublicLandingBanners() {
      const rows = await listPublicLandingBannersRows(pool, MAX_ACTIVE_BANNERS)
      return {
        items: rows.map((row) => ({
          id: Number(row.id),
          title: row.title,
          imageUrl: `/api/v1/banners/${row.id}/image?v=${encodeURIComponent(row.assetVersion)}`,
          altText: row.altText || row.title,
          width: Number(row.width),
          height: Number(row.height),
          targetUrl: row.targetUrl || null,
          sortOrder: Number(row.sortOrder),
          version: row.assetVersion,
        })),
      }
    },

    async getPublicBannerImage(bannerId) {
      const row = await findPublicBannerAssetRow(pool, bannerId)
      if (!row || !row.optimizedObjectKey) {
        throw createError(404, 'banner_not_found', 'Homepage banner image not found.')
      }
      try {
        const buffer = await storage.readDocument(row.optimizedObjectKey)
        return { buffer, mimeType: row.optimizedMimeType || 'image/webp', version: row.assetVersion }
      } catch {
        throw createError(404, 'banner_image_not_found', 'Banner image asset is unavailable.')
      }
    },
  }
}
