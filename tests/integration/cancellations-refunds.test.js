import crypto from 'node:crypto'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'

const ORIGIN = 'http://127.0.0.1:5173'
const COOKIE_BUYER_1 = `aminoweb_sid=${'a'.repeat(64)}`
const COOKIE_BUYER_2 = `aminoweb_sid=${'b'.repeat(64)}`
const COOKIE_SELLER_1 = `aminoweb_sid=${'c'.repeat(64)}`
const COOKIE_ADMIN = `aminoweb_sid=${'d'.repeat(64)}`
const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

function buildFinancialMockEnv() {
  const state = {
    users: {
      1: { id: 1, email: 'buyer1@example.com', fullName: 'Buyer One', role: 'buyer', status: 'active' },
      2: { id: 2, email: 'buyer2@example.com', fullName: 'Buyer Two', role: 'buyer', status: 'active' },
      3: { id: 3, email: 'seller1@example.com', fullName: 'Seller One', role: 'seller', status: 'active' },
      4: { id: 4, email: 'seller2@example.com', fullName: 'Seller Two', role: 'seller', status: 'active' },
      5: { id: 5, email: 'admin@example.com', fullName: 'Super Admin', role: 'admin', status: 'active' },
    },
    sellers: {
      10: { id: 10, userId: 3, storeName: 'SunVolt Store' },
      20: { id: 20, userId: 4, storeName: 'WindPeak Store' },
    },
    products: {
      100: { id: 100, stockOnHand: 8 },
      200: { id: 200, stockOnHand: 5 },
    },
    orders: {
      500: {
        id: 500,
        orderNo: 'AW-ORD-500',
        buyerId: 1,
        currency: 'INR',
        itemSubtotalPaise: 300000,
        shippingTotalPaise: 0,
        grandTotalPaise: 300000,
        paymentState: 'paid',
        createdAt: new Date(),
      },
    },
    payments: {
      700: {
        id: 700,
        orderId: 500,
        provider: 'razorpay',
        providerOrderId: 'order_rzp_500',
        providerPaymentId: 'pay_rzp_500',
        amountPaise: 300000,
        refundedPaise: 0,
        currency: 'INR',
        status: 'paid',
        capturedAt: new Date(),
        createdAt: new Date(),
      },
      701: {
        id: 701,
        orderId: 500,
        provider: 'razorpay',
        providerOrderId: 'order_rzp_dup',
        providerPaymentId: 'pay_rzp_dup_701',
        amountPaise: 300000,
        refundedPaise: 0,
        currency: 'INR',
        status: 'needs_review',
        capturedAt: new Date(),
        createdAt: new Date(),
      },
    },
    sellerOrders: {
      601: {
        id: 601,
        orderId: 500,
        sellerId: 10,
        suborderNo: 'AW-ORD-500-S10',
        status: 'placed',
        itemSubtotalPaise: 100000,
        shippingTotalPaise: 0,
        commissionBps: 1000,
        commissionPaise: 10000,
        sellerEarningPaise: 90000,
        rejectionReason: null,
        stockRestoredAt: null,
        cancelledBy: null,
        cancelledRole: null,
        cancelledAt: null,
      },
      602: {
        id: 602,
        orderId: 500,
        sellerId: 20,
        suborderNo: 'AW-ORD-500-S20',
        status: 'accepted',
        itemSubtotalPaise: 200000,
        shippingTotalPaise: 0,
        commissionBps: 1000,
        commissionPaise: 20000,
        sellerEarningPaise: 180000,
        rejectionReason: null,
        stockRestoredAt: null,
        cancelledBy: null,
        cancelledRole: null,
        cancelledAt: null,
      },
    },
    orderItems: [
      { id: 1, sellerOrderId: 601, productId: 100, quantity: 2, titleSnapshot: 'Solar Panel' },
      { id: 2, sellerOrderId: 602, productId: 200, quantity: 1, titleSnapshot: 'Wind Kit' },
    ],
    obligations: [],
    refunds: [],
    paymentExceptions: [
      {
        id: 801,
        paymentId: 701,
        orderId: 500,
        providerOrderId: 'order_rzp_dup',
        providerPaymentId: 'pay_rzp_dup_701',
        type: 'duplicate_payment',
        details: { reason: 'duplicate_payment_on_paid_order' },
        status: 'open',
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
      },
    ],
    paymentEvents: new Set(),
    events: [],
    notifications: [],
    auditLogs: [],
    nextObligationId: 1,
    nextRefundId: 1,
  }

  const hashToUser = new Map([
    [crypto.createHash('sha256').update('a'.repeat(64)).digest('hex'), state.users[1]],
    [crypto.createHash('sha256').update('b'.repeat(64)).digest('hex'), state.users[2]],
    [crypto.createHash('sha256').update('c'.repeat(64)).digest('hex'), state.users[3]],
    [crypto.createHash('sha256').update('d'.repeat(64)).digest('hex'), state.users[5]],
  ])

  async function runQuery(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim()

    if (s.includes('FROM sessions s INNER JOIN users u ON u.id = s.user_id')) {
      const u = hashToUser.get(params[0])
      if (!u) return [[]]
      return [[{
        sessionId: 1,
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
        userId: u.id,
        email: u.email,
        fullName: u.fullName,
        role: u.role,
        userStatus: u.status,
        mustChangePassword: false,
        sellerId: u.role === 'seller' ? 10 : null,
        kycStatus: u.role === 'seller' ? 'approved' : null,
      }]]
    }

    if (s.includes('SELECT id FROM seller_profiles WHERE user_id = ?')) {
      const sp = Object.values(state.sellers).find((x) => x.userId === Number(params[0]))
      return [sp ? [{ id: sp.id }] : []]
    }

    if (s.includes('FROM seller_orders so INNER JOIN orders o ON o.id = so.order_id INNER JOIN seller_profiles sp')) {
      const so = state.sellerOrders[Number(params[0])]
      if (!so) return [[]]
      const o = state.orders[so.orderId]
      const sp = state.sellers[so.sellerId]
      return [[{ ...so, orderNo: o.orderNo, buyerId: o.buyerId, paymentState: o.paymentState, sellerUserId: sp.userId, storeName: sp.storeName }]]
    }

    if (s.includes('SELECT id, order_no AS orderNo, buyer_id AS buyerId, payment_state AS paymentState FROM orders WHERE id = ?')) {
      const o = state.orders[Number(params[0])]
      return [o ? [{ ...o }] : []]
    }

    if (s.includes('FROM orders WHERE id = ? AND buyer_id = ?')) {
      const o = state.orders[Number(params[0])]
      if (!o || Number(o.buyerId) !== Number(params[1])) return [[]]
      return [[{ ...o, addressSnapshot: JSON.stringify({ recipientName: 'Buyer One' }), taxInclusive: true }]]
    }

    if (s.includes('SELECT id, order_no AS orderNo, buyer_id AS buyerId, currency, item_subtotal_paise AS itemSubtotalPaise')) {
      const o = state.orders[Number(params[0])]
      if (!o) return [[]]
      if (params[1] && Number(o.buyerId) !== Number(params[1])) return [[]]
      return [[{ ...o }]]
    }

    if (s.includes('SELECT id, status FROM payments WHERE order_id = ? ORDER BY id ASC FOR UPDATE')) {
      return [Object.values(state.payments).filter((p) => p.orderId === Number(params[0]))]
    }

    if (s.includes("SELECT id, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise, currency, status FROM payments WHERE order_id = ? AND status IN ('paid', 'partially_refunded', 'refunded')")) {
      return [Object.values(state.payments).filter((p) => p.orderId === Number(params[0]) && ['paid', 'partially_refunded', 'refunded'].includes(p.status))]
    }

    if (s.includes('SELECT id, order_id AS orderId, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise, refunded_paise AS refundedPaise, status FROM payments WHERE id = ?')) {
      const p = state.payments[Number(params[0])]
      return [p ? [{ ...p }] : []]
    }

    if (s.includes('SELECT id, provider_payment_id AS providerPaymentId, amount_paise AS amountPaise, currency, status FROM payments WHERE id = ?')) {
      const p = state.payments[Number(params[0])]
      return [p ? [{ ...p }] : []]
    }

    if (s.includes('FROM seller_orders so INNER JOIN seller_profiles sp ON sp.id = so.seller_id WHERE so.order_id = ?')) {
      return [Object.values(state.sellerOrders)
        .filter((so) => so.orderId === Number(params[0]))
        .map((so) => ({ ...so, sellerUserId: state.sellers[so.sellerId].userId, storeName: state.sellers[so.sellerId].storeName }))]
    }

    if (s.includes('SELECT id, status FROM seller_orders WHERE id = ?')) {
      const so = state.sellerOrders[Number(params[0])]
      return [so ? [{ id: so.id, status: so.status }] : []]
    }

    if (s.includes('SELECT id, order_id AS orderId, seller_id AS sellerId, suborder_no AS suborderNo, status, item_subtotal_paise AS itemSubtotalPaise')) {
      const so = state.sellerOrders[Number(params[0])]
      return [so ? [{ ...so }] : []]
    }

    if (s.includes('SELECT status FROM seller_orders WHERE order_id = ?')) {
      return [Object.values(state.sellerOrders).filter((so) => so.orderId === Number(params[0])).map((so) => ({ status: so.status }))]
    }

    if (s.includes('FROM order_items WHERE seller_order_id = ?')) {
      return [state.orderItems.filter((i) => i.sellerOrderId === Number(params[0]))]
    }

    if (s.includes('SELECT id FROM products WHERE id IN')) {
      return [params.map((id) => ({ id }))]
    }

    if (s.startsWith('UPDATE seller_orders SET stock_restored_at = NOW(3), rejection_reason = ? WHERE id = ? AND stock_restored_at IS NULL')) {
      const so = state.sellerOrders[Number(params[1])]
      if (!so || so.stockRestoredAt) return [{ affectedRows: 0 }]
      so.stockRestoredAt = new Date()
      so.rejectionReason = params[0]
      return [{ affectedRows: 1 }]
    }

    if (s.startsWith('UPDATE products SET stock_on_hand = stock_on_hand + ? WHERE id = ?')) {
      const prod = state.products[Number(params[1])]
      if (prod) prod.stockOnHand += Number(params[0])
      return [{ affectedRows: prod ? 1 : 0 }]
    }

    if (s.startsWith('INSERT INTO seller_order_refund_obligations')) {
      const [sellerOrderId, orderId, amountPaise, reason] = params
      const existing = state.obligations.find((o) => o.sellerOrderId === Number(sellerOrderId))
      if (existing) return [{ affectedRows: 0 }]
      const id = state.nextObligationId++
      state.obligations.push({ id, sellerOrderId: Number(sellerOrderId), orderId: Number(orderId), amountPaise: Number(amountPaise), reason, status: 'pending' })
      return [{ insertId: id }]
    }

    if (s.startsWith("UPDATE seller_orders SET status = 'cancelled', cancelled_by = ?, cancelled_role = 'buyer'")) {
      const so = state.sellerOrders[Number(params[1])]
      so.status = 'cancelled'
      so.cancelledBy = params[0]
      so.cancelledRole = 'buyer'
      so.cancelledAt = new Date()
      return [{ affectedRows: 1 }]
    }

    if (s.startsWith("UPDATE seller_orders SET status = 'cancelled', cancelled_by = ?, cancelled_role = ?")) {
      const so = state.sellerOrders[Number(params[2])]
      so.status = 'cancelled'
      so.cancelledBy = params[0]
      so.cancelledRole = params[1]
      so.cancelledAt = new Date()
      return [{ affectedRows: 1 }]
    }

    if (s.startsWith('UPDATE seller_orders SET status = ? WHERE id = ?')) {
      const so = state.sellerOrders[Number(params[1])]
      if (so) so.status = params[0]
      return [{ affectedRows: so ? 1 : 0 }]
    }

    if (s.startsWith('INSERT INTO seller_order_events')) {
      state.events.push({ sellerOrderId: params[0], actorRole: params[2], fromStatus: params[3], toStatus: params[4], note: params[5], createdAt: new Date() })
      return [{ insertId: state.events.length }]
    }

    if (s.includes('FROM seller_order_events WHERE seller_order_id = ?')) {
      return [state.events.filter((e) => e.sellerOrderId === Number(params[0]))]
    }

    if (s.includes('SELECT id, order_id AS orderId, amount_paise AS amountPaise FROM seller_order_refund_obligations WHERE id = ?')) {
      const o = state.obligations.find((x) => x.id === Number(params[0]))
      return [o ? [{ id: o.id, orderId: o.orderId, amountPaise: o.amountPaise }] : []]
    }

    if (s.includes('SELECT id, amount_paise AS amountPaise FROM seller_order_refund_obligations WHERE id = ?')) {
      const o = state.obligations.find((x) => x.id === Number(params[0]))
      return [o ? [{ id: o.id, amountPaise: o.amountPaise }] : []]
    }

    if (s.includes('SELECT id, provider_refund_id AS providerRefundId, receipt, amount_paise AS amountPaise, status FROM refunds WHERE payment_id = ?')) {
      return [state.refunds.filter((r) => r.paymentId === Number(params[0]))]
    }

    if (s.includes('SELECT COALESCE(SUM(amount_paise), 0) AS total FROM refunds WHERE obligation_id = ?')) {
      const total = state.refunds
        .filter((r) => r.obligationId === Number(params[0]) && r.status === 'processed')
        .reduce((a, b) => a + b.amountPaise, 0)
      return [[{ total }]]
    }

    if (s.includes('SELECT id, order_id AS orderId, seller_order_id AS sellerOrderId FROM seller_order_refund_obligations WHERE id = ?')) {
      const o = state.obligations.find((x) => x.id === Number(params[0]))
      return [o ? [{ id: o.id, orderId: o.orderId, sellerOrderId: o.sellerOrderId }] : []]
    }

    if (s.includes('SELECT id, seller_order_id AS sellerOrderId, order_id AS orderId, amount_paise AS amountPaise, reason, status FROM seller_order_refund_obligations WHERE id = ?')) {
      const o = state.obligations.find((x) => x.id === Number(params[0]))
      return [o ? [{ ...o }] : []]
    }

    if (s.includes('SELECT id, status FROM seller_order_refund_obligations WHERE id = ?')) {
      const o = state.obligations.find((x) => x.id === Number(params[0]))
      return [o ? [{ id: o.id, status: o.status }] : []]
    }

    if (s.includes('SELECT id, status FROM refunds WHERE obligation_id = ?')) {
      return [state.refunds.filter((r) => r.obligationId === Number(params[0])).reverse()]
    }

    if (s.includes('SELECT id, status FROM refunds WHERE payment_exception_id = ?')) {
      return [state.refunds.filter((r) => r.paymentExceptionId === Number(params[0])).reverse()]
    }

    if (s.includes('AS activeAmountPaise FROM refunds WHERE obligation_id = ?')) {
      const sum = state.refunds
        .filter((r) => r.obligationId === Number(params[0]) && ['requested', 'dispatching', 'pending', 'reconciliation_required', 'processed'].includes(r.status))
        .reduce((a, b) => a + b.amountPaise, 0)
      return [[{ activeAmountPaise: sum }]]
    }

    if (s.includes('AS processedPaise') && s.includes('FROM refunds WHERE payment_id = ?')) {
      const matching = state.refunds.filter((r) => r.paymentId === Number(params[0]))
      return [[{
        processedPaise: matching.filter((r) => r.status === 'processed').reduce((a, b) => a + b.amountPaise, 0),
        reservedAndProcessedPaise: matching.filter((r) => ['requested', 'dispatching', 'pending', 'reconciliation_required', 'processed'].includes(r.status)).reduce((a, b) => a + b.amountPaise, 0),
      }]]
    }

    if (s.startsWith('INSERT INTO refunds (')) {
      const id = state.nextRefundId++
      const isExc = s.includes('NULL, NULL, ?')
      const row = isExc
        ? {
            id,
            orderId: params[0],
            paymentId: params[1],
            sellerOrderId: null,
            obligationId: null,
            paymentExceptionId: params[2],
            provider: 'razorpay',
            providerPaymentId: params[3],
            providerRefundId: null,
            idempotencyKey: params[4],
            receipt: params[5],
            requestPayload: params[6],
            requestFingerprint: params[7],
            amountPaise: Number(params[8]),
            currency: params[9],
            refundType: 'full',
            status: 'dispatching',
            providerStatus: null,
            reason: params[10],
            failureReason: null,
            initiatedBy: params[11],
            dispatchToken: params[12],
            dispatchedAt: new Date(),
            confirmedAt: null,
            createdAt: new Date(),
          }
        : {
            id,
            orderId: params[0],
            paymentId: params[1],
            sellerOrderId: params[2],
            obligationId: params[3],
            paymentExceptionId: null,
            provider: 'razorpay',
            providerPaymentId: params[4],
            providerRefundId: null,
            idempotencyKey: params[5],
            receipt: params[6],
            requestPayload: params[7],
            requestFingerprint: params[8],
            amountPaise: Number(params[9]),
            currency: params[10],
            refundType: params[11],
            status: 'dispatching',
            providerStatus: null,
            reason: params[12],
            failureReason: null,
            initiatedBy: params[13],
            dispatchToken: params[14],
            dispatchedAt: new Date(),
            confirmedAt: null,
            createdAt: new Date(),
          }
      state.refunds.push(row)
      return [{ insertId: id }]
    }

    if (s.includes('FROM refunds WHERE id = ? LIMIT 1')) {
      const r = state.refunds.find((x) => x.id === Number(params[0]))
      return [r ? [{ ...r }] : []]
    }

    if (s.includes('SELECT id FROM refunds WHERE provider_refund_id = ?')) {
      const r = state.refunds.find((x) => x.providerRefundId === params[0])
      return [r ? [{ id: r.id }] : []]
    }

    if (s.includes('SELECT id FROM refunds WHERE receipt = ?')) {
      const r = state.refunds.find((x) => x.receipt === params[0])
      return [r ? [{ id: r.id }] : []]
    }

    if (s.startsWith('UPDATE seller_order_refund_obligations SET status = \'initiated\'')) {
      const o = state.obligations.find((x) => x.id === Number(params[0]) && ['pending', 'failed'].includes(x.status))
      if (o) o.status = 'initiated'
      return [{ affectedRows: o ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE seller_order_refund_obligations SET status = ? WHERE id = ?') || s.startsWith("UPDATE seller_order_refund_obligations SET status = 'refunded'")) {
      const status = s.includes("'refunded'") ? 'refunded' : s.includes("'failed'") ? 'failed' : params[0]
      const id = s.includes('= ? WHERE') ? params[1] : params[0]
      const o = state.obligations.find((x) => x.id === Number(id))
      if (o) o.status = status
      return [{ affectedRows: o ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE refunds SET status = CASE WHEN status = \'processed\'')) {
      const r = state.refunds.find((x) => x.id === Number(params[1]))
      if (r && r.status !== 'processed') {
        r.status = 'reconciliation_required'
        r.failureReason = params[0]
      }
      return [{ affectedRows: r ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE refunds SET status = ?, provider_refund_id = COALESCE')) {
      const [nextStatus, providerRefundId, providerStatus, failureReason, _chk, id] = params
      const r = state.refunds.find((x) => x.id === Number(id))
      if (r) {
        r.status = nextStatus
        if (providerRefundId) r.providerRefundId = providerRefundId
        r.providerStatus = providerStatus
        r.failureReason = failureReason
        if (nextStatus === 'processed' && !r.confirmedAt) r.confirmedAt = new Date()
      }
      return [{ affectedRows: r ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE payments SET refunded_paise = ?, status = ? WHERE id = ?')) {
      const p = state.payments[Number(params[2])]
      if (p) {
        p.refundedPaise = Number(params[0])
        p.status = params[1]
      }
      return [{ affectedRows: p ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE orders SET payment_state = ? WHERE id = ?')) {
      const o = state.orders[Number(params[1])]
      if (o) o.paymentState = params[0]
      return [{ affectedRows: o ? 1 : 0 }]
    }

    if (s.includes("SELECT id FROM payments WHERE order_id = ? AND id <> ? AND status IN ('paid', 'partially_refunded')")) {
      const matches = Object.values(state.payments).filter(
        (p) => p.orderId === Number(params[0]) && p.id !== Number(params[1]) && ['paid', 'partially_refunded'].includes(p.status),
      )
      return [matches.map((m) => ({ id: m.id }))]
    }

    if (s.includes('FROM payment_exceptions pe LEFT JOIN orders o')) {
      const exc = state.paymentExceptions.find((e) => e.id === Number(params[0]))
      return [exc ? [{ ...exc, orderNo: state.orders[exc.orderId]?.orderNo }] : []]
    }

    if (s.startsWith("UPDATE payment_exceptions SET status = 'resolved'")) {
      const exc = state.paymentExceptions.find((e) => e.id === Number(params[2]) && e.status === 'open')
      if (!exc) return [{ affectedRows: 0 }]
      exc.status = 'resolved'
      exc.resolvedBy = params[0]
      exc.resolutionNote = params[1]
      exc.resolvedAt = new Date()
      return [{ affectedRows: 1 }]
    }

    if (s.startsWith('INSERT INTO payment_events')) {
      if (state.paymentEvents.has(params[1])) {
        const err = new Error('Dup')
        err.code = 'ER_DUP_ENTRY'
        throw err
      }
      state.paymentEvents.add(params[1])
      return [{ insertId: state.paymentEvents.size }]
    }

    if (s.includes("SELECT id FROM users WHERE role = 'admin'")) return [[{ id: 5 }]]
    if (s.startsWith('INSERT INTO notifications') || s.startsWith('INSERT INTO audit_logs') || s.startsWith('UPDATE payment_events')) {
      return [{ insertId: 1 }]
    }

    return [[]]
  }

  const pool = {
    query: (sql, params) => runQuery(sql, params),
    execute: (sql, params) => runQuery(sql, params),
    async getConnection() {
      return {
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        query: (sql, params) => runQuery(sql, params),
        execute: (sql, params) => runQuery(sql, params),
      }
    },
  }

  return { pool, state }
}

describe('Phase 5 Payment, Cancellation, and Refund Financial Safety', () => {
  afterEach(() => vi.clearAllMocks())

  it('enforces buyer paid suborder cancellation, atomic parent cancellation, stock restoration once, and RBAC', async () => {
    const { pool, state } = buildFinancialMockEnv()
    const app = createApp({ pool, logger: quietLogger, env: { ...process.env, PAYMENT_MODE: 'test', REFUNDS_EXECUTION_ENABLED: 'false' } })

    // Another buyer cannot cancel buyer 1's suborder
    await request(app)
      .post('/api/v1/buyer/suborders/601/cancel')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_BUYER_2)
      .send({ note: 'Unauthorized' })
      .expect(404)

    // Buyer cannot cancel packed suborder; atomic full-order cancel rejects if any suborder is packed
    state.sellerOrders[602].status = 'packed'
    await request(app)
      .post('/api/v1/buyer/orders/500/cancel')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_BUYER_1)
      .send({ note: 'Cancel all' })
      .expect(409)
    expect(state.sellerOrders[601].status).toBe('placed') // atomic: 601 untouched!

    // Restore 602 to accepted, buyer cancels only suborder 601 -> 602 stays operational
    state.sellerOrders[602].status = 'accepted'
    const subCancel = await request(app)
      .post('/api/v1/buyer/suborders/601/cancel')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_BUYER_1)
      .send({ note: 'Changed mind' })
      .expect(200)
    expect(subCancel.body.data.status).toBe('cancelled')
    expect(state.products[100].stockOnHand).toBe(10) // 8 + 2 restored once
    expect(state.obligations).toHaveLength(1)
    expect(state.obligations[0].amountPaise).toBe(100000)

    // Seller cannot hit admin refund API
    await request(app).get('/api/v1/admin/refunds').set('Cookie', COOKIE_SELLER_1).expect(403)

    // Safety kill switch blocks refund execution when REFUNDS_EXECUTION_ENABLED=false
    await request(app)
      .post(`/api/v1/admin/refund-obligations/${state.obligations[0].id}/initiate`)
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({})
      .expect(503)
  })

  it('handles timeout recovery, idempotent replay, safe retry, partial refund state, and duplicate-payment isolation', async () => {
    const { pool, state } = buildFinancialMockEnv()
    state.sellerOrders[601].status = 'cancelled'
    state.sellerOrders[601].stockRestoredAt = new Date()
    state.obligations.push({ id: 1, sellerOrderId: 601, orderId: 500, amountPaise: 100000, reason: 'Buyer cancelled', status: 'pending' })

    let mode = 'timeout'
    const adapterMock = {
      createRefund: vi.fn(async ({ providerPaymentId, amountPaise, receipt, notes, idempotencyKey }) => {
        expect(idempotencyKey).toMatch(/^[a-f0-9-]{36}$/)
        if (mode === 'timeout') {
          throw new Error('ETIMEDOUT')
        }
        if (mode === '400_fail') {
          const err = new Error('Bad request')
          err.code = 'provider_rejected'
          err.providerStatus = 400
          throw err
        }
        return {
          id: `rfnd_${notes.local_refund_id}`,
          payment_id: providerPaymentId,
          amount: amountPaise,
          currency: 'INR',
          status: 'processed',
          receipt,
          notes,
        }
      }),
      fetchPaymentRefunds: vi.fn(async () => ({
        items: [
          {
            id: 'rfnd_recovered_1',
            payment_id: 'pay_rzp_500',
            amount: 100000,
            currency: 'INR',
            status: 'processed',
            receipt: state.refunds[0].receipt,
            notes: { local_refund_id: String(state.refunds[0].id) },
          },
        ],
      })),
      verifyWebhookSignature: () => true,
    }

    const testEnv = {
      ...process.env,
      PAYMENT_MODE: 'test',
      RAZORPAY_KEY_ID: 'rzp_test_abc',
      RAZORPAY_KEY_SECRET: 'secret',
      RAZORPAY_WEBHOOK_SECRET: 'whsec_test',
      REFUNDS_EXECUTION_ENABLED: 'true',
    }
    const app = createApp({
      pool,
      logger: quietLogger,
      env: testEnv,
      paymentOptions: { env: testEnv, adapterFactory: () => adapterMock },
    })

    // 1. Timeout marks reconciliation_required, preserves reservation
    const tRes = await request(app)
      .post('/api/v1/admin/refund-obligations/1/initiate')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({})
      .expect(200)
    expect(tRes.body.data.refund.status).toBe('reconciliation_required')

    // 2. Duplicate admin submission returns existing reconciliation_required attempt without calling Razorpay again
    const dupRes = await request(app)
      .post('/api/v1/admin/refund-obligations/1/initiate')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({})
      .expect(200)
    expect(dupRes.body.data.idempotentReplay).toBe(true)
    expect(adapterMock.createRefund).toHaveBeenCalledTimes(1)

    // 3. Reconcile finds the refund at Razorpay by receipt/local_refund_id and marks partially_refunded
    const recRes = await request(app)
      .post(`/api/v1/admin/refunds/${tRes.body.data.refund.id}/reconcile`)
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({})
      .expect(200)
    expect(recRes.body.data.refund.status).toBe('processed')
    expect(state.payments[700].status).toBe('partially_refunded')
    expect(state.orders[500].paymentState).toBe('partially_refunded')
    expect(state.obligations[0].status).toBe('refunded')

    // 4. Out-of-order refund.created webhook does not regress processed refund
    await request(app)
      .post('/api/v1/webhooks/razorpay')
      .set('x-razorpay-signature', 'sig')
      .set('x-razorpay-event-id', 'evt_refund_old_1')
      .send({
        event: 'refund.created',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_recovered_1',
              payment_id: 'pay_rzp_500',
              amount: 100000,
              currency: 'INR',
              status: 'pending',
              notes: { local_refund_id: String(tRes.body.data.refund.id) },
            },
          },
        },
      })
      .expect(200)
    expect(state.refunds[0].status).toBe('processed')

    // 5. Duplicate-payment exception refund refunds ONLY payment 701 and preserves valid order 500 ('partially_refunded')
    mode = 'processed'
    const excRef = await request(app)
      .post('/api/v1/admin/payment-exceptions/801/refund')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({ reason: 'Duplicate Razorpay capture refunded' })
      .expect(200)
    expect(excRef.body.data.refund.status).toBe('processed')
    expect(state.payments[701].status).toBe('refunded')
    expect(state.orders[500].paymentState).toBe('partially_refunded')
    expect(state.paymentExceptions[0].status).toBe('resolved')
  })

  it('blocks local refund when an external Razorpay Dashboard refund leaves insufficient balance', async () => {
    const { pool, state } = buildFinancialMockEnv()
    state.sellerOrders[602].status = 'cancelled'
    state.obligations.push({ id: 2, sellerOrderId: 602, orderId: 500, amountPaise: 200000, reason: 'Buyer cancelled', status: 'pending' })

    const adapterMock = {
      fetchPayment: vi.fn(async () => ({
        id: 'pay_rzp_500',
        status: 'captured',
        currency: 'INR',
        amount: 300000,
        amount_refunded: 150000,
      })),
      fetchPaymentRefunds: vi.fn(async () => ({
        items: [{ id: 'rfnd_ext_dashboard', payment_id: 'pay_rzp_500', amount: 150000, currency: 'INR', status: 'processed' }],
      })),
      createRefund: vi.fn(),
    }

    const testEnv = {
      ...process.env,
      PAYMENT_MODE: 'test',
      RAZORPAY_KEY_ID: 'rzp_test_abc',
      RAZORPAY_KEY_SECRET: 'secret',
      RAZORPAY_WEBHOOK_SECRET: 'whsec_test',
      REFUNDS_EXECUTION_ENABLED: 'true',
    }
    const app = createApp({
      pool,
      logger: quietLogger,
      env: testEnv,
      paymentOptions: { env: testEnv, adapterFactory: () => adapterMock },
    })

    const res = await request(app)
      .post('/api/v1/admin/refund-obligations/2/initiate')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({})
      .expect(409)
    expect(res.body.error.code).toBe('external_refund_balance_mismatch')
    expect(adapterMock.createRefund).not.toHaveBeenCalled()
  })
})
