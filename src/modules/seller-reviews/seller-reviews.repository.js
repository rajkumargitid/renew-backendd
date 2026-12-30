import { recordAuditLog } from '../audit/audit.repository.js'
import { PUBLIC_ELIGIBILITY_SQL, PUBLIC_PRODUCT_JOINS } from '../products/product-eligibility.js'

export const SELLER_RATING_THRESHOLD = 3
export const SELLER_REVIEW_WINDOW_DAYS = 90
export const SELLER_REVIEW_EDIT_WINDOW_DAYS = 7
export const SELLER_RESPONSE_EDIT_WINDOW_HOURS = 24

const SELLER_REVIEWS_CACHE_TTL_FALSE_MS = 10_000
const sellerReviewsTableCache = new WeakMap()

/**
 * Formats a buyer's full name into a privacy-safe public reviewer label:
 * "Verified buyer - First L." (or "Verified buyer - First" / "Verified buyer").
 */
export function formatReviewerLabel(fullName) {
  const parts = String(fullName || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (parts.length === 0) return 'Verified buyer'
  const first = parts[0]
  if (parts.length === 1) return `Verified buyer - ${first}`
  const lastFirstChar = Array.from(parts[parts.length - 1])[0] || ''
  const lastInitial = lastFirstChar.toLocaleUpperCase()
  return lastInitial ? `Verified buyer - ${first} ${lastInitial}.` : `Verified buyer - ${first}`
}

/**
 * Pool-scoped schema availability check for migration 026.
 * - Caches `true` per pool.
 * - Caches `false` only briefly (10s) so applying 026 refreshes automatically.
 * - Never swallows or caches genuine database connection errors.
 */
export async function hasSellerReviewsTable(pool) {
  const cached = sellerReviewsTableCache.get(pool)
  if (cached) {
    if (cached.value === true || Date.now() < cached.expiresAt) {
      return cached.value
    }
  }

  const [tables] = await pool.query(
    `SELECT TABLE_NAME AS tableName
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME IN ('seller_reviews', 'seller_review_responses', 'seller_review_moderation_events')`,
  )
  const hasTables = Array.isArray(tables) && tables.length >= 3
  let ready = false
  if (hasTables) {
    const [cols] = await pool.query(
      `SELECT COLUMN_NAME AS col
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'seller_profiles'
         AND COLUMN_NAME IN ('rating_avg', 'rating_count')`,
    )
    ready = Array.isArray(cols) && cols.length === 2
  }

  sellerReviewsTableCache.set(pool, {
    value: ready,
    expiresAt: ready ? Infinity : Date.now() + SELLER_REVIEWS_CACHE_TTL_FALSE_MS,
  })
  return ready
}

/**
 * Recomputes rating_avg and rating_count from published, non-deleted seller_reviews
 * inside the active transaction AFTER locking the seller_profiles row with FOR UPDATE.
 */
export async function recomputeSellerRatingAggregates(conn, sellerId) {
  const [[locked]] = await conn.query(
    `SELECT id FROM seller_profiles WHERE id = ? FOR UPDATE`,
    [sellerId],
  )
  if (!locked) return { ratingAvg: 0, ratingCount: 0 }

  const [[agg]] = await conn.query(
    `SELECT COUNT(*) AS ratingCount,
            COALESCE(ROUND(AVG(rating), 2), 0.00) AS ratingAvg
     FROM seller_reviews
     WHERE seller_id = ?
       AND status = 'published'
       AND deleted_at IS NULL`,
    [sellerId],
  )

  const ratingCount = Number(agg?.ratingCount || 0)
  const ratingAvg = ratingCount > 0 ? Number(agg?.ratingAvg || 0) : 0

  await conn.execute(
    `UPDATE seller_profiles
     SET rating_avg = ?, rating_count = ?
     WHERE id = ?`,
    [ratingAvg, ratingCount, sellerId],
  )

  return { ratingAvg, ratingCount }
}

export async function findPublicSellerBySlug(pool, slug, { hasSellerReviews = true } = {}) {
  const ratingSelect = hasSellerReviews
    ? 'sp.rating_avg AS ratingAvg, sp.rating_count AS ratingCount'
    : '0.00 AS ratingAvg, 0 AS ratingCount'

  const [rows] = await pool.query(
    `SELECT sp.id,
            sp.store_name AS storeName,
            sp.store_slug AS storeSlug,
            sp.state_code AS stateCode,
            sp.service_region AS serviceRegion,
            sp.created_at AS joinedAt,
            ${ratingSelect}
     FROM seller_profiles sp
     INNER JOIN users u ON u.id = sp.user_id
     WHERE sp.store_slug = ?
       AND sp.kyc_status = 'approved'
       AND u.status = 'active'
     LIMIT 1`,
    [slug],
  )
  const seller = rows[0] || null
  if (!seller) return null

  const [[prodCountRow]] = await pool.query(
    `SELECT COUNT(*) AS productCount
     FROM products p
     ${PUBLIC_PRODUCT_JOINS}
     WHERE p.seller_id = ? AND ${PUBLIC_ELIGIBILITY_SQL}`,
    [seller.id],
  )

  let distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 }
  let ratingCount = Number(seller.ratingCount || 0)
  let rawAvg = Number(seller.ratingAvg || 0)

  if (hasSellerReviews) {
    const [[distRow]] = await pool.query(
      `SELECT COUNT(*) AS ratingCount,
              COALESCE(ROUND(AVG(rating), 2), 0.00) AS ratingAvg,
              SUM(CASE WHEN rating = 5 THEN 1 ELSE 0 END) AS rating5,
              SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END) AS rating4,
              SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END) AS rating3,
              SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END) AS rating2,
              SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) AS rating1
       FROM seller_reviews
       WHERE seller_id = ?
         AND status = 'published'
         AND deleted_at IS NULL`,
      [seller.id],
    )
    ratingCount = Number(distRow?.ratingCount || 0)
    rawAvg = ratingCount > 0 ? Number(distRow?.ratingAvg || 0) : 0
    distribution = {
      5: Number(distRow?.rating5 || 0),
      4: Number(distRow?.rating4 || 0),
      3: Number(distRow?.rating3 || 0),
      2: Number(distRow?.rating2 || 0),
      1: Number(distRow?.rating1 || 0),
    }
  }

  return {
    id: seller.id,
    storeName: seller.storeName,
    storeSlug: seller.storeSlug,
    stateCode: seller.stateCode,
    serviceRegion: seller.serviceRegion || null,
    verified: true,
    joinedAt: seller.joinedAt,
    ratingCount,
    ratingAvg: ratingCount >= SELLER_RATING_THRESHOLD ? rawAvg : null,
    distribution,
    productCount: Number(prodCountRow?.productCount || 0),
  }
}

