import { describe, expect, it, vi } from 'vitest'
import {
  allocateDiscountAcrossItems,
  calculateGstLine,
  calculateOrderGstBreakdown,
  computeGstPaiseHalfUp,
  resolvePlaceOfSupply,
  splitGstComponents,
} from '../../src/modules/gst/gst.calculator.js'
import { createGstService } from '../../src/modules/gst/gst.service.js'
import { createCheckoutService } from '../../src/modules/checkout/checkout.service.js'
import { computePreviewToken } from '../../src/modules/checkout/checkout.money.js'

// FICTIONAL TEST FIXTURES — arithmetic test data only.
describe('D19.3A Authoritative GST Calculation Engine (Unit + Mocked Integration)', () => {
  it('computes base-to-gross GST accurately for 5%, 18%, and quantity=3 examples', () => {
    // Example 1: Base ₹10,000, GST 5% -> Tax ₹500, Gross ₹10,500
    const ex1 = calculateGstLine({
      baseUnitPriceExclGstPaise: 1000000,
      quantity: 1,
      gstRateBps: 500,
      taxability: 'taxable',
      supplyType: 'intra_sgst',
    })
    expect(ex1.totalGstPaise).toBe(50000)
    expect(ex1.customerUnitPriceInclGstPaise).toBe(1050000)
    expect(ex1.cgstPaise).toBe(25000)
    expect(ex1.sgstPaise).toBe(25000)

    // Example 2: Base ₹10,000, GST 18% -> Tax ₹1,800, Gross ₹11,800
    const ex2 = calculateGstLine({
      baseUnitPriceExclGstPaise: 1000000,
      quantity: 1,
      gstRateBps: 1800,
      taxability: 'taxable',
      supplyType: 'inter_igst',
    })
    expect(ex2.totalGstPaise).toBe(180000)
    expect(ex2.customerUnitPriceInclGstPaise).toBe(1180000)
    expect(ex2.igstPaise).toBe(180000)

    // Example 3: Base ₹10,000, qty=3, GST 18% -> Taxable ₹30,000, GST ₹5,400, Gross ₹35,400
    const ex3 = calculateGstLine({
      baseUnitPriceExclGstPaise: 1000000,
      quantity: 3,
      gstRateBps: 1800,
      taxability: 'taxable',
      supplyType: 'inter_igst',
    })
    expect(ex3.taxableValuePaise).toBe(3000000)
    expect(ex3.totalGstPaise).toBe(540000)
    expect(ex3.grossLineTotalPaise).toBe(3540000)
  })

  it('preserves base price when GST rate changes and enforces MRP ceiling', () => {
    const basePaise = 1000000
    const at5 = calculateGstLine({ baseUnitPriceExclGstPaise: basePaise, gstRateBps: 500, taxability: 'taxable' })
    const at18 = calculateGstLine({ baseUnitPriceExclGstPaise: basePaise, gstRateBps: 1800, taxability: 'taxable' })
    expect(at5.baseUnitPriceExclGstPaise).toBe(basePaise)
    expect(at18.baseUnitPriceExclGstPaise).toBe(basePaise)
    expect(at18.customerUnitPriceInclGstPaise).toBeGreaterThan(at5.customerUnitPriceInclGstPaise)

    expect(() =>
      calculateGstLine({
        baseUnitPriceExclGstPaise: 1000000,
        gstRateBps: 1800,
        taxability: 'taxable',
        mrpPaise: 1100000,
      }),
    ).toThrowError(/exceeds the product MRP ceiling/i)
  })

  it('handles odd-paisa half-up rounding, deterministic residual split, and discount allocation', () => {
    // 101 paise * 5% = 5.05 -> 5 paise; 110 paise * 5% = 5.5 -> 6 paise (half-up)
    expect(computeGstPaiseHalfUp(101, 500)).toBe(5)
    expect(computeGstPaiseHalfUp(110, 500)).toBe(6)

    // Odd 1-paisa split: 5 paise intra-state -> CGST 2, SGST 3 (sum === 5)
    const oddSplit = splitGstComponents(5, 'intra_sgst')
    expect(oddSplit).toEqual({ cgstPaise: 2, sgstPaise: 3, utgstPaise: 0, igstPaise: 0 })
    expect(oddSplit.cgstPaise + oddSplit.sgstPaise).toBe(5)

    // Deterministic residual discount allocation across 3 equal lines
    const allocated = allocateDiscountAcrossItems([1000, 1000, 1000], 100)
    expect(allocated).toEqual([34, 33, 33])
    expect(allocated.reduce((a, b) => a + b, 0)).toBe(100)
  })

  it('resolves Place of Supply for intra-state SGST, intra-state UTGST, inter-state IGST, and rejects unsupported supplies', () => {
    expect(resolvePlaceOfSupply({ sellerGstStateCode: '27', deliveryStateCode: 'MH' }).supplyType).toBe('intra_sgst')
    expect(resolvePlaceOfSupply({ sellerGstStateCode: '04', deliveryStateCode: 'CH' }).supplyType).toBe('intra_utgst')
    expect(resolvePlaceOfSupply({ sellerGstStateCode: '38', deliveryStateCode: 'LA' }).supplyType).toBe('intra_utgst')
    expect(resolvePlaceOfSupply({ sellerGstStateCode: '27', deliveryStateCode: 'KA' }).supplyType).toBe('inter_igst')

    // Unsupported bill-to/ship-to divergence, SEZ, reverse charge, installation bundle
    expect(() =>
      resolvePlaceOfSupply({
        sellerGstStateCode: '27',
        billingType: 'b2b',
        buyerBillingStateCode: '29',
        deliveryStateCode: 'MH',
      }),
    ).toThrowError(/Bill-to and ship-to state mismatch/i)

    expect(() => resolvePlaceOfSupply({ sellerGstStateCode: '27', deliveryStateCode: 'MH', isSez: true })).toThrowError(/SEZ/i)
    expect(() => resolvePlaceOfSupply({ sellerGstStateCode: '27', deliveryStateCode: 'MH', reverseCharge: true })).toThrowError(/Reverse-charge/i)
    expect(() => resolvePlaceOfSupply({ sellerGstStateCode: '27', deliveryStateCode: 'MH', isInstallationBundle: true })).toThrowError(/installation/i)
  })

  it('calculates mixed multi-seller, multi-rate order with shipping tax treatment and rejects unsupported classifications', () => {
    const order = calculateOrderGstBreakdown({
      billingType: 'b2c',
      deliveryStateCode: 'MH',
      sellerGroups: [
        {
          sellerId: 1,
          storeName: 'Fictional MH Solar',
          gstRegistrationType: 'regular',
          sellerGstStateCode: '27',
          shippingTaxablePaise: 10000,
          shippingGstRateBps: 1800,
          items: [
            { productId: 10, baseUnitPriceExclGstPaise: 100000, quantity: 1, gstRateBps: 500, taxability: 'taxable' },
            { productId: 11, baseUnitPriceExclGstPaise: 100000, quantity: 1, gstRateBps: 1800, taxability: 'taxable' },
          ],
        },
        {
          sellerId: 2,
          storeName: 'Fictional KA Wind',
          gstRegistrationType: 'regular',
          sellerGstStateCode: '29',
          shippingTaxablePaise: 0,
          items: [{ productId: 12, baseUnitPriceExclGstPaise: 200000, quantity: 2, gstRateBps: 1200, taxability: 'taxable' }],
        },
      ],
    })

    // Seller 1 (MH -> MH): 1000*5%=50, 1000*18%=180, shipping 100*18%=18 -> GST 248.00 (24800 paise)
    expect(order.sellerGroups[0].supplyType).toBe('intra_sgst')
    expect(order.sellerGroups[0].totalGstPaise).toBe(24800)
    expect(order.sellerGroups[0].cgstPaise).toBe(12400)
    expect(order.sellerGroups[0].sgstPaise).toBe(12400)

    // Seller 2 (KA -> MH): 4000*12%=480 -> IGST 48000 paise
    expect(order.sellerGroups[1].supplyType).toBe('inter_igst')
    expect(order.sellerGroups[1].igstPaise).toBe(48000)

    expect(order.totals.totalGstPaise).toBe(72800)
    expect(order.totals.grandTotalPaise).toBe(105000 + 118000 + 11800 + 448000)

    // Reject unsupported taxability & composition seller
    expect(() =>
      calculateGstLine({ baseUnitPriceExclGstPaise: 10000, gstRateBps: 0, taxability: 'non_gst' }),
    ).toThrowError(/not supported/i)

    expect(() =>
      calculateOrderGstBreakdown({
        deliveryStateCode: 'MH',
        sellerGroups: [
          {
            sellerId: 3,
            gstRegistrationType: 'composition',
            sellerGstStateCode: '27',
            items: [{ productId: 13, baseUnitPriceExclGstPaise: 10000, quantity: 1, gstRateBps: 500, taxability: 'taxable' }],
          },
        ],
      }),
    ).toThrowError(/not supported/i)
  })

  it('enforces seller preview permissions, cross-seller rejection, and client GST rate rejection', async () => {
    const mockPool = {
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
        if (s.includes('FROM products')) return [[{ id: 99, sellerId: 777, categoryId: 1 }]] // owned by another seller
        if (s.includes('FROM gst_tax_profiles')) {
          return [[{ id: 1, profileName: 'Fictional 12%', codeType: 'HSN', hsnSacCode: '99990001', taxability: 'taxable', gstRateBps: 1200, uqc: 'NOS', effectiveFrom: '2025-01-01', effectiveTo: null, workflowStatus: 'active', isActive: 1 }]]
        }
        if (s.includes('FROM category_tax_defaults')) return [[{ id: 1 }]]
        return [[]]
      }),
    }
    const svc = createGstService(mockPool)
    const sellerAuth = { user: { id: 10, role: 'seller' }, sellerProfile: { id: 1, kycStatus: 'approved' } }

    // Cross-seller product rejected
    await expect(
      svc.previewSellerProductPrice(sellerAuth, { basePriceExclGstPaise: 100000, taxProfileId: 1, productId: 99 }),
    ).rejects.toMatchObject({ status: 404, code: 'product_not_found' })

    // Client-supplied GST rate rejected
    await expect(
      svc.previewSellerProductPrice(sellerAuth, { basePriceExclGstPaise: 100000, taxProfileId: 1, categoryId: 1, gstRateBps: 500 }),
    ).rejects.toMatchObject({ status: 422, code: 'client_gst_rate_rejected' })

    // Valid unsaved draft preview succeeds without DB writes
    const preview = await svc.previewSellerProductPrice(sellerAuth, { basePriceExclGstPaise: 1000000, taxProfileId: 1, categoryId: 1 })
    expect(preview).toMatchObject({
      isPreview: true,
      livePricingEnabled: false,
      gstRateBps: 1200,
      unitGstPaise: 120000,
      customerUnitPriceInclGstPaise: 1120000,
    })
  })

  it('persists billing & item tax snapshots atomically when checkout flag is ON, and rolls back on stock failure', async () => {
    const buildFlagOnPool = ({ stockReserved = true } = {}) => {
      const conn = {
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
        release: vi.fn(),
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes('FROM users')) return [[{ id: 10, email: 'buyer@fictional.test', fullName: 'Fictional Buyer', role: 'buyer', status: 'active' }]]
          if (s.includes('FROM orders') && s.includes('idempotency_key')) return [[]]
          if (s.includes('active_unpaid') || s.includes('inventory_reservations')) return [[]]
          if (s.includes('FROM carts')) return [[{ id: 1, buyerId: 10 }]]
          if (s.includes('FROM cart_items')) return [[{ id: 1, cartId: 1, productId: 50, quantity: 1 }]]
          if (s.includes('addresses')) return [[{ id: 1, recipientName: 'Fictional Buyer', phone: '9876543210', line1: '12 Solar St', city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
          if (s.includes('FROM products')) {
            return [[{ id: 50, sellerId: 2, categoryId: 1, brandId: null, sku: 'FICT-1', slug: 'fict-1', title: 'Fictional Panel', pricePaise: 999999, stockOnHand: 5, reservedQty: 0, status: 'approved', publishedAt: '2026-01-01', storeName: 'Fictional Solar', sellerStateCode: 'MH', sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, sellerCategoryApproved: 1 }]]
          }
          if (s.includes("setting_key = 'default_commission_bps'")) return [[]]
          if (s.includes('FROM seller_invoice_settings')) {
            return [[{ sellerId: 2, legalBusinessName: 'Fictional Solar Pvt Ltd', storeName: 'Fictional Solar', gstRegistrationType: 'regular', gstStateCode: '27', eInvoiceApplicability: 'not_applicable', platformInvoiceAuthorized: 1, verificationStatus: 'approved' }]]
          }
          if (s.includes('FROM product_tax_assignments')) {
            return [[{ id: 8, productId: 50, taxProfileId: 1, basePriceExclGstPaise: 1000000, assignmentSource: 'seller_selected', effectiveFrom: '2025-01-01', effectiveTo: null, profileName: 'Fictional 18%', codeType: 'HSN', hsnSacCode: '99990001', taxability: 'taxable', gstRateBps: 1800, uqc: 'NOS', workflowStatus: 'active', profileActive: 1 }]]
          }
          if (s.includes('FROM category_tax_defaults')) return [[{ id: 1 }]]
          return [[]]
        }),
        execute: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes('UPDATE products') && s.includes('reserved_qty')) {
            return [{ affectedRows: stockReserved ? 1 : 0 }]
          }
          return [{ insertId: 100 }]
        }),
      }
      const pool = {
        getConnection: vi.fn(async () => conn),
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes("setting_key = 'gst.checkout_snapshots_enabled'")) return [[{ val: true }]]
          if (s.toLowerCase().includes('information_schema.tables') && s.includes('seller_order_tax_snapshots')) {
            return [[{ tableName: 'seller_order_tax_snapshots' }]]
          }
          if (s.toLowerCase().includes('information_schema.columns') && s.includes('base_unit_price_excl_gst_paise')) {
            return [[
              { columnName: 'base_unit_price_excl_gst_paise' },
              { columnName: 'taxable_value_paise' },
              { columnName: 'total_gst_paise' },
              { columnName: 'gross_line_total_paise' },
            ]]
          }
          if (s.toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
          if (s.includes('FROM orders WHERE id')) return [[{ id: 100, orderNo: 'AW-TEST', grandTotalPaise: 1180000, sellerOrders: [] }]]
          return conn.query(sql)
        }),
        conn,
      }
      return pool
    }

    const token = computePreviewToken({
      buyerId: 10,
      addressId: 1,
      items: [{ productId: 50, sellerId: 2, quantity: 1, unitPricePaise: 1180000 }],
      grandTotalPaise: 1180000,
    })

    // Success -> writes order_billing_snapshots and order_item_tax_snapshots in same tx
    const okPool = buildFlagOnPool({ stockReserved: true })
    const okSvc = createCheckoutService(okPool, { emailService: { enqueueEmail: vi.fn() } })
    await okSvc.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-flag-on-ok', previewToken: token })
    expect(okPool.conn.commit).toHaveBeenCalledTimes(1)
    expect(okPool.conn.execute.mock.calls.some(([s]) => String(s).includes('INSERT INTO order_billing_snapshots'))).toBe(true)
    expect(okPool.conn.execute.mock.calls.some(([s]) => String(s).includes('INSERT INTO order_item_tax_snapshots'))).toBe(true)

    // Stock failure -> rolls back entire transaction (no commit)
    const failPool = buildFlagOnPool({ stockReserved: false })
    const failSvc = createCheckoutService(failPool, { emailService: { enqueueEmail: vi.fn() } })
    await expect(
      failSvc.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-flag-on-fail', previewToken: token }),
    ).rejects.toMatchObject({ status: 409, code: 'insufficient_stock' })
    expect(failPool.conn.rollback).toHaveBeenCalledTimes(1)
    expect(failPool.conn.commit).not.toHaveBeenCalled()
  })

  it('reconciles 3-seller mixed-rate checkout totals, payment amount, commission, and fails closed on unconfigured shipping tax', () => {
    // Unconfigured non-zero shipping tax must fail closed
    expect(() =>
      calculateOrderGstBreakdown({
        deliveryStateCode: 'MH',
        sellerGroups: [
          {
            sellerId: 1,
            gstRegistrationType: 'regular',
            sellerGstStateCode: '27',
            shippingTaxablePaise: 5000,
            items: [{ productId: 1, baseUnitPriceExclGstPaise: 100000, quantity: 1, gstRateBps: 500, taxability: 'taxable' }],
          },
        ],
      }),
    ).toThrowError(/not configured under an approved GST policy/i)

    // 3-seller exact reconciliation fixture:
    // Seller A: ₹10,000 + 5% = ₹10,500
    // Seller B: ₹20,000 + 18% = ₹23,600
    // Seller C: ₹5,000 + 18% = ₹5,900
    // Taxable = ₹35,000, GST = ₹5,000, Final Payment = ₹40,000
    const reconciled = calculateOrderGstBreakdown({
      billingType: 'b2c',
      deliveryStateCode: 'MH',
      sellerGroups: [
        {
          sellerId: 1,
          storeName: 'Seller A',
          gstRegistrationType: 'regular',
          sellerGstStateCode: '27',
          items: [{ productId: 101, baseUnitPriceExclGstPaise: 1000000, quantity: 1, gstRateBps: 500, taxability: 'taxable' }],
        },
        {
          sellerId: 2,
          storeName: 'Seller B',
          gstRegistrationType: 'regular',
          sellerGstStateCode: '29',
          items: [{ productId: 102, baseUnitPriceExclGstPaise: 2000000, quantity: 1, gstRateBps: 1800, taxability: 'taxable' }],
        },
        {
          sellerId: 3,
          storeName: 'Seller C',
          gstRegistrationType: 'regular',
          sellerGstStateCode: '27',
          items: [{ productId: 103, baseUnitPriceExclGstPaise: 500000, quantity: 1, gstRateBps: 1800, taxability: 'taxable' }],
        },
      ],
    })

    expect(reconciled.sellerGroups[0].grandTotalPaise).toBe(1050000)
    expect(reconciled.sellerGroups[1].grandTotalPaise).toBe(2360000)
    expect(reconciled.sellerGroups[2].grandTotalPaise).toBe(590000)

    const sumSellerTotals = reconciled.sellerGroups.reduce((s, g) => s + g.grandTotalPaise, 0)
    expect(sumSellerTotals).toBe(reconciled.totals.grandTotalPaise)
    expect(reconciled.totals.taxableValuePaise).toBe(3500000)
    expect(reconciled.totals.totalGstPaise).toBe(500000)
    expect(reconciled.totals.grandTotalPaise).toBe(4000000)
  })

  it('protects confirmed historical orders from later rate/price/registration changes and rejects stale preview tokens', async () => {
    let currentRateBps = 500
    let currentBasePaise = 1000000
    let confirmedOrderRecord = null

    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes('FROM users')) return [[{ id: 10, email: 'buyer@fictional.test', fullName: 'Fictional Buyer', role: 'buyer', status: 'active' }]]
        if (s.includes('FROM orders') && s.includes('idempotency_key')) {
          return [confirmedOrderRecord && params[1] === confirmedOrderRecord.idempotencyKey ? [confirmedOrderRecord] : []]
        }
        if (s.includes('inventory_reservations')) return [[]]
        if (s.includes('FROM carts')) return [[{ id: 1, buyerId: 10 }]]
        if (s.includes('FROM cart_items')) return [[{ id: 1, cartId: 1, productId: 50, quantity: 1 }]]
        if (s.includes('addresses')) return [[{ id: 1, recipientName: 'Fictional Buyer', phone: '9876543210', line1: '12 Solar St', city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
        if (s.includes('FROM products')) {
          return [[{ id: 50, sellerId: 2, categoryId: 1, brandId: null, sku: 'FICT-1', slug: 'fict-1', title: 'Fictional Panel', pricePaise: 999999, stockOnHand: 5, reservedQty: 0, status: 'approved', publishedAt: '2026-01-01', storeName: 'Fictional Solar', sellerStateCode: 'MH', sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, sellerCategoryApproved: 1 }]]
        }
        if (s.includes("setting_key = 'default_commission_bps'")) return [[]]
        if (s.includes('FROM seller_invoice_settings')) {
          return [[{ sellerId: 2, legalBusinessName: 'Fictional Solar Pvt Ltd', storeName: 'Fictional Solar', gstRegistrationType: 'regular', gstStateCode: '27', eInvoiceApplicability: 'not_applicable', platformInvoiceAuthorized: 1, verificationStatus: 'approved' }]]
        }
        if (s.includes('FROM product_tax_assignments')) {
          return [[{ id: 8, productId: 50, taxProfileId: 1, basePriceExclGstPaise: currentBasePaise, assignmentSource: 'seller_selected', effectiveFrom: '2025-01-01', effectiveTo: null, profileName: 'Fictional Rate', codeType: 'HSN', hsnSacCode: '99990001', taxability: 'taxable', gstRateBps: currentRateBps, uqc: 'NOS', workflowStatus: 'active', profileActive: 1 }]]
        }
        if (s.includes('FROM category_tax_defaults')) return [[{ id: 1 }]]
        return [[]]
      }),
      execute: vi.fn(async (sql, params) => {
        const s = String(sql)
        if (s.includes('INSERT INTO orders')) {
          confirmedOrderRecord = {
            id: 200,
            orderNo: params[0],
            buyerId: 10,
            idempotencyKey: params[2],
            addressSnapshot: params[3],
            grandTotalPaise: params[6],
          }
          return [{ insertId: 200 }]
        }
        if (s.includes('UPDATE products') && s.includes('reserved_qty')) return [{ affectedRows: 1 }]
        return [{ insertId: 201 }]
      }),
    }

    const pool = {
      getConnection: vi.fn(async () => conn),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes("setting_key = 'gst.checkout_snapshots_enabled'")) return [[{ val: true }]]
        if (s.toLowerCase().includes('information_schema.tables') && s.includes('seller_order_tax_snapshots')) {
          return [[{ tableName: 'seller_order_tax_snapshots' }]]
        }
        if (s.toLowerCase().includes('information_schema.columns') && s.includes('base_unit_price_excl_gst_paise')) {
          return [[
            { columnName: 'base_unit_price_excl_gst_paise' },
            { columnName: 'taxable_value_paise' },
            { columnName: 'total_gst_paise' },
            { columnName: 'gross_line_total_paise' },
          ]]
        }
        if (s.toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
        if (s.includes('FROM orders') && s.includes('buyer_id') && !s.includes('idempotency_key')) {
          return [[{ id: 200, orderNo: confirmedOrderRecord.orderNo, grandTotalPaise: confirmedOrderRecord.grandTotalPaise, addressSnapshot: '{}' }]]
        }
        return conn.query(sql)
      }),
    }

    const oldToken = computePreviewToken({
      buyerId: 10,
      addressId: 1,
      items: [{ productId: 50, sellerId: 2, quantity: 1, unitPricePaise: 1050000 }],
      grandTotalPaise: 1050000,
    })

    const svc = createCheckoutService(pool, { emailService: { enqueueEmail: vi.fn() } })
    const first = await svc.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-hist-1', previewToken: oldToken })
    expect(first.order.grandTotalPaise).toBe(1050000)

    // Now mutate GST rate to 18% and base price to ₹12,000
    currentRateBps = 1800
    currentBasePaise = 1200000

    // Idempotent replay of the confirmed order MUST still return ₹10,500 (never altered)
    const replay = await svc.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-hist-1', previewToken: oldToken })
    expect(replay.idempotentReplay).toBe(true)
    expect(replay.order.grandTotalPaise).toBe(1050000)

    // New checkout using stale 5% token MUST fail with 409 preview_stale requiring buyer reconfirmation
    await expect(
      svc.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-hist-2', previewToken: oldToken }),
    ).rejects.toMatchObject({ status: 409, code: 'preview_stale' })
  })
})
