function escapeLike(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function formatAspectRatio(width, height) {
  if (!width || !height) return '—'
  const ratio = width / height
  if (Math.abs(ratio - 1) <= 0.03) return '1:1'
  if (Math.abs(ratio - 4 / 3) <= 0.03) return '4:3'
  if (Math.abs(ratio - 3 / 4) <= 0.03) return '3:4'
  return `${width}:${height}`
}

function mapQueueImageRow(row) {
  const width = row.width !== null && row.width !== undefined ? Number(row.width) : null
  const height = row.height !== null && row.height !== undefined ? Number(row.height) : null
  const sizeBytes = row.sizeBytes !== null && row.sizeBytes !== undefined ? Number(row.sizeBytes) : null
  const sizeWarning = Boolean(row.sizeWarning)

  return {
    id: Number(row.id),
    productId: Number(row.productId),
    productTitle: row.productTitle,
    productSku: row.productSku,
    productStatus: row.productStatus,
    sellerId: Number(row.sellerId),
    sellerName: row.sellerName,
    sellerBusinessName: row.sellerBusinessName,
    sellerStoreName: row.sellerStoreName,
    categoryId: Number(row.categoryId),
    categoryName: row.categoryName,
    brandName: row.brandName || null,
    imageCount: Number(row.imageCount || 0),
    altText: row.altText,
    isPrimary: Boolean(row.isPrimary),
    version: Number(row.version || 1),
    status: row.status,
    mimeType: row.mimeType || null,
    sizeBytes,
    width,
    height,
    aspectRatio: formatAspectRatio(width, height),
    sizeWarning,
    rejectionReason: row.rejectionReason || null,
    reviewNote: row.reviewNote || null,
    reviewedBy: row.reviewedBy ? Number(row.reviewedBy) : null,
    reviewedByName: row.reviewedByName || null,
    reviewedAt: row.reviewedAt || null,
    createdAt: row.createdAt,
    contentUrl: `/api/v1/image-verifier/images/${row.id}/content`,
    technicalValidation: {
      passed: Boolean(width && height && sizeBytes && sizeBytes <= 1_500_000),
      warnings: sizeWarning ? ['File size is below 50 KB recommended minimum.'] : [],
    },
  }
}

export async function getVerifierDashboardMetrics(pool, verifierUserId) {
  const [[counts]] = await pool.query(
    `SELECT
       SUM(CASE WHEN pi.status = 'pending' AND p.status = 'pending_review' THEN 1 ELSE 0 END) AS pendingImagesCount,
       SUM(CASE WHEN pi.status = 'approved' AND p.status <> 'archived' THEN 1 ELSE 0 END) AS approvedImagesCount,
       SUM(CASE WHEN pi.status = 'rejected' AND p.status <> 'archived' THEN 1 ELSE 0 END) AS rejectedImagesCount
     FROM product_images pi
     INNER JOIN products p ON p.id = pi.product_id
     WHERE pi.deleted_at IS NULL`,
  )

  let reviewedTodayCount = 0
  let totalPersonalReviews = 0
  try {
    const [[personal]] = await pool.query(
      `SELECT
         SUM(CASE WHEN DATE(reviewed_at) = CURDATE() THEN 1 ELSE 0 END) AS reviewedTodayCount,
         COUNT(*) AS totalPersonalReviews
       FROM product_image_moderation_events
       WHERE verifier_id = ?`,
      [verifierUserId],
    )
    reviewedTodayCount = Number(personal?.reviewedTodayCount || 0)
    totalPersonalReviews = Number(personal?.totalPersonalReviews || 0)
  } catch (err) {
    if (err?.code !== 'ER_NO_SUCH_TABLE' && err?.errno !== 1146) {
      throw err
    }
  }

  return {
    status: 'active',
    pendingImagesCount: Number(counts?.pendingImagesCount || 0),
    approvedImagesCount: Number(counts?.approvedImagesCount || 0),
    rejectedImagesCount: Number(counts?.rejectedImagesCount || 0),
    reviewedTodayCount,
    totalPersonalReviews,
  }
}

export async function listVerifierFilterOptions(pool) {
  const [categories] = await pool.query('SELECT id, name FROM categories WHERE active = TRUE ORDER BY name ASC')
  const [sellers] = await pool.query(
    `SELECT sp.id, sp.store_name AS storeName, sp.business_name AS businessName
     FROM seller_profiles sp
     INNER JOIN users u ON u.id = sp.user_id
     WHERE sp.kyc_status = 'approved'
     ORDER BY sp.store_name ASC`,
  )
  return { categories, sellers }
}

export async function listVerifierImagesPaginated(pool, filters) {
  const where = ['pi.deleted_at IS NULL', "p.status <> 'archived'"]
  const params = []

  if (filters.status === 'pending') {
    where.push("pi.status = 'pending'")
    where.push("p.status = 'pending_review'")
  } else if (filters.status === 'approved') {
    where.push("pi.status = 'approved'")
  } else if (filters.status === 'rejected') {
    where.push("pi.status = 'rejected'")
  } else {
    where.push("(pi.status <> 'pending' OR p.status = 'pending_review')")
    where.push("pi.status <> 'legacy_exempt'")
  }

  if (filters.sellerId) {
    where.push('p.seller_id = ?')
    params.push(filters.sellerId)
  }
  if (filters.categoryId) {
    where.push('p.category_id = ?')
    params.push(filters.categoryId)
  }
  if (filters.dateFrom) {
    where.push('pi.created_at >= ?')
    params.push(`${filters.dateFrom} 00:00:00.000`)
  }
  if (filters.dateTo) {
    where.push('pi.created_at <= ?')
    params.push(`${filters.dateTo} 23:59:59.999`)
  }
  if (filters.q) {
    const like = `%${escapeLike(filters.q)}%`
    where.push(`(
      p.title LIKE ? ESCAPE '\\\\'
      OR p.sku LIKE ? ESCAPE '\\\\'
      OR CAST(p.id AS CHAR) = ?
      OR sp.store_name LIKE ? ESCAPE '\\\\'
      OR sp.business_name LIKE ? ESCAPE '\\\\'
    )`)
    params.push(like, like, filters.q.trim(), like, like)
  }

  const whereSql = where.join(' AND ')
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM product_images pi
     INNER JOIN products p ON p.id = pi.product_id
     INNER JOIN seller_profiles sp ON sp.id = p.seller_id
     WHERE ${whereSql}`,
    params,
  )

  const offset = (filters.page - 1) * filters.pageSize
  const [rows] = await pool.query(
    `SELECT pi.id, pi.product_id AS productId, pi.alt_text AS altText, pi.status,
            pi.is_primary AS isPrimary, pi.version, pi.mime_type AS mimeType,
            pi.size_bytes AS sizeBytes, pi.width, pi.height, pi.size_warning AS sizeWarning,
            pi.rejection_reason AS rejectionReason, pi.review_note AS reviewNote,
            pi.reviewed_by AS reviewedBy, pi.reviewed_at AS reviewedAt, pi.created_at AS createdAt,
            p.title AS productTitle, p.sku AS productSku, p.status AS productStatus,
            p.seller_id AS sellerId, p.category_id AS categoryId,
            c.name AS categoryName, b.name AS brandName,
            sp.store_name AS sellerStoreName, sp.business_name AS sellerBusinessName,
            seller_u.full_name AS sellerName,
            rev_u.full_name AS reviewedByName,
            (
              SELECT COUNT(*) FROM product_images pi_cnt
              WHERE pi_cnt.product_id = p.id AND pi_cnt.deleted_at IS NULL
            ) AS imageCount
     FROM product_images pi
     INNER JOIN products p ON p.id = pi.product_id
     INNER JOIN categories c ON c.id = p.category_id
     LEFT JOIN brands b ON b.id = p.brand_id
     INNER JOIN seller_profiles sp ON sp.id = p.seller_id
     INNER JOIN users seller_u ON seller_u.id = sp.user_id
     LEFT JOIN users rev_u ON rev_u.id = pi.reviewed_by
     WHERE ${whereSql}
     ORDER BY pi.created_at ASC, pi.id ASC
     LIMIT ? OFFSET ?`,
    [...params, filters.pageSize, offset],
  )

  return {
    items: rows.map(mapQueueImageRow),
    pagination: {
      page: filters.page,
      pageSize: filters.pageSize,
      total: Number(total || 0),
      totalPages: Math.max(1, Math.ceil(Number(total || 0) / filters.pageSize)),
    },
  }
}

export async function findVerifierImageDetail(executor, imageId, { forUpdate = false } = {}) {
  const lockSql = forUpdate ? 'FOR UPDATE' : ''
  const [rows] = await executor.query(
    `SELECT pi.id, pi.product_id AS productId, pi.object_key AS objectKey, pi.alt_text AS altText,
            pi.sort_order AS sortOrder, pi.status, pi.is_primary AS isPrimary, pi.version,
            pi.replaced_image_id AS replacedImageId, pi.mime_type AS mimeType,
            pi.size_bytes AS sizeBytes, pi.width, pi.height, pi.size_warning AS sizeWarning,
            pi.rejection_reason AS rejectionReason, pi.review_note AS reviewNote,
            pi.reviewed_by AS reviewedBy, pi.reviewed_at AS reviewedAt,
            pi.deleted_at AS deletedAt, pi.created_at AS createdAt,
            p.title AS productTitle, p.sku AS productSku, p.status AS productStatus,
            p.seller_id AS sellerId, p.category_id AS categoryId,
            c.name AS categoryName, b.name AS brandName,
            sp.user_id AS sellerUserId, sp.store_name AS sellerStoreName, sp.business_name AS sellerBusinessName,
            seller_u.full_name AS sellerName,
            rev_u.full_name AS reviewedByName,
            (
              SELECT COUNT(*) FROM product_images pi_cnt
              WHERE pi_cnt.product_id = p.id AND pi_cnt.deleted_at IS NULL
            ) AS imageCount
     FROM product_images pi
     INNER JOIN products p ON p.id = pi.product_id
     INNER JOIN categories c ON c.id = p.category_id
     LEFT JOIN brands b ON b.id = p.brand_id
     INNER JOIN seller_profiles sp ON sp.id = p.seller_id
     INNER JOIN users seller_u ON seller_u.id = sp.user_id
     LEFT JOIN users rev_u ON rev_u.id = pi.reviewed_by
     WHERE pi.id = ?
     LIMIT 1 ${lockSql}`,
    [imageId],
  )
  const row = rows[0] || null
  if (!row) return null
  return {
    ...mapQueueImageRow(row),
    objectKey: row.objectKey,
    deletedAt: row.deletedAt || null,
    sellerUserId: Number(row.sellerUserId),
  }
}

export async function insertImageModerationEvent(conn, event) {
  await conn.execute(
    `INSERT INTO product_image_moderation_events (
       product_image_id, image_version, object_key,
       product_id, product_title_snapshot,
       seller_id, seller_business_name_snapshot,
       category_id, category_name_snapshot,
       verifier_id, verifier_name_snapshot, verifier_role,
       previous_status, new_status, decision,
       rejection_reason, comments, image_metadata_snapshot
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      event.productImageId,
      event.imageVersion,
      event.objectKey,
      event.productId,
      event.productTitleSnapshot,
      event.sellerId,
      event.sellerBusinessNameSnapshot,
      event.categoryId,
      event.categoryNameSnapshot,
      event.verifierId,
      event.verifierNameSnapshot,
      event.verifierRole,
      event.previousStatus,
      event.newStatus,
      event.decision,
      event.rejectionReason ?? null,
      event.comments ?? null,
      JSON.stringify(event.imageMetadataSnapshot || {}),
    ],
  )
}

