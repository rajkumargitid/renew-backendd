import crypto from 'node:crypto'

export async function listAdminRefundsAndObligations(pool, { status = 'all', q = '', page = 1, pageSize = 20 } = {}) {
  const offset = (page - 1) * pageSize
  const whereObl = ['1=1']
  const paramsObl = []

  if (status && status !== 'all' && ['pending', 'initiated', 'refunded', 'failed'].includes(status)) {
    whereObl.push('soro.status = ?')
    paramsObl.push(status)
  }
  if (q && q.trim()) {
    const like = `%${q.trim()}%`
    whereObl.push('(o.order_no LIKE ? OR so.suborder_no LIKE ? OR sp.store_name LIKE ?)')
    paramsObl.push(like, like, like)
  }

  const [[{ total }]] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM seller_order_refund_obligations soro
     INNER JOIN orders o ON o.id = soro.order_id
     INNER JOIN seller_orders so ON so.id = soro.seller_order_id
     INNER JOIN seller_profiles sp ON sp.id = so.seller_id
     WHERE ${whereObl.join(' AND ')}`,
    paramsObl,
  )

  const [obligations] = await pool.query(
    `SELECT soro.id, soro.seller_order_id AS sellerOrderId, soro.order_id AS orderId,
            soro.amount_paise AS amountPaise, soro.reason, soro.status,
            soro.created_at AS createdAt, soro.updated_at AS updatedAt,
            o.order_no AS orderNo, o.payment_state AS orderPaymentState, o.grand_total_paise AS orderGrandTotalPaise,
            so.suborder_no AS suborderNo, so.status AS suborderStatus,
            so.cancelled_role AS cancelledRole, so.cancelled_at AS cancelledAt,
            sp.id AS sellerId, sp.store_name AS storeName,
            p.id AS paymentId, p.provider_payment_id AS providerPaymentId,
            p.amount_paise AS paymentAmountPaise, p.refunded_paise AS paymentRefundedPaise, p.status AS paymentStatus
     FROM seller_order_refund_obligations soro
     INNER JOIN orders o ON o.id = soro.order_id
     INNER JOIN seller_orders so ON so.id = soro.seller_order_id
     INNER JOIN seller_profiles sp ON sp.id = so.seller_id
     LEFT JOIN payments p ON p.order_id = o.id AND p.status IN ('paid', 'partially_refunded', 'refunded')
     WHERE ${whereObl.join(' AND ')}
     ORDER BY soro.created_at DESC, soro.id DESC
     LIMIT ? OFFSET ?`,
    [...paramsObl, pageSize, offset],
  )

  const whereRef = ['1=1']
  const paramsRef = []
  if (
    status &&
    status !== 'all' &&
    ['requested', 'dispatching', 'pending', 'reconciliation_required', 'processed', 'failed'].includes(status)
  ) {
    whereRef.push('r.status = ?')
    paramsRef.push(status)
  }
  if (q && q.trim()) {
    const like = `%${q.trim()}%`
    whereRef.push('(o.order_no LIKE ? OR r.provider_refund_id LIKE ? OR r.provider_payment_id LIKE ? OR r.receipt LIKE ?)')
    paramsRef.push(like, like, like, like)
  }

  const [refunds] = await pool.query(
    `SELECT r.id, r.order_id AS orderId, r.payment_id AS paymentId, r.seller_order_id AS sellerOrderId,
            r.obligation_id AS obligationId, r.payment_exception_id AS paymentExceptionId,
            r.provider, r.provider_payment_id AS providerPaymentId, r.provider_refund_id AS providerRefundId,
            r.idempotency_key AS idempotencyKey, r.receipt, r.amount_paise AS amountPaise,
            r.currency, r.refund_type AS refundType, r.status, r.provider_status AS providerStatus,
            r.reason, r.failure_reason AS failureReason, r.reconciliation_note AS reconciliationNote,
            r.last_reconciled_at AS lastReconciledAt, r.initiated_by AS initiatedBy,
            r.dispatched_at AS dispatchedAt, r.confirmed_at AS confirmedAt, r.created_at AS createdAt,
            o.order_no AS orderNo, so.suborder_no AS suborderNo, u.full_name AS initiatedByName
     FROM refunds r
     INNER JOIN orders o ON o.id = r.order_id
     LEFT JOIN seller_orders so ON so.id = r.seller_order_id
     LEFT JOIN users u ON u.id = r.initiated_by
     WHERE ${whereRef.join(' AND ')}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 100`,
    paramsRef,
  )

  return {
    obligations: obligations.map((row) => ({
      ...row,
      amountPaise: Number(row.amountPaise),
      orderGrandTotalPaise: Number(row.orderGrandTotalPaise || 0),
      paymentAmountPaise: row.paymentAmountPaise != null ? Number(row.paymentAmountPaise) : null,
      paymentRefundedPaise: row.paymentRefundedPaise != null ? Number(row.paymentRefundedPaise) : 0,
    })),
    refunds: refunds.map((r) => ({
      ...r,
      amountPaise: Number(r.amountPaise),
    })),
    pagination: {
      page,
      pageSize,
      total: Number(total || 0),
      totalPages: Math.max(1, Math.ceil(Number(total || 0) / pageSize)),
    },
  }
}

export async function findRefundById(executor, refundId, { forUpdate = false } = {}) {
  const lockSql = forUpdate ? ' FOR UPDATE' : ''
  const [rows] = await executor.query(
    `SELECT id, order_id AS orderId, payment_id AS paymentId, seller_order_id AS sellerOrderId,
            obligation_id AS obligationId, payment_exception_id AS paymentExceptionId,
            provider, provider_payment_id AS providerPaymentId, provider_refund_id AS providerRefundId,
            idempotency_key AS idempotencyKey, receipt, request_payload AS requestPayload,
            request_fingerprint AS requestFingerprint, amount_paise AS amountPaise, currency,
            refund_type AS refundType, status, provider_status AS providerStatus,
            reason, failure_reason AS failureReason, reconciliation_note AS reconciliationNote,
            last_reconciled_at AS lastReconciledAt, initiated_by AS initiatedBy,
            dispatch_token AS dispatchToken, dispatched_at AS dispatchedAt,
            confirmed_at AS confirmedAt, created_at AS createdAt
     FROM refunds
     WHERE id = ?
     LIMIT 1${lockSql}`,
    [refundId],
  )
  const r = rows[0] || null
  return r ? { ...r, amountPaise: Number(r.amountPaise) } : null
}

export async function findRefundByProviderOrReceipt(executor, { providerRefundId = null, localRefundId = null, receipt = null }) {
  if (providerRefundId) {
    const [rows] = await executor.query(
      `SELECT id FROM refunds WHERE provider_refund_id = ? LIMIT 1`,
      [providerRefundId],
    )
    if (rows[0]) return findRefundById(executor, rows[0].id, { forUpdate: true })
  }
  if (localRefundId && Number.isInteger(Number(localRefundId))) {
    const found = await findRefundById(executor, Number(localRefundId), { forUpdate: true })
    if (found) return found
  }
  if (receipt) {
    const [rows] = await executor.query(
      `SELECT id FROM refunds WHERE receipt = ? LIMIT 1`,
      [receipt],
    )
    if (rows[0]) return findRefundById(executor, rows[0].id, { forUpdate: true })
  }
  return null
}

export async function sumReservedAndProcessedForPayment(conn, paymentId) {
  const [[row]] = await conn.query(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'processed' THEN amount_paise ELSE 0 END), 0) AS processedPaise,
       COALESCE(SUM(CASE WHEN status IN ('requested', 'dispatching', 'pending', 'reconciliation_required', 'processed') THEN amount_paise ELSE 0 END), 0) AS reservedAndProcessedPaise
     FROM refunds
     WHERE payment_id = ?`,
    [paymentId],
  )
  return {
    processedPaise: Number(row?.processedPaise || 0),
    reservedAndProcessedPaise: Number(row?.reservedAndProcessedPaise || 0),
  }
}

export async function sumReservedAndProcessedForObligation(conn, obligationId) {
  const [[row]] = await conn.query(
    `SELECT
       COALESCE(SUM(CASE WHEN status IN ('requested', 'dispatching', 'pending', 'reconciliation_required', 'processed') THEN amount_paise ELSE 0 END), 0) AS activeAmountPaise
     FROM refunds
     WHERE obligation_id = ?`,
    [obligationId],
  )
  return Number(row?.activeAmountPaise || 0)
}

export function buildRefundPayloadAndFingerprint({ providerPaymentId, amountPaise, receipt, notes }) {
  const payload = {
    providerPaymentId,
    amount: Number(amountPaise),
    speed: 'normal',
    receipt: String(receipt).slice(0, 40),
    notes,
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex')
  return { payload, fingerprint }
}
