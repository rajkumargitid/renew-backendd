import { describe, expect, it, vi } from 'vitest'
import { createFulfilmentService } from '../../src/modules/orders/fulfilment.service.js'
import { createRefundsService } from '../../src/modules/payments/refunds.service.js'
import {
  createTransactionalEmailService,
  createTransactionalEmailWorker,
  renderTransactionalTemplate,
  resolveSafeCourierTrackingUrl,
} from '../../src/services/email/index.js'
import { createMailService } from '../../src/services/mail.service.js'

const ENABLED_ENV = {
  TRANSACTIONAL_EMAIL_ENABLED: 'true',
  EMAIL_WORKER_ENABLED: 'true',
  APP_PUBLIC_URL: 'https://shop.greenhour.example',
}

function createFulfilmentAndRefundHarness({ sellerOrdersInit, paymentAmountPaise = 3100000 } = {}) {
  const outboxRows = []
  let nextOutboxId = 1
  let forceCommitError = false

  const order = {
    id: 101,
    orderNo: 'GHE-2026-0101',
    buyerId: 1,
    paymentState: 'paid',
    grandTotalPaise: paymentAmountPaise,
  }
  const buyer = { id: 1, email: 'buyer@example.com', fullName: 'Aarav Sharma' }
  const sellerProfiles = {
    11: { id: 11, userId: 3, storeName: 'SunPeak Energy' },
    12: { id: 12, userId: 4, storeName: 'Bharat Solar Supply' },
  }
  const sellerOrders = (
    sellerOrdersInit || [
      {
        id: 201,
        orderId: 101,
        sellerId: 11,
        suborderNo: 'GHE-2026-0101-S11',
        status: 'placed',
        itemSubtotalPaise: 1480000,
        shippingTotalPaise: 0,
        stockRestoredAt: null,
        items: [{ title: 'Luminous 5kW Inverter', quantity: 1, productId: 28 }],
      },
      {
        id: 202,
        orderId: 101,
        sellerId: 12,
        suborderNo: 'GHE-2026-0101-S12',
        status: 'placed',
        itemSubtotalPaise: 1620000,
        shippingTotalPaise: 0,
        stockRestoredAt: null,
        items: [{ title: 'Waaree 550W Panel', quantity: 1, productId: 29 }],
      },
    ]
  ).map((s) => ({ ...s }))

  const shipments = new Map()
  let nextShipmentId = 301
  const payment = {
    id: 501,
    orderId: 101,
    providerPaymentId: 'pay_rzp_101',
    amountPaise: paymentAmountPaise,
    refundedPaise: 0,
    status: 'paid',
  }
  const obligations = []
  const refunds = []

  function makeConn(stagingOutbox) {
    const targetOutbox = stagingOutbox ?? outboxRows
    return {
      async beginTransaction() {},
      async commit() {
        if (forceCommitError) {
          throw new Error('simulated commit failure')
        }
        if (stagingOutbox) {
          outboxRows.length = 0
          outboxRows.push(...stagingOutbox)
        }
      },
      async rollback() {},
      release() {},
      async execute(sql, params) {
        if (sql.includes('UPDATE seller_orders') && sql.includes("status = 'cancelled'")) {
          const soId = params[2] ?? params[1]
          const so = sellerOrders.find((s) => s.id === Number(soId))
          if (so) {
            so.status = 'cancelled'
            so.stockRestoredAt = new Date()
          }
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE seller_orders SET status = ?')) {
          const so = sellerOrders.find((s) => s.id === Number(params[1]))
          if (so) so.status = params[0]
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('INSERT INTO shipments')) {
          const soId = Number(params[0])
          if (!shipments.has(soId)) {
            shipments.set(soId, {
              id: nextShipmentId++,
              sellerOrderId: soId,
              courier: params[1],
              trackingNumber: params[2],
              shippedAt: new Date('2026-12-21T10:00:00.000Z'),
            })
          }
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE refunds') && sql.includes('SET status = ?')) {
          const r = refunds.find((x) => x.id === Number(params[5]))
          if (r) {
            r.status = params[0]
            r.providerRefundId = params[1] || r.providerRefundId
            r.providerStatus = params[2]
            r.failureReason = params[3]
          }
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE payments SET refunded_paise = ?')) {
          payment.refundedPaise = Number(params[0])
          payment.status = params[1]
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE orders SET payment_state = ?')) {
          order.paymentState = params[0]
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE seller_order_refund_obligations SET status')) {
          const ob = obligations.find((o) => o.id === Number(params[params.length - 1]))
          if (ob) ob.status = sql.includes("'failed'") ? 'failed' : 'refunded'
          return [{ affectedRows: 1 }]
        }
        return [{ affectedRows: 1 }]
      },
      async query(sql, params) {
        if (sql.includes('INSERT INTO email_outbox')) {
          const [eventType, dedupeKey, recipientUserId, recipientEmail, templateKey, templateVersion, payloadJson, relatedEntityType, relatedEntityId, maxAttempts] = params
          if (targetOutbox.some((r) => r.dedupeKey === dedupeKey)) {
            const err = new Error("Duplicate entry for key 'email_outbox.uq_email_outbox_dedupe_key'")
            err.code = 'ER_DUP_ENTRY'
            err.errno = 1062
            err.sqlMessage = err.message
            throw err
          }
          const id = nextOutboxId++
          targetOutbox.push({
            id,
            eventType,
            dedupeKey,
            recipientUserId,
            recipientEmail,
            templateKey,
            templateVersion,
            payload: JSON.parse(payloadJson),
            relatedEntityType,
            relatedEntityId,
            status: 'pending',
            attempts: 0,
            maxAttempts,
          })
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('SELECT id FROM seller_profiles WHERE user_id')) {
          const sp = Object.values(sellerProfiles).find((s) => s.userId === Number(params[0]))
          return [sp ? [{ id: sp.id }] : []]
        }
        if (sql.includes('FROM seller_orders') && sql.includes('WHERE id = ?')) {
          const so = sellerOrders.find((s) => s.id === Number(params[0]))
          if (!so) return [[]]
          return [[{ ...so, stockRestoredAt: so.stockRestoredAt }]]
        }
        if (sql.includes('FROM seller_orders so') && sql.includes('WHERE so.id = ?')) {
          const so = sellerOrders.find((s) => s.id === Number(params[0]))
          if (!so) return [[]]
          const sp = sellerProfiles[so.sellerId]
          return [[{ id: so.id, orderId: so.orderId, sellerId: so.sellerId, suborderNo: so.suborderNo, status: so.status, buyerId: order.buyerId, storeName: sp.storeName, sellerUserId: sp.userId }]]
        }
        if (sql.includes('FROM seller_orders so') && sql.includes('WHERE so.order_id = ?')) {
          return [
            sellerOrders.map((so) => ({
              ...so,
              sellerUserId: sellerProfiles[so.sellerId].userId,
              storeName: sellerProfiles[so.sellerId].storeName,
            })),
          ]
        }
        if (sql.includes('FROM orders WHERE id = ?') || (sql.includes('FROM orders') && sql.includes('WHERE id = ?'))) {
          return [[{ ...order }]]
        }
        if (sql.includes('SELECT id, status FROM payments WHERE order_id = ?')) {
          return [[{ id: payment.id, status: payment.status }]]
        }
        if (sql.includes('FROM payments WHERE id = ?')) {
          return [[{ ...payment }]]
        }
        if (sql.includes('SELECT id, order_id AS orderId, status FROM seller_orders WHERE id = ?')) {
          const so = sellerOrders.find((s) => s.id === Number(params[0]))
          return [so ? [{ id: so.id, orderId: so.orderId, status: so.status }] : []]
        }
        if (sql.includes('SELECT product_id AS productId, quantity FROM order_items')) {
          const so = sellerOrders.find((s) => s.id === Number(params[0]))
          return [so ? so.items.map((i) => ({ productId: i.productId, quantity: i.quantity })) : []]
        }
        if (sql.includes('SELECT title_snapshot AS title, quantity')) {
          const so = sellerOrders.find((s) => s.id === Number(params[0]))
          return [so ? so.items.map((i) => ({ title: i.title, quantity: i.quantity })) : []]
        }
        if (sql.includes('SELECT seller_order_id AS sellerOrderId, title_snapshot AS title, quantity')) {
          const ids = new Set(params.map(Number))
          const rows = []
          for (const so of sellerOrders) {
            if (ids.has(so.id)) {
              for (const it of so.items) {
                rows.push({ sellerOrderId: so.id, title: it.title, quantity: it.quantity })
              }
            }
          }
          return [rows]
        }
        if (sql.includes('FROM seller_order_refund_obligations') && sql.includes('INSERT INTO')) {
          return [{ insertId: obligations.length + 1 }]
        }
        if (sql.includes('INSERT INTO seller_order_refund_obligations')) {
          const ob = { id: obligations.length + 1, sellerOrderId: params[0], orderId: params[1], amountPaise: params[2], status: 'pending' }
          obligations.push(ob)
          return [{ insertId: ob.id }]
        }
        if (sql.includes('SELECT status FROM seller_orders WHERE order_id = ?')) {
          return [sellerOrders.map((s) => ({ status: s.status }))]
        }
        if (sql.includes('SELECT email, full_name AS fullName FROM users WHERE id = ?')) {
          return [[buyer]]
        }
        if (sql.includes('FROM shipments') && sql.includes('WHERE seller_order_id = ?')) {
          const sh = shipments.get(Number(params[0]))
          return [sh ? [sh] : []]
        }
        if (sql.includes('SELECT id FROM refunds WHERE provider_refund_id = ?')) {
          const r = refunds.find((x) => x.providerRefundId === params[0])
          return [r ? [{ id: r.id }] : []]
        }
        if (sql.includes('SELECT id FROM refunds WHERE receipt = ?')) {
          const r = refunds.find((x) => x.receipt === params[0])
          return [r ? [{ id: r.id }] : []]
        }
        if (sql.includes('FROM refunds') && sql.includes('WHERE id = ?')) {
          const r = refunds.find((x) => x.id === Number(params[0]))
          return [r ? [{ ...r }] : []]
        }
        if (sql.includes('FROM refunds WHERE provider_refund_id = ?')) {
          const r = refunds.find((x) => x.providerRefundId === params[0] || x.receipt === params[1])
          return [r ? [{ ...r }] : []]
        }
        if (sql.includes("COALESCE(SUM(CASE WHEN status = 'processed'")) {
          const processed = refunds.filter((r) => r.paymentId === Number(params[0]) && r.status === 'processed').reduce((s, r) => s + r.amountPaise, 0)
          return [[{ reservedPaise: 0, processedPaise: processed }]]
        }
        if (sql.includes('COALESCE(SUM(amount_paise), 0) AS total FROM refunds')) {
          const total = refunds.filter((r) => r.obligationId === Number(params[0]) && r.status === 'processed').reduce((s, r) => s + r.amountPaise, 0)
          return [[{ total }]]
        }
        if (sql.includes('FROM seller_order_refund_obligations WHERE id = ?')) {
          const ob = obligations.find((o) => o.id === Number(params[0]))
          return [ob ? [{ ...ob }] : []]
        }
        if (sql.includes('FROM seller_order_refund_obligations ob')) {
          const ob = obligations.find((o) => o.id === Number(params[0]))
          if (!ob) return [[]]
          const so = sellerOrders.find((s) => s.id === ob.sellerOrderId)
          const sp = sellerProfiles[so.sellerId]
          return [so.items.map((it) => ({ suborderNo: so.suborderNo, storeName: sp.storeName, title: it.title, quantity: it.quantity }))]
        }
        if (sql.includes('SELECT id FROM users WHERE role = \'admin\'')) {
          return [[{ id: 99 }]]
        }
        if (sql.includes('SHOW COLUMNS FROM shipments')) {
          return [[{ Field: 'tracking_url' }, { Field: 'estimated_delivery_at' }]]
        }
        return [[]]
      },
    }
  }

  const pool = {
    async getConnection() {
      const staging = outboxRows.map((r) => ({ ...r }))
      return makeConn(staging)
    },
    async query(sql, params) {
      return makeConn(null).query(sql, params)
    },
    async execute(sql, params) {
      return makeConn(null).execute(sql, params)
    },
  }

  return {
    pool,
    outboxRows,
    order,
    sellerOrders,
    obligations,
    refunds,
    setForceCommitError(flag) {
      forceCommitError = flag
    },
  }
}

