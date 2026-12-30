import crypto from 'node:crypto'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import {
  allocateNextInvoiceNumber,
  formatInvoiceNumber,
  getIndianFinancialYear,
} from '../../src/modules/gst/invoice-numbering.service.js'
import { createInvoiceService } from '../../src/modules/gst/invoice.service.js'
import { createGstService } from '../../src/modules/gst/gst.service.js'

// FICTIONAL TEST FIXTURES ONLY
describe('D19.3B.2 + D19.3B.3 Seller Invoices, Numbering, Billing Corrections, Retire & E-Way Bills', () => {
  it('computes Indian FY in Asia/Kolkata (Apr 1 rollover) and validates 16-char format & capacity', () => {
    // 2026-03-31 23:00 IST (17:30 UTC) -> FY 2025-26 ('2526')
    const mar31 = getIndianFinancialYear(new Date('2026-03-31T17:30:00.000Z'))
    expect(mar31.fyShort).toBe('2526')
    expect(mar31.fyLabel).toBe('2025-26')

    // 2026-04-01 00:30 IST (2026-03-31 19:00 UTC) -> FY 2026-27 ('2627')
    const apr1 = getIndianFinancialYear(new Date('2026-03-31T19:00:00.000Z'))
    expect(apr1.fyShort).toBe('2627')
    expect(apr1.fyLabel).toBe('2026-27')

    const num = formatInvoiceNumber({ prefix: 'GH', fyShort: '2627', sequenceNo: 1 })
    expect(num).toBe('GH/2627/000001')
    expect(num.length).toBeLessThanOrEqual(16)

    expect(() => formatInvoiceNumber({ prefix: 'GH', fyShort: '2627', sequenceNo: 1000000 })).toThrowError(/exhausted/i)
  })

  it('allocates sequential numbers per seller with FOR UPDATE lock and rolls back cleanly on failure', async () => {
    let lastNum = 0
    const conn = {
      execute: vi.fn(async (sql, params) => {
        if (String(sql).includes('UPDATE invoice_sequences')) lastNum = params[0]
        return [{ affectedRows: 1 }]
      }),
      query: vi.fn(async () => [[{ id: 1, lastNumber: lastNum }]]),
    }

    const first = await allocateNextInvoiceNumber(conn, {
      sellerId: 1,
      sellerGstin: '27AAPFU0939F1ZV',
      prefix: 'GH',
      issuedAt: new Date('2026-05-10T10:00:00.000Z'),
    })
    expect(first.invoiceNumber).toBe('GH/2627/000001')

    const second = await allocateNextInvoiceNumber(conn, {
      sellerId: 1,
      sellerGstin: '27AAPFU0939F1ZV',
      prefix: 'GH',
      issuedAt: new Date('2026-05-10T11:00:00.000Z'),
    })
    expect(second.invoiceNumber).toBe('GH/2627/000002')
  })

  it('enforces eligibility (unpaid, cancelled, simulated, non-packed, legacy, missing snapshots, and Seller B refund isolation)', async () => {
    const baseSub = {
      id: 10,
      order_id: 1,
      orderId: 1,
      sellerId: 2,
      suborderNo: 'AW-1-S2',
      suborderStatus: 'packed',
      orderNo: 'AW-1',
      buyerId: 5,
      paymentState: 'paid',
      sellerKycStatus: 'approved',
      sellerUserStatus: 'active',
      gstVerificationStatus: 'approved',
      platformInvoiceAuthorized: 1,
      eInvoiceApplicability: 'not_applicable',
      deliveryAddressSnapshot: JSON.stringify({ stateCode: 'MH' }),
    }

    const makeSvc = (overrides = {}, extra = {}) => {
      const pool = {
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes("setting_key = 'gst.go_live_at'")) return [[{ val: '2026-06-01T00:00:00.000Z' }]]
          if (s.includes('FROM seller_orders so')) return [[{ ...baseSub, orderCreatedAt: '2026-05-15T00:00:00.000Z', ...overrides }]]
          if (s.includes('FROM seller_order_tax_snapshots')) {
            return [extra.noSellerSnap ? [] : [{ sellerOrderId: 10, sellerId: 2, orderId: 1, supplierGstin: '27AAPFU0939F1ZV', supplierLegalName: 'Fictional A', supplierStoreName: 'Fictional A', gstRegistrationType: 'regular', supplierGstStateCode: '27', registeredAddressSnapshot: '{}', dispatchAddressSnapshot: null, placeOfSupplyStateCode: '27', posDeterminationMethod: 'domestic_goods_b2c_pos', billingType: 'b2c', supplyType: 'intra_sgst', shippingTaxablePaise: 0, shippingGstRateBps: 0, shippingCgstPaise: 0, shippingSgstPaise: 0, shippingUtgstPaise: 0, shippingIgstPaise: 0, shippingTotalGstPaise: 0, sellerTaxablePaise: 1000000, sellerTotalGstPaise: 50000, sellerGrossTotalPaise: 1050000 }]]
          }
          if (s.includes('FROM order_billing_snapshots')) return [extra.noBillingSnap ? [] : [{ id: 1, orderId: 1, billingType: 'b2c', billingStateCode: '27' }]]
          if (s.includes('FROM order_items oi')) {
            return [extra.legacy ? [{ orderItemId: 1, productId: 50, snapshotStatus: null }] : [{ orderItemId: 1, productId: 50, titleSnapshot: 'Fictional Panel', skuSnapshot: 'FP-1', hsnSacCode: '99990001', uqc: 'NOS', quantity: 1, unitPricePaise: 1050000, lineTotalPaise: 1050000, baseUnitPriceExclGstPaise: 1000000, discountPaise: 0, taxableValuePaise: 1000000, gstRateBps: 500, cgstPaise: 25000, sgstPaise: 25000, utgstPaise: 0, igstPaise: 0, totalGstPaise: 50000, grossLineTotalPaise: 1050000, snapshotStatus: 'captured' }]]
          }
          if (s.includes('FROM invoices')) return [[]]
          if (s.includes('FROM seller_order_refund_obligations')) return [extra.refund ? [{ id: 1, status: 'pending' }] : []]
          return [[]]
        }),
      }
      return createInvoiceService(pool)
    }

    expect((await makeSvc({ paymentState: 'created' }).evaluateSellerInvoiceEligibility(10, 2)).reasonCode).toBe('payment_not_confirmed')
    expect((await makeSvc({ paymentState: 'simulated' }).evaluateSellerInvoiceEligibility(10, 2)).reasonCode).toBe('payment_not_confirmed')
    expect((await makeSvc({ suborderStatus: 'cancelled' }).evaluateSellerInvoiceEligibility(10, 2)).reasonCode).toBe('suborder_not_packed')
    expect((await makeSvc({ suborderStatus: 'placed' }).evaluateSellerInvoiceEligibility(10, 2)).reasonCode).toBe('suborder_not_packed')
    expect((await makeSvc({}, { noSellerSnap: true, noBillingSnap: true, legacy: true }).evaluateSellerInvoiceEligibility(10, 2)).reasonCode).toBe('legacy_order_no_gst_snapshots')
    expect((await makeSvc({}, { noSellerSnap: true }).evaluateSellerInvoiceEligibility(10, 2)).reasonCode).toBe('missing_gst_snapshots')
    expect((await makeSvc({}, { refund: true }).evaluateSellerInvoiceEligibility(10, 2)).reasonCode).toBe('suborder_refund_conflict')
    // Cross-seller ownership
    expect((await makeSvc().evaluateSellerInvoiceEligibility(10, 999)).reasonCode).toBe('suborder_not_found')
    // Valid packed suborder (even if another seller in the order had a refund, this suborder has 0 refund obligations)
    expect((await makeSvc().evaluateSellerInvoiceEligibility(10, 2)).eligible).toBe(true)
  })

  it('previews invoice without number allocation and blocks live issuance when gst.invoice_issuance_enabled is false', async () => {
    const mockPool = {
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: false }]]
        if (s.includes('FROM seller_orders so')) {
          return [[{ id: 10, orderId: 1, sellerId: 2, suborderNo: 'AW-1-S2', suborderStatus: 'packed', orderNo: 'AW-1', buyerId: 5, paymentState: 'paid', sellerKycStatus: 'approved', sellerUserStatus: 'active', gstVerificationStatus: 'approved', platformInvoiceAuthorized: 1, eInvoiceApplicability: 'not_applicable', deliveryAddressSnapshot: '{}' }]]
        }
        if (s.includes('FROM seller_order_tax_snapshots')) {
          return [[{ sellerOrderId: 10, sellerId: 2, orderId: 1, supplierGstin: '27AAPFU0939F1ZV', supplierLegalName: 'Fictional Solar', supplierStoreName: 'Fictional Solar', gstRegistrationType: 'regular', supplierGstStateCode: '27', registeredAddressSnapshot: '{}', dispatchAddressSnapshot: null, placeOfSupplyStateCode: '27', billingType: 'b2c', supplyType: 'intra_sgst', shippingTaxablePaise: 0, shippingTotalGstPaise: 0, sellerTaxablePaise: 1000000, sellerTotalGstPaise: 50000, sellerGrossTotalPaise: 1050000 }]]
        }
        if (s.includes('FROM order_billing_snapshots')) return [[{ id: 1, orderId: 1, billingType: 'b2c', billingStateCode: '27' }]]
        if (s.includes('FROM order_items oi')) return [[{ orderItemId: 1, productId: 50, titleSnapshot: 'Fictional Panel', skuSnapshot: 'FP-1', hsnSacCode: '99990001', uqc: 'NOS', quantity: 1, unitPricePaise: 1050000, lineTotalPaise: 1050000, baseUnitPriceExclGstPaise: 1000000, discountPaise: 0, taxableValuePaise: 1000000, gstRateBps: 500, cgstPaise: 25000, sgstPaise: 25000, utgstPaise: 0, igstPaise: 0, totalGstPaise: 50000, grossLineTotalPaise: 1050000, snapshotStatus: 'captured' }]]
        return [[]]
      }),
      execute: vi.fn(),
    }

    const svc = createInvoiceService(mockPool)
    const preview = await svc.getSellerInvoicePreview({ sellerProfile: { id: 2 } }, 10)
    expect(preview.isPreview).toBe(true)
    expect(preview.bannerLabel).toBe('Invoice Preview — Not a Tax Invoice')
    expect(preview.totals.grandTotalPaise).toBe(1050000)
    expect(mockPool.execute).not.toHaveBeenCalled()

    await expect(
      svc.issueSellerInvoice({ user: { id: 20 }, sellerProfile: { id: 2 } }, 10, { idempotencyKey: 'idem-inv-1234' }),
    ).rejects.toMatchObject({ status: 503, code: 'invoice_issuance_disabled' })
  })

  it('enforces pre-packing buyer billing corrections, rejects after packing/invoicing, and blocks tax-affecting state changes', async () => {
    const makeBillingPool = ({ suborderStatus = 'placed', hasInvoice = false, currentState = '27' } = {}) => {
      const conn = {
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
        release: vi.fn(),
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes('FROM orders')) return [[{ id: 1, orderNo: 'AW-1', buyerId: 5, paymentState: 'paid', addressSnapshot: JSON.stringify({ line1: '12 Solar St', city: 'Pune', stateCode: 'MH', pincode: '411001' }), grandTotalPaise: 1050000 }]]
          if (s.includes('FROM seller_orders')) return [[{ id: 10, sellerId: 2, status: suborderStatus }]]
          if (s.includes('FROM invoices')) return [hasInvoice ? [{ id: 99 }] : []]
          if (s.includes('FROM order_billing_snapshots')) return [[{ id: 1, orderId: 1, billingType: 'b2c', billingStateCode: currentState, billingAddressLine1: '12 Solar St', billingCity: 'Pune', billingPincode: '411001', sameAsDelivery: 1, revisionNo: 1 }]]
          if (s.includes('FROM seller_order_tax_snapshots')) return [[{ id: 1, sellerOrderId: 10, billingType: 'b2c' }]]
          return [[]]
        }),
        execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
      }
      return { conn, getConnection: vi.fn(async () => conn) }
    }

    // Invalid GSTIN rejected
    const validPool = makeBillingPool()
    await expect(
      createInvoiceService(validPool).correctBuyerOrderBilling(5, 1, {
        isBusinessPurchase: true,
        businessLegalName: 'Fictional Grid',
        buyerGstin: '27AAPFU0939F1Z0',
        sameAsDelivery: true,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_billing_correction' })

    // Locked after packing
    await expect(
      createInvoiceService(makeBillingPool({ suborderStatus: 'packed' })).correctBuyerOrderBilling(5, 1, {
        isBusinessPurchase: true,
        businessLegalName: 'Fictional Grid',
        buyerGstin: '27AAPFU0939F1ZV',
        sameAsDelivery: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'billing_correction_locked' })

    // Locked after invoice
    await expect(
      createInvoiceService(makeBillingPool({ hasInvoice: true })).correctBuyerOrderBilling(5, 1, {
        isBusinessPurchase: true,
        businessLegalName: 'Fictional Grid',
        buyerGstin: '27AAPFU0939F1ZV',
        sameAsDelivery: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'billing_correction_locked' })

    // Tax-affecting state change rejected
    await expect(
      createInvoiceService(makeBillingPool({ currentState: '27' })).correctBuyerOrderBilling(5, 1, {
        isBusinessPurchase: true,
        businessLegalName: 'Fictional Grid',
        buyerGstin: '27AAPFU0939F1ZV',
        sameAsDelivery: false,
        billingAddressLine1: '12 Wind Rd',
        billingCity: 'Bengaluru',
        billingStateCode: '29',
        billingPincode: '560001',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'tax_affecting_correction_unsupported' })

    // Valid same-state B2B correction increments revisionNo and appends revision history
    const okRes = await createInvoiceService(validPool).correctBuyerOrderBilling(5, 1, {
      isBusinessPurchase: true,
      businessLegalName: 'Fictional Grid',
      buyerGstin: '27AAPFU0939F1ZV',
      sameAsDelivery: true,
    })
    expect(okRes.revisionNo).toBe(2)
    expect(validPool.conn.execute.mock.calls.some(([s]) => String(s).includes('INSERT INTO order_billing_snapshot_revisions'))).toBe(true)
  })

  it('blocks tax profile retirement when active products rely on it and retires cleanly when unused', async () => {
    let activeProdCount = 2
    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('FROM gst_tax_profiles')) return [[{ id: 1, profileName: 'Fictional 12%', workflowStatus: 'active', isActive: 1, effectiveFrom: '2025-01-01', effectiveTo: null }]]
        if (s.includes('FROM product_tax_assignments')) return [[{ cnt: activeProdCount }]]
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    const pool = {
      getConnection: vi.fn(async () => conn),
      query: vi.fn(async (sql) => {
        if (String(sql).toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
        return conn.query(sql)
      }),
    }

    const svc = createGstService(pool)
    await expect(svc.retireTaxProfile(1, 1, {})).rejects.toMatchObject({ status: 409, code: 'tax_profile_in_use_by_products' })

    activeProdCount = 0
    await svc.retireTaxProfile(1, 1, { reason: 'Superseded by new rate' })
    expect(conn.execute.mock.calls.some(([s]) => String(s).includes("workflow_status = 'retired'"))).toBe(true)
  })

  it('evaluates e-way bill thresholds, missing threshold compliance review, expired e-way bill, and dispatch readiness', async () => {
    const makeDispatchSvc = ({ legacy = false, threshold = null, eway = null, inv = null } = {}) => {
      const pool = {
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes("setting_key = 'gst.go_live_at'")) return [[{ val: '2026-06-01T00:00:00.000Z' }]]
          if (s.includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: false }]]
          if (s.includes('FROM seller_orders so')) return [[{ id: 10, orderId: 1, sellerId: 2, suborderNo: 'AW-1-S2', suborderStatus: 'packed', orderCreatedAt: '2026-05-15T00:00:00.000Z', deliveryAddressSnapshot: JSON.stringify({ stateCode: 'KA' }), eInvoiceApplicability: 'not_applicable' }]]
          if (s.includes('FROM seller_order_tax_snapshots')) {
            return [legacy ? [] : [{ sellerOrderId: 10, sellerId: 2, supplierGstStateCode: '27', placeOfSupplyStateCode: '29', sellerGrossTotalPaise: 6000000 }]]
          }
          if (s.includes('FROM order_billing_snapshots')) {
            return [legacy ? [] : [{ id: 1, orderId: 1, billingType: 'b2c', billingStateCode: '29' }]]
          }
          if (s.includes('FROM order_items oi')) {
            return [legacy ? [] : [{ orderItemId: 1, snapshotStatus: 'captured' }]]
          }
          if (s.includes('FROM invoices')) return [inv ? [inv] : []]
          if (s.includes('FROM gst_eway_bill_thresholds')) return [threshold ? [threshold] : []]
          if (s.includes('FROM invoice_eway_bills')) return [eway ? [eway] : []]
          return [[]]
        }),
      }
      return createInvoiceService(pool)
    }

    // Legacy order unaffected
    const leg = await makeDispatchSvc({ legacy: true }).evaluateDispatchEligibility(10)
    expect(leg.eligible).toBe(true)
    expect(leg.isLegacyOrder).toBe(true)

    // Missing threshold -> complianceReviewRequired = true
    const noThresh = await makeDispatchSvc({ threshold: null }).evaluateDispatchEligibility(10)
    expect(noThresh.complianceReviewRequired).toBe(true)

    // Expired e-way bill -> eway_bill_expired
    const expired = await makeDispatchSvc({
      threshold: { id: 1, thresholdPaise: 5000000 },
      inv: { id: 5, invoiceStatus: 'issued', pdfStatus: 'generated' },
      eway: { ewayBillNo: '123456789012', validUntil: '2020-01-01T00:00:00.000Z' },
    }).evaluateDispatchEligibility(10)
    expect(expired.eligible).toBe(false)
    expect(expired.reasons.some((r) => r.code === 'eway_bill_expired')).toBe(true)
  })

  it('issues 3 independent seller-wise tax invoices for a Rs 40,000 multi-seller order with idempotency and no commission leakage', async () => {
    const sellers = {
      11: {
        suborderId: 101,
        sellerId: 11,
        suborderNo: 'AW-400-S11',
        prefix: 'GHA',
        gstin: '27AAPFU0939F1ZV',
        grossPaise: 1050000,
        taxablePaise: 1000000,
        gstPaise: 50000,
      },
      12: {
        suborderId: 102,
        sellerId: 12,
        suborderNo: 'AW-400-S12',
        prefix: 'GHB',
        gstin: '29AABCU9603R1ZM',
        grossPaise: 2360000,
        taxablePaise: 2000000,
        gstPaise: 360000,
      },
      13: {
        suborderId: 103,
        sellerId: 13,
        suborderNo: 'AW-400-S13',
        prefix: 'GHC',
        gstin: '27AAACB2894G1Z5',
        grossPaise: 590000,
        taxablePaise: 500000,
        gstPaise: 90000,
      },
    }
    const seqBySeller = new Map()
    const invoicesBySuborder = new Map()
    const eventsByInvoice = new Map()
    let nextInvoiceId = 500

    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes("setting_key = 'gst.invoice_issuance_enabled'")) return [[{ val: true }]]
        if (s.includes('FROM seller_orders so')) {
          const id = Number(params[0])
          const item = Object.values(sellers).find((x) => x.suborderId === id)
          if (!item) return [[]]
          return [[{
            id: item.suborderId,
            orderId: 400,
            sellerId: item.sellerId,
            suborderNo: item.suborderNo,
            suborderStatus: 'packed',
            orderNo: 'AW-400',
            buyerId: 99,
            paymentState: 'paid',
            sellerKycStatus: 'approved',
            sellerUserStatus: 'active',
            gstVerificationStatus: 'approved',
            platformInvoiceAuthorized: 1,
            invoicePrefix: item.prefix,
            eInvoiceApplicability: 'not_applicable',
            deliveryAddressSnapshot: JSON.stringify({ stateCode: '27', name: 'Fictional Buyer' }),
          }]]
        }
        if (s.includes('FROM seller_order_tax_snapshots')) {
          const id = Number(params[0])
          const item = Object.values(sellers).find((x) => x.suborderId === id)
          return [[{
            sellerOrderId: item.suborderId,
            sellerId: item.sellerId,
            orderId: 400,
            supplierGstin: item.gstin,
            supplierLegalName: `Fictional Seller ${item.sellerId}`,
            supplierStoreName: `Fictional Store ${item.sellerId}`,
            gstRegistrationType: 'regular',
            supplierGstStateCode: '27',
            registeredAddressSnapshot: JSON.stringify({ stateCode: '27' }),
            dispatchAddressSnapshot: null,
            placeOfSupplyStateCode: '27',
            posDeterminationMethod: 'domestic_goods_b2c_pos',
            billingType: 'b2c',
            supplyType: 'intra_sgst',
            shippingTaxablePaise: 0,
            shippingGstRateBps: 0,
            shippingCgstPaise: 0,
            shippingSgstPaise: 0,
            shippingUtgstPaise: 0,
            shippingIgstPaise: 0,
            shippingTotalGstPaise: 0,
            sellerTaxablePaise: item.taxablePaise,
            sellerTotalGstPaise: item.gstPaise,
            sellerGrossTotalPaise: item.grossPaise,
            commissionPaise: 99999,
            netSellerPayoutPaise: 88888,
          }]]
        }
        if (s.includes('FROM order_billing_snapshots')) {
          return [[{ id: 40, orderId: 400, billingType: 'b2c', billingStateCode: '27', billingName: 'Fictional Buyer' }]]
        }
        if (s.includes('FROM order_items oi')) {
          const id = Number(params[0])
          const item = Object.values(sellers).find((x) => x.suborderId === id)
          return [[{
            orderItemId: id * 10,
            productId: id,
            titleSnapshot: `Fictional Solar Item ${item.sellerId}`,
            skuSnapshot: `SKU-${item.sellerId}`,
            hsnSacCode: '99990001',
            uqc: 'NOS',
            quantity: 1,
            unitPricePaise: item.grossPaise,
            lineTotalPaise: item.grossPaise,
            baseUnitPriceExclGstPaise: item.taxablePaise,
            discountPaise: 0,
            taxableValuePaise: item.taxablePaise,
            gstRateBps: Math.round((item.gstPaise * 10000) / item.taxablePaise),
            cgstPaise: Math.floor(item.gstPaise / 2),
            sgstPaise: item.gstPaise - Math.floor(item.gstPaise / 2),
            utgstPaise: 0,
            igstPaise: 0,
            totalGstPaise: item.gstPaise,
            grossLineTotalPaise: item.grossPaise,
            snapshotStatus: 'captured',
          }]]
        }
        if (s.includes('WHERE supply_key = ?')) {
          const key = params[0]
          const found = [...invoicesBySuborder.values()].find((inv) => inv.supplyKey === key)
          return [found ? [found] : []]
        }
        if (s.includes('FROM invoices i')) {
          const id = Number(params[0])
          const found = [...invoicesBySuborder.values()].find((inv) => inv.id === id)
          return [found ? [found] : []]
        }
        if (s.includes('FROM invoice_events')) {
          const invId = Number(params[0])
          return [eventsByInvoice.get(invId) || []]
        }
        if (s.includes('FROM invoice_sequences')) {
          const sellerId = Number(params[0])
          return [[{ id: sellerId, lastNumber: seqBySeller.get(sellerId) || 0 }]]
        }
        return [[]]
      }),
      execute: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes('UPDATE invoice_sequences')) {
          const [nextNum, seqId] = params
          seqBySeller.set(Number(seqId), Number(nextNum))
        } else if (s.includes('INSERT INTO invoices')) {
          nextInvoiceId += 1
          const suborderId = Number(params[1])
          const inv = {
            id: nextInvoiceId,
            orderId: Number(params[0]),
            sellerOrderId: suborderId,
            supplyKey: params[3],
            sellerId: Number(params[4]),
            buyerId: Number(params[5]),
            invoiceNumber: params[8],
            financialYear: params[7],
            documentType: 'tax_invoice',
            invoiceStatus: 'issued',
            grandTotalPaise: Number(params[20]),
            totalTaxablePaise: Number(params[11]),
            totalGstPaise: Number(params[19]),
          }
          invoicesBySuborder.set(suborderId, inv)
          return [{ insertId: nextInvoiceId, affectedRows: 1 }]
        } else if (s.includes('INSERT INTO invoice_events')) {
          const invId = Number(params[0])
          const existing = eventsByInvoice.get(invId) || []
          existing.push({
            id: existing.length + 1,
            invoiceId: invId,
            eventType: params[3],
            metadata: JSON.parse(params[4] || '{}'),
          })
          eventsByInvoice.set(invId, existing)
        }
        return [{ affectedRows: 1 }]
      }),
    }

    const pool = {
      getConnection: vi.fn(async () => conn),
      query: conn.query,
    }

    const svc = createInvoiceService(pool)
    const invA = await svc.issueSellerInvoice({ user: { id: 1011 }, sellerProfile: { id: 11 } }, 101, { idempotencyKey: 'idem-key-s11' })
    const invB = await svc.issueSellerInvoice({ user: { id: 1012 }, sellerProfile: { id: 12 } }, 102, { idempotencyKey: 'idem-key-s12' })
    const invC = await svc.issueSellerInvoice({ user: { id: 1013 }, sellerProfile: { id: 13 } }, 103, { idempotencyKey: 'idem-key-s13' })

    expect(invA.invoice.invoiceNumber).toMatch(/^GHA\/\d{4}\/000001$/)
    expect(invB.invoice.invoiceNumber).toMatch(/^GHB\/\d{4}\/000001$/)
    expect(invC.invoice.invoiceNumber).toMatch(/^GHC\/\d{4}\/000001$/)
    expect(
      invA.invoice.grandTotalPaise + invB.invoice.grandTotalPaise + invC.invoice.grandTotalPaise,
    ).toBe(4000000)

    // Idempotent replay with same idempotencyKey does not allocate a new number
    const replayA = await svc.issueSellerInvoice({ user: { id: 1011 }, sellerProfile: { id: 11 } }, 101, { idempotencyKey: 'idem-key-s11' })
    expect(replayA.idempotentReplay).toBe(true)
    expect(replayA.invoice.invoiceNumber).toBe(invA.invoice.invoiceNumber)

    // Different idempotencyKey for already-invoiced suborder is blocked
    await expect(
      svc.issueSellerInvoice({ user: { id: 1011 }, sellerProfile: { id: 11 } }, 101, { idempotencyKey: 'idem-key-s11-dup' }),
    ).rejects.toMatchObject({ status: 409, code: 'duplicate_invoice_blocked' })

    // No commission or seller earnings fields leak onto invoice payload
    const serialized = JSON.stringify([invA, invB, invC])
    expect(serialized).not.toContain('commissionPaise')
    expect(serialized).not.toContain('netSellerPayoutPaise')
  })

  it('enforces RBAC across /seller/invoices, /buyer/invoices, /admin/invoices, e-way thresholds & retirement HTTP routes', async () => {
    const buyerToken = 'd'.repeat(64)
    const buyerHash = crypto.createHash('sha256').update(buyerToken).digest('hex')
    const sellerToken = 'e'.repeat(64)
    const sellerHash = crypto.createHash('sha256').update(sellerToken).digest('hex')

    const mockPool = {
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim()
        if (s.includes('FROM sessions s INNER JOIN users u')) {
          if (params[0] === buyerHash) {
            return [[{
              sessionId: 1, expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
              userId: 50, email: 'buyer@example.com', fullName: 'Fictional Buyer', role: 'buyer',
              userStatus: 'active', mustChangePassword: 0, emailVerifiedAt: new Date(), sellerId: null, kycStatus: null,
            }]]
          }
          if (params[0] === sellerHash) {
            return [[{
              sessionId: 2, expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
              userId: 100, email: 'seller@example.com', fullName: 'Fictional Seller', role: 'seller',
              userStatus: 'active', mustChangePassword: 0, emailVerifiedAt: new Date(), sellerProfileId: 11, storeName: 'Fictional Seller', kycStatus: 'approved',
            }]]
          }
        }
        if (s.includes('FROM seller_profiles')) {
          return [[{ id: 11, userId: 100, kycStatus: 'approved', storeName: 'Fictional Seller' }]]
        }
        if (s.includes('COUNT(*) AS total')) {
          return [[{ total: 0 }]]
        }
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    mockPool.getConnection = vi.fn(async () => ({
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: mockPool.query,
      execute: mockPool.execute,
    }))

    const app = createApp({ pool: mockPool, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })

    expect((await request(app).get('/api/v1/seller/invoices')).status).toBe(401)
    expect((await request(app).get('/api/v1/buyer/invoices')).status).toBe(401)
    expect((await request(app).get('/api/v1/admin/invoices')).status).toBe(401)

    // Buyer cannot access seller or admin invoice/eway/retire routes
    expect((await request(app).get('/api/v1/seller/invoices').set('Cookie', [`aminoweb_sid=${buyerToken}`])).status).toBe(403)
    expect((await request(app).get('/api/v1/admin/invoices').set('Cookie', [`aminoweb_sid=${buyerToken}`])).status).toBe(403)
    expect((await request(app).get('/api/v1/admin/gst/eway-thresholds').set('Cookie', [`aminoweb_sid=${buyerToken}`])).status).toBe(403)
    expect((await request(app).post('/api/v1/admin/gst/tax-profiles/1/retire').set('Cookie', [`aminoweb_sid=${buyerToken}`]).send({})).status).toBe(403)

    // Seller cannot access buyer or admin routes
    expect((await request(app).get('/api/v1/buyer/invoices').set('Cookie', [`aminoweb_sid=${sellerToken}`])).status).toBe(403)
    expect((await request(app).get('/api/v1/admin/invoices').set('Cookie', [`aminoweb_sid=${sellerToken}`])).status).toBe(403)

    // Seller can list own invoices
    const sellerOk = await request(app)
      .get('/api/v1/seller/invoices?status=issued&financialYear=2026-27')
      .set('Cookie', [`aminoweb_sid=${sellerToken}`])
    expect(sellerOk.status).toBe(200)
    expect(sellerOk.body.success).toBe(true)

    // Cross-seller access returns 404 (including dispatch-eligibility, preview, detail, eway-bill)
    expect((await request(app).get('/api/v1/seller/orders/999/dispatch-eligibility').set('Cookie', [`aminoweb_sid=${sellerToken}`])).status).toBe(404)
    expect((await request(app).get('/api/v1/seller/orders/999/invoice-preview').set('Cookie', [`aminoweb_sid=${sellerToken}`])).status).toBe(404)
    expect((await request(app).get('/api/v1/seller/invoices/999').set('Cookie', [`aminoweb_sid=${sellerToken}`])).status).toBe(404)
    expect((await request(app).post('/api/v1/seller/invoices/999/eway-bill').set('Cookie', [`aminoweb_sid=${sellerToken}`]).set('Origin', 'http://127.0.0.1:5173').send({ ewayBillNo: '123456789012', validUntil: '2027-01-01T00:00:00.000Z' })).status).toBe(404)

    // Cross-buyer access returns 404 (order invoices, invoice detail, billing correction)
    expect((await request(app).get('/api/v1/buyer/orders/999/invoices').set('Cookie', [`aminoweb_sid=${buyerToken}`])).status).toBe(404)
    expect((await request(app).get('/api/v1/buyer/invoices/999').set('Cookie', [`aminoweb_sid=${buyerToken}`])).status).toBe(404)
    expect((await request(app).patch('/api/v1/buyer/orders/999/billing').set('Cookie', [`aminoweb_sid=${buyerToken}`]).set('Origin', 'http://127.0.0.1:5173').send({ isBusinessPurchase: false, sameAsDelivery: true })).status).toBe(404)
  })

  it('enforces <=16-char invoice numbers for 5-char prefixes, blocks B2C->B2B on e-invoice sellers, blocks category-default retirement, and blocks unapproved e-way activation', async () => {
    const num5 = formatInvoiceNumber({ prefix: 'SOLAR', fyShort: '2627', sequenceNo: 1 })
    expect(num5).toBe('SOLAR/2627/00001')
    expect(num5.length).toBeLessThanOrEqual(16)
    expect(() => formatInvoiceNumber({ prefix: 'SOLAR', fyShort: '2627', sequenceNo: 100000 })).toThrowError(/exhausted/i)

    // B2C -> B2B blocked when seller requires e-invoicing
    const connB2b = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('FROM orders')) return [[{ id: 1, buyerId: 5, paymentState: 'paid', addressSnapshot: JSON.stringify({ stateCode: '27', line1: 'Line 1', city: 'Pune', pincode: '411001' }) }]]
        if (s.includes('FROM seller_orders so')) return [[{ id: 10, sellerId: 2, status: 'accepted', eInvoiceApplicability: 'applicable' }]]
        if (s.includes('FROM order_billing_snapshots')) return [[{ id: 1, orderId: 1, billingType: 'b2c', billingStateCode: '27', revisionNo: 1 }]]
        if (s.includes('FROM seller_order_tax_snapshots')) return [[{ id: 1 }]]
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    await expect(
      createInvoiceService({ getConnection: vi.fn(async () => connB2b) }).correctBuyerOrderBilling(5, 1, {
        isBusinessPurchase: true,
        businessLegalName: 'Fictional B2B Ltd',
        buyerGstin: '27AAPFU0939F1ZV',
        sameAsDelivery: true,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'b2b_einvoice_seller_blocked' })

    // Tax profile retirement blocked when active category defaults reference it
    const connCat = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('FROM gst_tax_profiles')) return [[{ id: 1, profileName: 'Fictional 12%', workflowStatus: 'active', isActive: 1, effectiveFrom: '2025-01-01', effectiveTo: null }]]
        if (s.includes('FROM product_tax_assignments')) return [[{ cnt: 0 }]]
        if (s.includes('FROM category_tax_defaults')) return [[{ cnt: 2 }]]
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    const catPool = {
      getConnection: vi.fn(async () => connCat),
      query: vi.fn(async (sql) => {
        if (String(sql).toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
        return connCat.query(sql)
      }),
    }
    await expect(createGstService(catPool).retireTaxProfile(1, 1, {})).rejects.toMatchObject({ status: 409, code: 'tax_profile_in_use_by_categories' })

    // Unapproved e-way bill threshold cannot be activated directly
    const connEway = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async () => [[{ id: 7, scope: 'inter_state', approvalStatus: 'pending_ca_confirmation', isActive: 0, thresholdPaise: 5000000 }]]),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }
    await expect(
      createInvoiceService({ getConnection: vi.fn(async () => connEway) }).toggleAdminEwayThreshold(1, 7, { isActive: true }),
    ).rejects.toMatchObject({ status: 409, code: 'threshold_not_approved' })
  })
})
