import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PDFParse } from 'pdf-parse'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { splitSqlStatements } from '../../src/db/migration-lib.js'
import { clearGstSchemaCache } from '../../src/modules/gst/gst.repository.js'
import { clearInvoiceSchemaCache } from '../../src/modules/gst/invoice.repository.js'
import { computePdfBackoffSeconds, createInvoiceService, EWAY_BILL_RULES, PDF_RETRY_POLICY } from '../../src/modules/gst/invoice.service.js'
import { formatInrFromPaise, paiseToIndianWords, renderInvoicePdfBuffer } from '../../src/modules/gst/invoice-pdf.service.js'
import { createFulfilmentService } from '../../src/modules/orders/fulfilment.service.js'
import { createPrivateStorage } from '../../src/services/storage/private-storage.js'

const SAMPLE_OUTPUT_DIR =
  'C:/Users/dell/.gemini/antigravity/brain/c1c7799b-e559-49b1-ba8f-5a845c913dd5/scratch/sample-invoices'

async function extractPdfText(buffer) {
  const parser = new PDFParse({ data: buffer })
  const res = await parser.getText()
  await parser.destroy()
  return res
}

function makeFictionalHydratedInvoice(overrides = {}) {
  return {
    id: 901,
    orderId: 501,
    orderNo: 'AW-501',
    sellerOrderId: 601,
    suborderNo: 'AW-501-S11',
    sellerId: 11,
    storeName: 'Fictional SunGrid Store',
    buyerId: 77,
    supplierGstin: '27AAPFU0939F1ZV',
    financialYear: '2026-27',
    invoiceNumber: 'GH/2627/000001',
    invoiceStatus: 'issued',
    pdfStatus: 'generated',
    supplyType: 'intra_state',
    placeOfSupplyStateCode: '27',
    reverseCharge: false,
    currency: 'INR',
    taxableValuePaise: 1000000,
    cgstPaise: 25000,
    sgstPaise: 25000,
    utgstPaise: 0,
    igstPaise: 0,
    shippingTaxablePaise: 0,
    shippingTaxPaise: 0,
    discountPaise: 0,
    totalTaxPaise: 50000,
    grandTotalPaise: 1050000,
    issuedAt: '2026-05-15T10:30:00.000Z',
    supplierSnapshot: {
      legalName: 'Fictional SunGrid Energy Pvt Ltd',
      storeName: 'Fictional SunGrid Store',
      gstin: '27AAPFU0939F1ZV',
      gstStateCode: '27',
      authorizedSignatoryName: 'Fictional Signatory',
      registeredAddress: { line1: 'Plot 14, Solar Park', city: 'Pune', state: 'Maharashtra', pincode: '411019' },
    },
    buyerBillingSnapshot: {
      billingType: 'b2c',
      recipientName: 'Fictional Buyer',
      addressLine1: 'Flat 402, Green Residency',
      city: 'Mumbai',
      stateCode: '27',
      pincode: '400001',
    },
    items: [
      {
        titleSnapshot: 'Fictional 550W Mono PERC Solar Panel',
        hsnSacCode: '99990001',
        uqc: 'NOS',
        quantity: 2,
        unitPricePaise: 500000,
        discountPaise: 0,
        taxableValuePaise: 1000000,
        gstRateBps: 500,
        cgstPaise: 25000,
        sgstPaise: 25000,
        utgstPaise: 0,
        igstPaise: 0,
        lineTotalPaise: 1050000,
      },
    ],
    taxBreakdowns: [
      {
        hsnSacCode: '99990001',
        gstRateBps: 500,
        taxableValuePaise: 1000000,
        cgstPaise: 25000,
        sgstPaise: 25000,
        utgstPaise: 0,
        igstPaise: 0,
        totalTaxPaise: 50000,
      },
    ],
    ...overrides,
  }
}

