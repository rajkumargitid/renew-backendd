const BANNER_SELECT_COLUMNS = `
  id, title, alt_text AS altText, target_url AS targetUrl,
  original_object_key AS originalObjectKey,
  optimized_object_key AS optimizedObjectKey,
  original_filename AS originalFilename,
  mime_type AS mimeType,
  optimized_mime_type AS optimizedMimeType,
  original_size_bytes AS originalSizeBytes,
  optimized_size_bytes AS optimizedSizeBytes,
  original_width AS originalWidth,
  original_height AS originalHeight,
  optimized_width AS optimizedWidth,
  optimized_height AS optimizedHeight,
  asset_version AS assetVersion,
  is_active AS isActive,
  sort_order AS sortOrder,
  created_by AS createdBy,
  updated_by AS updatedBy,
  created_at AS createdAt,
  updated_at AS updatedAt
`

export async function listAdminBannersPaginated(pool, { page = 1, pageSize = 20, status = 'all' }) {
  const conditions = ['deleted_at IS NULL']
  const params = []
  if (status === 'active') {
    conditions.push('is_active = TRUE')
  } else if (status === 'inactive') {
    conditions.push('is_active = FALSE')
  }
  const whereSql = conditions.join(' AND ')
  const offset = (page - 1) * pageSize

  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total FROM homepage_banners WHERE ${whereSql}`,
    params,
  )
  const [[{ activeCount }]] = await pool.query(
    `SELECT COUNT(*) AS activeCount FROM homepage_banners WHERE is_active = TRUE AND deleted_at IS NULL`,
  )

  const [rows] = await pool.query(
    `SELECT ${BANNER_SELECT_COLUMNS}
     FROM homepage_banners
     WHERE ${whereSql}
     ORDER BY is_active DESC, sort_order ASC, id ASC
     LIMIT ? OFFSET ?`,
    [...params, Number(pageSize), Number(offset)],
  )

  return {
    items: rows,
    activeCount: Number(activeCount || 0),
    pagination: {
      page: Number(page),
      pageSize: Number(pageSize),
      total: Number(total || 0),
      totalPages: Math.max(1, Math.ceil(Number(total || 0) / Number(pageSize))),
    },
  }
}

export async function findBannerById(executor, id, { forUpdate = false } = {}) {
  const lockSql = forUpdate ? ' FOR UPDATE' : ''
  const [rows] = await executor.query(
    `SELECT ${BANNER_SELECT_COLUMNS}
     FROM homepage_banners
     WHERE id = ? AND deleted_at IS NULL
     LIMIT 1${lockSql}`,
    [id],
  )
  return rows[0] ?? null
}

export async function countActiveBannersForUpdate(conn) {
  const [rows] = await conn.query(
    `SELECT id FROM homepage_banners WHERE is_active = TRUE AND deleted_at IS NULL FOR UPDATE`,
  )
  return rows.length
}

export async function getNextBannerSortOrder(conn) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(MAX(sort_order), 0) + 1 AS nextOrder FROM homepage_banners WHERE deleted_at IS NULL`,
  )
  return Number(row?.nextOrder || 1)
}

