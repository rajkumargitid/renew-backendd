import { getDashboardSchemaCapabilities } from '../dashboards/dashboard.sql.js'
import { getDefaultCommissionConfig } from '../checkout/checkout.repository.js'
import { hasShipmentExtendedColumns } from '../orders/fulfilment.repository.js'

const LOW_STOCK_THRESHOLD = 5

export async function findSellerProfileByUserId(pool, userId) {
  const [rows] = await pool.query(
    `SELECT sp.id, sp.user_id AS userId, sp.store_name AS storeName, sp.store_slug AS storeSlug,
            sp.business_name AS businessName, sp.business_type AS businessType, sp.gstin,
            sp.state_code AS stateCode, sp.service_region AS serviceRegion,
            sp.support_email AS supportEmail, sp.support_phone AS supportPhone,
            sp.kyc_status AS kycStatus, sp.kyc_submission_version AS kycSubmissionVersion,
            sp.review_note AS reviewNote,
            sp.reviewed_at AS reviewedAt, sp.created_at AS createdAt, sp.updated_at AS updatedAt,
            u.email, u.full_name AS fullName, u.phone
     FROM seller_profiles sp
     INNER JOIN users u ON u.id = sp.user_id
     WHERE sp.user_id = ?
     LIMIT 1`,
    [userId],
  )
  return rows[0] ?? null
}

export async function updateSellerContactProfile(pool, sellerId, { storeName, serviceRegion, supportEmail, supportPhone }) {
  await pool.query(
    `UPDATE seller_profiles
     SET store_name = ?, service_region = ?, support_email = ?, support_phone = ?
     WHERE id = ?`,
    [storeName, serviceRegion ?? null, supportEmail ?? null, supportPhone ?? null, sellerId],
  )
}

export async function getSellerDashboardMetrics(pool, sellerId, userId) {
  const [[productStats]] = await pool.query(
    `SELECT
       COUNT(*) AS totalProducts,
       SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approvedProducts,
       SUM(CASE WHEN status = 'pending_review' THEN 1 ELSE 0 END) AS pendingReviewProducts,
       SUM(CASE WHEN status <> 'archived' AND (CAST(stock_on_hand AS SIGNED) - CAST(reserved_qty AS SIGNED)) <= ? THEN 1 ELSE 0 END) AS lowStockProducts
     FROM products
     WHERE seller_id = ?`,
    [LOW_STOCK_THRESHOLD, sellerId],
  )

  const [[orderStats]] = await pool.query(
    `SELECT
       COUNT(*) AS totalOrders,
       SUM(CASE WHEN status IN ('placed', 'accepted', 'packed', 'shipped') THEN 1 ELSE 0 END) AS activeOrders
     FROM seller_orders
     WHERE seller_id = ?`,
    [sellerId],
  )

  const [[notifStats]] = await pool.query(
    `SELECT COUNT(*) AS unreadNotifications FROM notifications WHERE user_id = ? AND read_at IS NULL`,
    [userId],
  )

  const [recentOrders] = await pool.query(
    `SELECT so.id, so.suborder_no AS suborderNo, so.status,
            so.item_subtotal_paise AS itemSubtotalPaise,
            o.order_no AS orderNo, o.created_at AS createdAt
     FROM seller_orders so
     INNER JOIN orders o ON o.id = so.order_id
     WHERE so.seller_id = ?
     ORDER BY o.created_at DESC
     LIMIT 5`,
    [sellerId],
  )

  return {
    metrics: {
      totalProducts: Number(productStats?.totalProducts || 0),
      approvedProducts: Number(productStats?.approvedProducts || 0),
      pendingReviewProducts: Number(productStats?.pendingReviewProducts || 0),
      lowStockProducts: Number(productStats?.lowStockProducts || 0),
      totalOrders: Number(orderStats?.totalOrders || 0),
      activeOrders: Number(orderStats?.activeOrders || 0),
      unreadNotifications: Number(notifStats?.unreadNotifications || 0),
    },
    recentOrders,
  }
}

export async function listSellerDocumentsMetadata(pool, sellerId) {
  const [rows] = await pool.query(
    `SELECT id, doc_type AS docType, original_filename AS originalFilename,
            mime_type AS mimeType, size_bytes AS sizeBytes, status,
            review_note AS reviewNote, reviewed_at AS reviewedAt, created_at AS createdAt
     FROM seller_documents
     WHERE seller_id = ?
     ORDER BY created_at DESC`,
    [sellerId],
  )
  return rows
}

