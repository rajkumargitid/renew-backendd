import fs from 'node:fs/promises'
import path from 'node:path'
import cookieParser from 'cookie-parser'
import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { errorHandler } from '../../src/middleware/error-handler.js'
import { hashSessionToken, SESSION_COOKIE_NAME } from '../../src/modules/auth/session.js'
import {
  createGstReportsRepository,
  formatIstDate,
  getIstFinancialYear,
  getIstMonthKey,
  resolveIstDateRange,
} from '../../src/modules/gst/gst-reports.repository.js'
import {
  buildCsvDocument,
  createGstReportsService,
  MANAGEMENT_REPORT_LABEL,
  sanitizeCsvCell,
  sanitizeReportFilename,
} from '../../src/modules/gst/gst-reports.service.js'
import { createGstRouter } from '../../src/modules/gst/gst.routes.js'

// FICTIONAL TEST FIXTURES ONLY
describe('D19.7 GST Reports, Reconciliation & CSV Exports', () => {
  it('enforces exact IST midnight and 1 April financial-year boundaries', () => {
    const beforeFyUtc = new Date('2026-03-31T18:29:59.999Z') // 2026-03-31 23:59:59.999 IST
    const atFyUtc = new Date('2026-03-31T18:30:00.000Z') // 2026-04-01 00:00:00.000 IST

    expect(formatIstDate(beforeFyUtc)).toBe('2026-03-31')
    expect(getIstMonthKey(beforeFyUtc)).toBe('2026-03')
    expect(getIstFinancialYear(beforeFyUtc)).toBe('2025-26')

    expect(formatIstDate(atFyUtc)).toBe('2026-04-01')
    expect(getIstMonthKey(atFyUtc)).toBe('2026-04')
    expect(getIstFinancialYear(atFyUtc)).toBe('2026-27')

    const fyRange = resolveIstDateRange({ financialYear: '2026-27' })
    expect(fyRange.startUtc.toISOString()).toBe('2026-03-31T18:30:00.000Z')
    expect(fyRange.endExclusiveUtc.toISOString()).toBe('2027-03-31T18:30:00.000Z')

    const monthRange = resolveIstDateRange({ month: '2026-04' })
    expect(monthRange.startUtc.toISOString()).toBe('2026-03-31T18:30:00.000Z')
    expect(monthRange.endExclusiveUtc.toISOString()).toBe('2026-04-30T18:30:00.000Z')
  })

  it('aggregates admin summary and all 8 seller reports without double counting and links later-month credit notes', async () => {
    const issuedInvoices = [
      {
        id: 1,
        orderId: 1001,
        sellerOrderId: 2001,
        sellerId: 22,
        supplierGstin: '27AAAAA0000A1Z5',
        financialYear: '2026-27',
        invoiceNumber: 'GHE/2026/000001',
        invoiceStatus: 'issued',
        pdfStatus: 'generated',
        supplyType: 'inter_state',
        placeOfSupplyStateCode: '29',
        taxableValuePaise: 500000,
        cgstPaise: 0,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 90000,
        totalTaxPaise: 90000,
        grandTotalPaise: 590000,
        buyerBillingSnapshot: JSON.stringify({ isB2b: true, buyerGstin: '29BBBBB1111B2Z6' }),
        issuedAt: '2026-04-10T10:00:00.000Z',
      },
      {
        id: 2,
        orderId: 1002,
        sellerOrderId: 2002,
        sellerId: 22,
        supplierGstin: '27AAAAA0000A1Z5',
        financialYear: '2026-27',
        invoiceNumber: 'GHE/2026/000002',
        invoiceStatus: 'issued',
        pdfStatus: 'generated',
        supplyType: 'intra_state',
        placeOfSupplyStateCode: '27',
        taxableValuePaise: 200000,
        cgstPaise: 18000,
        sgstPaise: 18000,
        utgstPaise: 0,
        igstPaise: 0,
        totalTaxPaise: 36000,
        grandTotalPaise: 236000,
        buyerBillingSnapshot: JSON.stringify({ isB2b: false, buyerName: 'Private B2C Buyer' }),
        issuedAt: '2026-04-15T10:00:00.000Z',
      },
    ]

    const issuedCreditNotes = [
      {
        id: 10,
        invoiceId: 1,
        orderId: 1001,
        sellerOrderId: 2001,
        sellerId: 22,
        supplierGstin: '27AAAAA0000A1Z5',
        financialYear: '2026-27',
        creditNoteNumber: 'CN/2026/000001',
        status: 'issued',
        pdfStatus: 'generated',
        taxableValuePaise: 100000,
        cgstPaise: 0,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 18000,
        totalTaxPaise: 18000,
        grandTotalPaise: 118000,
        commercialRefundPaise: 118000,
        issuedAt: '2026-05-05T10:00:00.000Z',
        originalInvoiceNumber: 'GHE/2026/000001',
        originalInvoiceIssuedAt: '2026-04-10T10:00:00.000Z',
        supplyType: 'inter_state',
        placeOfSupplyStateCode: '29',
        buyerBillingSnapshot: JSON.stringify({ isB2b: true, buyerGstin: '29BBBBB1111B2Z6' }),
      },
    ]

    const invoiceItems = [
      { id: 101, invoiceId: 1, hsnSacCode: '854143', uqc: 'NOS', gstRateBps: 1800, quantity: 5, taxableValuePaise: 500000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 90000, lineTotalPaise: 590000 },
      { id: 102, invoiceId: 2, hsnSacCode: '850760', uqc: 'NOS', gstRateBps: 1800, quantity: 2, taxableValuePaise: 200000, cgstPaise: 18000, sgstPaise: 18000, utgstPaise: 0, igstPaise: 0, lineTotalPaise: 236000 },
    ]
    const cnItems = [
      { id: 201, creditNoteId: 10, invoiceItemId: 101, hsnSacCode: '854143', uqc: 'NOS', gstRateBps: 1800, quantity: 1, taxableValuePaise: 100000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 18000, lineTotalPaise: 118000 },
    ]

    const mockRepo = {
      listIssuedInvoicesForReport: vi.fn(async () => issuedInvoices),
      listIssuedCreditNotesForReport: vi.fn(async () => issuedCreditNotes),
      listIssuedInvoiceItemsForReport: vi.fn(async () => invoiceItems),
      listIssuedCreditNoteItemsForReport: vi.fn(async () => cnItems),
      getOperationalHealthCounts: vi.fn(async () => ({
        pendingDocumentsCount: 2,
        failedPdfsCount: 1,
        missingComplianceInfoCount: 3,
        unreconciledAdjustmentsCount: 1,
      })),
    }

    const svc = createGstReportsService({}, { repo: mockRepo })
    const adminRes = await svc.getAdminReportSummary({ user: { id: 1, role: 'admin' } }, { financialYear: '2026-27' })

    expect(adminRes.reportLabel).toBe(MANAGEMENT_REPORT_LABEL)
    expect(adminRes.summary.grossInvoicedSalesPaise).toBe(826000)
    expect(adminRes.summary.taxableSalesPaise).toBe(700000)
    expect(adminRes.summary.totalGstPaise).toBe(126000)
    expect(adminRes.summary.creditNotesTaxablePaise).toBe(100000)
    expect(adminRes.summary.netTaxableSalesPaise).toBe(600000)
    expect(adminRes.summary.netGstPaise).toBe(108000)
    expect(adminRes.summary.invoiceCount).toBe(2)
    expect(adminRes.summary.creditNoteCount).toBe(1)
    expect(adminRes.summary.failedPdfsCount).toBe(1)

    const sellerAuth = { user: { id: 10, role: 'seller' }, sellerProfile: { id: 22 } }
    const cnReg = await svc.getSellerReport(sellerAuth, 'credit_note_register', {})
    expect(cnReg.items[0].istMonth).toBe('2026-05')
    expect(cnReg.items[0].originalInvoicePeriod).toBe('2026-04')

    const rateWise = await svc.getSellerReport(sellerAuth, 'rate_wise', {})
    expect(rateWise.items[0].netTaxablePaise).toBe(600000)
    expect(rateWise.items[0].netQuantity).toBe(6)

    const hsnWise = await svc.getSellerReport(sellerAuth, 'hsn_sac_wise', {})
    expect(hsnWise.items).toHaveLength(2)

    const b2bB2c = await svc.getSellerReport(sellerAuth, 'b2b_b2c', {})
    expect(b2bB2c.items.find((r) => r.buyerType === 'B2B').netTaxablePaise).toBe(400000)
    expect(b2bB2c.items.find((r) => r.buyerType === 'B2C').netTaxablePaise).toBe(200000)

    const monthly = await svc.getSellerReport(sellerAuth, 'monthly', {})
    expect(monthly.items.find((m) => m.istMonth === '2026-04').netTaxablePaise).toBe(700000)
    expect(monthly.items.find((m) => m.istMonth === '2026-05').netTaxablePaise).toBe(-100000)

    await svc.getSellerReport(sellerAuth, 'sales_register', {})
    await svc.getSellerReport(sellerAuth, 'invoice_register', {})
    await svc.getSellerReport(sellerAuth, 'inter_intra_state', {})
  })

  it('computes worked multi-seller reconciliation and surfaces refund/period timing differences explicitly', async () => {
    const mockRepo = {
      listOrdersForReconciliation: vi.fn(async () => [
        { orderId: 1001, sellerOrderId: 2001, sellerId: 22, sellerOrderTotalPaise: 590000, orderCreatedAt: '2026-04-10T10:00:00.000Z' },
        { orderId: 1001, sellerOrderId: 2002, sellerId: 23, sellerOrderTotalPaise: 236000, orderCreatedAt: '2026-04-10T10:00:00.000Z' },
      ]),
      listIssuedInvoicesForReport: vi.fn(async () => [
        { id: 1, sellerOrderId: 2001, grandTotalPaise: 590000, issuedAt: '2026-04-10T10:00:00.000Z' },
        { id: 2, sellerOrderId: 2002, grandTotalPaise: 236000, issuedAt: '2026-04-10T10:00:00.000Z' },
      ]),
      listIssuedCreditNotesForReport: vi.fn(async () => [
        { id: 10, sellerOrderId: 2001, grandTotalPaise: 118000, issuedAt: '2026-05-05T10:00:00.000Z', originalInvoiceIssuedAt: '2026-04-10T10:00:00.000Z' },
      ]),
      listConfirmedPaymentsForOrders: vi.fn(async () => [{ orderId: 1001, confirmedPaymentPaise: 826000 }]),
      listCompletedRefundsForSellerOrders: vi.fn(async () => [
        { sellerOrderId: 2001, completedRefundPaise: 118000 },
        { sellerOrderId: 2002, completedRefundPaise: 50000 },
      ]),
    }

    const svc = createGstReportsService({}, { repo: mockRepo })
    const res = await svc.getReconciliationReport({ user: { id: 1, role: 'admin' } }, {})
    expect(res.reportLabel).toBe(MANAGEMENT_REPORT_LABEL)

    const rowA = res.items.find((r) => r.sellerOrderId === 2001)
    expect(rowA.netGstDocumentPaise).toBe(472000)
    expect(rowA.remainingBalancePaise).toBe(118000)
    expect(rowA.timingDifferences).toContain('credit_note_in_later_period')

    const rowB = res.items.find((r) => r.sellerOrderId === 2002)
    expect(rowB.completedRefundPaise).toBe(50000)
    expect(rowB.creditNoteAmountPaise).toBe(0)
    expect(rowB.timingDifferences).toContain('refund_without_credit_note')
    expect(rowB.timingDifferences).toContain('refund_credit_note_amount_diff')
  })

  it('neutralizes CSV formula prefixes, escapes RFC 4180, enforces row cap, and audits exports', async () => {
    expect(sanitizeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"')
    expect(sanitizeCsvCell('+1+1')).toBe("'+1+1")
    expect(sanitizeCsvCell('-2+2')).toBe("'-2+2")
    expect(sanitizeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)")
    expect(sanitizeCsvCell('\t=1')).toBe("'\t=1")
    expect(sanitizeCsvCell('Solar, "5kW"\nPanel')).toBe('"Solar, ""5kW""\nPanel"')
    expect(sanitizeReportFilename('../../etc/passwd?bad=1')).toBe('etc-passwd-bad-1.csv')

    const capped = buildCsvDocument({
      headers: ['a', 'b'],
      rows: [
        { a: '1', b: '=EVIL()' },
        { a: '2', b: 'ok' },
        { a: '3', b: 'ok' },
      ],
      maxRows: 2,
    })
    expect(capped.capped).toBe(true)
    expect(capped.rowCount).toBe(2)
    expect(capped.csv).toContain("'=EVIL()")
    expect(capped.csv).toContain('Row cap reached (2 rows)')

    const auditCalls = []
    const pool = {
      query: vi.fn(async (sql, params = []) => {
        if (String(sql).includes('INSERT INTO audit_logs')) {
          auditCalls.push(params)
          return [{ insertId: 1 }]
        }
        return [[]]
      }),
    }
    const mockRepo = {
      listIssuedInvoicesForReport: vi.fn(async () => [
        {
          id: 1,
          invoiceNumber: 'GHE/2026/000001',
          issuedAt: '2026-04-10T10:00:00.000Z',
          placeOfSupplyStateCode: '27',
          supplyType: 'intra_state',
          buyerBillingSnapshot: JSON.stringify({ isB2b: false, buyerName: 'Should Not Leak', email: 'secret@example.test' }),
          taxableValuePaise: 10000,
          totalTaxPaise: 1800,
          grandTotalPaise: 11800,
        },
      ]),
      listIssuedCreditNotesForReport: vi.fn(async () => []),
    }
    const svc = createGstReportsService(pool, { repo: mockRepo })
    const exported = await svc.exportReportCsv(
      { user: { id: 10, role: 'seller' }, sellerProfile: { id: 22 } },
      { scope: 'seller', reportType: 'sales_register', filters: { financialYear: '2026-27' } },
    )
    expect(exported.csv).not.toContain('Should Not Leak')
    expect(exported.csv).not.toContain('secret@example.test')
    expect(auditCalls).toHaveLength(1)
    expect(auditCalls[0][1]).toBe('gst.report_exported')
  })

  it('enforces HTTP RBAC (401/403), seller session scoping, and CSV export headers', async () => {
    const tokens = {
      buyer: '1'.repeat(64),
      seller: '2'.repeat(64),
      admin: '3'.repeat(64),
    }
    const sessions = new Map([
      [hashSessionToken(tokens.buyer), { sessionId: 1, userId: 55, email: 'b@test', fullName: 'Buyer', phone: null, role: 'buyer', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0 }],
      [hashSessionToken(tokens.seller), { sessionId: 2, userId: 10, email: 's@test', fullName: 'Seller', phone: null, role: 'seller', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0, sellerProfileId: 22, storeName: 'Seller Store' }],
      [hashSessionToken(tokens.admin), { sessionId: 3, userId: 1, email: 'a@test', fullName: 'Admin', phone: null, role: 'admin', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0 }],
    ])

    const seenSellerFilters = []
    const httpPool = {
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes('FROM sessions s')) {
          const row = sessions.get(params[0])
          return [row ? [row] : []]
        }
        if (s.includes('UPDATE sessions')) return [{ affectedRows: 1 }]
        if (s.includes('FROM invoices i')) {
          seenSellerFilters.push(params)
          return [[]]
        }
        if (s.includes('FROM credit_notes cn')) return [[]]
        if (s.includes('INSERT INTO audit_logs')) return [{ insertId: 1 }]
        return [[{ draftInvoices: 0, failedInvoicePdfs: 0, failedCnPdfs: 0, pendingAdj: 0, unreconciledAdj: 0, missingCompliance: 0 }]]
      }),
    }

    const app = express()
    app.set('trust proxy', 1)
    app.use(cookieParser())
    app.use(express.json())
    app.use('/api/v1', createGstRouter(httpPool))
    app.use(errorHandler)

    await request(app).get('/api/v1/admin/gst/reports/summary').expect(401)
    await request(app).get('/api/v1/admin/gst/reports/summary').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.buyer}`).expect(403)
    await request(app).get('/api/v1/admin/gst/reports/summary').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.seller}`).expect(403)
    await request(app).get('/api/v1/seller/gst/reports/sales_register').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.buyer}`).expect(403)

    // Seller passing ?sellerId=999 still gets scoped to session sellerId = 22
    const sellerRes = await request(app)
      .get('/api/v1/seller/gst/reports/invoice_register?sellerId=999')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.seller}`)
      .expect(200)
    expect(sellerRes.body.data.sellerId).toBe(22)
    expect(seenSellerFilters[0]).toContain(22)
    expect(seenSellerFilters[0]).not.toContain(999)

    const csvRes = await request(app)
      .get('/api/v1/admin/gst/reports/export?reportType=summary')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.admin}`)
      .expect(200)
    expect(csvRes.headers['content-type']).toContain('text/csv')
    expect(csvRes.headers['cache-control']).toBe('no-store')
    expect(csvRes.headers['x-content-type-options']).toBe('nosniff')
    expect(csvRes.text).toContain(MANAGEMENT_REPORT_LABEL)
  })

  it('uses actual 005/006/017/027/030 schema columns and propagates unexpected SQL errors', async () => {
    const repoSource = await fs.readFile(
      path.resolve(process.cwd(), 'src/modules/gst/gst-reports.repository.js'),
      'utf8',
    )
    expect(repoSource).not.toContain('so.subtotal_paise')
    expect(repoSource).not.toContain('o.total_paise')
    expect(repoSource).not.toContain('o.payment_status')
    expect(repoSource).not.toContain('seller_gst_settings')
    expect(repoSource).not.toContain('pending_review')
    expect(repoSource).toContain('so.item_subtotal_paise + so.shipping_total_paise')
    expect(repoSource).toContain('o.grand_total_paise')
    expect(repoSource).toContain('o.payment_state')
    expect(repoSource).toContain('seller_invoice_settings')
    expect(repoSource).toContain("'requested', 'approved', 'review_required'")

    const repo = createGstReportsRepository()
    const failingExecutor = {
      query: vi.fn(async () => {
        throw new Error('ER_ACCESS_DENIED_ERROR')
      }),
    }
    await expect(repo.getOperationalHealthCounts(failingExecutor, {})).rejects.toThrow('ER_ACCESS_DENIED_ERROR')
  })
})