describe('Phase D15.3 buyer fulfilment, shipment, delivery, cancellation & refund emails', () => {
  it('1-8. seller accept, pack (no email), ship, tracking URL safety, partial delivery, and independent multi-seller shipping', async () => {
    const harness = createFulfilmentAndRefundHarness()
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const fulfilment = createFulfilmentService(harness.pool, { env: ENABLED_ENV, emailService })

    // 1. Seller 11 accepts suborder 201
    await fulfilment.acceptBySeller(11, 3, 201)
    expect(harness.outboxRows).toHaveLength(1)
    expect(harness.outboxRows[0]).toMatchObject({
      eventType: 'buyer_order_accepted',
      dedupeKey: 'seller_order:201:accepted',
      recipientEmail: 'buyer@example.com',
      templateKey: 'buyer_order_accepted',
    })

    // 2. Duplicate acceptance rejected by state machine without extra email
    await expect(fulfilment.acceptBySeller(11, 3, 201)).rejects.toMatchObject({
      code: 'invalid_fulfilment_transition',
    })
    expect(harness.outboxRows).toHaveLength(1)

    // Packing does NOT send a separate email
    await fulfilment.packBySeller(11, 3, 201)
    expect(harness.outboxRows).toHaveLength(1)

    // 3-4. Seller 11 ships without optional tracking URL -> internal link fallback
    await fulfilment.shipBySeller(11, 3, 201, {
      courier: 'Delhivery',
      trackingNumber: 'DLV12345',
    })
    expect(harness.outboxRows).toHaveLength(2)
    expect(harness.outboxRows[1]).toMatchObject({
      eventType: 'buyer_order_shipped',
      dedupeKey: 'shipment:301:shipped',
      templateKey: 'buyer_order_shipped',
    })
    const shippedEmail = renderTransactionalTemplate({
      templateKey: 'buyer_order_shipped',
      payload: harness.outboxRows[1].payload,
      env: ENABLED_ENV,
    })
    expect(shippedEmail.html).toContain('https://shop.greenhour.example/account/orders?orderId=101')

    // 5. Unsafe tracking URL protection vs trusted courier domain
    expect(resolveSafeCourierTrackingUrl('javascript:alert(1)', 101, ENABLED_ENV)).toBe(
      'https://shop.greenhour.example/account/orders?orderId=101',
    )
    expect(resolveSafeCourierTrackingUrl('https://evil.example/track', 101, ENABLED_ENV)).toBe(
      'https://shop.greenhour.example/account/orders?orderId=101',
    )
    expect(resolveSafeCourierTrackingUrl('https://www.delhivery.com/track/DLV12345', 101, ENABLED_ENV)).toBe(
      'https://www.delhivery.com/track/DLV12345',
    )

    // 6 & 8. Seller 11 marks suborder 201 delivered (partial delivery: Seller 12 still placed)
    await fulfilment.deliverBySeller(11, 3, 201)
    expect(harness.outboxRows).toHaveLength(3)
    expect(harness.outboxRows[2]).toMatchObject({
      eventType: 'buyer_order_delivered',
      dedupeKey: 'seller_order:201:delivered',
      templateKey: 'buyer_order_delivered',
    })
    const deliveredEmail = renderTransactionalTemplate({
      templateKey: 'buyer_order_delivered',
      payload: harness.outboxRows[2].payload,
      env: ENABLED_ENV,
    })
    expect(deliveredEmail.html).toContain('Applies to seller suborder GHE-2026-0101-S11')

    // 7. Seller 12 ships independently
    await fulfilment.acceptBySeller(12, 4, 202)
    await fulfilment.packBySeller(12, 4, 202)
    await fulfilment.shipBySeller(12, 4, 202, { courier: 'BlueDart', trackingNumber: 'BD999' })
    expect(harness.outboxRows.some((r) => r.dedupeKey === 'shipment:302:shipped')).toBe(true)
  })

  it('9-13. full-order buyer cancellation sends one combined email; suborder cancel, seller rejection, and admin cancel hide private notes & include pending refund obligation', async () => {
    // 9. Full-order paid buyer cancellation -> ONE combined email
    const fullHarness = createFulfilmentAndRefundHarness()
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const fullFulfilment = createFulfilmentService(fullHarness.pool, { env: ENABLED_ENV, emailService })

    await fullFulfilment.cancelPaidOrderByBuyer(1, 101, { reason: 'Changed mind' })
    expect(fullHarness.outboxRows).toHaveLength(1)
    expect(fullHarness.outboxRows[0]).toMatchObject({
      eventType: 'buyer_order_cancelled',
      dedupeKey: 'order:101:paid_cancelled:201-202',
      templateKey: 'buyer_order_cancelled',
    })
    expect(fullHarness.outboxRows[0].payload.isFullOrderCancellation).toBe(true)
    expect(fullHarness.outboxRows[0].payload.sellerGroups).toHaveLength(2)
    expect(fullHarness.outboxRows[0].payload.refundAmountPaise).toBe(3100000)

    // 10. Buyer cancels one seller suborder -> partial cancellation
    const partialHarness = createFulfilmentAndRefundHarness()
    const partialFulfilment = createFulfilmentService(partialHarness.pool, { env: ENABLED_ENV, emailService })
    await partialFulfilment.cancelSuborderByBuyer(1, 201, { reason: 'Delay' })
    expect(partialHarness.outboxRows).toHaveLength(1)
    expect(partialHarness.outboxRows[0].payload.isFullOrderCancellation).toBe(false)
    expect(partialHarness.outboxRows[0].payload.refundAmountPaise).toBe(1480000)

    // 11. Seller rejects order -> buyer_order_rejected
    await partialFulfilment.rejectBySeller(12, 4, 202, { reason: 'Out of stock' })
    expect(partialHarness.outboxRows[1]).toMatchObject({
      eventType: 'buyer_order_rejected',
      dedupeKey: 'seller_order:202:rejected',
      templateKey: 'buyer_order_rejected',
    })
    expect(partialHarness.outboxRows[1].payload.hasRefundObligation).toBe(true)

    // 12. Admin cancels order -> internal admin note NOT exposed
    const adminHarness = createFulfilmentAndRefundHarness()
    const adminFulfilment = createFulfilmentService(adminHarness.pool, { env: ENABLED_ENV, emailService })
    await adminFulfilment.adminOverride(99, 201, { toStatus: 'cancelled', reason: 'INTERNAL_FRAUD_FLAG_SECRET' })
    expect(adminHarness.outboxRows[0].payload.customerSafeReason).toBe('Cancelled by marketplace support.')
    expect(JSON.stringify(adminHarness.outboxRows[0])).not.toContain('INTERNAL_FRAUD_FLAG_SECRET')
  })

  it('14-20. partial refund, multiple partial refunds, full refund, duplicate webhook, reconciliation replay, and failed/pending refunds', async () => {
    const harness = createFulfilmentAndRefundHarness()
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    harness.obligations.push({ id: 1, sellerOrderId: 201, orderId: 101, amountPaise: 1480000, status: 'pending' })
    harness.obligations.push({ id: 2, sellerOrderId: 202, orderId: 101, amountPaise: 1620000, status: 'pending' })
    harness.refunds.push(
      { id: 11, obligationId: 1, paymentId: 501, orderId: 101, providerPaymentId: 'pay_rzp_101', currency: 'INR', amountPaise: 1480000, status: 'pending', providerRefundId: 'rfnd_1', receipt: 'rcpt_1' },
      { id: 12, obligationId: 2, paymentId: 501, orderId: 101, providerPaymentId: 'pay_rzp_101', currency: 'INR', amountPaise: 1620000, status: 'pending', providerRefundId: 'rfnd_2', receipt: 'rcpt_2' },
      { id: 13, obligationId: null, paymentId: 501, orderId: 101, providerPaymentId: 'pay_rzp_101', currency: 'INR', amountPaise: 50000, status: 'pending', providerRefundId: 'rfnd_fail', receipt: 'rcpt_fail' },
      { id: 14, obligationId: null, paymentId: 501, orderId: 101, providerPaymentId: 'pay_rzp_101', currency: 'INR', amountPaise: 50000, status: 'pending', providerRefundId: 'rfnd_pend', receipt: 'rcpt_pend' },
    )

    const refundsService = createRefundsService(harness.pool, { env: ENABLED_ENV, emailService })

    // 14. First partial refund processed via webhook
    await refundsService.handleRefundWebhook({
      eventType: 'refund.processed',
      refundEntity: { id: 'rfnd_1', payment_id: 'pay_rzp_101', status: 'processed', amount: 1480000, currency: 'INR' },
    })
    expect(harness.outboxRows).toHaveLength(1)
    expect(harness.outboxRows[0]).toMatchObject({
      eventType: 'buyer_partial_refund_confirmed',
      dedupeKey: 'refund:11:confirmed',
      templateKey: 'buyer_partial_refund_confirmed',
    })
    expect(harness.outboxRows[0].payload.cumulativeRefundPaise).toBe(1480000)
    expect(harness.outboxRows[0].payload.remainingNetPaidPaise).toBe(1620000)

    // 17-18. Duplicate webhook & reconciliation replay -> NO duplicate email
    await refundsService.handleRefundWebhook({
      eventType: 'refund.processed',
      refundEntity: { id: 'rfnd_1', payment_id: 'pay_rzp_101', status: 'processed', amount: 1480000, currency: 'INR' },
    })
    await refundsService.reconcileRefund(99, 11)
    expect(harness.outboxRows).toHaveLength(1)

    // 15-16. Second partial refund completes full amount -> buyer_full_refund_confirmed
    await refundsService.handleRefundWebhook({
      eventType: 'refund.processed',
      refundEntity: { id: 'rfnd_2', payment_id: 'pay_rzp_101', status: 'processed', amount: 1620000, currency: 'INR' },
    })
    expect(harness.outboxRows).toHaveLength(2)
    expect(harness.outboxRows[1]).toMatchObject({
      eventType: 'buyer_full_refund_confirmed',
      dedupeKey: 'refund:12:confirmed',
      templateKey: 'buyer_full_refund_confirmed',
    })
    expect(harness.outboxRows[1].payload.cumulativeRefundPaise).toBe(3100000)
    expect(harness.outboxRows[1].payload.remainingNetPaidPaise).toBe(0)

    // 19-20. Failed & pending refunds do NOT enqueue confirmation emails
    await refundsService.handleRefundWebhook({
      eventType: 'refund.failed',
      refundEntity: { id: 'rfnd_fail', payment_id: 'pay_rzp_101', status: 'failed', amount: 50000, currency: 'INR' },
    })
    await refundsService.handleRefundWebhook({
      eventType: 'refund.created',
      refundEntity: { id: 'rfnd_pend', payment_id: 'pay_rzp_101', status: 'pending', amount: 50000, currency: 'INR' },
    })
    expect(harness.outboxRows).toHaveLength(2)
  })

  it('21-27. rollback, stale fulfilment suppression, XSS escaping, disabled flags, and concurrent duplicate protection', async () => {
    // 21. Transaction rollback leaves 0 outbox rows
    const rbHarness = createFulfilmentAndRefundHarness()
    rbHarness.setForceCommitError(true)
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const rbFulfilment = createFulfilmentService(rbHarness.pool, { env: ENABLED_ENV, emailService })
    await expect(rbFulfilment.acceptBySeller(11, 3, 201)).rejects.toThrow('simulated commit failure')
    expect(rbHarness.outboxRows).toHaveLength(0)

    // 22. Stale fulfilment email suppression (acceptance/shipment only; cancellation emails preserved with live refund state)
    const staleCases = [
      { templateKey: 'buyer_order_accepted', relatedEntityType: 'seller_order', relatedEntityId: '201', suborderStatus: 'shipped', paymentState: 'paid', expectedCode: 'SUPPRESSED_SUBORDER_SHIPPED' },
      { templateKey: 'buyer_order_shipped', relatedEntityType: 'shipment', relatedEntityId: '301', suborderStatus: 'delivered', paymentState: 'paid', expectedCode: 'SUPPRESSED_SUBORDER_DELIVERED' },
      { templateKey: 'buyer_order_shipped', relatedEntityType: 'shipment', relatedEntityId: '301', suborderStatus: 'cancelled', paymentState: 'paid', expectedCode: 'SUPPRESSED_SUBORDER_CANCELLED' },
    ]
    for (const sc of staleCases) {
      const sendMail = vi.fn(async () => ({ messageId: 'no-send' }))
      const mailService = createMailService({
        env: { SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'u@example.com', SMTP_PASS: 'p', MAIL_FROM: 'u@example.com' },
        transporter: { verify: vi.fn(async () => true), sendMail },
      })
      const repo = {
        async claimDueBatch() {
          return [{ id: 1, eventType: sc.templateKey, recipientEmail: 'buyer@example.com', templateKey: sc.templateKey, templateVersion: 'v1', payload: sc.payload || {}, relatedEntityType: sc.relatedEntityType, relatedEntityId: sc.relatedEntityId, attempts: 1, maxAttempts: 5, lockToken: 'lk' }]
        },
        async verifyAndRefreshLease() {
          return true
        },
        async getFulfilmentEmailEligibility() {
          return { suborderStatus: sc.suborderStatus, paymentState: sc.paymentState }
        },
        markRetryOrFailed: vi.fn(async () => true),
        markSent: vi.fn(async () => true),
      }
      const worker = createTransactionalEmailWorker({ pool: rbHarness.pool, mailService, repository: repo, env: ENABLED_ENV, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })
      await worker.runOnce()
      expect(sendMail).not.toHaveBeenCalled()
      expect(repo.markRetryOrFailed).toHaveBeenCalledWith(rbHarness.pool, expect.objectContaining({ status: 'failed', errorCode: sc.expectedCode }))
    }

    // 24. HTML injection protection
    const xssRendered = renderTransactionalTemplate({
      templateKey: 'buyer_order_accepted',
      payload: {
        orderId: 101,
        orderNo: 'GHE-101',
        suborderNo: 'GHE-101-S11',
        buyerName: '<script>xss()</script>',
        storeName: '<img src=x onerror=alert(1)>Solar',
        items: [{ title: '<b>Panel</b>', quantity: 1 }],
      },
      env: ENABLED_ENV,
    })
    expect(xssRendered.html).not.toContain('<script>')
    expect(xssRendered.html).not.toContain('<img src=x')

    // 25. Disabled flags skip enqueueing
    const disHarness = createFulfilmentAndRefundHarness()
    const disFulfilment = createFulfilmentService(disHarness.pool, { env: { TRANSACTIONAL_EMAIL_ENABLED: 'false' } })
    await disFulfilment.acceptBySeller(11, 3, 201)
    expect(disHarness.outboxRows).toHaveLength(0)

    // 27. Concurrent duplicate enqueue protection
    const concHarness = createFulfilmentAndRefundHarness()
    const [r1, r2] = await Promise.all([
      emailService.enqueueEmail(concHarness.pool, { eventType: 'buyer_order_accepted', dedupeKey: 'seller_order:201:accepted', recipientEmail: 'buyer@example.com', templateKey: 'buyer_order_accepted', payload: { orderId: 101, orderNo: 'GHE-101', suborderNo: 'GHE-101-S11', items: [] } }),
      emailService.enqueueEmail(concHarness.pool, { eventType: 'buyer_order_accepted', dedupeKey: 'seller_order:201:accepted', recipientEmail: 'buyer@example.com', templateKey: 'buyer_order_accepted', payload: { orderId: 101, orderNo: 'GHE-101', suborderNo: 'GHE-101-S11', items: [] } }),
    ])
    expect([r1.enqueued, r2.enqueued].sort()).toEqual([false, true])
    expect(concHarness.outboxRows).toHaveLength(1)
  })

  it('D15.3.1: preserves cancellation/rejection emails and updates refund wording accurately across multi-vendor partial & full refunds', async () => {
    const baseHarness = createFulfilmentAndRefundHarness()

    const scenarios = [
      {
        name: 'Seller A ₹15,000 delivered, Seller B ₹10,000 cancelled & fully refunded, parent partially_refunded',
        templateKey: 'buyer_order_cancelled',
        payload: {
          orderId: 101,
          orderNo: 'GHE-2026-0101',
          buyerName: 'Aarav',
          cancelledAt: '2026-12-21T10:00:00.000Z',
          isFullOrderCancellation: false,
          hasRefundObligation: true,
          refundAmountPaise: 1000000,
          sellerGroups: [{ sellerOrderId: 202, suborderNo: 'GHE-2026-0101-S12', storeName: 'Seller B', items: [{ title: 'Panel', quantity: 1 }] }],
        },
        snapshot: {
          paymentState: 'partially_refunded',
          obligations: [{ id: 2, sellerOrderId: 202, amountPaise: 1000000, status: 'refunded' }],
          processedRefunds: [{ id: 12, sellerOrderId: 202, obligationId: 2, amountPaise: 1000000 }],
        },
        mustContain: ['Refund Status: Confirmed', '10,000.00'],
        mustNotContain: ['Pending refund amount', 'Pending Refund Obligation'],
      },
      {
        name: 'Multiple seller cancellations with one refunded and one still pending',
        templateKey: 'buyer_order_cancelled',
        payload: {
          orderId: 101,
          orderNo: 'GHE-2026-0101',
          buyerName: 'Aarav',
          cancelledAt: '2026-12-21T10:00:00.000Z',
          isFullOrderCancellation: true,
          hasRefundObligation: true,
          refundAmountPaise: 2500000,
          sellerGroups: [
            { sellerOrderId: 201, suborderNo: 'S11', storeName: 'Seller A', items: [] },
            { sellerOrderId: 202, suborderNo: 'S12', storeName: 'Seller B', items: [] },
          ],
        },
        snapshot: {
          paymentState: 'partially_refunded',
          obligations: [
            { id: 1, sellerOrderId: 201, amountPaise: 1500000, status: 'pending' },
            { id: 2, sellerOrderId: 202, amountPaise: 1000000, status: 'refunded' },
          ],
          processedRefunds: [{ id: 12, sellerOrderId: 202, obligationId: 2, amountPaise: 1000000 }],
        },
        mustContain: ['10,000.00', '15,000.00', 'Partially Confirmed'],
        mustNotContain: [],
      },
      {
        name: 'Full order refunded before cancellation email delivery preserves notification without pending wording',
        templateKey: 'buyer_order_rejected',
        payload: {
          orderId: 101,
          orderNo: 'GHE-2026-0101',
          buyerName: 'Aarav',
          cancelledAt: '2026-12-21T10:00:00.000Z',
          isFullOrderCancellation: true,
          hasRefundObligation: true,
          refundAmountPaise: 1000000,
          sellerGroups: [{ sellerOrderId: 202, suborderNo: 'S12', storeName: 'Seller B', items: [] }],
        },
        snapshot: {
          paymentState: 'refunded',
          obligations: [{ id: 2, sellerOrderId: 202, amountPaise: 1000000, status: 'refunded' }],
          processedRefunds: [{ id: 12, sellerOrderId: 202, obligationId: 2, amountPaise: 1000000 }],
        },
        mustContain: ['Refund Status: Confirmed', '10,000.00'],
        mustNotContain: ['Pending refund amount', 'Pending Refund Obligation'],
      },
      {
        name: 'Unattributed order-level refund uses neutral wording without inventing allocations',
        templateKey: 'buyer_order_cancelled',
        payload: {
          orderId: 101,
          orderNo: 'GHE-2026-0101',
          buyerName: 'Aarav',
          cancelledAt: '2026-12-21T10:00:00.000Z',
          isFullOrderCancellation: false,
          hasRefundObligation: true,
          refundAmountPaise: 1000000,
          sellerGroups: [{ sellerOrderId: 202, suborderNo: 'S12', storeName: 'Seller B', items: [] }],
        },
        snapshot: {
          paymentState: 'partially_refunded',
          obligations: [{ id: 2, sellerOrderId: 202, amountPaise: 1000000, status: 'pending' }],
          processedRefunds: [{ id: 99, sellerOrderId: null, obligationId: null, amountPaise: 500000 }],
        },
        mustContain: ['A refund update applies to this order'],
        mustNotContain: ['Pending refund amount', 'Pending Refund Obligation'],
      },
      {
        name: 'Unpaid cancellation / zero refund obligation',
        templateKey: 'buyer_order_cancelled',
        payload: {
          orderId: 101,
          orderNo: 'GHE-2026-0101',
          buyerName: 'Aarav',
          cancelledAt: '2026-12-21T10:00:00.000Z',
          isFullOrderCancellation: true,
          hasRefundObligation: false,
          refundAmountPaise: 0,
          sellerGroups: [{ sellerOrderId: 202, suborderNo: 'S12', storeName: 'Seller B', items: [] }],
        },
        snapshot: {
          paymentState: 'expired',
          obligations: [],
          processedRefunds: [],
        },
        mustContain: ['No payment was captured for this order'],
        mustNotContain: ['Pending refund amount', 'Pending Refund Obligation'],
      },
    ]

    for (const sc of scenarios) {
      let sentMail = null
      const sendMail = vi.fn(async (msg) => {
        sentMail = msg
        return { messageId: 'ok' }
      })
      const mailService = createMailService({
        env: { SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'u@example.com', SMTP_PASS: 'p', MAIL_FROM: 'u@example.com' },
        transporter: { verify: vi.fn(async () => true), sendMail },
      })
      const repo = {
        async claimDueBatch() {
          return [{ id: 1, eventType: sc.templateKey, recipientEmail: 'buyer@example.com', templateKey: sc.templateKey, templateVersion: 'v1', payload: sc.payload, relatedEntityType: 'seller_order', relatedEntityId: '202', attempts: 1, maxAttempts: 5, lockToken: 'lk' }]
        },
        async verifyAndRefreshLease() {
          return true
        },
        async getCancellationRefundSnapshot() {
          return sc.snapshot
        },
        markRetryOrFailed: vi.fn(async () => true),
        markSent: vi.fn(async () => true),
      }
      const worker = createTransactionalEmailWorker({ pool: baseHarness.pool, mailService, repository: repo, env: ENABLED_ENV, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })
      await worker.runOnce()
      expect(sendMail, sc.name).toHaveBeenCalledTimes(1)
      expect(repo.markSent, sc.name).toHaveBeenCalledTimes(1)
      for (const expectedText of sc.mustContain) {
        expect(sentMail.html, sc.name).toContain(expectedText)
      }
      for (const forbiddenText of sc.mustNotContain) {
        expect(sentMail.html, sc.name).not.toContain(forbiddenText)
      }
    }
  })
})
