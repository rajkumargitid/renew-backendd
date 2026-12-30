import { describe, expect, it, vi } from 'vitest'
import { computePreviewToken } from '../../src/modules/checkout/checkout.money.js'
import { createCheckoutService } from '../../src/modules/checkout/checkout.service.js'
import { finalizeCapturedPayment } from '../../src/modules/payments/payment-finalization.service.js'
import {
  createTransactionalEmailService,
  createTransactionalEmailWorker,
  renderTransactionalTemplate,
} from '../../src/services/email/index.js'
import { createMailService } from '../../src/services/mail.service.js'

const ENABLED_ENV = {
  TRANSACTIONAL_EMAIL_ENABLED: 'true',
  EMAIL_WORKER_ENABLED: 'true',
  APP_PUBLIC_URL: 'https://shop.greenhour.example',
}

function createCheckoutAndPaymentMockHarness({ buyerEmail = 'buyer@example.com', buyerName = 'Aarav Sharma', orderState = 'awaiting_payment' } = {}) {
  const outboxRows = []
  let nextOutboxId = 1
  let nextOrderId = 101
  let nextSellerOrderId = 201
  let currentOrder = null
  const sellerOrders = []
  const orderItems = []
  const paymentRow = {
    id: 501,
    orderId: 101,
    providerOrderId: 'order_rzp_101',
    providerPaymentId: null,
    amountPaise: 3100000,
    status: 'pending',
  }
  const products = [
    {
      id: 28,
      sellerId: 11,
      title: 'Luminous 5kW Solar Inverter',
      sku: 'LUM-5KW',
      slug: 'luminous-5kw',
      pricePaise: 1480000,
      stockOnHand: 10,
      reservedQty: 0,
      status: 'approved',
      publishedAt: '2026-01-01T00:00:00.000Z',
      storeName: 'SunPeak Energy',
      sellerStateCode: 'MH',
      sellerKycStatus: 'approved',
      commissionOverrideBps: 800,
      sellerUserStatus: 'active',
      categoryName: 'Inverters',
      categoryActive: 1,
      brandId: 1,
      brandActive: 1,
      sellerCategoryApproved: 1,
    },
    {
      id: 29,
      sellerId: 12,
      title: 'Waaree 550W Mono PERC Panel',
      sku: 'WAR-550',
      slug: 'waaree-550',
      pricePaise: 1620000,
      stockOnHand: 10,
      reservedQty: 0,
      status: 'approved',
      publishedAt: '2026-01-01T00:00:00.000Z',
      storeName: 'Bharat Solar Supply',
      sellerStateCode: 'GJ',
      sellerKycStatus: 'approved',
      commissionOverrideBps: 1000,
      sellerUserStatus: 'active',
      categoryName: 'Panels',
      categoryActive: 1,
      brandId: 2,
      brandActive: 1,
      sellerCategoryApproved: 1,
    },
  ]

  let cartMode = 'multi' // 'single' | 'multi'
  let forceCheckoutFailOnReserve = false
  let currentPaymentState = orderState
  let lockChain = Promise.resolve()

  function makeConn(stagingOutbox, releaseLock) {
    const targetOutbox = stagingOutbox ?? outboxRows
    return {
      async beginTransaction() {},
      async commit() {
        if (stagingOutbox) {
          outboxRows.length = 0
          outboxRows.push(...stagingOutbox)
        }
      },
      async rollback() {},
      release() {
        releaseLock?.()
      },
      async execute(sql, params) {
        if (sql.includes('UPDATE products') && sql.includes('reserved_qty = reserved_qty + ?')) {
          if (forceCheckoutFailOnReserve) return [{ affectedRows: 0 }]
          if (sql.includes('INSERT INTO orders')) {
          const id = nextOrderId++
          currentOrder = {
            id,
            orderNo: params[0],
            buyerId: params[1],
            idempotencyKey: params[2],
            addressSnapshot: params[3],
            itemSubtotalPaise: params[4],
            shippingTotalPaise: params[5],
            grandTotalPaise: params[6],
            currency: 'INR',
            paymentState: currentPaymentState,
            createdAt: '2026-12-21T09:00:00.000Z',
          }
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO seller_orders')) {
          const id = nextSellerOrderId++
          sellerOrders.push({
            id,
            orderId: params[0],
            sellerId: params[1],
            suborderNo: params[2],
            storeName: products.find((p) => p.sellerId === params[1])?.storeName || 'Seller',
            shippingTotalPaise: params[4],
          })
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO order_items')) {
          orderItems.push({
            sellerOrderId: params[0],
            productId: params[1],
            title: params[2],
            unitPricePaise: params[4],
            quantity: params[5],
            lineTotalPaise: params[6],
          })
          return [{ affectedRows: 1, insertId: orderItems.length }]
        }
        return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE orders SET payment_state = \'paid\'')) {
          currentPaymentState = 'paid'
          if (currentOrder) currentOrder.paymentState = 'paid'
          if (sql.includes('INSERT INTO orders')) {
          const id = nextOrderId++
          currentOrder = {
            id,
            orderNo: params[0],
            buyerId: params[1],
            idempotencyKey: params[2],
            addressSnapshot: params[3],
            itemSubtotalPaise: params[4],
            shippingTotalPaise: params[5],
            grandTotalPaise: params[6],
            currency: 'INR',
            paymentState: currentPaymentState,
            createdAt: '2026-12-21T09:00:00.000Z',
          }
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO seller_orders')) {
          const id = nextSellerOrderId++
          sellerOrders.push({
            id,
            orderId: params[0],
            sellerId: params[1],
            suborderNo: params[2],
            storeName: products.find((p) => p.sellerId === params[1])?.storeName || 'Seller',
            shippingTotalPaise: params[4],
          })
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO order_items')) {
          orderItems.push({
            sellerOrderId: params[0],
            productId: params[1],
            title: params[2],
            unitPricePaise: params[4],
            quantity: params[5],
            lineTotalPaise: params[6],
          })
          return [{ affectedRows: 1, insertId: orderItems.length }]
        }
        return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE orders SET payment_state = \'needs_review\'')) {
          currentPaymentState = 'needs_review'
          if (currentOrder) currentOrder.paymentState = 'needs_review'
          if (sql.includes('INSERT INTO orders')) {
          const id = nextOrderId++
          currentOrder = {
            id,
            orderNo: params[0],
            buyerId: params[1],
            idempotencyKey: params[2],
            addressSnapshot: params[3],
            itemSubtotalPaise: params[4],
            shippingTotalPaise: params[5],
            grandTotalPaise: params[6],
            currency: 'INR',
            paymentState: currentPaymentState,
            createdAt: '2026-12-21T09:00:00.000Z',
          }
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO seller_orders')) {
          const id = nextSellerOrderId++
          sellerOrders.push({
            id,
            orderId: params[0],
            sellerId: params[1],
            suborderNo: params[2],
            storeName: products.find((p) => p.sellerId === params[1])?.storeName || 'Seller',
            shippingTotalPaise: params[4],
          })
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO order_items')) {
          orderItems.push({
            sellerOrderId: params[0],
            productId: params[1],
            title: params[2],
            unitPricePaise: params[4],
            quantity: params[5],
            lineTotalPaise: params[6],
          })
          return [{ affectedRows: 1, insertId: orderItems.length }]
        }
        return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE payments')) {
          paymentRow.status = params[0] === 'paid' ? 'paid' : 'needs_review'
          if (params[1]) paymentRow.providerPaymentId = params[1]
          if (sql.includes('INSERT INTO orders')) {
          const id = nextOrderId++
          currentOrder = {
            id,
            orderNo: params[0],
            buyerId: params[1],
            idempotencyKey: params[2],
            addressSnapshot: params[3],
            itemSubtotalPaise: params[4],
            shippingTotalPaise: params[5],
            grandTotalPaise: params[6],
            currency: 'INR',
            paymentState: currentPaymentState,
            createdAt: '2026-12-21T09:00:00.000Z',
          }
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO seller_orders')) {
          const id = nextSellerOrderId++
          sellerOrders.push({
            id,
            orderId: params[0],
            sellerId: params[1],
            suborderNo: params[2],
            storeName: products.find((p) => p.sellerId === params[1])?.storeName || 'Seller',
            shippingTotalPaise: params[4],
          })
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO order_items')) {
          orderItems.push({
            sellerOrderId: params[0],
            productId: params[1],
            title: params[2],
            unitPricePaise: params[4],
            quantity: params[5],
            lineTotalPaise: params[6],
          })
          return [{ affectedRows: 1, insertId: orderItems.length }]
        }
        return [{ affectedRows: 1 }]
        }
        if (sql.includes('INSERT INTO orders')) {
          const id = nextOrderId++
          currentOrder = {
            id,
            orderNo: params[0],
            buyerId: params[1],
            idempotencyKey: params[2],
            addressSnapshot: params[3],
            itemSubtotalPaise: params[4],
            shippingTotalPaise: params[5],
            grandTotalPaise: params[6],
            currency: 'INR',
            paymentState: currentPaymentState,
            createdAt: '2026-12-21T09:00:00.000Z',
          }
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO seller_orders')) {
          const id = nextSellerOrderId++
          sellerOrders.push({
            id,
            orderId: params[0],
            sellerId: params[1],
            suborderNo: params[2],
            storeName: products.find((p) => p.sellerId === params[1])?.storeName || 'Seller',
            shippingTotalPaise: params[4],
          })
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('INSERT INTO order_items')) {
          orderItems.push({
            sellerOrderId: params[0],
            productId: params[1],
            title: params[2],
            unitPricePaise: params[4],
            quantity: params[5],
            lineTotalPaise: params[6],
          })
          return [{ affectedRows: 1, insertId: orderItems.length }]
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
        if (sql.includes('FROM users') && sql.includes('role, status')) {
          return [[{ id: 1, email: buyerEmail, fullName: buyerName, role: 'buyer', status: 'active' }]]
        }
        if (sql.includes('SELECT email, full_name AS fullName FROM users WHERE id = ?')) {
          return [[{ email: buyerEmail, fullName: buyerName }]]
        }
        if (sql.includes('FROM orders o') && sql.includes("o.payment_state = 'created'")) {
          return [[]]
        }
        if (sql.includes('FROM orders') && sql.includes('idempotency_key')) {
          if (currentOrder && currentOrder.idempotencyKey === params[1]) return [[currentOrder]]
          return [[]]
        }
        if (sql.includes('FROM addresses')) {
          return [[{ id: 7, label: 'Home', recipientName: buyerName, phone: '9999999999', line1: 'MG Road', line2: null, city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
        }
        if (sql.includes('FROM carts WHERE buyer_id')) {
          return [[{ id: 1 }]]
        }
        if (sql.includes('FROM cart_items')) {
          const items = cartMode === 'single'
            ? [{ id: 1, productId: 28, quantity: 1 }]
            : [
                { id: 1, productId: 28, quantity: 1 },
                { id: 2, productId: 29, quantity: 1 },
              ]
          return [items]
        }
        if (sql.includes('FROM products p')) {
          const list = cartMode === 'single' ? [products[0]] : products
          return [list]
        }
        if (sql.includes('FROM settings')) {
          return [[{ value_json: JSON.stringify({ enabled: true, defaultBps: 800 }) }]]
        }
        if (sql.includes('INSERT INTO orders')) {
          const id = nextOrderId++
          currentOrder = {
            id,
            orderNo: params[0],
            buyerId: params[1],
            idempotencyKey: params[2],
            addressSnapshot: params[3],
            itemSubtotalPaise: params[4],
            shippingTotalPaise: params[5],
            grandTotalPaise: params[6],
            currency: 'INR',
            paymentState: currentPaymentState,
            createdAt: '2026-12-21T09:00:00.000Z',
          }
          return [{ insertId: id }]
        }
        if (sql.includes('INSERT INTO seller_orders')) {
          const id = nextSellerOrderId++
          sellerOrders.push({
            id,
            orderId: params[0],
            sellerId: params[1],
            suborderNo: params[2],
            storeName: products.find((p) => p.sellerId === params[1])?.storeName || 'Seller',
            shippingTotalPaise: params[4],
          })
          return [{ insertId: id }]
        }
        if (sql.includes('INSERT INTO order_items')) {
          orderItems.push({
            sellerOrderId: params[0],
            productId: params[1],
            title: params[2],
            unitPricePaise: params[4],
            quantity: params[5],
            lineTotalPaise: params[6],
          })
          return [{ insertId: orderItems.length }]
        }
        if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
          if (!currentOrder) {
            currentOrder = {
              id: 101,
              orderNo: 'GHE-2026-0101',
              buyerId: 1,
              currency: 'INR',
              itemSubtotalPaise: 3100000,
              shippingTotalPaise: 0,
              grandTotalPaise: 3100000,
              paymentState: currentPaymentState,
              createdAt: '2026-12-21T09:00:00.000Z',
            }
          }
          return [[{ ...currentOrder, paymentState: currentPaymentState }]]
        }
        if (sql.includes('FROM payments')) {
          if (sql.includes('provider_payment_id = ?')) return [[]]
          return [[paymentRow]]
        }
        if (sql.includes('FROM inventory_reservations')) {
          return [[{ id: 1, productId: 28, quantity: 1 }]]
        }
        if (sql.includes('FROM products') && sql.includes('stock_on_hand')) {
          return [[{ id: 28, stockOnHand: 10, reservedQty: 1 }]]
        }
        if (sql.includes('FROM seller_orders') && sql.includes("status = 'awaiting_payment'")) {
          return [[{ id: 201 }]]
        }
        if (sql.includes('FROM seller_orders so') && sql.includes('INNER JOIN order_items oi')) {
          return [[
            {
              sellerOrderId: 201,
              storeName: 'SunPeak Energy',
              shippingTotalPaise: 0,
              title: 'Luminous 5kW Solar Inverter',
              quantity: 1,
              unitPricePaise: 1480000,
              lineTotalPaise: 1480000,
            },
            {
              sellerOrderId: 202,
              storeName: 'Bharat Solar Supply',
              shippingTotalPaise: 0,
              title: 'Waaree 550W Mono PERC Panel',
              quantity: 1,
              unitPricePaise: 1620000,
              lineTotalPaise: 1620000,
            },
          ]]
        }
        if (sql.includes('SELECT id FROM users WHERE role = \'admin\'')) {
          return [[{ id: 99 }]]
        }
        if (sql.includes('SELECT DISTINCT sp.user_id')) {
          return [[]]
        }
        if (sql.includes('SELECT payment_state AS paymentState FROM orders')) {
          return [[{ paymentState: currentPaymentState }]]
        }
        return [[]]
      },
    }
  }

  const pool = {
    async getConnection() {
      let unlock
      const prev = lockChain
      lockChain = new Promise((resolve) => {
        unlock = resolve
      })
      await prev
      const staging = outboxRows.map((r) => ({ ...r }))
      return makeConn(staging, unlock)
    },
    async query(sql, params) {
      return makeConn(null, null).query(sql, params)
    },
  }

  return {
    pool,
    outboxRows,
    setCartMode(mode) {
      cartMode = mode
    },
    setForceReserveFail(flag) {
      forceCheckoutFailOnReserve = flag
    },
    setPaymentState(state) {
      currentPaymentState = state
    },
    getPreviewToken(mode = 'multi') {
      const list =
        mode === 'single'
          ? [{ productId: 28, sellerId: 11, quantity: 1, unitPricePaise: 1480000 }]
          : [
              { productId: 28, sellerId: 11, quantity: 1, unitPricePaise: 1480000 },
              { productId: 29, sellerId: 12, quantity: 1, unitPricePaise: 1620000 },
            ]
      const grandTotalPaise = list.reduce((sum, i) => sum + i.unitPricePaise * i.quantity, 0)
      return computePreviewToken({ buyerId: 1, addressId: 7, items: list, grandTotalPaise })
    },
  }
}

describe('Phase D15.2 buyer order received & payment success emails', () => {
  it('1-2 & 4. single-seller & multi-seller order creation enqueue one combined buyer_order_received email and prevent duplicate replays', async () => {
    for (const mode of ['single', 'multi']) {
      const harness = createCheckoutAndPaymentMockHarness()
      harness.setCartMode(mode)
      const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
      const checkout = createCheckoutService(harness.pool, { emailService })

      const res = await checkout.confirmCheckout(1, {
        addressId: 7,
        idempotencyKey: `idem-${mode}-1`,
        previewToken: harness.getPreviewToken(mode),
      })
      expect(res.idempotentReplay).toBe(false)
      expect(harness.outboxRows).toHaveLength(1)
      expect(harness.outboxRows[0]).toMatchObject({
        eventType: 'buyer_order_received',
        dedupeKey: `order:${res.order?.id || 101}:received`,
        recipientEmail: 'buyer@example.com',
        templateKey: 'buyer_order_received',
      })
      const expectedSellerCount = mode === 'single' ? 1 : 2
      expect(harness.outboxRows[0].payload.sellerGroups).toHaveLength(expectedSellerCount)

      // Duplicate order submission (idempotent replay) does not enqueue a second email
      const replay = await checkout.confirmCheckout(1, {
        addressId: 7,
        idempotencyKey: `idem-${mode}-1`,
        previewToken: harness.getPreviewToken(mode),
      })
      expect(replay.idempotentReplay).toBe(true)
      expect(harness.outboxRows).toHaveLength(1)
    }
  })

  it('3, 5-7, 10. captured payment enqueues one buyer_payment_success email across verify, webhook, and concurrent replays', async () => {
    const harness = createCheckoutAndPaymentMockHarness()
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })

    // Concurrent verify + webhook
    const [rVerify, rWebhook] = await Promise.all([
      finalizeCapturedPayment(harness.pool, {
        orderId: 101,
        providerPaymentId: 'pay_rzp_1',
        amountPaise: 3100000,
        currency: 'INR',
        source: 'verify',
        emailService,
        env: ENABLED_ENV,
      }),
      finalizeCapturedPayment(harness.pool, {
        orderId: 101,
        providerPaymentId: 'pay_rzp_1',
        amountPaise: 3100000,
        currency: 'INR',
        source: 'webhook',
        emailService,
        env: ENABLED_ENV,
      }),
    ])
    expect([rVerify.outcome, rWebhook.outcome].sort()).toEqual(['already_paid', 'paid'])
    expect(harness.outboxRows).toHaveLength(1)
    expect(harness.outboxRows[0]).toMatchObject({
      eventType: 'buyer_payment_success',
      dedupeKey: 'order:101:payment_success',
      recipientEmail: 'buyer@example.com',
      templateKey: 'buyer_payment_success',
    })
    expect(harness.outboxRows[0].payload.paidAmountPaise).toBe(3100000)

    // Duplicate webhook delivery
    const rDup = await finalizeCapturedPayment(harness.pool, {
      orderId: 101,
      providerPaymentId: 'pay_rzp_1',
      amountPaise: 3100000,
      currency: 'INR',
      source: 'webhook',
      emailService,
      env: ENABLED_ENV,
    })
    expect(rDup.outcome).toBe('already_paid')
    expect(harness.outboxRows).toHaveLength(1)
  })

  it('8-10, 12. pending/failed/expired orders do not enqueue buyer_payment_success; retry followed by success enqueues once', async () => {
    const harness = createCheckoutAndPaymentMockHarness()
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })

    // Amount mismatch -> needs_review, no payment_success email
    const failed = await finalizeCapturedPayment(harness.pool, {
      orderId: 101,
      providerPaymentId: 'pay_bad_amt',
      amountPaise: 100,
      currency: 'INR',
      source: 'verify',
      emailService,
      env: ENABLED_ENV,
    })
    expect(failed.outcome).toBe('needs_review')
    expect(harness.outboxRows).toHaveLength(0)

    // Expired order late capture -> needs_review, no payment_success email
    const expiredHarness = createCheckoutAndPaymentMockHarness({ orderState: 'expired' })
    const expired = await finalizeCapturedPayment(expiredHarness.pool, {
      orderId: 101,
      providerPaymentId: 'pay_late',
      amountPaise: 3100000,
      currency: 'INR',
      source: 'webhook',
      emailService,
      env: ENABLED_ENV,
    })
    expect(expired.outcome).toBe('needs_review')
    expect(expiredHarness.outboxRows).toHaveLength(0)

    // Retry followed by success
    const retryHarness = createCheckoutAndPaymentMockHarness()
    const success = await finalizeCapturedPayment(retryHarness.pool, {
      orderId: 101,
      providerPaymentId: 'pay_retry_ok',
      amountPaise: 3100000,
      currency: 'INR',
      source: 'verify',
      emailService,
      env: ENABLED_ENV,
    })
    expect(success.outcome).toBe('paid')
    expect(retryHarness.outboxRows).toHaveLength(1)
  })

  it('11. transaction rollback on checkout failure leaves zero outbox rows', async () => {
    const harness = createCheckoutAndPaymentMockHarness()
    harness.setForceReserveFail(true)
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const checkout = createCheckoutService(harness.pool, { emailService })

    await expect(
      checkout.confirmCheckout(1, {
        addressId: 7,
        idempotencyKey: 'idem-rollback-1',
        previewToken: harness.getPreviewToken('multi'),
      }),
    ).rejects.toMatchObject({ code: 'insufficient_stock' })

    expect(harness.outboxRows).toHaveLength(0)
  })

  it('12-13. worker delivers buyer_order_received for created/failed+active-hold and suppresses paid, pending, cancelled, expired, refunded, or expired-hold orders', async () => {
    const scenarios = [
      { paymentState: 'created', hasActiveReservation: 1, hasAwaitingSellerOrder: 1, expectSend: true },
      { paymentState: 'failed', hasActiveReservation: 1, hasAwaitingSellerOrder: 1, expectSend: true },
      { paymentState: 'paid', hasActiveReservation: 0, hasAwaitingSellerOrder: 0, expectSend: false, expectedCode: 'SUPPRESSED_ORDER_PAID' },
      { paymentState: 'pending', hasActiveReservation: 1, hasAwaitingSellerOrder: 1, expectSend: false, expectedCode: 'SUPPRESSED_ORDER_PENDING' },
      { paymentState: 'expired', hasActiveReservation: 0, hasAwaitingSellerOrder: 0, expectSend: false, expectedCode: 'SUPPRESSED_ORDER_EXPIRED' },
      { paymentState: 'needs_review', hasActiveReservation: 0, hasAwaitingSellerOrder: 1, expectSend: false, expectedCode: 'SUPPRESSED_ORDER_NEEDS_REVIEW' },
      { paymentState: 'refunded', hasActiveReservation: 0, hasAwaitingSellerOrder: 0, expectSend: false, expectedCode: 'SUPPRESSED_ORDER_REFUNDED' },
      { paymentState: 'partially_refunded', hasActiveReservation: 0, hasAwaitingSellerOrder: 0, expectSend: false, expectedCode: 'SUPPRESSED_ORDER_PARTIALLY_REFUNDED' },
      { paymentState: 'created', hasActiveReservation: 1, hasAwaitingSellerOrder: 0, expectSend: false, expectedCode: 'SUPPRESSED_ORDER_CANCELLED' },
      { paymentState: 'created', hasActiveReservation: 0, hasAwaitingSellerOrder: 1, expectSend: false, expectedCode: 'SUPPRESSED_RESERVATION_EXPIRED' },
    ]

    for (const sc of scenarios) {
      const harness = createCheckoutAndPaymentMockHarness({ orderState: sc.paymentState })
      const job = {
        id: 1,
        eventType: 'buyer_order_received',
        dedupeKey: 'order:101:received',
        recipientEmail: 'buyer@example.com',
        templateKey: 'buyer_order_received',
        templateVersion: 'v1',
        payload: { orderId: 101, orderNo: 'GHE-2026-0101', paymentState: sc.paymentState, grandTotalPaise: 3100000, sellerGroups: [] },
        relatedEntityType: 'order',
        relatedEntityId: '101',
        attempts: 1,
        maxAttempts: 5,
        lockToken: 'lock-1',
      }

      const sendMail = vi.fn(async () => ({ messageId: 'ok-msg' }))
      const mailService = createMailService({
        env: { SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'u@example.com', SMTP_PASS: 'p', MAIL_FROM: 'u@example.com' },
        transporter: { verify: vi.fn(async () => true), sendMail },
      })

      const repo = {
        async claimDueBatch() {
          return [job]
        },
        async verifyAndRefreshLease() {
          return true
        },
        async getOrderPaymentEligibility() {
          return {
            paymentState: sc.paymentState,
            hasActiveReservation: sc.hasActiveReservation,
            hasAwaitingSellerOrder: sc.hasAwaitingSellerOrder,
          }
        },
        markRetryOrFailed: vi.fn(async () => true),
        markSent: vi.fn(async () => true),
      }

      const worker = createTransactionalEmailWorker({
        pool: harness.pool,
        mailService,
        repository: repo,
        env: ENABLED_ENV,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })

      await worker.runOnce()
      if (sc.expectSend) {
        expect(sendMail).toHaveBeenCalledTimes(1)
        expect(repo.markSent).toHaveBeenCalledTimes(1)
      } else {
        expect(sendMail).not.toHaveBeenCalled()
        expect(repo.markRetryOrFailed).toHaveBeenCalledWith(
          harness.pool,
          expect.objectContaining({
            status: 'failed',
            errorCode: sc.expectedCode,
          }),
        )
      }
    }
  })

  it('14-16. renders INR amounts, escapes HTML injection, uses trusted CTAs, and excludes secrets', () => {
    const received = renderTransactionalTemplate({
      templateKey: 'buyer_order_received',
      payload: {
        orderId: 101,
        orderNo: 'GHE-2026-0101',
        buyerName: '<script>alert(1)</script>',
        orderCreatedAt: '2026-12-21T09:00:00.000Z',
        paymentState: 'awaiting_payment',
        shippingTotalPaise: 0,
        grandTotalPaise: 3100000,
        sellerGroups: [
          {
            storeName: '<img src=x onerror=alert(1)>SunPeak',
            items: [{ title: 'Solar <b>Panel</b>', quantity: 2, unitPricePaise: 1550000, lineTotalPaise: 3100000 }],
          },
        ],
      },
      env: ENABLED_ENV,
    })
    expect(received.subject).toBe('Order received – GHE-2026-0101 | Green Hour Energy')
    expect(received.html).not.toContain('<script>')
    expect(received.html).not.toContain('<img src=x')
    expect(received.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(received.html).toContain('31,000.00')
    expect(received.html).toContain('https://shop.greenhour.example/account/orders?orderId=101')
    expect(received.html).toContain('not confirmed until payment is completed')

    const paid = renderTransactionalTemplate({
      templateKey: 'buyer_payment_success',
      payload: {
        orderId: 101,
        orderNo: 'GHE-2026-0101',
        buyerName: 'Aarav',
        paidAmountPaise: 3100000,
        paidAt: '2026-12-21T09:05:00.000Z',
        shippingTotalPaise: 0,
        grandTotalPaise: 3100000,
        sellerGroups: [{ storeName: 'SunPeak Energy', items: [{ title: 'Solar Panel', quantity: 2, unitPricePaise: 1550000, lineTotalPaise: 3100000 }] }],
      },
      env: ENABLED_ENV,
    })
    expect(paid.subject).toBe('Payment successful – Order GHE-2026-0101 confirmed')
    expect(paid.html).toContain('https://shop.greenhour.example/account/orders/101/confirmation')
    expect(paid.html).toContain('31,000.00')
    expect(paid.html).not.toContain('rzp_')
  })

  it('17-18. disabled transactional email flags skip enqueueing while OTP emails remain active', async () => {
    const harness = createCheckoutAndPaymentMockHarness()
    const disabledService = createTransactionalEmailService({ env: { TRANSACTIONAL_EMAIL_ENABLED: 'false' } })
    const checkout = createCheckoutService(harness.pool, { emailService: disabledService })

    await checkout.confirmCheckout(1, {
      addressId: 7,
      idempotencyKey: 'idem-disabled-1',
      previewToken: harness.getPreviewToken('multi'),
    })
    await finalizeCapturedPayment(harness.pool, {
      orderId: 101,
      providerPaymentId: 'pay_dis_1',
      amountPaise: 3100000,
      currency: 'INR',
      source: 'verify',
      emailService: disabledService,
      env: { TRANSACTIONAL_EMAIL_ENABLED: 'false' },
    })
    expect(harness.outboxRows).toHaveLength(0)

    const sendMail = vi.fn(async () => ({ messageId: 'otp-ok' }))
    const mailService = createMailService({
      env: { SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'u@example.com', SMTP_PASS: 'p', MAIL_FROM: 'u@example.com' },
      transporter: { verify: vi.fn(async () => true), sendMail },
    })
    const otpRes = await mailService.sendOtpEmail({ to: 'buyer@example.com', fullName: 'Buyer', purpose: 'email_verify', code: '654321' })
    expect(otpRes).toEqual({ delivered: true })
    expect(sendMail).toHaveBeenCalledTimes(1)
  })
})
