import crypto from 'node:crypto'
import { createTransactionalEmailService, isTransactionalEmailEnabled } from '../../services/email/index.js'
import { recordAuditLog } from '../audit/audit.repository.js'
import { createNotification } from '../notifications/notifications.repository.js'
import { getPaymentConfig } from './payments.config.js'
import { findOrderForPaymentForUpdate, findPaymentExceptionById, resolvePaymentExceptionRow } from './payments.repository.js'
import {
  buildRefundPayloadAndFingerprint,
  findRefundById,
  findRefundByProviderOrReceipt,
  listAdminRefundsAndObligations,
  sumReservedAndProcessedForObligation,
  sumReservedAndProcessedForPayment,
} from './refunds.repository.js'
import { createRazorpayAdapter } from './razorpay.adapter.js'

const ACTIVE_OR_DONE_REFUND_STATUSES = new Set([
  'requested',
  'dispatching',
  'pending',
  'reconciliation_required',
  'processed',
])

const CAPTURED_PAYMENT_STATUSES = new Set(['paid', 'partially_refunded', 'refunded', 'needs_review'])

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
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

async function notifyActiveAdmins(conn, { type, title, body, entityType, entityId }) {
  const [admins] = await conn.query(`SELECT id FROM users WHERE role = 'admin' AND status = 'active'`)
  for (const admin of admins) {
    await createNotification(conn, { userId: admin.id, type, title, body, entityType, entityId })
  }
}

function validateProviderRefundResponse(resp, expected) {
  if (!resp || typeof resp !== 'object') {
    throw createError(502, 'ambiguous_provider_response', 'Razorpay returned an empty refund response.')
  }
  if (!resp.id || String(resp.payment_id || '') !== String(expected.providerPaymentId)) {
    throw createError(502, 'ambiguous_provider_response', 'Razorpay refund response payment_id mismatch.')
  }
  if (Number(resp.amount) !== Number(expected.amountPaise)) {
    throw createError(502, 'ambiguous_provider_response', 'Razorpay refund response amount mismatch.')
  }
  if (String(resp.currency || '').toUpperCase() !== String(expected.currency || 'INR').toUpperCase()) {
    throw createError(502, 'ambiguous_provider_response', 'Razorpay refund response currency mismatch.')
  }
  if (expected.localRefundId && resp.notes?.local_refund_id && String(resp.notes.local_refund_id) !== String(expected.localRefundId)) {
    throw createError(502, 'ambiguous_provider_response', 'Razorpay refund response local_refund_id mismatch.')
  }
}