export async function insertBanner(conn, banner) {
  const [result] = await conn.execute(
    `INSERT INTO homepage_banners (
       title, alt_text, target_url,
       original_object_key, optimized_object_key, original_filename,
       mime_type, optimized_mime_type,
       original_size_bytes, optimized_size_bytes,
       original_width, original_height, optimized_width, optimized_height,
       asset_version, is_active, sort_order, created_by, updated_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      banner.title,
      banner.altText || '',
      banner.targetUrl || null,
      banner.originalObjectKey,
      banner.optimizedObjectKey,
      banner.originalFilename.slice(0, 255),
      banner.mimeType,
      banner.optimizedMimeType,
      banner.originalSizeBytes,
      banner.optimizedSizeBytes,
      banner.originalWidth,
      banner.originalHeight,
      banner.optimizedWidth,
      banner.optimizedHeight,
      banner.assetVersion,
      Boolean(banner.isActive),
      Number(banner.sortOrder || 0),
      banner.createdBy,
      banner.createdBy,
    ],
  )
  return result.insertId
}

export async function updateBannerMetadataRow(conn, id, { title, altText, targetUrl, sortOrder, updatedBy }) {
  const sets = ['updated_by = ?']
  const params = [updatedBy]
  if (title !== undefined) {
    sets.push('title = ?')
    params.push(title)
  }
  if (altText !== undefined) {
    sets.push('alt_text = ?')
    params.push(altText)
  }
  if (targetUrl !== undefined) {
    sets.push('target_url = ?')
    params.push(targetUrl)
  }
  if (sortOrder !== undefined) {
    sets.push('sort_order = ?')
    params.push(sortOrder)
  }
  params.push(id)
  await conn.execute(
    `UPDATE homepage_banners SET ${sets.join(', ')} WHERE id = ? AND deleted_at IS NULL`,
    params,
  )
}

export async function updateBannerImageRow(conn, id, patch) {
  await conn.execute(
    `UPDATE homepage_banners
     SET original_object_key = ?,
         optimized_object_key = ?,
         original_filename = ?,
         mime_type = ?,
         optimized_mime_type = ?,
         original_size_bytes = ?,
         optimized_size_bytes = ?,
         original_width = ?,
         original_height = ?,
         optimized_width = ?,
         optimized_height = ?,
         asset_version = ?,
         updated_by = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [
      patch.originalObjectKey,
      patch.optimizedObjectKey,
      patch.originalFilename.slice(0, 255),
      patch.mimeType,
      patch.optimizedMimeType,
      patch.originalSizeBytes,
      patch.optimizedSizeBytes,
      patch.originalWidth,
      patch.originalHeight,
      patch.optimizedWidth,
      patch.optimizedHeight,
      patch.assetVersion,
      patch.updatedBy,
      id,
    ],
  )
}

export async function setBannerActiveRow(conn, id, { isActive, updatedBy }) {
  await conn.execute(
    `UPDATE homepage_banners SET is_active = ?, updated_by = ? WHERE id = ? AND deleted_at IS NULL`,
    [Boolean(isActive), updatedBy, id],
  )
}

export async function softDeleteBannerRow(conn, id, updatedBy) {
  await conn.execute(
    `UPDATE homepage_banners SET is_active = FALSE, deleted_at = UTC_TIMESTAMP(3), updated_by = ? WHERE id = ? AND deleted_at IS NULL`,
    [updatedBy, id],
  )
}

export async function findExistingNonDeletedIds(conn, ids) {
  if (!ids.length) return new Set()
  const placeholders = ids.map(() => '?').join(', ')
  const [rows] = await conn.query(
    `SELECT id FROM homepage_banners WHERE id IN (${placeholders}) AND deleted_at IS NULL FOR UPDATE`,
    ids,
  )
  return new Set(rows.map((r) => Number(r.id)))
}

export async function updateBannerSortOrders(conn, bannerIds, updatedBy) {
  for (let i = 0; i < bannerIds.length; i += 1) {
    await conn.execute(
      `UPDATE homepage_banners SET sort_order = ?, updated_by = ? WHERE id = ? AND deleted_at IS NULL`,
      [i + 1, updatedBy, bannerIds[i]],
    )
  }
}

export async function listPublicLandingBannersRows(pool, limit = 10) {
  const [rows] = await pool.query(
    `SELECT id, title, alt_text AS altText, target_url AS targetUrl,
            optimized_width AS width, optimized_height AS height,
            sort_order AS sortOrder, asset_version AS assetVersion
     FROM homepage_banners
     WHERE is_active = TRUE AND deleted_at IS NULL
       AND optimized_object_key IS NOT NULL AND optimized_object_key <> ''
     ORDER BY sort_order ASC, id ASC
     LIMIT ?`,
    [Number(limit)],
  )
  return rows
}

export async function findPublicBannerAssetRow(pool, id) {
  const [rows] = await pool.query(
    `SELECT id, optimized_object_key AS optimizedObjectKey,
            optimized_mime_type AS optimizedMimeType,
            asset_version AS assetVersion
     FROM homepage_banners
     WHERE id = ? AND is_active = TRUE AND deleted_at IS NULL
     LIMIT 1`,
    [id],
  )
  return rows[0] ?? null
}