export async function findSellerProfileForUpdate(conn, userId) {
  const [rows] = await conn.query(
    `SELECT sp.id, sp.user_id AS userId, sp.store_name AS storeName, sp.business_name AS businessName,
            sp.business_type AS businessType, sp.gstin, sp.state_code AS stateCode,
            sp.service_region AS serviceRegion, sp.support_email AS supportEmail,
            sp.support_phone AS supportPhone, sp.kyc_status AS kycStatus,
            sp.kyc_submission_version AS kycSubmissionVersion,
            u.status AS userStatus
     FROM seller_profiles sp
     INNER JOIN users u ON u.id = sp.user_id
     WHERE sp.user_id = ?
     LIMIT 1
     FOR UPDATE`,
    [userId],
  )
  return rows[0] ?? null
}

export async function updateSellerBusinessOnboarding(executor, sellerId, input) {
  await executor.query(
    `UPDATE seller_profiles
     SET store_name = ?, business_name = ?, business_type = ?, gstin = ?,
         state_code = ?, service_region = ?, support_email = ?, support_phone = ?
     WHERE id = ?`,
    [
      input.storeName,
      input.businessName,
      input.businessType,
      input.gstin ?? null,
      input.stateCode,
      input.serviceRegion,
      input.supportEmail,
      input.supportPhone,
      sellerId,
    ],
  )
}

export async function countSellerDocuments(executor, sellerId) {
  const [[{ total }]] = await executor.query(
    `SELECT COUNT(*) AS total FROM seller_documents WHERE seller_id = ?`,
    [sellerId],
  )
  return Number(total || 0)
}

export async function findSellerDocumentByIdForSeller(executor, documentId, sellerId) {
  const [rows] = await executor.query(
    `SELECT id, seller_id AS sellerId, doc_type AS docType, object_key AS objectKey,
            original_filename AS originalFilename, mime_type AS mimeType, size_bytes AS sizeBytes,
            status, review_note AS reviewNote, created_at AS createdAt
     FROM seller_documents
     WHERE id = ? AND seller_id = ?
     LIMIT 1`,
    [documentId, sellerId],
  )
  return rows[0] ?? null
}

export async function insertSellerDocument(executor, { sellerId, docType, objectKey, originalFilename, mimeType, sizeBytes }) {
  const [result] = await executor.query(
    `INSERT INTO seller_documents (seller_id, doc_type, object_key, original_filename, mime_type, size_bytes, status)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    [sellerId, docType, objectKey, originalFilename.slice(0, 255), mimeType, sizeBytes],
  )
  return result.insertId
}

export async function replaceSellerDocumentRow(executor, { documentId, sellerId, docType, objectKey, originalFilename, mimeType, sizeBytes }) {
  const [result] = await executor.query(
    `UPDATE seller_documents
     SET doc_type = ?, object_key = ?, original_filename = ?, mime_type = ?, size_bytes = ?, status = 'pending', review_note = NULL, reviewed_by = NULL, reviewed_at = NULL
     WHERE id = ? AND seller_id = ?`,
    [docType, objectKey, originalFilename.slice(0, 255), mimeType, sizeBytes, documentId, sellerId],
  )
  return result.affectedRows > 0
}

export async function deleteSellerDocumentRow(executor, documentId, sellerId) {
  const [result] = await executor.query(
    `DELETE FROM seller_documents WHERE id = ? AND seller_id = ?`,
    [documentId, sellerId],
  )
  return result.affectedRows > 0
}

export async function submitSellerKycStatus(executor, sellerId, nextVersion) {
  await executor.query(
    `UPDATE seller_profiles
     SET kyc_status = 'submitted', kyc_submission_version = ?, review_note = NULL, reviewed_by = NULL, reviewed_at = NULL
     WHERE id = ?`,
    [nextVersion, sellerId],
  )
}

export async function listSellerProductsPaginated(pool, sellerId, { page, pageSize, status, q = '' }) {
  const offset = (page - 1) * pageSize
  const conditions = ['p.seller_id = ?']
  const countParams = [sellerId]
  if (status && status !== 'all') {
    conditions.push('p.status = ?')
    countParams.push(status)
  }
  if (q && q.trim()) {
    conditions.push('(p.title LIKE ? OR p.sku LIKE ?)')
    const like = `%${q.trim()}%`
    countParams.push(like, like)
  }
  const whereClause = `WHERE ${conditions.join(' AND ')}`

  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM products p ${whereClause}`, countParams)
  const [rows] = await pool.query(
    `SELECT p.id, p.sku, p.slug, p.title, p.price_paise AS pricePaise,
            p.stock_on_hand AS stockOnHand, p.reserved_qty AS reservedQty,
            p.status, p.published_at AS publishedAt, p.updated_at AS updatedAt,
            c.name AS categoryName
     FROM products p
     INNER JOIN categories c ON c.id = p.category_id
     ${whereClause}
     ORDER BY p.updated_at DESC
     LIMIT ? OFFSET ?`,
    [...countParams, pageSize, offset],
  )

  return {
    items: rows.map((r) => ({
      ...r,
      availableQty: Math.max(0, Number(r.stockOnHand) - Number(r.reservedQty)),
      isPublished: r.status === 'approved' && Boolean(r.publishedAt),
    })),
    pagination: { page, pageSize, total: Number(total || 0), totalPages: Math.max(1, Math.ceil(Number(total || 0) / pageSize)) },
  }
}