export function createRefundsService(pool, { env = process.env, adapterFactory = createRazorpayAdapter, emailService = null } = {}) {
  const activeEmailService = emailService || createTransactionalEmailService({ env })
  function resolveAdapter({ requireExecutionEnabled = true } = {}) {
    const config = getPaymentConfig(env)
    if (requireExecutionEnabled && !config.refundsExecutionEnabled) {
      throw createError(
        503,
        'refund_execution_disabled',
        'Refund execution is disabled by server configuration (REFUNDS_EXECUTION_ENABLED=false).',
      )
    }
    const adapter = adapterFactory({
      keyId: config.keyId,
      keySecret: config.keySecret,
      webhookSecret: config.webhookSecret,
    })
    return { config, adapter }
  }

  /**
   * Authoritatively applies a verified provider refund state inside a transaction
   * preserving lock order: orders -> payments -> seller_orders -> obligations -> refunds.
   */
  async function applyVerifiedRefundOutcome(conn, { refundId, providerRefundId = null, providerStatus, failureReason = null, actorId = null, source = 'api' }) {
    const initial = await findRefundById(conn, refundId)
    if (!initial) throw createError(404, 'refund_not_found', 'Refund record not found.')

    const order = await findOrderForPaymentForUpdate(conn, initial.orderId)
    const [[payment]] = await conn.query(
      `SELECT id, order_id AS orderId, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise,
              refunded_paise AS refundedPaise, status
       FROM payments WHERE id = ? LIMIT 1 FOR UPDATE`,
      [initial.paymentId],
    )
    if (initial.obligationId) {
      await conn.query(`SELECT id, status FROM seller_order_refund_obligations WHERE id = ? LIMIT 1 FOR UPDATE`, [
        initial.obligationId,
      ])
    }
    const refund = await findRefundById(conn, refundId, { forUpdate: true })

    // Monotonicity guard: never regress a confirmed processed refund back to pending/requested
    if (refund.status === 'processed') {
      return { refund, payment, order, alreadyProcessed: true }
    }

    const normalized = String(providerStatus || '').toLowerCase()
    let nextStatus = 'pending'
    if (normalized === 'processed') nextStatus = 'processed'
    else if (normalized === 'failed') nextStatus = 'failed'

    await conn.execute(
      `UPDATE refunds
       SET status = ?,
           provider_refund_id = COALESCE(?, provider_refund_id),
           provider_status = ?,
           failure_reason = ?,
           confirmed_at = CASE WHEN ? = 'processed' THEN COALESCE(confirmed_at, NOW(3)) ELSE confirmed_at END,
           last_reconciled_at = NOW(3)
       WHERE id = ?`,
      [nextStatus, providerRefundId, normalized || null, failureReason, nextStatus, refund.id],
    )

    if (nextStatus === 'processed') {
      const { processedPaise } = await sumReservedAndProcessedForPayment(conn, payment.id)
      const cappedProcessed = Math.min(Number(payment.amountPaise), processedPaise)
      const nextPaymentStatus = cappedProcessed >= Number(payment.amountPaise) ? 'refunded' : 'partially_refunded'

      await conn.execute(
        `UPDATE payments SET refunded_paise = ?, status = ? WHERE id = ?`,
        [cappedProcessed, nextPaymentStatus, payment.id],
      )

      // Update parent order payment_state only for valid marketplace order payments (not duplicate exception payments)
      const isDuplicatePaymentException =
        refund.paymentExceptionId != null &&
        ['paid', 'partially_refunded'].includes(order.paymentState) &&
        (await conn.query(
          `SELECT id FROM payments WHERE order_id = ? AND id <> ? AND status IN ('paid', 'partially_refunded') LIMIT 1`,
          [order.id, payment.id],
        ))[0].length > 0

      if (!isDuplicatePaymentException && ['paid', 'partially_refunded', 'needs_review'].includes(order.paymentState)) {
        await conn.execute(`UPDATE orders SET payment_state = ? WHERE id = ?`, [nextPaymentStatus, order.id])
      }

      if (refund.obligationId) {
        const [[oblRow]] = await conn.query(
          `SELECT id, amount_paise AS amountPaise FROM seller_order_refund_obligations WHERE id = ? LIMIT 1`,
          [refund.obligationId],
        )
        const [[oblProcessed]] = await conn.query(
          `SELECT COALESCE(SUM(amount_paise), 0) AS total FROM refunds WHERE obligation_id = ? AND status = 'processed'`,
          [refund.obligationId],
        )
        const oblTotal = Number(oblRow?.amountPaise || 0)
        if (oblTotal > 0 && Number(oblProcessed?.total || 0) >= oblTotal) {
          await conn.execute(
            `UPDATE seller_order_refund_obligations SET status = 'refunded' WHERE id = ?`,
            [refund.obligationId],
          )
        }
      }
      if (refund.paymentExceptionId) {
        await resolvePaymentExceptionRow(conn, {
          exceptionId: refund.paymentExceptionId,
          resolvedBy: actorId || refund.initiatedBy || order.buyerId,
          resolutionNote: `Refund ${providerRefundId || refund.id} processed (${source}).`,
        })
      }

      await createNotification(conn, {
        userId: order.buyerId,
        type: 'refund_processed',
        title: `Refund processed for ${order.orderNo}`,
        body: `Your refund of ₹${(refund.amountPaise / 100).toFixed(2)} (${providerRefundId || refund.receipt}) has been processed by Razorpay.`,
        entityType: 'order',
        entityId: order.id,
      })

      await recordAuditLog(conn, {
        actorId,
        action: 'refund.processed',
        entityType: 'refund',
        entityId: String(refund.id),
        metadata: {
          orderId: order.id,
          paymentId: payment.id,
          providerRefundId: providerRefundId || refund.providerRefundId,
          amountPaise: refund.amountPaise,
          source,
        },
      })

      if (isTransactionalEmailEnabled(env)) {
        const [[buyerRow]] = await conn.query(
          `SELECT email, full_name AS fullName FROM users WHERE id = ? LIMIT 1`,
          [order.buyerId],
        )
        if (buyerRow?.email) {
          let sellerGroups = []
          if (refund.obligationId) {
            const [itemRows] = await conn.query(
              `SELECT so.suborder_no AS suborderNo, sp.store_name AS storeName,
                      oi.title_snapshot AS title, oi.quantity
               FROM seller_order_refund_obligations ob
               INNER JOIN seller_orders so ON so.id = ob.seller_order_id
               INNER JOIN seller_profiles sp ON sp.id = so.seller_id
               INNER JOIN order_items oi ON oi.seller_order_id = so.id
               WHERE ob.id = ?
               ORDER BY oi.id ASC`,
              [refund.obligationId],
            )
            if (itemRows?.length) {
              sellerGroups = [
                {
                  suborderNo: itemRows[0].suborderNo,
                  storeName: itemRows[0].storeName,
                  items: itemRows.map((r) => ({ title: r.title, quantity: Number(r.quantity) })),
                },
              ]
            }
          }

          const isFullRefund = nextPaymentStatus === 'refunded'
          const originalPaidPaise = Number(payment.amountPaise || 0)
          const currentRefundPaise = Number(refund.amountPaise || 0)
          const remainingNetPaidPaise = Math.max(0, originalPaidPaise - cappedProcessed)

          await activeEmailService.enqueueEmail(conn, {
            eventType: isFullRefund ? 'buyer_full_refund_confirmed' : 'buyer_partial_refund_confirmed',
            dedupeKey: `refund:${refund.id}:confirmed`,
            recipientUserId: order.buyerId,
            recipientEmail: buyerRow.email,
            templateKey: isFullRefund ? 'buyer_full_refund_confirmed' : 'buyer_partial_refund_confirmed',
            templateVersion: 'v1',
            relatedEntityType: 'order',
            relatedEntityId: order.id,
            payload: {
              orderId: order.id,
              orderNo: order.orderNo,
              buyerName: buyerRow.fullName || 'Customer',
              confirmedAt: new Date().toISOString(),
              originalPaidPaise,
              currentRefundPaise,
              cumulativeRefundPaise: cappedProcessed,
              remainingNetPaidPaise,
              sellerGroups,
            },
          })
        }
      }
    } else if (nextStatus === 'failed') {
      if (refund.obligationId) {
        await conn.execute(
          `UPDATE seller_order_refund_obligations SET status = 'failed' WHERE id = ?`,
          [refund.obligationId],
        )
      }
      await notifyActiveAdmins(conn, {
        type: 'refund_failed',
        title: `Refund failed for ${order.orderNo}`,
        body: `Refund ${refund.receipt} failed: ${failureReason || 'Provider rejected refund'}.`,
        entityType: 'order',
        entityId: order.id,
      })
      await recordAuditLog(conn, {
        actorId,
        action: 'refund.failed',
        entityType: 'refund',
        entityId: String(refund.id),
        metadata: { orderId: order.id, paymentId: payment.id, failureReason, source },
      })
    }

    const updated = await findRefundById(conn, refund.id)
    return { refund: updated, alreadyProcessed: false }
  }

  async function dispatchRefundToProvider(adapter, refundRow, { actorId, source }) {
    const notes = {
      local_refund_id: String(refundRow.id),
      order_id: String(refundRow.orderId),
      ...(refundRow.obligationId ? { obligation_id: String(refundRow.obligationId) } : {}),
      ...(refundRow.paymentExceptionId ? { exception_id: String(refundRow.paymentExceptionId) } : {}),
    }

    let resp
    try {
      resp = await adapter.createRefund({
        providerPaymentId: refundRow.providerPaymentId,
        amountPaise: refundRow.amountPaise,
        receipt: refundRow.receipt,
        notes,
        idempotencyKey: refundRow.idempotencyKey,
      })
    } catch (err) {
      // Definitive 4xx before creation (not 409 conflict / timeout / 5xx)
      if (err?.code === 'provider_rejected' && err?.providerStatus && err.providerStatus >= 400 && err.providerStatus < 500 && err.providerStatus !== 409) {
        return withTransaction(pool, (conn) =>
          applyVerifiedRefundOutcome(conn, {
            refundId: refundRow.id,
            providerStatus: 'failed',
            failureReason: err.message,
            actorId,
            source,
          }),
        )
      }

      // Timeout, 5xx, network error, 409: MUST retain reservation and mark reconciliation_required
      return withTransaction(pool, async (conn) => {
        await findOrderForPaymentForUpdate(conn, refundRow.orderId)
        await conn.execute(
          `UPDATE refunds
           SET status = CASE WHEN status = 'processed' THEN status ELSE 'reconciliation_required' END,
               failure_reason = ?,
               reconciliation_note = 'Provider outcome uncertain; reconcile before retrying.'
           WHERE id = ?`,
          [err?.message || 'Provider timeout or unavailable', refundRow.id],
        )
        await notifyActiveAdmins(conn, {
          type: 'refund_reconciliation_required',
          title: `Refund reconciliation required (${refundRow.receipt})`,
          body: `Refund dispatch had an uncertain outcome (${err?.message || 'timeout'}). Reconcile before retrying.`,
          entityType: 'order',
          entityId: refundRow.orderId,
        })
        await recordAuditLog(conn, {
          actorId,
          action: 'refund.reconciliation_required',
          entityType: 'refund',
          entityId: String(refundRow.id),
          metadata: { reason: err?.message || 'uncertain_outcome', source },
        })
        return { refund: await findRefundById(conn, refundRow.id) }
      })
    }

    try {
      validateProviderRefundResponse(resp, {
        providerPaymentId: refundRow.providerPaymentId,
        amountPaise: refundRow.amountPaise,
        currency: refundRow.currency,
        localRefundId: refundRow.id,
      })
    } catch (validationErr) {
      return withTransaction(pool, async (conn) => {
        await conn.execute(
          `UPDATE refunds SET status = 'reconciliation_required', failure_reason = ? WHERE id = ?`,
          [validationErr.message, refundRow.id],
        )
        return { refund: await findRefundById(conn, refundRow.id) }
      })
    }

    return withTransaction(pool, (conn) =>
      applyVerifiedRefundOutcome(conn, {
        refundId: refundRow.id,
        providerRefundId: resp.id,
        providerStatus: resp.status || 'pending',
        failureReason: resp.error_description || null,
        actorId,
        source,
      }),
    )
  }

  async function checkExternalProviderBalance(adapter, { payment, localRefunds, requestedAmountPaise }) {
    if (typeof adapter.fetchPayment !== 'function' || typeof adapter.fetchPaymentRefunds !== 'function') {
      return { externalUsedPaise: 0 }
    }
    let providerPayment
    const providerRefunds = []
    try {
      providerPayment = await adapter.fetchPayment(payment.providerPaymentId)
      for (let skip = 0; skip < 500; skip += 100) {
        const page = await adapter.fetchPaymentRefunds(payment.providerPaymentId, { count: 100, skip })
        const items = Array.isArray(page?.items) ? page.items : []
        providerRefunds.push(...items)
        if (items.length < 100) break
      }
    } catch (err) {
      throw createError(
        502,
        'provider_reconciliation_unavailable',
        `Unable to verify provider refund balance before refund initiation: ${err?.message || 'provider error'}`,
      )
    }

    if (
      !providerPayment ||
      !['captured', 'refunded'].includes(String(providerPayment.status || '').toLowerCase()) ||
      String(providerPayment.currency || '').toUpperCase() !== String(payment.currency || 'INR').toUpperCase() ||
      Number(providerPayment.amount) !== Number(payment.amountPaise)
    ) {
      throw createError(
        409,
        'provider_payment_mismatch',
        'Provider payment state, currency, or captured amount does not match local records.',
      )
    }

    const localIds = new Set(localRefunds.map((r) => String(r.id)))
    const localProvIds = new Set(localRefunds.map((r) => r.providerRefundId).filter(Boolean).map(String))
    const localReceipts = new Set(localRefunds.map((r) => r.receipt).filter(Boolean).map(String))

    let externalUsedPaise = 0
    for (const pr of providerRefunds) {
      const matchedLocal =
        (pr.id && localProvIds.has(String(pr.id))) ||
        (pr.notes?.local_refund_id && localIds.has(String(pr.notes.local_refund_id))) ||
        (pr.receipt && localReceipts.has(String(pr.receipt)))
      if (matchedLocal) continue

      const st = String(pr.status || '').toLowerCase()
      if (st === 'failed') continue
      if (st !== 'processed' && st !== 'pending') {
        throw createError(409, 'external_refund_state_uncertain', 'An external Razorpay refund has an uncertain status.')
      }
      externalUsedPaise += Number(pr.amount || 0)
    }

    const localUsedPaise = localRefunds
      .filter((r) => ACTIVE_OR_DONE_REFUND_STATUSES.has(r.status))
      .reduce((sum, r) => sum + Number(r.amountPaise || 0), 0)
    const providerReportedRefunded = Number(providerPayment.amount_refunded || 0)

    if (
      localUsedPaise + externalUsedPaise + requestedAmountPaise > Number(payment.amountPaise) ||
      providerReportedRefunded + requestedAmountPaise > Number(payment.amountPaise)
    ) {
      throw createError(
        409,
        'external_refund_balance_mismatch',
        'Provider payment already has external or prior refunds exceeding the remaining refundable balance.',
      )
    }

    return { externalUsedPaise }
  }

  return {
    async listAdminRefunds(filters) {
      return listAdminRefundsAndObligations(pool, filters)
    },

    async initiateObligationRefund(adminUserId, obligationId, { requestMeta = {} } = {}) {
      const { adapter } = resolveAdapter({ requireExecutionEnabled: true })

      // Pre-check external Razorpay refund balance outside DB transaction locks
      const [[preObl]] = await pool.query(
        `SELECT id, order_id AS orderId, amount_paise AS amountPaise FROM seller_order_refund_obligations WHERE id = ? LIMIT 1`,
        [obligationId],
      )
      if (!preObl) throw createError(404, 'obligation_not_found', 'Refund obligation not found.')
      const [prePayments] = await pool.query(
        `SELECT id, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise, currency, status
         FROM payments WHERE order_id = ? AND status IN ('paid', 'partially_refunded', 'refunded') ORDER BY id ASC LIMIT 1`,
        [preObl.orderId],
      )
      let externalUsedPaise = 0
      if (prePayments[0]?.providerPaymentId) {
        const [preLocalRefunds] = await pool.query(
          `SELECT id, provider_refund_id AS providerRefundId, receipt, amount_paise AS amountPaise, status
           FROM refunds WHERE payment_id = ?`,
          [prePayments[0].id],
        )
        const hasActiveForObl = (
          await pool.query(
            `SELECT id FROM refunds WHERE obligation_id = ? AND status IN ('requested', 'dispatching', 'pending', 'reconciliation_required', 'processed') LIMIT 1`,
            [obligationId],
          )
        )[0].length > 0
        if (!hasActiveForObl) {
          const extCheck = await checkExternalProviderBalance(adapter, {
            payment: prePayments[0],
            localRefunds: preLocalRefunds,
            requestedAmountPaise: Number(preObl.amountPaise),
          })
          externalUsedPaise = extCheck.externalUsedPaise
        }
      }

      // Transaction 1: Lock, verify caps, commit durable 'dispatching' intent BEFORE external call
      const prep = await withTransaction(pool, async (conn) => {
        const [[oblMeta]] = await conn.query(
          `SELECT id, order_id AS orderId, seller_order_id AS sellerOrderId FROM seller_order_refund_obligations WHERE id = ? LIMIT 1`,
          [obligationId],
        )
        if (!oblMeta) throw createError(404, 'obligation_not_found', 'Refund obligation not found.')

        const order = await findOrderForPaymentForUpdate(conn, oblMeta.orderId)
        const [payments] = await conn.query(
          `SELECT id, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise, currency, status
           FROM payments
           WHERE order_id = ? AND status IN ('paid', 'partially_refunded', 'refunded')
           ORDER BY id ASC
           FOR UPDATE`,
          [order.id],
        )
        const payment = payments[0] || null
        if (!payment || !payment.providerPaymentId) {
          throw createError(409, 'no_captured_payment', 'No captured Razorpay payment found for this order.')
        }

        const [[sellerOrder]] = await conn.query(
          `SELECT id, status FROM seller_orders WHERE id = ? LIMIT 1 FOR UPDATE`,
          [oblMeta.sellerOrderId],
        )
        const [[obligation]] = await conn.query(
          `SELECT id, seller_order_id AS sellerOrderId, order_id AS orderId, amount_paise AS amountPaise, reason, status
           FROM seller_order_refund_obligations
           WHERE id = ?
           LIMIT 1
           FOR UPDATE`,
          [obligationId],
        )

        const [existingAttempts] = await conn.query(
          `SELECT id, status FROM refunds WHERE obligation_id = ? ORDER BY id DESC FOR UPDATE`,
          [obligation.id],
        )
        const activeAttempt = existingAttempts.find((r) => ACTIVE_OR_DONE_REFUND_STATUSES.has(r.status))
        if (activeAttempt) {
          return { existingRefund: await findRefundById(conn, activeAttempt.id), idempotentReplay: true }
        }

        const obligationUsed = await sumReservedAndProcessedForObligation(conn, obligation.id)
        const remainingObligation = Number(obligation.amountPaise) - obligationUsed
        if (remainingObligation <= 0) {
          throw createError(409, 'obligation_already_covered', 'Refund obligation is already fully covered.')
        }

        const { reservedAndProcessedPaise } = await sumReservedAndProcessedForPayment(conn, payment.id)
        if (reservedAndProcessedPaise + externalUsedPaise + remainingObligation > Number(payment.amountPaise)) {
          throw createError(
            409,
            'refund_exceeds_captured_amount',
            'Refund would exceed the captured payment amount.',
          )
        }

        const idempotencyKey = crypto.randomUUID()
        const attemptNo = existingAttempts.length + 1
        const receipt = `RF-${order.id}-O${obligation.id}-A${attemptNo}`.slice(0, 40)
        const { payload, fingerprint } = buildRefundPayloadAndFingerprint({
          providerPaymentId: payment.providerPaymentId,
          amountPaise: remainingObligation,
          receipt,
          notes: {
            order_id: String(order.id),
            obligation_id: String(obligation.id),
          },
        })

        const refundType = remainingObligation >= Number(payment.amountPaise) ? 'full' : 'partial'
        const [ins] = await conn.execute(
          `INSERT INTO refunds (
             order_id, payment_id, seller_order_id, obligation_id, provider, provider_payment_id,
             idempotency_key, receipt, request_payload, request_fingerprint, amount_paise, currency,
             refund_type, status, reason, initiated_by, dispatch_token, dispatched_at
           ) VALUES (?, ?, ?, ?, 'razorpay', ?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, NOW(3))`,
          [
            order.id,
            payment.id,
            sellerOrder.id,
            obligation.id,
            payment.providerPaymentId,
            idempotencyKey,
            receipt,
            JSON.stringify(payload),
            fingerprint,
            remainingObligation,
            payment.currency || 'INR',
            refundType,
            obligation.reason,
            adminUserId,
            crypto.randomUUID(),
          ],
        )

        await conn.execute(
          `UPDATE seller_order_refund_obligations SET status = 'initiated' WHERE id = ? AND status IN ('pending', 'failed')`,
          [obligation.id],
        )

        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'admin.refund_initiated',
          entityType: 'refund',
          entityId: String(ins.insertId),
          metadata: { orderId: order.id, obligationId: obligation.id, amountPaise: remainingObligation },
          ipAddress: requestMeta.ipAddress,
          userAgent: requestMeta.userAgent,
        })

        return { idempotentReplay: false, refundRow: await findRefundById(conn, ins.insertId) }
      })

      if (prep.idempotentReplay) {
        return { refund: prep.existingRefund, idempotentReplay: true }
      }

      return dispatchRefundToProvider(adapter, prep.refundRow, { actorId: adminUserId, source: 'admin_initiate' })
    },

    async initiateExceptionRefund(adminUserId, exceptionId, { reason = '', requestMeta: _requestMeta = {} } = {}) {
      const { adapter } = resolveAdapter({ requireExecutionEnabled: true })

      const prep = await withTransaction(pool, async (conn) => {
        const exc = await findPaymentExceptionById(conn, exceptionId)
        if (!exc) throw createError(404, 'exception_not_found', 'Payment exception not found.')
        if (exc.status !== 'open') throw createError(409, 'exception_already_resolved', 'Payment exception is already resolved.')
        if (!['paid_after_cancel', 'duplicate_payment'].includes(exc.type)) {
          throw createError(422, 'exception_not_refundable', 'Only paid_after_cancel or duplicate_payment exceptions can be refunded.')
        }

        const order = await findOrderForPaymentForUpdate(conn, exc.orderId)
        let targetPayment = null
        if (exc.paymentId) {
          const [[pRow]] = await conn.query(
            `SELECT id, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise, currency, status
             FROM payments WHERE id = ? LIMIT 1 FOR UPDATE`,
            [exc.paymentId],
          )
          targetPayment = pRow || null
        } else if (exc.providerPaymentId) {
          const [[pRow]] = await conn.query(
            `SELECT id, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise, currency, status
             FROM payments WHERE provider_payment_id = ? LIMIT 1 FOR UPDATE`,
            [exc.providerPaymentId],
          )
          targetPayment = pRow || null
        }

        if (!targetPayment || !targetPayment.providerPaymentId) {
          throw createError(409, 'missing_exception_payment', 'Exact exceptional captured payment could not be identified.')
        }

        const [existingAttempts] = await conn.query(
          `SELECT id, status FROM refunds WHERE payment_exception_id = ? ORDER BY id DESC FOR UPDATE`,
          [exc.id],
        )
        const activeAttempt = existingAttempts.find((r) => ACTIVE_OR_DONE_REFUND_STATUSES.has(r.status))
        if (activeAttempt) {
          return { existingRefund: await findRefundById(conn, activeAttempt.id), idempotentReplay: true }
        }

        const { reservedAndProcessedPaise } = await sumReservedAndProcessedForPayment(conn, targetPayment.id)
        const refundablePaise = Number(targetPayment.amountPaise) - reservedAndProcessedPaise
        if (refundablePaise <= 0) {
          throw createError(409, 'refund_exceeds_captured_amount', 'No refundable balance remains on this exceptional payment.')
        }

        const idempotencyKey = crypto.randomUUID()
        const receipt = `RF-${order.id}-E${exc.id}-A${existingAttempts.length + 1}`.slice(0, 40)
        const refundReason = reason.trim() || `Exception refund: ${exc.type}`
        const { payload, fingerprint } = buildRefundPayloadAndFingerprint({
          providerPaymentId: targetPayment.providerPaymentId,
          amountPaise: refundablePaise,
          receipt,
          notes: { order_id: String(order.id), exception_id: String(exc.id) },
        })

        const [ins] = await conn.execute(
          `INSERT INTO refunds (
             order_id, payment_id, seller_order_id, obligation_id, payment_exception_id, provider, provider_payment_id,
             idempotency_key, receipt, request_payload, request_fingerprint, amount_paise, currency,
             refund_type, status, reason, initiated_by, dispatch_token, dispatched_at
           ) VALUES (?, ?, NULL, NULL, ?, 'razorpay', ?, ?, ?, ?, ?, ?, ?, 'full', 'dispatching', ?, ?, ?, NOW(3))`,
          [
            order.id,
            targetPayment.id,
            exc.id,
            targetPayment.providerPaymentId,
            idempotencyKey,
            receipt,
            JSON.stringify(payload),
            fingerprint,
            refundablePaise,
            targetPayment.currency || 'INR',
            refundReason,
            adminUserId,
            crypto.randomUUID(),
          ],
        )

        return { idempotentReplay: false, refundRow: await findRefundById(conn, ins.insertId) }
      })

      if (prep.idempotentReplay) {
        return { refund: prep.existingRefund, idempotentReplay: true }
      }

      return dispatchRefundToProvider(adapter, prep.refundRow, { actorId: adminUserId, source: 'admin_exception_refund' })
    },

    async reconcileRefund(adminUserId, refundId) {
      const { adapter } = resolveAdapter({ requireExecutionEnabled: false })
      const refund = await findRefundById(pool, refundId)
      if (!refund) throw createError(404, 'refund_not_found', 'Refund record not found.')
      if (refund.status === 'processed') {
        return { refund, alreadyProcessed: true }
      }

      let matched = null
      if (refund.providerRefundId) {
        matched = await adapter.fetchRefund(refund.providerRefundId)
      } else {
        for (let skip = 0; skip < 500; skip += 100) {
          const list = await adapter.fetchPaymentRefunds(refund.providerPaymentId, { count: 100, skip })
          const items = Array.isArray(list?.items) ? list.items : []
          matched = items.find(
            (item) =>
              String(item?.notes?.local_refund_id || '') === String(refund.id) ||
              String(item?.receipt || '') === String(refund.receipt),
          )
          if (matched || items.length < 100) break
        }
      }

      if (!matched) {
        // Absence from one listing is NOT proof of failure; retain reconciliation_required
        await pool.execute(`UPDATE refunds SET last_reconciled_at = NOW(3) WHERE id = ?`, [refund.id])
        return { refund: await findRefundById(pool, refund.id), foundAtProvider: false }
      }

      validateProviderRefundResponse(matched, {
        providerPaymentId: refund.providerPaymentId,
        amountPaise: refund.amountPaise,
        currency: refund.currency,
        localRefundId: refund.id,
      })

      return withTransaction(pool, (conn) =>
        applyVerifiedRefundOutcome(conn, {
          refundId: refund.id,
          providerRefundId: matched.id,
          providerStatus: matched.status || 'pending',
          failureReason: matched.error_description || null,
          actorId: adminUserId,
          source: 'reconcile',
        }),
      )
    },

    async retryFailedRefund(adminUserId, refundId, { requestMeta = {} } = {}) {
      const existing = await findRefundById(pool, refundId)
      if (!existing) throw createError(404, 'refund_not_found', 'Refund record not found.')
      if (existing.status !== 'failed') {
        throw createError(409, 'refund_not_retryable', 'Only definitively failed refunds can be retried; use reconcile for uncertain refunds.')
      }
      if (existing.obligationId) {
        return this.initiateObligationRefund(adminUserId, existing.obligationId, { requestMeta })
      }
      if (existing.paymentExceptionId) {
        return this.initiateExceptionRefund(adminUserId, existing.paymentExceptionId, { reason: existing.reason, requestMeta })
      }
      throw createError(422, 'missing_refund_source', 'Refund is not linked to an obligation or payment exception.')
    },

    async handleRefundWebhook({ eventType, refundEntity }) {
      if (!refundEntity || !refundEntity.id) {
        return { ignored: true, reason: 'missing_refund_entity' }
      }
      const providerRefundId = String(refundEntity.id)
      const providerPaymentId = String(refundEntity.payment_id || '')
      const localRefundId = refundEntity.notes?.local_refund_id ? Number(refundEntity.notes.local_refund_id) : null
      const receipt = refundEntity.receipt ? String(refundEntity.receipt) : null

      return withTransaction(pool, async (conn) => {
        const localRefund = await findRefundByProviderOrReceipt(conn, {
          providerRefundId,
          localRefundId,
          receipt,
        })

        if (!localRefund) {
          // Check if payment exists and is captured; ignore uncaptured auto-refunds cleanly
          const [[pay]] = await conn.query(
            `SELECT id, order_id AS orderId, status FROM payments WHERE provider_payment_id = ? LIMIT 1`,
            [providerPaymentId],
          )
          if (!pay || !CAPTURED_PAYMENT_STATUSES.has(pay.status)) {
            return { ignored: true, reason: 'uncaptured_or_unknown_payment' }
          }
          await notifyActiveAdmins(conn, {
            type: 'unknown_external_refund',
            title: `External Razorpay refund detected (${providerRefundId})`,
            body: `Webhook ${eventType} referenced payment ${providerPaymentId} without a matching local refund intent.`,
            entityType: 'order',
            entityId: pay.orderId,
          })
          return { ignored: true, reason: 'external_refund_logged' }
        }

        validateProviderRefundResponse(refundEntity, {
          providerPaymentId: localRefund.providerPaymentId,
          amountPaise: localRefund.amountPaise,
          currency: localRefund.currency,
          localRefundId: localRefund.id,
        })

        const derivedStatus =
          refundEntity.status === 'processed' || eventType === 'refund.processed'
            ? refundEntity.status === 'failed'
              ? 'failed'
              : refundEntity.status === 'processed'
                ? 'processed'
                : 'pending'
            : refundEntity.status === 'failed' || eventType === 'refund.failed'
              ? 'failed'
              : 'pending'

        return applyVerifiedRefundOutcome(conn, {
          refundId: localRefund.id,
          providerRefundId,
          providerStatus: derivedStatus,
          failureReason: refundEntity.error_description || null,
          actorId: null,
          source: `webhook:${eventType}`,
        })
      })
    },
  }
}