export async function listPublicSellerReviews(pool, sellerId, { page = 1, pageSize = 10 } = {}) {
  const offset = (page - 1) * pageSize
  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM seller_reviews
     WHERE seller_id = ?
       AND status = 'published'
       AND deleted_at IS NULL`,
    [sellerId],
  )
  const total = Number(countRow?.total || 0)

  const [rows] = await pool.query(
    `SELECT sr.id,
            sr.rating,
            sr.comment,
            sr.created_at AS createdAt,
            sr.edited_at AS editedAt,
            u.full_name AS buyerFullName,
            srr.response_text AS responseText,
            srr.status AS responseStatus,
            srr.created_at AS responseCreatedAt,
            srr.updated_at AS responseUpdatedAt
     FROM seller_reviews sr
     INNER JOIN users u ON u.id = sr.buyer_id
     LEFT JOIN seller_review_responses srr ON srr.seller_review_id = sr.id
     WHERE sr.seller_id = ?
       AND sr.status = 'published'
       AND sr.deleted_at IS NULL
     ORDER BY sr.created_at DESC, sr.id DESC
     LIMIT ? OFFSET ?`,
    [sellerId, pageSize, offset],
  )

  return {
    items: rows.map((row) => ({
      id: row.id,
      rating: Number(row.rating),
      comment: row.comment || null,
      createdAt: row.createdAt,
      editedAt: row.editedAt || null,
      reviewerLabel: formatReviewerLabel(row.buyerFullName),
      response:
        row.responseText && row.responseStatus === 'published'
          ? {
              responseText: row.responseText,
              createdAt: row.responseCreatedAt,
              updatedAt: row.responseUpdatedAt,
            }
          : null,
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  }
}

/**
 * Delivered timestamp rule:
 * 1. Use shipments.delivered_at when present; if a sub-order has multiple shipments,
 *    use MAX(s.delivered_at) once all shipments have delivered_at populated.
 * 2. Otherwise fall back to the earliest 'delivered' transition in seller_order_events.
 * 3. Never use seller_orders.updated_at.
 */
export async function findSuborderEligibilityContext(pool, sellerOrderId) {
  const [rows] = await pool.query(
    `SELECT so.id AS sellerOrderId,
            so.order_id AS orderId,
            so.seller_id AS sellerId,
            so.status AS suborderStatus,
            o.buyer_id AS buyerId,
            o.payment_state AS paymentState,
            sp.user_id AS sellerUserId,
            sp.store_name AS storeName,
            sp.store_slug AS storeSlug,
            (
              SELECT CASE
                WHEN COUNT(s.id) > 0 AND COUNT(s.id) = COUNT(s.delivered_at) THEN MAX(s.delivered_at)
                ELSE NULL
              END
              FROM shipments s
              WHERE s.seller_order_id = so.id
            ) AS shipmentDeliveredAt,
            (
              SELECT MIN(soe.created_at)
              FROM seller_order_events soe
              WHERE soe.seller_order_id = so.id AND soe.to_status = 'delivered'
            ) AS eventDeliveredAt
     FROM seller_orders so
     INNER JOIN orders o ON o.id = so.order_id
     INNER JOIN seller_profiles sp ON sp.id = so.seller_id
     WHERE so.id = ?
     LIMIT 1`,
    [sellerOrderId],
  )
  const row = rows[0] || null
  if (!row) return null
  return {
    ...row,
    deliveredAt: row.shipmentDeliveredAt || row.eventDeliveredAt || null,
  }
}

export async function findBuyerSellerReviewBySuborder(pool, sellerOrderId) {
  const [rows] = await pool.query(
    `SELECT id, seller_id AS sellerId, buyer_id AS buyerId, seller_order_id AS sellerOrderId,
            order_id AS orderId, rating, comment, status, deleted_at AS deletedAt,
            edited_at AS editedAt, created_at AS createdAt, updated_at AS updatedAt
     FROM seller_reviews
     WHERE seller_order_id = ?
     LIMIT 1`,
    [sellerOrderId],
  )
  return rows[0] || null
}

export async function findBuyerSellerReviewById(pool, reviewId) {
  const [rows] = await pool.query(
    `SELECT sr.id, sr.seller_id AS sellerId, sr.buyer_id AS buyerId, sr.seller_order_id AS sellerOrderId,
            sr.order_id AS orderId, sr.rating, sr.comment, sr.status, sr.deleted_at AS deletedAt,
            sr.edited_at AS editedAt, sr.created_at AS createdAt, sr.updated_at AS updatedAt,
            sp.store_name AS storeName, sp.store_slug AS storeSlug
     FROM seller_reviews sr
     INNER JOIN seller_profiles sp ON sp.id = sr.seller_id
     WHERE sr.id = ?
     LIMIT 1`,
    [reviewId],
  )
  return rows[0] || null
}

export async function createSellerReviewTx(pool, { sellerId, buyerId, sellerOrderId, orderId, rating, comment }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [result] = await conn.execute(
      `INSERT INTO seller_reviews (seller_id, buyer_id, seller_order_id, order_id, rating, comment, status)
       VALUES (?, ?, ?, ?, ?, ?, 'published')`,
      [sellerId, buyerId, sellerOrderId, orderId, rating, comment],
    )
    const reviewId = result.insertId

    await conn.execute(
      `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
       VALUES (?, ?, 'buyer', 'created', NULL, 'published', NULL)`,
      [reviewId, buyerId],
    )

    const aggregates = await recomputeSellerRatingAggregates(conn, sellerId)
    await conn.commit()
    return { reviewId, aggregates }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

export async function updateBuyerSellerReviewTx(pool, { reviewId, buyerId, sellerId, rating, comment }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await conn.execute(
      `UPDATE seller_reviews
       SET rating = ?, comment = ?, edited_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND buyer_id = ? AND status = 'published' AND deleted_at IS NULL`,
      [rating, comment, reviewId, buyerId],
    )

    await conn.execute(
      `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
       VALUES (?, ?, 'buyer', 'edited', 'published', 'published', NULL)`,
      [reviewId, buyerId],
    )

    const aggregates = await recomputeSellerRatingAggregates(conn, sellerId)
    await conn.commit()
    return { aggregates }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

export async function listSellerReviewsForPortal(pool, { sellerId, userId, page, pageSize, rating, replied, sort }) {
  const offset = (page - 1) * pageSize

  const [[summaryRow]] = await pool.query(
    `SELECT COUNT(*) AS totalCount,
            COALESCE(ROUND(AVG(sr.rating), 2), 0.00) AS ratingAvg,
            SUM(CASE WHEN sr.rating = 5 THEN 1 ELSE 0 END) AS r5,
            SUM(CASE WHEN sr.rating = 4 THEN 1 ELSE 0 END) AS r4,
            SUM(CASE WHEN sr.rating = 3 THEN 1 ELSE 0 END) AS r3,
            SUM(CASE WHEN sr.rating = 2 THEN 1 ELSE 0 END) AS r2,
            SUM(CASE WHEN sr.rating = 1 THEN 1 ELSE 0 END) AS r1,
            SUM(CASE WHEN srr.id IS NULL THEN 1 ELSE 0 END) AS unrepliedCount
     FROM seller_reviews sr
     LEFT JOIN seller_review_responses srr ON srr.seller_review_id = sr.id
     WHERE sr.seller_id = ?
       AND sr.status = 'published'
       AND sr.deleted_at IS NULL`,
    [sellerId],
  )

  const whereParts = [`sr.seller_id = ?`, `sr.status = 'published'`, `sr.deleted_at IS NULL`]
  const params = [sellerId]
  if (rating != null) {
    whereParts.push(`sr.rating = ?`)
    params.push(rating)
  }
  if (replied === 'true') {
    whereParts.push(`srr.id IS NOT NULL`)
  } else if (replied === 'false') {
    whereParts.push(`srr.id IS NULL`)
  }
  const whereSql = whereParts.join(' AND ')

  const orderSql =
    sort === 'oldest'
      ? 'sr.created_at ASC, sr.id ASC'
      : sort === 'rating_desc'
        ? 'sr.rating DESC, sr.created_at DESC, sr.id DESC'
        : sort === 'rating_asc'
          ? 'sr.rating ASC, sr.created_at DESC, sr.id DESC'
          : 'sr.created_at DESC, sr.id DESC'

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM seller_reviews sr
     LEFT JOIN seller_review_responses srr ON srr.seller_review_id = sr.id
     WHERE ${whereSql}`,
    params,
  )
  const total = Number(countRow?.total || 0)

  const [rows] = await pool.query(
    `SELECT sr.id, sr.rating, sr.comment, sr.status, sr.edited_at AS editedAt, sr.created_at AS createdAt,
            u.full_name AS buyerFullName,
            srr.id AS responseId, srr.response_text AS responseBody, srr.status AS responseStatus,
            CASE WHEN srr.updated_at > srr.created_at THEN srr.updated_at ELSE NULL END AS responseEditedAt,
            srr.created_at AS responseCreatedAt,
            rep.id AS reportId, rep.reason AS reportReason, rep.status AS reportStatus,
            rep.created_at AS reportCreatedAt
     FROM seller_reviews sr
     INNER JOIN users u ON u.id = sr.buyer_id
     LEFT JOIN seller_review_responses srr ON srr.seller_review_id = sr.id
     LEFT JOIN seller_review_reports rep
       ON rep.seller_review_id = sr.id AND rep.reporter_user_id = ?
     WHERE ${whereSql}
     ORDER BY ${orderSql}
     LIMIT ? OFFSET ?`,
    [userId, ...params, pageSize, offset],
  )

  return {
    summary: {
      ratingAvg: Number(summaryRow?.ratingAvg || 0),
      ratingCount: Number(summaryRow?.totalCount || 0),
      threshold: SELLER_RATING_THRESHOLD,
      distribution: {
        5: Number(summaryRow?.r5 || 0),
        4: Number(summaryRow?.r4 || 0),
        3: Number(summaryRow?.r3 || 0),
        2: Number(summaryRow?.r2 || 0),
        1: Number(summaryRow?.r1 || 0),
      },
      unrepliedCount: Number(summaryRow?.unrepliedCount || 0),
    },
    rows,
    total,
  }
}