export async function listSellerInventoryPaginated(pool, sellerId, { page, pageSize }) {
  const offset = (page - 1) * pageSize
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM products WHERE seller_id = ?`, [sellerId])
  const [rows] = await pool.query(
    `SELECT id, sku, title, stock_on_hand AS stockOnHand, reserved_qty AS reservedQty, status
     FROM products
     WHERE seller_id = ?
     ORDER BY (CAST(stock_on_hand AS SIGNED) - CAST(reserved_qty AS SIGNED)) ASC, updated_at DESC
     LIMIT ? OFFSET ?`,
    [sellerId, pageSize, offset],
  )

  return {
    items: rows.map((r) => {
      const availableQty = Math.max(0, Number(r.stockOnHand) - Number(r.reservedQty))
      const stockStatus = availableQty === 0 ? 'out_of_stock' : availableQty <= LOW_STOCK_THRESHOLD ? 'low_stock' : 'in_stock'
      return { ...r, availableQty, stockStatus }
    }),
    pagination: { page, pageSize, total: Number(total || 0), totalPages: Math.max(1, Math.ceil(Number(total || 0) / pageSize)) },
  }
}

export async function listSellerOrdersPaginated(pool, sellerId, { page, pageSize }) {
  const offset = (page - 1) * pageSize
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM seller_orders WHERE seller_id = ?`, [sellerId])
  const [rows] = await pool.query(
    `SELECT so.id, so.suborder_no AS suborderNo, so.status,
            so.item_subtotal_paise AS itemSubtotalPaise,
            o.order_no AS orderNo, o.created_at AS createdAt,
            sh.courier, sh.tracking_number AS trackingNumber, sh.shipped_at AS shippedAt, sh.delivered_at AS deliveredAt,
            (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi WHERE oi.seller_order_id = so.id) AS totalItems
     FROM seller_orders so
     INNER JOIN orders o ON o.id = so.order_id
     LEFT JOIN shipments sh ON sh.seller_order_id = so.id
     WHERE so.seller_id = ?
     ORDER BY o.created_at DESC
     LIMIT ? OFFSET ?`,
    [sellerId, pageSize, offset],
  )

  return {
    items: rows.map((r) => ({ ...r, totalItems: Number(r.totalItems || 0) })),
    pagination: { page, pageSize, total: Number(total || 0), totalPages: Math.max(1, Math.ceil(Number(total || 0) / pageSize)) },
  }
}