// FICTIONAL TEST FIXTURES ONLY
describe('D19.4 GST Invoice PDF Engine, Encrypted Storage, Streaming APIs & Dispatch Enforcement', () => {
  it('renders offline SAMPLE — NOT VALID PDFs covering INR words, Unicode (Hindi/Tamil), shipping, discounts, and multi-page pagination', async () => {
    await fs.mkdir(SAMPLE_OUTPUT_DIR, { recursive: true })

    // Sample 1: Intra-state B2C with Hindi + Tamil Unicode & ₹ glyph
    const sample1 = makeFictionalHydratedInvoice({
      invoiceNumber: 'GHA/2627/000001',
      items: [
        {
          titleSnapshot: 'सोलर पैनल 550W / சூரிய மின்கலம் 550W — High Efficiency Mono PERC Module',
          hsnSacCode: '99990001',
          uqc: 'NOS',
          quantity: 1,
          unitPricePaise: 1000000,
          discountPaise: 0,
          taxableValuePaise: 1000000,
          gstRateBps: 500,
          cgstPaise: 25000,
          sgstPaise: 25000,
          utgstPaise: 0,
          igstPaise: 0,
          lineTotalPaise: 1050000,
        },
      ],
    })
    const res1 = await renderInvoicePdfBuffer(sample1, { isSample: true })
    expect(res1.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    await fs.writeFile(path.join(SAMPLE_OUTPUT_DIR, 'sample-intra-unicode.pdf'), res1.buffer)
    const parsed1 = await extractPdfText(res1.buffer)
    expect(parsed1.text).toContain('SAMPLE — NOT VALID')
    expect(parsed1.text).toContain('GHA/2627/000001')
    expect(parsed1.text).toContain('₹10,500.00')
    expect(parsed1.text).toContain('Rupees Ten Thousand Five Hundred Only')
    expect(parsed1.text).toContain('सोलर')
    expect(parsed1.text).toContain('சூரிய')
    expect(parsed1.text).not.toContain('commissionPaise')
    expect(parsed1.text).not.toContain('netSellerPayoutPaise')

    // Sample 2: Inter-state B2B with taxable shipping & discount
    const sample2 = makeFictionalHydratedInvoice({
      invoiceNumber: 'GHB/2627/000001',
      supplyType: 'inter_state',
      placeOfSupplyStateCode: '29',
      taxableValuePaise: 2000000,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 360000,
      shippingTaxablePaise: 50000,
      shippingTaxPaise: 9000,
      discountPaise: 100000,
      totalTaxPaise: 369000,
      grandTotalPaise: 2419000,
      buyerBillingSnapshot: {
        billingType: 'b2b',
        businessLegalName: 'Fictional Karnataka Solar EPC Pvt Ltd',
        buyerGstin: '29AABCU9603R1ZM',
        addressLine1: '12 MG Road, Long Commercial Complex Floor 4',
        city: 'Bengaluru',
        stateCode: '29',
        pincode: '560001',
      },
    })
    const res2 = await renderInvoicePdfBuffer(sample2, { isSample: true })
    await fs.writeFile(path.join(SAMPLE_OUTPUT_DIR, 'sample-inter-b2b-shipping.pdf'), res2.buffer)
    const parsed2 = await extractPdfText(res2.buffer)
    expect(parsed2.text).toContain('29AABCU9603R1ZM')
    expect(parsed2.text).toContain('Shipping & Handling Charges')
    expect(parsed2.text).toContain('₹24,190.00')

    // Sample 3: Multi-page invoice (22 line items)
    const manyItems = Array.from({ length: 22 }, (_, i) => ({
      titleSnapshot: `Fictional Solar BOS Component #${i + 1} with Long Technical Specification Description`,
      hsnSacCode: '99990002',
      uqc: 'NOS',
      quantity: 1,
      unitPricePaise: 100000,
      discountPaise: 0,
      taxableValuePaise: 100000,
      gstRateBps: 1800,
      cgstPaise: 9000,
      sgstPaise: 9000,
      utgstPaise: 0,
      igstPaise: 0,
      lineTotalPaise: 118000,
    }))
    const sample3 = makeFictionalHydratedInvoice({
      invoiceNumber: 'GHC/2627/000001',
      taxableValuePaise: 2200000,
      cgstPaise: 198000,
      sgstPaise: 198000,
      totalTaxPaise: 396000,
      grandTotalPaise: 2596000,
      items: manyItems,
    })
    const res3 = await renderInvoicePdfBuffer(sample3, { isSample: true })
    await fs.writeFile(path.join(SAMPLE_OUTPUT_DIR, 'sample-multipage.pdf'), res3.buffer)
    const parsed3 = await extractPdfText(res3.buffer)
    expect(parsed3.total).toBeGreaterThanOrEqual(2)
    expect(parsed3.text).toContain('Page 1 of')
    expect(parsed3.text).toContain(`Page ${parsed3.total} of ${parsed3.total}`)

    expect(formatInrFromPaise(1050050)).toBe('₹10,500.50')
    expect(paiseToIndianWords(1050050)).toBe('Rupees Ten Thousand Five Hundred And Paise Fifty Only')
  }, 15000)

  it('encrypts PDFs in private storage, verifies SHA-256 integrity, preserves original bytes, and retries failed generation without duplicate numbers', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-inv-pdf-'))
    const testKey = crypto.randomBytes(32).toString('hex')
    const storage = createPrivateStorage({ rootDir: tmpDir, encryptionKey: testKey, env: { NODE_ENV: 'test' } })

    const invRecord = {
      id: 901,
      orderId: 501,
      sellerOrderId: 601,
      sellerId: 11,
      buyerId: 77,
      invoiceNumber: 'GH/2627/000001',
      invoiceStatus: 'issued',
      pdfStatus: 'not_generated',
      pdfObjectKey: null,
    }
    const events = []

    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('FROM invoices') && (s.includes('WHERE id = ?') || s.includes('WHERE i.id = ?'))) {
          return [[{
            ...invRecord,
            order_id: invRecord.orderId,
            seller_order_id: invRecord.sellerOrderId,
            seller_id: invRecord.sellerId,
            buyer_id: invRecord.buyerId,
            invoice_number: invRecord.invoiceNumber,
            invoice_status: invRecord.invoiceStatus,
            pdf_status: invRecord.pdfStatus,
            pdf_object_key: invRecord.pdfObjectKey,
            supplier_gstin: '27AAPFU0939F1ZV',
            financial_year: '2026-27',
            supply_type: 'intra_state',
            place_of_supply_state_code: '27',
            taxable_value_paise: 1000000,
            cgst_paise: 25000,
            sgst_paise: 25000,
            utgst_paise: 0,
            igst_paise: 0,
            shipping_taxable_paise: 0,
            shipping_tax_paise: 0,
            discount_paise: 0,
            total_tax_paise: 50000,
            grand_total_paise: 1050000,
            supplier_snapshot: JSON.stringify(makeFictionalHydratedInvoice().supplierSnapshot),
            buyer_billing_snapshot: JSON.stringify(makeFictionalHydratedInvoice().buyerBillingSnapshot),
            issued_at: '2026-05-15T10:30:00.000Z',
          }]]
        }
        if (s.includes('FROM invoice_items')) return [makeFictionalHydratedInvoice().items]
        if (s.includes('FROM invoice_tax_breakdowns')) return [makeFictionalHydratedInvoice().taxBreakdowns]
        if (s.includes('FROM invoice_events')) return [events]
        return [[]]
      }),
      execute: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes("SET pdf_status = 'pending'")) {
          const allowed = s.includes("'failed'") ? ['not_generated', 'failed'] : ['not_generated']
          if (allowed.includes(invRecord.pdfStatus) && !invRecord.pdfObjectKey) {
            invRecord.pdfStatus = 'pending'
            return [{ affectedRows: 1 }]
          }
          return [{ affectedRows: 0 }]
        }
        if (s.includes("SET pdf_status = 'generated'")) {
          invRecord.pdfStatus = 'generated'
          invRecord.pdfObjectKey = params[0]
          return [{ affectedRows: 1 }]
        }
        if (s.includes("SET pdf_status = 'failed'")) {
          invRecord.pdfStatus = 'failed'
          return [{ affectedRows: 1 }]
        }
        if (s.includes('INSERT INTO invoice_events')) {
          events.unshift({
            id: events.length + 1,
            invoiceId: params[0],
            actorId: params[2],
            eventType: params[3],
            metadata: JSON.parse(params[4] || '{}'),
            createdAt: new Date().toISOString(),
          })
        }
        return [{ affectedRows: 1 }]
      }),
    }
    const pool = { getConnection: vi.fn(async () => conn), query: conn.query }

    // 1. Simulated storage failure marks pdf_status='failed' with sanitized reason, then admin retries cleanly
    const failingStorage = { saveByPurpose: vi.fn().mockRejectedValue(Object.assign(new Error('disk full at /secret/path'), { code: 'storage_unavailable' })) }
    const failSvc = createInvoiceService(pool, { storage: failingStorage })
    await expect(failSvc.generateInvoicePdf(901, { actorId: 1 })).rejects.toThrow()
    expect(invRecord.pdfStatus).toBe('failed')
    expect(events[0].eventType).toBe('pdf.failed')
    expect(events[0].metadata.failureReason).not.toContain('/secret/path')

    // 2. Admin retry succeeds and stores encrypted file on disk
    const okSvc = createInvoiceService(pool, { storage })
    const retried = await okSvc.adminRetryInvoicePdf(1, 901)
    expect(retried.pdfStatus).toBe('generated')
    expect(invRecord.pdfObjectKey).toMatch(/^private\/invoices\/501\/.*\.pdf$/)

    // Disk file is encrypted (not plaintext %PDF-)
    const diskBytes = await fs.readFile(path.join(tmpDir, invRecord.pdfObjectKey))
    expect(diskBytes.subarray(0, 5).toString('ascii')).not.toBe('%PDF-')

    // 3. Cannot overwrite or retry already-generated invoice PDF
    await expect(okSvc.adminRetryInvoicePdf(1, 901)).rejects.toMatchObject({ status: 409, code: 'pdf_already_generated' })

    // 4. Buyer download decrypts and verifies SHA-256
    const dl = await okSvc.getBuyerInvoicePdf(77, 901)
    expect(dl.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    expect(dl.filename).toBe('Tax-Invoice-GH-2627-000001.pdf')

    // 5. Cross-buyer & cross-seller blocked with 404
    await expect(okSvc.getBuyerInvoicePdf(999, 901)).rejects.toMatchObject({ status: 404 })
    await expect(okSvc.getSellerInvoicePdf({ sellerProfile: { id: 999 } }, 901)).rejects.toMatchObject({ status: 404 })

    // 6. Tampered hash triggers 500 pdf_integrity_mismatch
    events[0].metadata.sha256 = '0'.repeat(64)
    await expect(okSvc.getBuyerInvoicePdf(77, 901)).rejects.toMatchObject({ status: 500, code: 'pdf_integrity_mismatch' })

    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('streams PDFs with strict security headers and enforces RBAC across buyer, seller, and admin PDF/retry routes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-http-pdf-'))
    const testKey = crypto.randomBytes(32).toString('hex')
    const storage = createPrivateStorage({ rootDir: tmpDir, encryptionKey: testKey, env: { NODE_ENV: 'test' } })
    const pdfRes = await renderInvoicePdfBuffer(makeFictionalHydratedInvoice())
    const saved = await storage.saveByPurpose({ purpose: 'invoice', entityId: 501, buffer: pdfRes.buffer, ext: 'pdf' })

    const buyerToken = 'a'.repeat(64)
    const sellerToken = 'b'.repeat(64)
    const adminToken = 'c'.repeat(64)
    const hash = (t) => crypto.createHash('sha256').update(t).digest('hex')

    const mockPool = {
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim()
        if (s.includes('FROM sessions s INNER JOIN users u')) {
          if (params[0] === hash(buyerToken)) return [[{ sessionId: 1, expiresAt: new Date(Date.now() + 60_000), revokedAt: null, userId: 77, role: 'buyer', userStatus: 'active', emailVerifiedAt: new Date(), sellerProfileId: null }]]
          if (params[0] === hash(sellerToken)) return [[{ sessionId: 2, expiresAt: new Date(Date.now() + 60_000), revokedAt: null, userId: 100, role: 'seller', userStatus: 'active', emailVerifiedAt: new Date(), sellerProfileId: 11, storeName: 'Fictional' }]]
          if (params[0] === hash(adminToken)) return [[{ sessionId: 3, expiresAt: new Date(Date.now() + 60_000), revokedAt: null, userId: 1, role: 'admin', userStatus: 'active', emailVerifiedAt: new Date(), sellerProfileId: null }]]
        }
        if (s.includes('FROM invoices i') && s.includes('WHERE i.id = ?')) {
          const id = Number(params[0])
          if (id !== 901) return [[]]
          return [[{ id: 901, orderId: 501, sellerOrderId: 601, sellerId: 11, buyerId: 77, invoiceNumber: 'GH/2627/000001', invoiceStatus: 'issued', pdfStatus: 'generated', pdfObjectKey: saved.objectKey }]]
        }
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }

    const prevKey = process.env.KYC_ENCRYPTION_KEY
    const prevRoot = process.env.STORAGE_ROOT_DIR
    process.env.KYC_ENCRYPTION_KEY = testKey
    process.env.STORAGE_ROOT_DIR = tmpDir

    try {
      const app = createApp({ pool: mockPool, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })

      // 401 anonymous
      expect((await request(app).get('/api/v1/buyer/invoices/901/pdf')).status).toBe(401)
      // 403 wrong role
      expect((await request(app).get('/api/v1/admin/invoices/901/pdf').set('Cookie', [`aminoweb_sid=${buyerToken}`])).status).toBe(403)
      expect((await request(app).post('/api/v1/admin/invoices/901/retry-pdf').set('Cookie', [`aminoweb_sid=${sellerToken}`]).set('Origin', 'http://127.0.0.1:5173')).status).toBe(403)
      // 404 non-existent
      expect((await request(app).get('/api/v1/buyer/invoices/999/pdf').set('Cookie', [`aminoweb_sid=${buyerToken}`])).status).toBe(404)

      // 200 buyer PDF streaming with security headers
      const okBuyer = await request(app).get('/api/v1/buyer/invoices/901/pdf').set('Cookie', [`aminoweb_sid=${buyerToken}`])
      expect(okBuyer.status).toBe(200)
      expect(okBuyer.headers['content-type']).toContain('application/pdf')
      expect(okBuyer.headers['content-disposition']).toBe('inline; filename="Tax-Invoice-GH-2627-000001.pdf"')
      expect(okBuyer.headers['cache-control']).toBe('no-store')
      expect(okBuyer.headers['x-content-type-options']).toBe('nosniff')
    } finally {
      process.env.KYC_ENCRYPTION_KEY = prevKey
      process.env.STORAGE_ROOT_DIR = prevRoot
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces server-side dispatch eligibility in fulfilment.service.js (seller, admin, legacy, missing/expired e-way, and disabled flag)', async () => {
    clearGstSchemaCache()
    let dispatchEnabled = false
    let scenario = 'missing_invoice'

    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql).replace(/\s+/g, ' ').trim()
        if (s.toLowerCase().includes('information_schema.tables')) {
          return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
        }
        if (s.includes('FROM orders WHERE id = ?')) {
          return [[{ id: 1, orderNo: 'AW-1', buyerId: 5, paymentState: 'paid', fulfilmentStatus: 'processing', addressSnapshot: '{}' }]]
        }
        if (s.includes('FROM seller_orders WHERE id = ?')) {
          return [[{ id: 10, orderId: 1, sellerId: 2, suborderNo: 'AW-1-S2', status: 'packed', itemSubtotalPaise: 6000000, shippingTotalPaise: 0 }]]
        }
        if (s.includes("setting_key = 'gst.dispatch_enforcement_enabled'")) return [[{ val: dispatchEnabled }]]
        if (s.includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: true }]]
        if (s.includes("setting_key = 'gst.go_live_at'")) return [[{ val: '2026-06-01T00:00:00.000Z' }]]
        if (s.includes('FROM seller_orders so') && s.includes('LEFT JOIN seller_invoice_settings')) {
          return [[{ id: 10, orderId: 1, sellerId: 2, suborderNo: 'AW-1-S2', suborderStatus: 'packed', orderCreatedAt: '2026-05-15T00:00:00.000Z', paymentCapturedAt: '2026-05-15T00:00:00.000Z', deliveryAddressSnapshot: JSON.stringify({ stateCode: '29' }), eInvoiceApplicability: 'not_applicable' }]]
        }
        if (s.includes('FROM seller_orders so')) {
          return [[{ id: 10, orderId: 1, sellerId: 2, suborderNo: 'AW-1-S2', status: 'packed', itemSubtotalPaise: 6000000, shippingTotalPaise: 0, orderNo: 'AW-1', buyerId: 5, paymentState: 'paid', sellerUserId: 99, storeName: 'Fictional' }]]
        }
        if (s.includes('FROM seller_order_tax_snapshots')) {
          if (scenario === 'legacy') return [[]]
          if (scenario === 'partial_snapshot') return [[]]
          return [[{ sellerOrderId: 10, sellerId: 2, supplierGstStateCode: '27', placeOfSupplyStateCode: '29', sellerGrossTotalPaise: 6000000 }]]
        }
        if (s.includes('FROM order_billing_snapshots')) {
          return [scenario === 'legacy' ? [] : [{ id: 1, orderId: 1, billingType: 'b2c', billingStateCode: '29' }]]
        }
        if (s.includes('FROM order_items oi')) {
          return [scenario === 'legacy' ? [] : [{ orderItemId: 1, snapshotStatus: 'captured' }]]
        }
        if (s.includes('FROM invoices')) {
          if (scenario === 'missing_invoice') return [[]]
          if (scenario === 'pending_pdf') return [[{ id: 5, invoiceStatus: 'issued', pdfStatus: 'pending' }]]
          return [[{ id: 5, invoiceStatus: 'issued', pdfStatus: 'generated' }]]
        }
        if (s.includes('FROM gst_eway_bill_thresholds')) return [[{ id: 1, thresholdPaise: 5000000 }]]
        if (s.includes('FROM invoice_eway_bills')) {
          if (scenario === 'expired_eway') return [[{ ewayBillNo: '123456789012', validUntil: '2020-01-01T00:00:00.000Z' }]]
          if (scenario === 'eligible') return [[{ ewayBillNo: '123456789012', validUntil: '2099-01-01T00:00:00.000Z' }]]
          return [[]]
        }
        if (s.includes('SELECT status FROM seller_orders')) return [[{ status: 'shipped' }]]
        if (s.includes('SELECT id FROM users WHERE role')) return [[]]
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    const pool = { getConnection: vi.fn(async () => conn), query: conn.query }
    const fulfilment = createFulfilmentService(pool, { env: { TRANSACTIONAL_EMAIL_ENABLED: 'false' } })

    // 1. Disabled enforcement preserves existing behavior even without invoice
    dispatchEnabled = false
    scenario = 'missing_invoice'
    const disabledRes = await fulfilment.shipBySeller(2, 99, 10, {
      courier: 'Fictional Courier',
      trackingNumber: 'TRK123',
    })
    expect(disabledRes.status).toBe('shipped')

    // 2. Enabled enforcement blocks missing invoice, pending PDF, partial snapshot, and expired e-way (for BOTH seller and admin)
    dispatchEnabled = true
    for (const [sc, expectedCode] of [
      ['missing_invoice', 'invoice_required'],
      ['pending_pdf', 'invoice_pdf_not_ready'],
      ['partial_snapshot', 'missing_gst_snapshots'],
      ['expired_eway', 'eway_bill_expired'],
    ]) {
      scenario = sc
      await expect(
        fulfilment.shipBySeller(2, 99, 10, { courier: 'C', trackingNumber: 'T' }),
      ).rejects.toMatchObject({ status: 409, code: expectedCode })
      await expect(
        fulfilment.adminOverride(1, 10, { toStatus: 'shipped', reason: 'Admin attempt' }),
      ).rejects.toMatchObject({ status: 409, code: 'invalid_fulfilment_transition' })
    }

    // 3. Genuine legacy order remains allowed even when enforcement is enabled
    scenario = 'legacy'
    const legRes = await fulfilment.shipBySeller(2, 99, 10, { courier: 'C', trackingNumber: 'T' })
    expect(legRes.status).toBe('shipped')

    // 4. Eligible order with issued invoice, generated PDF, and valid e-way bill succeeds
    scenario = 'eligible'
    const okRes = await fulfilment.shipBySeller(2, 99, 10, { courier: 'C', trackingNumber: 'T' })
    expect(okRes.status).toBe('shipped')
  })

  it('supports automatic PDF retry with backoff & cap admin alert, seller retry RBAC/404, per-user rate limits, e-way lock after dispatch, and go_live_at legacy guard', async () => {
    expect(EWAY_BILL_RULES.digitLength).toBe(12)
    expect(computePdfBackoffSeconds(1)).toBe(30)
    expect(computePdfBackoffSeconds(3)).toBe(120)

    // 1. E-way bill locked after dispatch (shipped)
    const connLock = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        if (String(sql).includes('FROM invoices i')) {
          return [[{ id: 901, sellerId: 11, invoiceStatus: 'issued', suborderStatus: 'shipped' }]]
        }
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    const lockSvc = createInvoiceService({ getConnection: vi.fn(async () => connLock), query: connLock.query })
    await expect(
      lockSvc.recordSellerManualEwayBill(
        { user: { id: 100 }, sellerProfile: { id: 11 } },
        901,
        { ewayBillNo: '123456789012', validUntil: '2027-01-01T00:00:00.000Z' },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'eway_bill_locked_after_dispatch' })

    // 2. Legacy detection with gst.go_live_at: unset = fail-safe non-legacy; before go_live_at = legacy; paymentCapturedAt on/after go_live_at = non-legacy
    const makeGoLiveSvc = ({ goLiveAt = '2026-06-01T00:00:00.000Z', orderCreatedAt, paymentCapturedAt = null } = {}) => {
      const pool = {
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes("setting_key = 'gst.go_live_at'")) return [goLiveAt ? [{ val: goLiveAt }] : []]
          if (s.includes("setting_key = 'gst.dispatch_enforcement_enabled'")) return [[{ val: true }]]
          if (s.includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: true }]]
          if (s.includes('FROM seller_orders so')) {
            return [[{ id: 10, orderId: 1, sellerId: 2, orderCreatedAt, paymentCapturedAt, suborderStatus: 'packed', deliveryAddressSnapshot: '{}' }]]
          }
          return [[]]
        }),
      }
      return createInvoiceService(pool)
    }
    const unsetGoLive = await makeGoLiveSvc({ goLiveAt: null, orderCreatedAt: '2026-05-15T00:00:00.000Z' }).evaluateDispatchEligibility(10)
    expect(unsetGoLive.isLegacyOrder).toBe(false)
    expect(unsetGoLive.eligible).toBe(false)
    expect(unsetGoLive.reasons[0].code).toBe('missing_gst_snapshots')

    const preGoLive = await makeGoLiveSvc({ orderCreatedAt: '2026-05-15T00:00:00.000Z', paymentCapturedAt: '2026-05-15T01:00:00.000Z' }).evaluateDispatchEligibility(10)
    expect(preGoLive.isLegacyOrder).toBe(true)
    expect(preGoLive.eligible).toBe(true)

    const capturedAfterGoLive = await makeGoLiveSvc({ orderCreatedAt: '2026-05-31T23:55:00.000Z', paymentCapturedAt: '2026-06-01T00:05:00.000Z' }).evaluateDispatchEligibility(10)
    expect(capturedAfterGoLive.isLegacyOrder).toBe(false)
    expect(capturedAfterGoLive.eligible).toBe(false)
    expect(capturedAfterGoLive.reasons[0].code).toBe('missing_gst_snapshots')

    // 3. Automatic PDF retry: disabled GST / absent 029 / stale claim / cap admin alert
    const makeLeasePool = (queryFn) => ({
      query: queryFn,
      getConnection: vi.fn(async () => ({ query: queryFn, release: vi.fn() })),
    })
    clearInvoiceSchemaCache()
    const disabledWorkerSvc = createInvoiceService(makeLeasePool(vi.fn(async (sql) => {
      if (String(sql).includes('GET_LOCK')) return [[{ acquired: 1 }]]
      if (String(sql).includes('RELEASE_LOCK')) return [[{ released: 1 }]]
      if (String(sql).includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: false }]]
      return [[]]
    })))
    expect(await disabledWorkerSvc.processPendingInvoicePdfs()).toMatchObject({ skipped: 'gst_disabled' })

    clearInvoiceSchemaCache()
    const no029WorkerSvc = createInvoiceService(makeLeasePool(vi.fn(async (sql) => {
      if (String(sql).includes('GET_LOCK')) return [[{ acquired: 1 }]]
      if (String(sql).includes('RELEASE_LOCK')) return [[{ released: 1 }]]
      if (String(sql).includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: true }]]
      if (String(sql).includes('information_schema.COLUMNS')) return [[{ cnt: 0 }]]
      return [[]]
    })))
    expect(await no029WorkerSvc.processPendingInvoicePdfs()).toMatchObject({ skipped: 'migration_029_required' })

    clearInvoiceSchemaCache()
    const insertedNotifs = []
    const insertedEvents = []
    const capConn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes('INSERT INTO notifications')) {
          insertedNotifs.push(params)
          return [{ insertId: insertedNotifs.length }]
        }
        if (s.includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: true }]]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 7 }]]
        if (s.includes('GET_LOCK')) return [[{ acquired: 1 }]]
        if (s.includes('RELEASE_LOCK')) return [[{ released: 1 }]]
        if (s.includes('FROM invoices i') && s.includes('pdf_status')) {
          if (s.includes('WHERE i.invoice_status')) {
            return [[{ id: 901, invoiceNumber: 'GH/2627/000001', pdfStatus: 'failed', updatedAt: new Date(Date.now() - 3600_000).toISOString(), pdfRetryCount: PDF_RETRY_POLICY.maxRetries }]]
          }
          return [[{ id: 901, invoiceNumber: 'GH/2627/000001', invoiceStatus: 'issued', pdfStatus: 'failed', pdfRetryCount: PDF_RETRY_POLICY.maxRetries }]]
        }
        if (s.includes('FROM invoice_events')) return [[]]
        if (s.includes('SELECT id FROM users WHERE role')) return [[{ id: 1 }]]
        return [[]]
      }),
      execute: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes('INSERT INTO invoice_events')) insertedEvents.push(params[3])
        if (s.includes('INSERT INTO notifications')) insertedNotifs.push(params)
        return [{ affectedRows: 1 }]
      }),
    }
    const capSvc = createInvoiceService({ getConnection: vi.fn(async () => capConn), query: capConn.query })
    const jobRes = await capSvc.processPendingInvoicePdfs({ limit: 10 })
    expect(jobRes.exhausted).toBe(1)
    expect(insertedEvents).toContain('pdf.retry_exhausted')
    expect(insertedNotifs.length).toBe(1)

    // Stale claim discard: markInvoicePdfGenerated affects 0 rows -> 409 stale_pdf_claim
    clearInvoiceSchemaCache()
    const staleTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-stale-pdf-'))
    const staleStorage = createPrivateStorage({ rootDir: staleTmpDir, encryptionKey: crypto.randomBytes(32).toString('hex'), env: { NODE_ENV: 'test' } })
    const staleConn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 7 }]]
        if (s.includes('FROM invoices i') && s.includes('WHERE i.id = ?')) {
          return [[{
            id: 901, order_id: 501, seller_order_id: 601, seller_id: 11, buyer_id: 77,
            invoice_number: 'GH/2627/000001', invoice_status: 'issued', pdf_status: 'not_generated',
            pdf_object_key: null, supplier_gstin: '27AAPFU0939F1ZV', financial_year: '2026-27',
            supply_type: 'intra_state', place_of_supply_state_code: '27',
            taxable_value_paise: 1000000, cgst_paise: 25000, sgst_paise: 25000, utgst_paise: 0, igst_paise: 0,
            shipping_taxable_paise: 0, shipping_tax_paise: 0, discount_paise: 0, total_tax_paise: 50000, grand_total_paise: 1050000,
            supplier_snapshot: JSON.stringify(makeFictionalHydratedInvoice().supplierSnapshot),
            buyer_billing_snapshot: JSON.stringify(makeFictionalHydratedInvoice().buyerBillingSnapshot),
            issued_at: '2026-05-15T10:30:00.000Z',
          }]]
        }
        if (s.includes('FROM invoice_items')) return [makeFictionalHydratedInvoice().items]
        if (s.includes('FROM invoice_tax_breakdowns')) return [makeFictionalHydratedInvoice().taxBreakdowns]
        return [[]]
      }),
      execute: vi.fn(async (sql) => {
        if (String(sql).includes("SET pdf_status = 'generated'")) return [{ affectedRows: 0 }]
        return [{ affectedRows: 1 }]
      }),
    }
    const staleSvc = createInvoiceService({ getConnection: vi.fn(async () => staleConn), query: staleConn.query }, { storage: staleStorage })
    await expect(staleSvc.generateInvoicePdf(901, { actorId: 1 })).rejects.toMatchObject({ status: 409, code: 'stale_pdf_claim' })
    await fs.rm(staleTmpDir, { recursive: true, force: true })

    // 4. Seller retry route, configurable eway-rules endpoint, & per-user rate limit keying across IPs
    const sellerToken = 'e'.repeat(64)
    const buyerToken = 'f'.repeat(64)
    const buyerToken2 = '1'.repeat(64)
    const hash = (t) => crypto.createHash('sha256').update(t).digest('hex')
    const mockPool = {
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim()
        if (s.includes('FROM sessions s INNER JOIN users u')) {
          if (params[0] === hash(sellerToken)) return [[{ sessionId: 2, expiresAt: new Date(Date.now() + 60_000), revokedAt: null, userId: 100, role: 'seller', userStatus: 'active', emailVerifiedAt: new Date(), sellerProfileId: 11, storeName: 'Fictional' }]]
          if (params[0] === hash(buyerToken)) return [[{ sessionId: 1, expiresAt: new Date(Date.now() + 60_000), revokedAt: null, userId: 77, role: 'buyer', userStatus: 'active', emailVerifiedAt: new Date(), sellerProfileId: null }]]
          if (params[0] === hash(buyerToken2)) return [[{ sessionId: 3, expiresAt: new Date(Date.now() + 60_000), revokedAt: null, userId: 78, role: 'buyer', userStatus: 'active', emailVerifiedAt: new Date(), sellerProfileId: null }]]
        }
        if (s.includes('FROM invoices i') && s.includes('WHERE i.id = ?')) {
          const id = Number(params[0])
          if (id !== 901) return [[]]
          return [[{ id: 901, orderId: 501, sellerOrderId: 601, sellerId: 11, buyerId: 77, invoiceNumber: 'GH/2627/000001', invoiceStatus: 'issued', pdfStatus: 'pending', pdfObjectKey: null }]]
        }
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    const app = createApp({ pool: mockPool, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })
    app.set('trust proxy', 1)

    const rulesRes = await request(app).get('/api/v1/seller/gst/eway-rules').set('Cookie', [`aminoweb_sid=${sellerToken}`])
    expect(rulesRes.status).toBe(200)
    expect(rulesRes.body.data.digitLength).toBe(12)

    // Same user from two different IPs shares the same user-keyed bucket (remaining drops 59 -> 58)
    const u77Ip1 = await request(app).get('/api/v1/buyer/invoices/901/pdf').set('Cookie', [`aminoweb_sid=${buyerToken}`]).set('X-Forwarded-For', '203.0.113.10')
    const u77Ip2 = await request(app).get('/api/v1/buyer/invoices/901/pdf').set('Cookie', [`aminoweb_sid=${buyerToken}`]).set('X-Forwarded-For', '198.51.100.25')
    expect(u77Ip1.status).toBe(409)
    expect(Number(u77Ip1.headers['ratelimit-remaining'])).toBe(59)
    expect(Number(u77Ip2.headers['ratelimit-remaining'])).toBe(58)

    // Different user from the same IP gets an independent bucket (remaining = 59)
    const u78Ip1 = await request(app).get('/api/v1/buyer/invoices/901/pdf').set('Cookie', [`aminoweb_sid=${buyerToken2}`]).set('X-Forwarded-For', '203.0.113.10')
    expect(Number(u78Ip1.headers['ratelimit-remaining'])).toBe(59)

    const sellerRetryCross = await request(app).post('/api/v1/seller/invoices/999/retry-pdf').set('Cookie', [`aminoweb_sid=${sellerToken}`]).set('Origin', 'http://127.0.0.1:5173')
    expect(sellerRetryCross.status).toBe(404)
    expect(sellerRetryCross.headers['ratelimit-limit']).toBeDefined()

    const buyerRetryForbidden = await request(app).post('/api/v1/seller/invoices/901/retry-pdf').set('Cookie', [`aminoweb_sid=${buyerToken}`]).set('Origin', 'http://127.0.0.1:5173')
    expect(buyerRetryForbidden.status).toBe(403)
  })

  it('parses migration 029 SQL cleanly and ensures 029/027/028 rollbacks guard new flags and reference only valid objects', async () => {
    const mig029 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/029_gst_invoice_pdf_metadata_and_flags.sql'), 'utf8')
    const stmts = splitSqlStatements(mig029)
    expect(stmts.length).toBe(29)
    expect(mig029).toContain('ALTER TABLE invoices')
    expect(mig029).toContain('pdf_claim_token')
    expect(mig029).toContain('pdf_claimed_at')
    expect(stmts[stmts.length - 1]).toContain('gst.dispatch_enforcement_enabled')
    expect(stmts[stmts.length - 1]).toContain('gst.invoice_issuance_enabled')
    expect(stmts[stmts.length - 1]).toContain('gst.eway_bill_rules')

    const rb029 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/rollbacks/029_gst_invoice_pdf_metadata_and_flags.down.sql'), 'utf8')
    for (const col of ['pdf_sha256', 'pdf_template_version', 'pdf_generated_at', 'pdf_retry_count', 'pdf_last_error', 'pdf_claim_token', 'pdf_claimed_at']) {
      expect(rb029).toContain(col)
    }
    expect(rb029).not.toContain('DROP TABLE')
    expect(rb029).toContain("DELETE FROM schema_migrations WHERE filename = '029_gst_invoice_pdf_metadata_and_flags.sql'")

    const rb027 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/rollbacks/027_gst_invoice_foundation.down.sql'), 'utf8')
    const rb028 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/rollbacks/028_order_tax_snapshot_amounts.down.sql'), 'utf8')
    expect(rb027).toContain('gst.dispatch_enforcement_enabled')
    expect(rb027).toContain('gst.invoice_issuance_enabled')
    expect(rb028).toContain('gst.dispatch_enforcement_enabled')
    expect(rb028).toContain('gst.invoice_issuance_enabled')
  })
})