export async function findSellerReviewForSellerById(pool, { reviewId, sellerId }) {
  const [rows] = await pool.query(
    `SELECT sr.id, sr.seller_id AS sellerId, sr.buyer_id AS buyerId, sr.rating, sr.status, sr.deleted_at AS deletedAt,
            sp.store_name AS storeName
     FROM seller_reviews sr
     INNER JOIN seller_profiles sp ON sp.id = sr.seller_id
     WHERE sr.id = ? AND sr.seller_id = ? AND sr.status = 'published' AND sr.deleted_at IS NULL
     LIMIT 1`,
    [reviewId, sellerId],
  )
  return rows[0] || null
}

export async function findSellerResponseByReviewId(pool, reviewId) {
  const [rows] = await pool.query(
    `SELECT id, seller_review_id AS sellerReviewId, seller_id AS sellerId,
            responder_user_id AS responderUserId, response_text AS body, status,
            CASE WHEN updated_at > created_at THEN updated_at ELSE NULL END AS editedAt,
            created_at AS createdAt
     FROM seller_review_responses
     WHERE seller_review_id = ?
     LIMIT 1`,
    [reviewId],
  )
  return rows[0] || null
}

export async function createSellerResponseTx(pool, { reviewId, sellerId, actorId, body }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [result] = await conn.execute(
      `INSERT INTO seller_review_responses (seller_review_id, seller_id, responder_user_id, response_text, status)
       VALUES (?, ?, ?, ?, 'published')`,
      [reviewId, sellerId, actorId, body],
    )
    const responseId = result.insertId
    await conn.execute(
      `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
       VALUES (?, ?, 'seller', 'seller_reply_created', 'published', 'published', NULL)`,
      [reviewId, actorId],
    )
    const [[row]] = await conn.query(
      `SELECT id, response_text AS body, status,
              CASE WHEN updated_at > created_at THEN updated_at ELSE NULL END AS editedAt,
              created_at AS createdAt
       FROM seller_review_responses WHERE id = ? LIMIT 1`,
      [responseId],
    )
    await conn.commit()
    return row
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

export async function updateSellerResponseTx(pool, { responseId, reviewId, sellerId, actorId, body }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await conn.execute(
      `UPDATE seller_review_responses
       SET response_text = ?, updated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND seller_id = ? AND status = 'published'`,
      [body, responseId, sellerId],
    )
    await conn.execute(
      `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
       VALUES (?, ?, 'seller', 'seller_reply_edited', 'published', 'published', NULL)`,
      [reviewId, actorId],
    )
    const [[row]] = await conn.query(
      `SELECT id, response_text AS body, status,
              CASE WHEN updated_at > created_at THEN updated_at ELSE NULL END AS editedAt,
              created_at AS createdAt
       FROM seller_review_responses WHERE id = ? LIMIT 1`,
      [responseId],
    )
    await conn.commit()
    return row
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

export async function createSellerReviewReportTx(pool, { reviewId, reporterUserId, reason, details }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [result] = await conn.execute(
      `INSERT INTO seller_review_reports (seller_review_id, reporter_user_id, reason, details, status)
       VALUES (?, ?, ?, ?, 'open')`,
      [reviewId, reporterUserId, reason, details],
    )
    const reportId = result.insertId
    await conn.execute(
      `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
       VALUES (?, ?, 'seller', 'seller_reported', 'published', 'published', ?)`,
      [reviewId, reporterUserId, reason],
    )
    const [[row]] = await conn.query(
      `SELECT id, reason, status, created_at AS createdAt
       FROM seller_review_reports WHERE id = ? LIMIT 1`,
      [reportId],
    )
    await conn.commit()
    return row
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

function makeRepoError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

export async function listAdminSellerReviews(pool, { page, pageSize, status, rating, sellerQuery, onlyOpenReports, q, sort }) {
  const offset = (page - 1) * pageSize
  const whereParts = []
  const params = []

  if (status && status !== 'all') {
    whereParts.push(`sr.status = ?`)
    params.push(status)
  }
  if (rating != null) {
    whereParts.push(`sr.rating = ?`)
    params.push(rating)
  }
  if (sellerQuery) {
    const like = `%${sellerQuery}%`
    whereParts.push(`(sp.store_name LIKE ? OR sp.store_slug LIKE ?)`)
    params.push(like, like)
  }
  if (q) {
    whereParts.push(`sr.comment LIKE ?`)
    params.push(`%${q}%`)
  }
  if (onlyOpenReports) {
    whereParts.push(`EXISTS (SELECT 1 FROM seller_review_reports r_open WHERE r_open.seller_review_id = sr.id AND r_open.status = 'open')`)
  }

  const whereSql = whereParts.length ? whereParts.join(' AND ') : '1=1'
  const orderSql =
    sort === 'lowest_rating'
      ? 'sr.rating ASC, sr.created_at DESC, sr.id DESC'
      : sort === 'most_reports'
        ? 'openReportCount DESC, reportCount DESC, sr.created_at DESC, sr.id DESC'
        : 'sr.created_at DESC, sr.id DESC'

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM seller_reviews sr
     INNER JOIN seller_profiles sp ON sp.id = sr.seller_id
     WHERE ${whereSql}`,
    params,
  )
  const total = Number(countRow?.total || 0)

  const [rows] = await pool.query(
    `SELECT sr.id, sr.seller_id AS sellerId, sr.rating, sr.comment, sr.status,
            sr.moderation_note AS moderationNote, sr.moderated_by AS moderatedBy, sr.moderated_at AS moderatedAt,
            sr.deleted_at AS deletedAt, sr.edited_at AS editedAt, sr.created_at AS createdAt,
            sp.store_name AS storeName, sp.store_slug AS storeSlug,
            bu.full_name AS buyerFullName,
            srr.id AS responseId, srr.response_text AS responseBody, srr.status AS responseStatus,
            srr.hidden_reason AS responseHiddenReason, srr.created_at AS responseCreatedAt,
            COUNT(rep.id) AS reportCount,
            COALESCE(SUM(CASE WHEN rep.status = 'open' THEN 1 ELSE 0 END), 0) AS openReportCount
     FROM seller_reviews sr
     INNER JOIN seller_profiles sp ON sp.id = sr.seller_id
     INNER JOIN users bu ON bu.id = sr.buyer_id
     LEFT JOIN seller_review_responses srr ON srr.seller_review_id = sr.id
     LEFT JOIN seller_review_reports rep ON rep.seller_review_id = sr.id
     WHERE ${whereSql}
     GROUP BY sr.id, sp.store_name, sp.store_slug, bu.full_name,
              srr.id, srr.response_text, srr.status, srr.hidden_reason, srr.created_at
     ORDER BY ${orderSql}
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  )

  return { rows, total }
}

export async function moderateSellerReviewInConn(conn, { adminUserId, reviewId, nextStatus, note }) {
  // Read seller_id first without locking so we always lock seller_profiles BEFORE seller_reviews
  // (same lock order as createSellerReviewTx and updateBuyerSellerReviewTx to prevent deadlocks).
  const [[lookup]] = await conn.query(
    `SELECT seller_id AS sellerId FROM seller_reviews WHERE id = ? LIMIT 1`,
    [reviewId],
  )
  if (!lookup) {
    throw makeRepoError(404, 'review_not_found', 'Seller review not found.')
  }

  const [[sellerRow]] = await conn.query(
    `SELECT id, user_id AS sellerUserId, store_name AS storeName
     FROM seller_profiles
     WHERE id = ?
     FOR UPDATE`,
    [lookup.sellerId],
  )
  if (!sellerRow) {
    throw makeRepoError(404, 'seller_not_found', 'Seller store not found.')
  }

  const [[review]] = await conn.query(
    `SELECT id, seller_id AS sellerId, buyer_id AS buyerId, status, deleted_at AS deletedAt
     FROM seller_reviews
     WHERE id = ?
     FOR UPDATE`,
    [reviewId],
  )
  if (!review) {
    throw makeRepoError(404, 'review_not_found', 'Seller review not found.')
  }
  if (review.status === 'deleted' || review.deletedAt) {
    throw makeRepoError(409, 'review_deleted', 'Deleted reviews cannot be restored or modified.')
  }
  if (review.status === nextStatus) {
    throw makeRepoError(409, 'already_in_status', `Review is already "${nextStatus}".`)
  }
  if (nextStatus === 'published' && review.status !== 'hidden') {
    throw makeRepoError(409, 'invalid_state_transition', 'Only hidden reviews can be restored to published.')
  }

  if (nextStatus === 'deleted') {
    await conn.execute(
      `UPDATE seller_reviews
       SET status = 'deleted', deleted_at = UTC_TIMESTAMP(3), deleted_by = ?,
           moderation_note = ?, moderated_by = ?, moderated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND status <> 'deleted' AND deleted_at IS NULL`,
      [adminUserId, note ?? null, adminUserId, reviewId],
    )
  } else {
    await conn.execute(
      `UPDATE seller_reviews
       SET status = ?, moderation_note = ?, moderated_by = ?, moderated_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND status <> 'deleted' AND deleted_at IS NULL`,
      [nextStatus, note ?? null, adminUserId, reviewId],
    )
  }

  const action =
    nextStatus === 'hidden'
      ? 'admin_hidden'
      : nextStatus === 'deleted'
        ? 'admin_deleted'
        : 'admin_restored'

  await conn.execute(
    `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
     VALUES (?, ?, 'admin', ?, ?, ?, ?)`,
    [reviewId, adminUserId, action, review.status, nextStatus, note ?? null],
  )

  await recordAuditLog(conn, {
    actorId: adminUserId,
    action: `seller_review_${nextStatus}`,
    entityType: 'seller_review',
    entityId: reviewId,
    metadata: {
      previousStatus: review.status,
      nextStatus,
      sellerId: review.sellerId,
    },
  })

  const aggregates = await recomputeSellerRatingAggregates(conn, review.sellerId)
  return {
    reviewId,
    previousStatus: review.status,
    status: nextStatus,
    sellerId: review.sellerId,
    sellerUserId: sellerRow.sellerUserId,
    storeName: sellerRow.storeName,
    buyerId: review.buyerId,
    aggregates,
  }
}

export async function moderateSellerReviewTx(pool, args) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const result = await moderateSellerReviewInConn(conn, args)
    await conn.commit()
    return result
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

export async function moderateSellerResponseTx(pool, { adminUserId, responseId, nextStatus, reason }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[existing]] = await conn.query(
      `SELECT srr.id, srr.seller_review_id AS sellerReviewId, srr.seller_id AS sellerId,
              srr.status, sp.user_id AS sellerUserId, sp.store_name AS storeName
       FROM seller_review_responses srr
       INNER JOIN seller_profiles sp ON sp.id = srr.seller_id
       WHERE srr.id = ?
       FOR UPDATE`,
      [responseId],
    )
    if (!existing) {
      throw makeRepoError(404, 'response_not_found', 'Seller reply not found.')
    }
    if (existing.status === nextStatus) {
      throw makeRepoError(409, 'already_in_status', `Seller reply is already "${nextStatus}".`)
    }

    if (nextStatus === 'hidden') {
      await conn.execute(
        `UPDATE seller_review_responses
         SET status = 'hidden', hidden_reason = ?, hidden_by = ?, hidden_at = UTC_TIMESTAMP(3)
         WHERE id = ?`,
        [reason, adminUserId, responseId],
      )
    } else {
      await conn.execute(
        `UPDATE seller_review_responses
         SET status = 'published', hidden_reason = NULL, hidden_by = NULL, hidden_at = NULL
         WHERE id = ?`,
        [responseId],
      )
    }

    const action = nextStatus === 'hidden' ? 'admin_response_hidden' : 'admin_response_restored'
    await conn.execute(
      `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
       VALUES (?, ?, 'admin', ?, ?, ?, ?)`,
      [existing.sellerReviewId, adminUserId, action, existing.status, nextStatus, reason],
    )

    await recordAuditLog(conn, {
      actorId: adminUserId,
      action: `seller_review_response_${nextStatus}`,
      entityType: 'seller_review_response',
      entityId: responseId,
      metadata: {
        reviewId: existing.sellerReviewId,
        previousStatus: existing.status,
        nextStatus,
        sellerId: existing.sellerId,
      },
    })

    await conn.commit()
    return {
      responseId,
      reviewId: existing.sellerReviewId,
      previousStatus: existing.status,
      status: nextStatus,
      reason,
      sellerUserId: existing.sellerUserId,
      storeName: existing.storeName,
    }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

export async function listAdminSellerReports(pool, { page, pageSize, status }) {
  const offset = (page - 1) * pageSize
  const whereParts = []
  const params = []
  if (status && status !== 'all') {
    whereParts.push(`rep.status = ?`)
    params.push(status)
  }
  const whereSql = whereParts.length ? whereParts.join(' AND ') : '1=1'

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM seller_review_reports rep
     WHERE ${whereSql}`,
    params,
  )
  const total = Number(countRow?.total || 0)

  const [rows] = await pool.query(
    `SELECT rep.id, rep.seller_review_id AS sellerReviewId, rep.reporter_user_id AS reporterUserId,
            rep.reason, rep.details, rep.status, rep.resolution_note AS resolutionNote,
            rep.reviewed_at AS reviewedAt, rep.created_at AS createdAt,
            sr.rating, sr.comment, sr.status AS reviewStatus,
            bu.full_name AS buyerFullName,
            sp.id AS sellerId, sp.store_name AS storeName, sp.store_slug AS storeSlug
     FROM seller_review_reports rep
     INNER JOIN seller_reviews sr ON sr.id = rep.seller_review_id
     INNER JOIN seller_profiles sp ON sp.id = sr.seller_id
     INNER JOIN users bu ON bu.id = sr.buyer_id
     WHERE ${whereSql}
     ORDER BY CASE WHEN rep.status = 'open' THEN 0 ELSE 1 END, rep.created_at DESC, rep.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  )

  return { rows, total }
}

export async function resolveSellerReportTx(pool, { adminUserId, reportId, status, resolutionNote, hideReview }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const [[report]] = await conn.query(
      `SELECT rep.id, rep.seller_review_id AS sellerReviewId, rep.reporter_user_id AS reporterUserId,
              rep.status, sr.status AS reviewStatus, sp.store_name AS storeName
       FROM seller_review_reports rep
       INNER JOIN seller_reviews sr ON sr.id = rep.seller_review_id
       INNER JOIN seller_profiles sp ON sp.id = sr.seller_id
       WHERE rep.id = ?
       FOR UPDATE`,
      [reportId],
    )
    if (!report) {
      throw makeRepoError(404, 'report_not_found', 'Review report not found.')
    }
    if (report.status !== 'open') {
      throw makeRepoError(409, 'report_already_resolved', `Report is already "${report.status}".`)
    }

    let moderatedReview = null
    if (hideReview) {
      if (report.reviewStatus === 'deleted') {
        throw makeRepoError(409, 'review_deleted', 'Cannot hide a review that has already been deleted.')
      }
      if (report.reviewStatus === 'published') {
        moderatedReview = await moderateSellerReviewInConn(conn, {
          adminUserId,
          reviewId: report.sellerReviewId,
          nextStatus: 'hidden',
          note: resolutionNote,
        })
      }
    }

    await conn.execute(
      `UPDATE seller_review_reports
       SET status = ?, reviewed_by = ?, reviewed_at = UTC_TIMESTAMP(3), resolution_note = ?
       WHERE id = ?`,
      [status, adminUserId, resolutionNote, reportId],
    )

    await conn.execute(
      `INSERT INTO seller_review_moderation_events (seller_review_id, actor_id, actor_role, action, from_status, to_status, note)
       VALUES (?, ?, 'admin', ?, ?, ?, ?)`,
      [
        report.sellerReviewId,
        adminUserId,
        status === 'reviewed' ? 'admin_report_reviewed' : 'admin_report_dismissed',
        report.reviewStatus,
        moderatedReview ? moderatedReview.status : report.reviewStatus,
        resolutionNote,
      ],
    )

    await recordAuditLog(conn, {
      actorId: adminUserId,
      action: `seller_review_report_${status}`,
      entityType: 'seller_review_report',
      entityId: reportId,
      metadata: {
        reviewId: report.sellerReviewId,
        hideReview: Boolean(hideReview),
      },
    })

    await conn.commit()
    return {
      reportId,
      reviewId: report.sellerReviewId,
      status,
      resolutionNote,
      reporterUserId: report.reporterUserId,
      storeName: report.storeName,
      moderatedReview,
    }
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

export async function findAdminSellerReviewExists(pool, reviewId) {
  const [rows] = await pool.query(`SELECT id FROM seller_reviews WHERE id = ? LIMIT 1`, [reviewId])
  return Boolean(rows[0])
}

export async function listSellerReviewHistory(pool, reviewId) {
  const [rows] = await pool.query(
    `SELECT id, seller_review_id AS sellerReviewId, actor_id AS actorId, actor_role AS actorRole,
            action, from_status AS fromStatus, to_status AS toStatus, note, created_at AS createdAt
     FROM seller_review_moderation_events
     WHERE seller_review_id = ?
     ORDER BY created_at DESC, id DESC`,
    [reviewId],
  )
  return rows
}
