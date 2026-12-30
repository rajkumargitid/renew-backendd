import { describe, expect, it, vi } from 'vitest'
import { createAdminProductsService } from '../../src/modules/admin/admin-products.service.js'
import { createAdminService } from '../../src/modules/admin/admin.service.js'
import { createCheckoutService } from '../../src/modules/checkout/checkout.service.js'
import { computePreviewToken } from '../../src/modules/checkout/checkout.money.js'
import { createImageVerifierService } from '../../src/modules/image-verifier/image-verifier.service.js'
import { createFulfilmentService } from '../../src/modules/orders/fulfilment.service.js'
import { finalizeCapturedPayment } from '../../src/modules/payments/payment-finalization.service.js'
import { createSellerCategoriesService } from '../../src/modules/seller-categories/seller-categories.service.js'
import { createSellerProductsService } from '../../src/modules/seller/seller-products.service.js'
import { createSellerService } from '../../src/modules/seller/seller.service.js'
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

function createSellerFlowHarness() {
  const outboxRows = []
  let nextOutboxId = 1
  let nextAuditId = 1
  let forceRollback = false

  const users = {
    1: { id: 1, email: 'buyer@example.com', fullName: 'Buyer One', role: 'buyer', status: 'active' },
    10: { id: 10, email: 'sellera@example.com', fullName: 'Seller A Owner', role: 'seller', status: 'active' },
    11: { id: 11, email: 'sellerb@example.com', fullName: 'Seller B Owner', role: 'seller', status: 'active' },
    12: { id: 12, email: 'sellerc@example.com', fullName: 'Seller C Owner', role: 'seller', status: 'active' },
    99: { id: 99, email: 'admin@example.com', fullName: 'Super Admin', role: 'admin', status: 'active' },
    88: { id: 88, email: 'verifier@example.com', fullName: 'Image Verifier', role: 'image_verifier', status: 'active' },
  }

  const sellerProfile = {
    id: 50,
    userId: 10,
    storeName: 'SunVolt Store',
    businessName: 'SunVolt Pvt Ltd',
    businessType: 'private_limited',
    kycStatus: 'draft',
    kycSubmissionVersion: 0,
    gstNumber: '27AAAAA0000A1Z5',
    panNumber: 'AAAAA0000A',
    businessAddress: '12 Solar Park, Pune',
    stateCode: 'MH',
    serviceRegion: 'Maharashtra',
    supportEmail: 'support@sunvolt.example',
    supportPhone: '9876543210',
    contactPhone: '9876543210',
    bankAccountHolder: 'SunVolt Pvt Ltd',
    bankIfsc: 'HDFC0000123',
    bankAccountLast4: '4321',
  }

  const product = {
    id: 300,
    sellerId: 50,
    sellerUserId: 10,
    categoryId: 1,
    brandId: 1,
    title: 'SunVolt 550W Mono Panel',
    sku: 'SV-550',
    slug: 'sunvolt-550w-mono-panel',
    description: 'High efficiency monocrystalline solar module for commercial and residential rooftops.',
    pricePaise: 1500000,
    stockOnHand: 20,
    reservedQty: 0,
    status: 'draft',
    publishedAt: null,
    legacyImageExempt: false,
    updatedAt: '2026-12-21T10:00:00.000Z',
    storeName: 'SunVolt Store',
    businessName: 'SunVolt Pvt Ltd',
    categoryName: 'Solar Panels',
  }

  const productImages = [
    { id: 701, productId: 300, version: 1, status: 'pending', isPrimary: 1, objectKey: 'private/prod/701.jpg', deletedAt: null, sortOrder: 0, sizeBytes: 102400 },
    { id: 702, productId: 300, version: 1, status: 'approved', isPrimary: 0, objectKey: 'private/prod/702.jpg', deletedAt: null, sortOrder: 1, sizeBytes: 102400 },
  ]

  const categoryRequest = {
    id: 401,
    sellerId: 50,
    categoryId: 2,
    status: 'pending',
    requestType: 'additional',
    sellerUserId: 10,
    sellerKycStatus: 'approved',
    sellerUserStatus: 'active',
    storeName: 'SunVolt Store',
    categoryName: 'Solar Inverters',
    categoryActive: 1,
  }

  function makeConn(stagingOutbox) {
    const targetOutbox = stagingOutbox ?? outboxRows
    return {
      async beginTransaction() {},
      async commit() {
        if (forceRollback) throw new Error('simulated rollback')
        if (stagingOutbox) {
          outboxRows.length = 0
          outboxRows.push(...stagingOutbox)
        }
      },
      async rollback() {},
      release() {},
      async execute(sql, params) {
        if (sql.includes('INSERT INTO audit_logs')) {
          return [{ affectedRows: 1, insertId: nextAuditId++ }]
        }
        if (sql.includes("UPDATE seller_profiles SET kyc_status = 'submitted'")) {
          sellerProfile.kycStatus = 'submitted'
          sellerProfile.kycSubmissionVersion += 1
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE seller_profiles') && sql.includes('kyc_status = ?')) {
          sellerProfile.kycStatus = params[0]
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE products SET status = \'pending_review\'')) {
          product.status = 'pending_review'
          return [{ affectedRows: 1 }]
        }
        if (sql.includes("SET status = 'approved'")) {
          product.status = 'approved'
          if (sql.includes('NOW(3)')) product.publishedAt = new Date()
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE products SET published_at = NOW(3)')) {
          product.publishedAt = new Date()
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE product_images') && sql.includes("status = 'rejected'")) {
          const img = productImages.find((i) => i.id === Number(params[3]))
          if (img) {
            img.status = 'rejected'
            return [{ affectedRows: 1 }]
          }
          return [{ affectedRows: 0 }]
        }
        if (sql.includes('UPDATE products') && sql.includes("SET status = 'rejected'")) {
          product.status = 'rejected'
          product.publishedAt = null
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE seller_category_requests') && sql.includes("status = 'approved'")) {
          categoryRequest.status = 'approved'
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE seller_category_requests') && sql.includes("status = 'rejected'")) {
          categoryRequest.status = 'rejected'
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
        if (sql.includes('INSERT INTO audit_logs')) {
          return [{ affectedRows: 1, insertId: nextAuditId++ }]
        }
        if (sql.includes('FROM users WHERE id = ?')) {
          const u = users[Number(params[0])]
          return [u ? [{ ...u }] : []]
        }
        if (sql.includes('FROM users u') && sql.includes('LEFT JOIN categories')) {
          const u = users[Number(params[1])]
          return [u ? [{ email: u.email, categoryName: 'Solar Panels' }] : []]
        }
        if (sql.includes('FROM seller_profiles sp') && sql.includes('INNER JOIN users u')) {
          const u = users[sellerProfile.userId]
          return [[{ ...sellerProfile, userStatus: u.status, email: u.email, fullName: u.fullName }]]
        }
        if (sql.includes('FROM seller_documents')) {
          return [[
            { docType: 'gst_certificate', status: 'uploaded' },
            { docType: 'pan_card', status: 'uploaded' },
            { docType: 'cancelled_cheque', status: 'uploaded' },
            { docType: 'address_proof', status: 'uploaded' },
          ]]
        }
        if (sql.includes('FROM categories WHERE id IN')) {
          return [[{ id: 1, active: 1 }]]
        }
        if (sql.includes('FROM seller_category_requests scr') && sql.includes('WHERE scr.seller_id = ?')) {
          return [[{ id: 400, categoryId: 1, categoryActive: 1 }]]
        }
        if (sql.includes('FROM seller_category_requests scr') && sql.includes('WHERE scr.id = ?')) {
          return [[{ ...categoryRequest }]]
        }
        if (sql.includes("UPDATE seller_profiles SET kyc_status = 'submitted'") || (sql.includes('UPDATE seller_profiles') && sql.includes("kyc_status = 'submitted'"))) {
          sellerProfile.kycStatus = 'submitted'
          sellerProfile.kycSubmissionVersion += 1
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('UPDATE seller_profiles') && sql.includes('kyc_status = ?')) {
          sellerProfile.kycStatus = params[0]
          return [{ affectedRows: 1 }]
        }
        if (sql.includes('FROM products')) {
          return [[{
            ...product,
            sellerKycStatus: sellerProfile.kycStatus,
            sellerUserStatus: 'active',
            categoryActive: 1,
            brandActive: 1,
          }]]
        }
        if (sql.includes('FROM categories WHERE id = ?')) {
          return [[{ id: 1, name: 'Solar Panels', active: 1 }]]
        }
        if (sql.includes('FROM brands WHERE id = ?')) {
          return [[{ id: 1, name: 'SunVolt', active: 1 }]]
        }
        if (sql.includes('FROM seller_categories')) {
          return [[{ id: 1, status: 'approved' }]]
        }
        if (sql.includes('FROM product_images pi') || sql.includes('FROM product_images')) {
          if (sql.includes('WHERE pi.id = ?') || sql.includes('WHERE id = ?')) {
            const img = productImages.find((i) => i.id === Number(params[0]))
            return [img ? [{ ...img }] : []]
          }
          return [productImages]
        }
        if (sql.includes('FROM product_specifications')) {
          return [[{ id: 1, specKey: 'Wattage', specValue: '550W' }]]
        }
        if (sql.includes('SELECT id FROM users WHERE role = \'admin\'')) {
          return [[{ id: 99 }]]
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
    sellerProfile,
    product,
    productImages,
    categoryRequest,
    setForceRollback(flag) {
      forceRollback = flag
    },
  }
}

describe('Phase D15.4 seller transactional email notifications', () => {
  it('1-6. KYC submission, approval, rejection, resubmission, and category permission approval/rejection', async () => {
    const harness = createSellerFlowHarness()
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const sellerSvc = createSellerService(harness.pool, { storage: { readDocument: vi.fn() }, env: ENABLED_ENV, emailService })
    const adminSvc = createAdminService(harness.pool, { storage: { readDocument: vi.fn() }, env: ENABLED_ENV, emailService })
    const catSvc = createSellerCategoriesService(harness.pool, { env: ENABLED_ENV, emailService })

    // 1. KYC submission (v1)
    await sellerSvc.submitVerification(10, { categoryIds: [1] })
    expect(harness.outboxRows[0]).toMatchObject({
      eventType: 'seller_kyc_submitted',
      dedupeKey: 'seller_kyc:50:v1:submitted',
      recipientEmail: 'sellera@example.com',
      templateKey: 'seller_kyc_submitted',
    })

    // 3. KYC rejection (v1) -> no sensitive KYC numbers/paths
    await adminSvc.rejectSeller(99, 50, { reason: 'GST document blurred', expectedSubmissionVersion: 1 })
    expect(harness.outboxRows[1]).toMatchObject({
      eventType: 'seller_kyc_rejected',
      dedupeKey: 'seller_kyc:50:v1:rejected',
      templateKey: 'seller_kyc_rejected',
    })
    const rejSerialized = JSON.stringify(harness.outboxRows[1])
    expect(rejSerialized).not.toContain('27AAAAA0000A1Z5')
    expect(rejSerialized).not.toContain('HDFC0000123')

    // 4. KYC correction & resubmission (v2) + 2. KYC approval (v2)
    await sellerSvc.submitVerification(10, { categoryIds: [1] })
    expect(harness.outboxRows[2].dedupeKey).toBe('seller_kyc:50:v2:submitted')

    await adminSvc.approveSeller(99, 50, {
      expectedSubmissionVersion: 2,
      categoryDecisions: [{ categoryId: 1, decision: 'approved' }],
    })
    expect(harness.outboxRows[3]).toMatchObject({
      eventType: 'seller_kyc_approved',
      dedupeKey: 'seller_kyc:50:v2:approved',
    })
    const kycAppHtml = renderTransactionalTemplate({ templateKey: 'seller_kyc_approved', payload: harness.outboxRows[3].payload, env: ENABLED_ENV }).html
    expect(kycAppHtml).toContain('approved product categories')

    // 5-6. Category approval & rejection
    harness.categoryRequest.status = 'pending'
    await catSvc.approveAdditionalRequest(99, 401)
    expect(harness.outboxRows[4]).toMatchObject({
      eventType: 'seller_category_approved',
      dedupeKey: 'category_request:401:approved',
    })
    harness.categoryRequest.status = 'pending'
    await catSvc.rejectAdditionalRequest(99, 401, { reason: 'Missing BIS cert' })
    expect(harness.outboxRows[5]).toMatchObject({
      eventType: 'seller_category_rejected',
      dedupeKey: 'category_request:401:rejected',
    })
  })

  it('7-17. product draft (no email), submission, resubmission, image rejection/dedupe, approval vs approve+publish, seller publish, and rejection', async () => {
    const harness = createSellerFlowHarness()
    harness.sellerProfile.kycStatus = 'approved'
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const sellerProdSvc = createSellerProductsService(harness.pool, { storage: { readDocument: vi.fn() }, env: ENABLED_ENV, emailService })
    const adminProdSvc = createAdminProductsService(harness.pool, { storage: { readDocument: vi.fn() }, env: ENABLED_ENV, emailService })
    const imgSvc = createImageVerifierService(harness.pool, { storage: { readDocument: vi.fn() }, env: ENABLED_ENV, emailService })
    const auth = { user: { id: 10, role: 'seller', status: 'active' }, sellerProfile: { id: 50, storeName: 'SunVolt Store', kycStatus: 'approved' } }
    const verifierAuth = { user: { id: 88, role: 'image_verifier', fullName: 'Verifier' } }

    // 7. Draft create -> NO email
    await sellerProdSvc.createProduct(auth, { categoryId: 1, brandId: 1, title: 'Draft Panel', sku: 'DR-1', description: 'Valid solar module description text.', pricePaise: 1000000, stockOnHand: 5 }, {})
    expect(harness.outboxRows).toHaveLength(0)

    // 8. Submit product -> seller_product_submitted
    await sellerProdSvc.submitProduct(auth, 300, {})
    expect(harness.outboxRows).toHaveLength(1)
    expect(harness.outboxRows[0].templateKey).toBe('seller_product_submitted')

    // 10-11. Image rejection -> seller_product_image_rejected (no private path, dedupe per image+version)
    await imgSvc.rejectImage(verifierAuth, 701, { expectedVersion: 1, reason: 'Blurry product photo' })
    expect(harness.outboxRows).toHaveLength(2)
    expect(harness.outboxRows[1]).toMatchObject({
      eventType: 'seller_product_image_rejected',
      dedupeKey: 'product_image:701:version:1:rejected',
    })
    expect(JSON.stringify(harness.outboxRows[1])).not.toContain('private/prod/701.jpg')

    // 16. Admin rejects product -> seller_product_rejected
    await adminProdSvc.rejectProduct(99, 300, { reason: 'Fix wattage spec' })
    expect(harness.outboxRows[2].templateKey).toBe('seller_product_rejected')

    // 9. Resubmit product -> new submission email with distinct dedupeKey
    await sellerProdSvc.submitProduct(auth, 300, {})
    expect(harness.outboxRows[3].templateKey).toBe('seller_product_submitted')
    expect(harness.outboxRows[3].dedupeKey).not.toBe(harness.outboxRows[0].dedupeKey)

    // 13. Approve without publish -> seller_product_approved only
    harness.productImages[0].status = 'approved'
    await adminProdSvc.approveProduct(99, 300, { publish: false })
    expect(harness.outboxRows[4].templateKey).toBe('seller_product_approved')

    // 15. Seller publishes -> seller_product_published with public slug URL
    await sellerProdSvc.publishProduct(auth, 300, {})
    expect(harness.outboxRows[5].templateKey).toBe('seller_product_published')
    const pubHtml = renderTransactionalTemplate({ templateKey: 'seller_product_published', payload: harness.outboxRows[5].payload, env: ENABLED_ENV }).html
    expect(pubHtml).toContain('https://shop.greenhour.example/products/sunvolt-550w-mono-panel')

    // 14. Admin approves and publishes together -> ONLY seller_product_published (no redundant approved email)
    harness.product.status = 'pending_review'
    harness.product.publishedAt = null
    const beforeCount = harness.outboxRows.length
    await adminProdSvc.approveProduct(99, 300, { publish: true })
    expect(harness.outboxRows.length - beforeCount).toBe(1)
    expect(harness.outboxRows[beforeCount].templateKey).toBe('seller_product_published')
  })

  it('18-27. 3-seller paid order isolation (₹15k, ₹10k, ₹20k), duplicate webhook/reconcile, unpaid checkout (no seller email), buyer & admin cancellations, and seller rejection', async () => {
    // 18-23. Three-seller order (₹45,000 total: Seller A ₹15,000, Seller B ₹10,000, Seller C ₹20,000)
    const outboxRows = []
    let nextOutboxId = 1
    let paymentState = 'created'
    let paymentStatus = 'pending'
    const sellerSuborders = [
      { sellerOrderId: 201, suborderNo: 'GHE-45-S1', fulfilmentStatus: 'placed', itemSubtotalPaise: 1500000, shippingTotalPaise: 0, storeName: 'Seller A Store', sellerUserId: 10, sellerEmail: 'sellerA@example.com', title: 'Item A', sku: 'SKU-A', quantity: 1, unitPricePaise: 1500000, lineTotalPaise: 1500000 },
      { sellerOrderId: 202, suborderNo: 'GHE-45-S2', fulfilmentStatus: 'placed', itemSubtotalPaise: 1000000, shippingTotalPaise: 0, storeName: 'Seller B Store', sellerUserId: 11, sellerEmail: 'sellerB@example.com', title: 'Item B', sku: 'SKU-B', quantity: 1, unitPricePaise: 1000000, lineTotalPaise: 1000000 },
      { sellerOrderId: 203, suborderNo: 'GHE-45-S3', fulfilmentStatus: 'placed', itemSubtotalPaise: 2000000, shippingTotalPaise: 0, storeName: 'Seller C Store', sellerUserId: 12, sellerEmail: 'sellerC@example.com', title: 'Item C', sku: 'SKU-C', quantity: 1, unitPricePaise: 2000000, lineTotalPaise: 2000000 },
    ]
    const mockConn = {
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      async execute(sql) {
        if (sql.includes("UPDATE orders SET payment_state = 'paid'")) paymentState = 'paid'
        if (sql.includes('UPDATE payments')) paymentStatus = 'paid'
        return [{ affectedRows: 1 }]
      },
      async query(sql, params) {
        if (sql.includes('INSERT INTO email_outbox')) {
          const [eventType, dedupeKey, recipientUserId, recipientEmail, templateKey, templateVersion, payloadJson, relatedEntityType, relatedEntityId, maxAttempts] = params
          if (outboxRows.some((r) => r.dedupeKey === dedupeKey)) {
            const err = new Error("Duplicate entry 'uq_email_outbox_dedupe_key'")
            err.code = 'ER_DUP_ENTRY'
            err.errno = 1062
            err.sqlMessage = err.message
            throw err
          }
          const id = nextOutboxId++
          outboxRows.push({ id, eventType, dedupeKey, recipientUserId, recipientEmail, templateKey, templateVersion, payload: JSON.parse(payloadJson), relatedEntityType, relatedEntityId, status: 'pending', attempts: 0, maxAttempts })
          return [{ affectedRows: 1, insertId: id }]
        }
        if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
          return [[{ id: 101, orderNo: 'GHE-45000', buyerId: 1, currency: 'INR', itemSubtotalPaise: 4500000, shippingTotalPaise: 0, grandTotalPaise: 4500000, paymentState, createdAt: '2026-12-21T09:00:00.000Z' }]]
        }
        if (sql.includes('FROM payments')) {
          if (sql.includes('provider_payment_id = ?')) return [[]]
          return [[{ id: 501, orderId: 101, providerOrderId: 'ord_45', providerPaymentId: paymentStatus === 'paid' ? 'pay_45' : null, amountPaise: 4500000, status: paymentStatus }]]
        }
        if (sql.includes('FROM inventory_reservations')) return [[{ id: 1, productId: 28, quantity: 1 }]]
        if (sql.includes('FROM products') && sql.includes('stock_on_hand')) return [[{ id: 28, stockOnHand: 10, reservedQty: 1 }]]
        if (sql.includes('FROM seller_orders') && sql.includes("status = 'awaiting_payment'")) return [[{ id: 201 }, { id: 202 }, { id: 203 }]]
        if (sql.includes('SELECT email, full_name AS fullName FROM users')) return [[{ email: 'buyer@example.com', fullName: 'Buyer One' }]]
        if (sql.includes('u.email AS sellerEmail')) return [sellerSuborders]
        if (sql.includes('FROM seller_orders so') && sql.includes('INNER JOIN order_items oi')) return [sellerSuborders]
        return [[]]
      },
    }
    const pool3 = { async getConnection() { return mockConn }, async query(s, p) { return mockConn.query(s, p) } }
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })

    await finalizeCapturedPayment(pool3, {
      orderId: 101,
      providerPaymentId: 'pay_45',
      amountPaise: 4500000,
      currency: 'INR',
      source: 'verify',
      emailService,
      env: ENABLED_ENV,
    })

    // 1 buyer confirmation + 3 isolated seller emails
    expect(outboxRows).toHaveLength(4)
    expect(outboxRows.filter((r) => r.templateKey === 'buyer_payment_success')).toHaveLength(1)
    const sellerEmails = outboxRows.filter((r) => r.templateKey === 'seller_new_paid_order')
    expect(sellerEmails).toHaveLength(3)
    expect(sellerEmails.map((e) => [e.recipientEmail, e.payload.itemSubtotalPaise])).toEqual([
      ['sellera@example.com', 1500000],
      ['sellerb@example.com', 1000000],
      ['sellerc@example.com', 2000000],
    ])
    // Strictly isolated: Seller A email never contains Seller B/C or ₹45,000 parent total
    expect(JSON.stringify(sellerEmails[0])).not.toContain('Seller B Store')
    expect(JSON.stringify(sellerEmails[0])).not.toContain('4500000')
    expect(JSON.stringify(sellerEmails[0])).not.toContain('buyer@example.com')

    // 21-22. Duplicate webhook & reconciliation replay -> zero extra emails
    await finalizeCapturedPayment(pool3, { orderId: 101, providerPaymentId: 'pay_45', amountPaise: 4500000, currency: 'INR', source: 'webhook', emailService, env: ENABLED_ENV })
    await finalizeCapturedPayment(pool3, { orderId: 101, providerPaymentId: 'pay_45', amountPaise: 4500000, currency: 'INR', source: 'reconcile', emailService, env: ENABLED_ENV })
    expect(outboxRows).toHaveLength(4)

    // 23. Unpaid checkout creates buyer_order_received ONLY (zero seller emails)
    const unpaidToken = computePreviewToken({ buyerId: 1, addressId: 7, items: [{ productId: 28, sellerId: 10, quantity: 1, unitPricePaise: 1500000 }], grandTotalPaise: 1500000 })
    const checkoutOutbox = []
    const checkoutSvc = createCheckoutService({
      async getConnection() {
        return {
          async beginTransaction() {},
          async commit() {},
          async rollback() {},
          release() {},
          async execute() { return [{ affectedRows: 1, insertId: 901 }] },
          async query(sql, params) {
            if (sql.includes('INSERT INTO email_outbox')) {
              checkoutOutbox.push({ templateKey: params[4], recipientEmail: params[3] })
              return [{ affectedRows: 1, insertId: 1 }]
            }
            if (sql.includes('FROM users') && sql.includes('role, status')) return [[{ id: 1, email: 'buyer@example.com', fullName: 'Buyer', role: 'buyer', status: 'active' }]]
            if (sql.includes('FROM orders o')) return [[]]
            if (sql.includes('FROM orders')) return [[]]
            if (sql.includes('FROM addresses')) return [[{ id: 7, recipientName: 'Buyer', phone: '9999999999', line1: 'Line 1', city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
            if (sql.includes('FROM carts')) return [[{ id: 1 }]]
            if (sql.includes('FROM cart_items')) return [[{ id: 1, productId: 28, quantity: 1 }]]
            if (sql.includes('FROM products p')) return [[{ id: 28, sellerId: 10, title: 'Panel', sku: 'P1', slug: 'p1', pricePaise: 1500000, stockOnHand: 5, reservedQty: 0, status: 'approved', publishedAt: '2026-01-01', storeName: 'SunVolt', sellerStateCode: 'MH', sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, brandId: null, brandActive: 1, sellerCategoryApproved: 1 }]]
            if (sql.includes('FROM settings')) return [[{ value_json: JSON.stringify({ enabled: true, defaultBps: 800 }) }]]
            return [[]]
          },
        }
      },
      async query() { return [[]] },
    }, { emailService })
    await checkoutSvc.confirmCheckout(1, { addressId: 7, idempotencyKey: 'unpaid-chk-1', previewToken: unpaidToken })
    expect(checkoutOutbox).toEqual([{ templateKey: 'buyer_order_received', recipientEmail: 'buyer@example.com' }])
  })

  it('24-27. buyer & admin cancellations notify affected sellers while seller self-rejection does not', async () => {
    const outboxRows = []
    let nextId = 1
    const sellerOrders = [
      { id: 201, orderId: 101, sellerId: 50, suborderNo: 'S201', status: 'placed', itemSubtotalPaise: 1500000, shippingTotalPaise: 0, stockRestoredAt: null, sellerUserId: 10, storeName: 'SunVolt' },
      { id: 202, orderId: 101, sellerId: 51, suborderNo: 'S202', status: 'placed', itemSubtotalPaise: 1000000, shippingTotalPaise: 0, stockRestoredAt: null, sellerUserId: 11, storeName: 'SolarB' },
    ]
    const mockConn = {
      async beginTransaction() {},
      async commit() {},
      async rollback() {},
      release() {},
      async execute(sql, params) {
        if (sql.includes('UPDATE seller_orders') && sql.includes("status = 'cancelled'")) {
          const soId = Number(params[2] ?? params[1])
          const so = sellerOrders.find((s) => s.id === soId)
          if (so) so.status = 'cancelled'
        }
        return [{ affectedRows: 1 }]
      },
      async query(sql, params) {
        if (sql.includes('INSERT INTO email_outbox')) {
          outboxRows.push({ id: nextId++, eventType: params[0], dedupeKey: params[1], recipientEmail: params[3], templateKey: params[4], payload: JSON.parse(params[6]) })
          return [{ affectedRows: 1, insertId: nextId }]
        }
        if (sql.includes('FROM seller_profiles WHERE user_id')) return [[{ id: 51 }]]
        if (sql.includes('FROM seller_orders so') && sql.includes('WHERE so.id = ?')) {
          const so = sellerOrders.find((s) => s.id === Number(params[0]))
          return [[{ ...so, buyerId: 1 }]]
        }
        if (sql.includes('FROM seller_orders so') && sql.includes('WHERE so.order_id = ?')) return [sellerOrders]
        if (sql.includes('FROM seller_orders') && sql.includes('WHERE id = ?')) {
          const so = sellerOrders.find((s) => s.id === Number(params[0]))
          return [[{ ...so }]]
        }
        if (sql.includes('FROM orders')) return [[{ id: 101, orderNo: 'GHE-101', buyerId: 1, paymentState: 'paid' }]]
        if (sql.includes('SELECT id, status FROM payments')) return [[{ id: 501, status: 'paid' }]]
        if (sql.includes('SELECT product_id AS productId, quantity FROM order_items')) return [[{ productId: 28, quantity: 1 }]]
        if (sql.includes('SELECT title_snapshot AS title, quantity')) return [[{ title: 'Panel', quantity: 1 }]]
        if (sql.includes('SELECT seller_order_id AS sellerOrderId')) return [[{ sellerOrderId: 201, title: 'Panel A', quantity: 1 }, { sellerOrderId: 202, title: 'Panel B', quantity: 1 }]]
        if (sql.includes('SELECT status FROM seller_orders')) return [sellerOrders.map((s) => ({ status: s.status }))]
        if (sql.includes('SELECT email, full_name AS fullName FROM users WHERE id = ?')) return [[{ email: 'buyer@example.com', fullName: 'Buyer' }]]
        if (sql.includes('SELECT email FROM users WHERE id = ?')) {
          const id = Number(params[0])
          return [[{ email: id === 10 ? 'sellerA@example.com' : 'sellerB@example.com' }]]
        }
        return [[]]
      },
    }
    const pool = { async getConnection() { return mockConn }, async query(s, p) { return mockConn.query(s, p) } }
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const fulfilment = createFulfilmentService(pool, { env: ENABLED_ENV, emailService })

    // Admin cancels suborder 201 -> buyer + sellerA notified (internal admin note hidden)
    await fulfilment.adminOverride(99, 201, { toStatus: 'cancelled', reason: 'SECRET_ADMIN_REASON' })
    const adminSellerMail = outboxRows.find((r) => r.templateKey === 'seller_order_cancelled_by_admin')
    expect(adminSellerMail?.recipientEmail).toBe('sellera@example.com')
    expect(JSON.stringify(adminSellerMail)).not.toContain('SECRET_ADMIN_REASON')

    // Seller B rejects suborder 202 -> buyer notified, NO redundant seller cancellation email
    const beforeReject = outboxRows.length
    await fulfilment.rejectBySeller(51, 11, 202, { reason: 'Out of stock' })
    const newFromReject = outboxRows.slice(beforeReject)
    expect(newFromReject).toHaveLength(1)
    expect(newFromReject[0].templateKey).toBe('buyer_order_rejected')

    // Full paid-order buyer cancellation on fresh order
    sellerOrders[0].status = 'placed'
    sellerOrders[1].status = 'placed'
    const beforeFull = outboxRows.length
    await fulfilment.cancelPaidOrderByBuyer(1, 101, { reason: 'Changed mind' })
    const fullAdded = outboxRows.slice(beforeFull)
    expect(fullAdded.filter((r) => r.templateKey === 'buyer_order_cancelled')).toHaveLength(1)
    expect(fullAdded.filter((r) => r.templateKey === 'seller_order_cancelled_by_buyer')).toHaveLength(2)
  })

  it('28-36. rollback, stale suppression, XSS, disabled flags, OTP compatibility, and concurrent duplicate protection', async () => {
    const harness = createSellerFlowHarness()
    harness.setForceRollback(true)
    const emailService = createTransactionalEmailService({ env: ENABLED_ENV })
    const sellerSvc = createSellerService(harness.pool, { storage: { readDocument: vi.fn() }, env: ENABLED_ENV, emailService })
    await expect(sellerSvc.submitVerification(10, { categoryIds: [1] })).rejects.toThrow('simulated rollback')
    expect(harness.outboxRows).toHaveLength(0)

    // Stale suppression checks (replaced image, unpublished product, cancelled new order)
    const staleCases = [
      { templateKey: 'seller_product_image_rejected', relatedEntityType: 'product_image', relatedEntityId: '701', payload: { imageVersion: 1 }, stateRow: { status: 'pending', version: 2, deletedAt: null }, expectedCode: 'SUPPRESSED_IMAGE_REPLACED_OR_UPDATED' },
      { templateKey: 'seller_product_published', relatedEntityType: 'product', relatedEntityId: '300', payload: {}, stateRow: { status: 'approved', publishedAt: null }, expectedCode: 'SUPPRESSED_PRODUCT_UNPUBLISHED' },
      { templateKey: 'seller_product_approved', relatedEntityType: 'product', relatedEntityId: '300', payload: {}, stateRow: { status: 'approved', publishedAt: '2026-12-21T10:00:00.000Z' }, expectedCode: 'SUPPRESSED_PRODUCT_ALREADY_PUBLISHED' },
      { templateKey: 'seller_new_paid_order', relatedEntityType: 'seller_order', relatedEntityId: '201', payload: {}, stateRow: { suborderStatus: 'cancelled' }, expectedCode: 'SUPPRESSED_SUBORDER_CANCELLED' },
      { templateKey: 'seller_kyc_rejected', relatedEntityType: 'seller_profile', relatedEntityId: '50', payload: {}, stateRow: { kycStatus: 'submitted' }, expectedCode: 'SUPPRESSED_KYC_RESUBMITTED_OR_APPROVED' },
    ]
    for (const sc of staleCases) {
      const sendMail = vi.fn(async () => ({ messageId: 'no-send' }))
      const mailService = createMailService({
        env: { SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'u@example.com', SMTP_PASS: 'p', MAIL_FROM: 'u@example.com' },
        transporter: { verify: vi.fn(async () => true), sendMail },
      })
      const repo = {
        async claimDueBatch() {
          return [{ id: 1, eventType: sc.templateKey, recipientEmail: 'sellerA@example.com', templateKey: sc.templateKey, templateVersion: 'v1', payload: sc.payload, relatedEntityType: sc.relatedEntityType, relatedEntityId: sc.relatedEntityId, attempts: 1, maxAttempts: 5, lockToken: 'lk' }]
        },
        async verifyAndRefreshLease() { return true },
        async getSellerEmailEligibility() { return sc.stateRow },
        markRetryOrFailed: vi.fn(async () => true),
        markSent: vi.fn(async () => true),
      }
      const worker = createTransactionalEmailWorker({ pool: harness.pool, mailService, repository: repo, env: ENABLED_ENV, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })
      await worker.runOnce()
      expect(sendMail).not.toHaveBeenCalled()
      expect(repo.markRetryOrFailed).toHaveBeenCalledWith(harness.pool, expect.objectContaining({ status: 'failed', errorCode: sc.expectedCode }))
    }

    // HTML injection protection
    const xss = renderTransactionalTemplate({
      templateKey: 'seller_kyc_rejected',
      payload: { sellerName: '<script>x()</script>', storeName: '<img src=x onerror=alert(1)>', customerSafeReason: '<b>Bad</b>' },
      env: ENABLED_ENV,
    })
    expect(xss.html).not.toContain('<script>')
    expect(xss.html).not.toContain('<img src=x')

    // Disabled flag skips enqueue while OTP remains independent
    const disHarness = createSellerFlowHarness()
    const disSvc = createSellerService(disHarness.pool, { storage: { readDocument: vi.fn() }, env: { TRANSACTIONAL_EMAIL_ENABLED: 'false' } })
    await disSvc.submitVerification(10, { categoryIds: [1] })
    expect(disHarness.outboxRows).toHaveLength(0)

    const otpSend = vi.fn(async () => ({ messageId: 'otp-ok' }))
    const otpMail = createMailService({
      env: { SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'u@example.com', SMTP_PASS: 'p', MAIL_FROM: 'u@example.com' },
      transporter: { verify: vi.fn(async () => true), sendMail: otpSend },
    })
    expect(await otpMail.sendOtpEmail({ to: 'sellerA@example.com', fullName: 'Seller', purpose: 'email_verify', code: '112233' })).toEqual({ delivered: true })

    // Concurrent duplicate enqueue protection
    const concHarness = createSellerFlowHarness()
    const [c1, c2] = await Promise.all([
      emailService.enqueueEmail(concHarness.pool, { eventType: 'seller_kyc_submitted', dedupeKey: 'seller_kyc:50:v1:submitted', recipientEmail: 'sellerA@example.com', templateKey: 'seller_kyc_submitted', payload: {} }),
      emailService.enqueueEmail(concHarness.pool, { eventType: 'seller_kyc_submitted', dedupeKey: 'seller_kyc:50:v1:submitted', recipientEmail: 'sellerA@example.com', templateKey: 'seller_kyc_submitted', payload: {} }),
    ])
    expect([c1.enqueued, c2.enqueued].sort()).toEqual([false, true])
    expect(concHarness.outboxRows).toHaveLength(1)
  })
})