export async function findSellerOrderDetail(pool, sellerId, sellerOrderId) {
  const hasExtShip = await hasShipmentExtendedColumns(pool)
  const extShipCols = hasExtShip
    ? ', sh.tracking_url AS trackingUrl, sh.estimated_delivery_at AS estimatedDeliveryAt'
    : ', NULL AS trackingUrl, NULL AS estimatedDeliveryAt'
  let rows
  try {
    ;[rows] = await pool.query(
      `SELECT so.id, so.suborder_no AS suborderNo, so.status,
              so.item_subtotal_paise AS itemSubtotalPaise,
              so.shipping_total_paise AS shippingTotalPaise,
              so.seller_earning_paise AS sellerEarningPaise,
              so.rejection_reason AS rejectionReason,
              so.stock_restored_at AS stockRestoredAt,
              so.cancelled_role AS cancelledRole,
              so.cancelled_at AS cancelledAt,
              o.order_no AS orderNo, o.created_at AS createdAt, o.address_snapshot AS addressSnapshot,
              sh.courier, sh.tracking_number AS trackingNumber, sh.shipped_at AS shippedAt, sh.delivered_at AS deliveredAt${extShipCols}
       FROM seller_orders so
       INNER JOIN orders o ON o.id = so.order_id
       LEFT JOIN shipments sh ON sh.seller_order_id = so.id
       WHERE so.id = ? AND so.seller_id = ?
       LIMIT 1`,
      [sellerOrderId, sellerId],
    )
  } catch (err) {
    if (err?.code === 'ER_BAD_FIELD_ERROR' || err?.errno === 1054) {
      ;[rows] = await pool.query(
        `SELECT so.id, so.suborder_no AS suborderNo, so.status,
                so.item_subtotal_paise AS itemSubtotalPaise,
                so.shipping_total_paise AS shippingTotalPaise,
                so.seller_earning_paise AS sellerEarningPaise,
                o.order_no AS orderNo, o.created_at AS createdAt, o.address_snapshot AS addressSnapshot,
                sh.courier, sh.tracking_number AS trackingNumber, sh.shipped_at AS shippedAt, sh.delivered_at AS deliveredAt
         FROM seller_orders so
         INNER JOIN orders o ON o.id = so.order_id
         LEFT JOIN shipments sh ON sh.seller_order_id = so.id
         WHERE so.id = ? AND so.seller_id = ?
         LIMIT 1`,
        [sellerOrderId, sellerId],
      )
    } else {
      throw err
    }
  }
  const order = rows[0]
  if (!order) return null

  const [items] = await pool.query(
    `SELECT id, product_id AS productId, title_snapshot AS titleSnapshot, sku_snapshot AS skuSnapshot,
            unit_price_paise AS unitPricePaise, quantity, line_total_paise AS lineTotalPaise
     FROM order_items
     WHERE seller_order_id = ?
     ORDER BY id ASC`,
    [order.id],
  )

  const caps = await getDashboardSchemaCapabilities(pool)
  let events = []
  if (caps.hasSellerOrderEvents) {
    const [evRows] = await pool.query(
      `SELECT id, actor_role AS actorRole, from_status AS fromStatus, to_status AS toStatus, note, created_at AS createdAt
       FROM seller_order_events
       WHERE seller_order_id = ?
       ORDER BY created_at ASC, id ASC`,
      [order.id],
    )
    events = evRows
  }

  let refundObligation = null
  if (caps.hasRefundObligations) {
    const [roRows] = await pool.query(
      `SELECT id, amount_paise AS amountPaise, reason, status, created_at AS createdAt, updated_at AS updatedAt
       FROM seller_order_refund_obligations
       WHERE seller_order_id = ?
       LIMIT 1`,
      [order.id],
    )
    if (roRows[0]) {
      refundObligation = { ...roRows[0], amountPaise: Number(roRows[0].amountPaise) }
    }
  }

  const addr = typeof order.addressSnapshot === 'string' ? JSON.parse(order.addressSnapshot) : (order.addressSnapshot || {})
  return {
    id: order.id,
    suborderNo: order.suborderNo,
    orderNo: order.orderNo,
    status: order.status,
    itemSubtotalPaise: Number(order.itemSubtotalPaise),
    shippingTotalPaise: Number(order.shippingTotalPaise),
    effectiveEarningPaise: order.status === 'cancelled' ? 0 : Number(order.sellerEarningPaise || 0),
    rejectionReason: order.rejectionReason || null,
    stockRestoredAt: order.stockRestoredAt || null,
    cancelledRole: order.cancelledRole || null,
    cancelledAt: order.cancelledAt || null,
    refundObligation,
    createdAt: order.createdAt,
    shipment: order.trackingNumber
      ? {
          courier: order.courier,
          trackingNumber: order.trackingNumber,
          trackingUrl: order.trackingUrl || null,
          shippedAt: order.shippedAt,
          deliveredAt: order.deliveredAt,
          estimatedDeliveryAt: order.estimatedDeliveryAt || null,
        }
      : null,
    fulfilmentDestination: {
      recipientName: addr.recipientName || null,
      city: addr.city || null,
      stateCode: addr.stateCode || null,
      pincode: addr.pincode || null,
    },
    items,
    events,
  }
}