export async function listModerationHistoryPaginated(pool, filters, { imageContentBase = '/api/v1/image-verifier/images' } = {}) {
  const where = ['1=1']
  const params = []

  if (filters.verifierId) {
    where.push('e.verifier_id = ?')
    params.push(filters.verifierId)
  }
  if (filters.sellerId) {
    where.push('e.seller_id = ?')
    params.push(filters.sellerId)
  }
  if (filters.productId) {
    where.push('e.product_id = ?')
    params.push(filters.productId)
  }
  if (filters.categoryId) {
    where.push('e.category_id = ?')
    params.push(filters.categoryId)
  }
  if (filters.decision && filters.decision !== 'all') {
    where.push('e.decision = ?')
    params.push(filters.decision)
  }
  if (filters.dateFrom) {
    where.push('e.reviewed_at >= ?')
    params.push(`${filters.dateFrom} 00:00:00.000`)
  }
  if (filters.dateTo) {
    where.push('e.reviewed_at <= ?')
    params.push(`${filters.dateTo} 23:59:59.999`)
  }
  if (filters.q) {
    const like = `%${escapeLike(filters.q)}%`
    where.push(`(
      e.product_title_snapshot LIKE ? ESCAPE '\\\\'
      OR e.seller_business_name_snapshot LIKE ? ESCAPE '\\\\'
      OR e.category_name_snapshot LIKE ? ESCAPE '\\\\'
      OR e.verifier_name_snapshot LIKE ? ESCAPE '\\\\'
      OR CAST(e.product_id AS CHAR) = ?
    )`)
    params.push(like, like, like, like, filters.q.trim())
  }

  const whereSql = where.join(' AND ')
  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM product_image_moderation_events e WHERE ${whereSql}`,
    params,
  )

  const offset = (filters.page - 1) * filters.pageSize
  const [rows] = await pool.query(
    `SELECT e.id, e.product_image_id AS productImageId, e.image_version AS imageVersion,
            e.product_id AS productId, e.product_title_snapshot AS productTitleSnapshot,
            e.seller_id AS sellerId, e.seller_business_name_snapshot AS sellerBusinessNameSnapshot,
            e.category_id AS categoryId, e.category_name_snapshot AS categoryNameSnapshot,
            e.verifier_id AS verifierId, e.verifier_name_snapshot AS verifierNameSnapshot,
            e.verifier_role AS verifierRole, e.previous_status AS previousStatus,
            e.new_status AS newStatus, e.decision, e.rejection_reason AS rejectionReason,
            e.comments, e.image_metadata_snapshot AS imageMetadataSnapshot,
            e.reviewed_at AS reviewedAt,
            p.status AS currentProductStatus,
            pi.deleted_at AS imageDeletedAt
     FROM product_image_moderation_events e
     LEFT JOIN products p ON p.id = e.product_id
     LEFT JOIN product_images pi ON pi.id = e.product_image_id
     WHERE ${whereSql}
     ORDER BY e.reviewed_at DESC, e.id DESC
     LIMIT ? OFFSET ?`,
    [...params, filters.pageSize, offset],
  )

  return {
    items: rows.map((r) => {
      let metadata = r.imageMetadataSnapshot
      if (typeof metadata === 'string') {
        try {
          metadata = JSON.parse(metadata)
        } catch {
          metadata = {}
        }
      }
      return {
        id: Number(r.id),
        productImageId: Number(r.productImageId),
        imageVersion: Number(r.imageVersion),
        productId: Number(r.productId),
        productTitle: r.productTitleSnapshot,
        sellerId: Number(r.sellerId),
        sellerBusinessName: r.sellerBusinessNameSnapshot,
        categoryId: Number(r.categoryId),
        categoryName: r.categoryNameSnapshot,
        verifierId: Number(r.verifierId),
        verifierName: r.verifierNameSnapshot,
        verifierRole: r.verifierRole,
        previousStatus: r.previousStatus,
        newStatus: r.newStatus,
        decision: r.decision,
        rejectionReason: r.rejectionReason || null,
        comments: r.comments || null,
        metadata: metadata || {},
        reviewedAt: r.reviewedAt,
        currentProductStatus: r.currentProductStatus || null,
        isArchivedImage: Boolean(r.imageDeletedAt),
        contentUrl:
          imageContentBase === 'admin'
            ? `/api/v1/admin/products/${r.productId}/images/${r.productImageId}/content`
            : `${imageContentBase}/${r.productImageId}/content`,
      }
    }),
    pagination: {
      page: filters.page,
      pageSize: filters.pageSize,
      total: Number(total || 0),
      totalPages: Math.max(1, Math.ceil(Number(total || 0) / filters.pageSize)),
    },
  }
}