export async function getSellerEarningsOverview(pool, sellerId, { from = '', to = '', page = 1, pageSize = 15 } = {}) {
  const safePage = Math.max(1, Number(page || 1))
  const safePageSize = Math.min(50, Math.max(1, Number(pageSize || 15)))
  const offset = (safePage - 1) * safePageSize

  const conditions = ['so.seller_id = ?']
  const params = [sellerId]
  if (from) {
    conditions.push('o.created_at >= ?')
    params.push(`${from} 00:00:00`)
  }
  if (to) {
    conditions.push('o.created_at <= ?')
    params.push(`${to} 23:59:59.999`)
  }
  const where = `WHERE ${conditions.join(' AND ')}`

  const [[totals]] = await pool.query(
    `SELECT
       COUNT(*) AS totalSuborders,
       COALESCE(SUM(CASE WHEN so.status IN ('placed', 'accepted', 'packed', 'shipped', 'delivered', 'completed') THEN so.item_subtotal_paise ELSE 0 END), 0) AS paidOrderGrossPaise,
       COALESCE(SUM(CASE WHEN so.status IN ('placed', 'accepted', 'packed', 'shipped', 'delivered', 'completed') THEN so.commission_paise ELSE 0 END), 0) AS commissionPaise,
       COALESCE(SUM(CASE WHEN so.status IN ('placed', 'accepted', 'packed', 'shipped', 'delivered', 'completed') THEN so.seller_earning_paise ELSE 0 END), 0) AS effectiveNetEarningsPaise,
       COALESCE(SUM(CASE WHEN so.status = 'cancelled' AND o.payment_state IN ('paid', 'partially_refunded', 'refunded') THEN so.item_subtotal_paise ELSE 0 END), 0) AS cancelledOrderPaise,
       COALESCE(SUM(CASE WHEN ro.id IS NOT NULL THEN ro.amount_paise ELSE 0 END), 0) AS obligatedRefundPaise,
       COALESCE(SUM(CASE WHEN ro.status = 'refunded' THEN ro.amount_paise ELSE 0 END), 0) AS confirmedRefundedPaise
     FROM seller_orders so
     INNER JOIN orders o ON o.id = so.order_id
     LEFT JOIN seller_order_refund_obligations ro ON ro.seller_order_id = so.id
     ${where}`,
    params,
  )

  const [historyRows] = await pool.query(
    `SELECT so.id, so.suborder_no AS suborderNo, o.order_no AS orderNo, o.created_at AS createdAt,
            so.status, o.payment_state AS paymentState,
            so.item_subtotal_paise AS itemSubtotalPaise,
            so.commission_bps AS commissionBps,
            so.commission_paise AS commissionPaise,
            so.seller_earning_paise AS sellerEarningPaise,
            ro.amount_paise AS refundObligationPaise,
            ro.status AS refundObligationStatus
     FROM seller_orders so
     INNER JOIN orders o ON o.id = so.order_id
     LEFT JOIN seller_order_refund_obligations ro ON ro.seller_order_id = so.id
     ${where}
     ORDER BY o.created_at DESC, so.id DESC
     LIMIT ? OFFSET ?`,
    [...params, safePageSize, offset],
  )

  const commissionConfig = await getDefaultCommissionConfig(pool)
  const obligatedRefundPaise = Number(totals?.obligatedRefundPaise || 0)
  const confirmedRefundedPaise = Number(totals?.confirmedRefundedPaise || 0)
  const totalSuborders = Number(totals?.totalSuborders || 0)

  return {
    ledgerImplemented: false,
    settlementImplemented: false,
    commissionEnabled: Boolean(commissionConfig.enabled),
    totalSuborders,
    paidOrderGrossPaise: Number(totals?.paidOrderGrossPaise || 0),
    commissionPaise: Number(totals?.commissionPaise || 0),
    effectiveNetEarningsPaise: Number(totals?.effectiveNetEarningsPaise || 0),
    cancelledOrderPaise: Number(totals?.cancelledOrderPaise || 0),
    obligatedRefundPaise,
    confirmedRefundedPaise,
    outstandingRefundPaise: Math.max(0, obligatedRefundPaise - confirmedRefundedPaise),
    items: historyRows.map((r) => ({
      ...r,
      itemSubtotalPaise: Number(r.itemSubtotalPaise || 0),
      commissionBps: Number(r.commissionBps || 0),
      commissionPaise: Number(r.commissionPaise || 0),
      sellerEarningPaise: Number(r.sellerEarningPaise || 0),
      refundObligationPaise: r.refundObligationPaise !== null ? Number(r.refundObligationPaise) : null,
    })),
    pagination: {
      page: safePage,
      pageSize: safePageSize,
      total: totalSuborders,
      totalPages: Math.max(1, Math.ceil(totalSuborders / safePageSize)),
    },
    note: 'Calculated net earnings reflect captured seller suborders minus historical commission snapshots and exclude cancelled suborders. Bank settlement and payouts are not yet enabled.',
  }
}
