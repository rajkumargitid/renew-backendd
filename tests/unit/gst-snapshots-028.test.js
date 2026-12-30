import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { loadSqlFiles, splitSqlStatements } from '../../src/db/migration-lib.js'
import { createGstRepository } from '../../src/modules/gst/gst.repository.js'
import { createCheckoutService } from '../../src/modules/checkout/checkout.service.js'
import { computePreviewToken } from '../../src/modules/checkout/checkout.money.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(testDir, '../../database/migrations')
const rollback028Path = path.resolve(migrationsDir, 'rollbacks/028_order_tax_snapshot_amounts.down.sql')

describe('D19.3B.1 Immutable GST Financial Snapshots & Migration 028', () => {
  it('parses migration 028 and guarded rollback 028 SQL cleanly without MariaDB-only syntax', async () => {
    const migrations = await loadSqlFiles(migrationsDir)
    const m028 = migrations.find((m) => m.version === '028_order_tax_snapshot_amounts.sql')
    expect(m028).toBeTruthy()
    expect(m028.statements.length).toBeGreaterThanOrEqual(10)

    const joined = m028.statements.join('\n')
    expect(joined).toContain('CREATE TABLE IF NOT EXISTS seller_order_tax_snapshots')
    expect(joined).toContain('trg_oits_immutable_bu')
    expect(joined).toContain('trg_oits_immutable_bd')
    expect(joined).toContain('trg_sots_immutable_bu')
    expect(joined).toContain('trg_sots_immutable_bd')
    expect(joined).not.toMatch(/ADD COLUMN IF NOT EXISTS/i)
    expect(joined).not.toMatch(/DROP COLUMN IF EXISTS/i)

    const rollbackSql = await fs.readFile(rollback028Path, 'utf8')
    const rollbackStmts = splitSqlStatements(rollbackSql)
    expect(rollbackStmts.length).toBeGreaterThanOrEqual(3)
    expect(rollbackSql).toContain('Refusing rollback of 028: confirmed financial snapshot records exist.')
    expect(rollbackSql).not.toMatch(/DROP COLUMN IF EXISTS/i)
  })

  it('fails closed with 503 gst_snapshot_schema_unavailable when flag is ON and 028 is missing, while flag OFF works', async () => {
    const makePool = (flagOn) => {
      const conn = {
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
        release: vi.fn(),
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes('FROM users')) return [[{ id: 10, email: 'b@fictional.test', fullName: 'Fictional Buyer', role: 'buyer', status: 'active' }]]
          if (s.includes('FROM orders') && s.includes('idempotency_key')) return [[]]
          if (s.includes('inventory_reservations')) return [[]]
          if (s.includes('FROM carts')) return [[{ id: 1, buyerId: 10 }]]
          if (s.includes('FROM cart_items')) return [[{ id: 1, cartId: 1, productId: 50, quantity: 1 }]]
          if (s.includes('addresses')) return [[{ id: 1, recipientName: 'Fictional Buyer', phone: '9876543210', line1: '12 Solar St', city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
          if (s.includes('FROM products')) {
            return [[{ id: 50, sellerId: 2, categoryId: 1, brandId: null, sku: 'FICT-1', slug: 'fict-1', title: 'Fictional Panel', pricePaise: 100000, stockOnHand: 5, reservedQty: 0, status: 'approved', publishedAt: '2026-01-01', storeName: 'Fictional Solar', sellerStateCode: 'MH', sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, sellerCategoryApproved: 1 }]]
          }
          if (s.includes("setting_key = 'default_commission_bps'")) return [[]]
          return [[]]
        }),
        execute: vi.fn(async (sql) => {
          if (String(sql).includes('UPDATE products')) return [{ affectedRows: 1 }]
          return [{ insertId: 100 }]
        }),
      }
      return {
        conn,
        getConnection: vi.fn(async () => conn),
        query: vi.fn(async (sql) => {
          const s = String(sql)
          if (s.includes("setting_key = 'gst.checkout_snapshots_enabled'")) return [[{ val: flagOn }]]
          if (s.toLowerCase().includes('information_schema.tables') && s.includes('seller_order_tax_snapshots')) return [[]]
          if (s.toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
          if (s.toLowerCase().includes('information_schema.columns')) return [[]]
          if (s.includes('FROM orders') && s.includes('buyer_id') && !s.includes('idempotency_key')) {
            return [[{ id: 100, orderNo: 'AW-OFF', grandTotalPaise: 100000, addressSnapshot: '{}' }]]
          }
          return conn.query(sql)
        }),
      }
    }

    const token = computePreviewToken({
      buyerId: 10,
      addressId: 1,
      items: [{ productId: 50, sellerId: 2, quantity: 1, unitPricePaise: 100000 }],
      grandTotalPaise: 100000,
    })

    // Flag ON + 028 missing -> 503 gst_snapshot_schema_unavailable
    const onMissing028 = createCheckoutService(makePool(true), { emailService: { enqueueEmail: vi.fn() } })
    await expect(
      onMissing028.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-028-miss', previewToken: token }),
    ).rejects.toMatchObject({ status: 503, code: 'gst_snapshot_schema_unavailable' })

    // Flag OFF + 028 missing -> B2C checkout succeeds with zero GST snapshot writes
    const offPool = makePool(false)
    const offMissing028 = createCheckoutService(offPool, { emailService: { enqueueEmail: vi.fn() } })
    const res = await offMissing028.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-off-ok', previewToken: token })
    expect(res.order.grandTotalPaise).toBe(100000)
    expect(offPool.conn.execute.mock.calls.some(([s]) => String(s).includes('seller_order_tax_snapshots'))).toBe(false)
    expect(offPool.conn.execute.mock.calls.some(([s]) => String(s).includes('order_item_tax_snapshots'))).toBe(false)
  })

  it('persists complete supplier & item 028 snapshots without leaking sensitive KYC/bank/PAN fields and reconstructs order totals', async () => {
    const capturedExecs = []
    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('FROM users')) return [[{ id: 10, email: 'b@fictional.test', fullName: 'Fictional Buyer', role: 'buyer', status: 'active' }]]
        if (s.includes('FROM orders') && s.includes('idempotency_key')) return [[]]
        if (s.includes('inventory_reservations')) return [[]]
        if (s.includes('FROM carts')) return [[{ id: 1, buyerId: 10 }]]
        if (s.includes('FROM cart_items')) return [[{ id: 1, cartId: 1, productId: 50, quantity: 1 }]]
        if (s.includes('addresses')) return [[{ id: 1, recipientName: 'Fictional Buyer', phone: '9876543210', line1: '12 Solar St', city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
        if (s.includes('FROM products')) {
          return [[{ id: 50, sellerId: 2, categoryId: 1, brandId: null, sku: 'FICT-1', slug: 'fict-1', title: 'Fictional Panel', pricePaise: 999999, stockOnHand: 5, reservedQty: 0, status: 'approved', publishedAt: '2026-01-01', storeName: 'Fictional Solar', sellerStateCode: 'MH', sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, sellerCategoryApproved: 1 }]]
        }
        if (s.includes("setting_key = 'default_commission_bps'")) return [[]]
        if (s.includes('FROM seller_invoice_settings')) {
          return [[{
            sellerId: 2,
            legalBusinessName: 'Fictional Solar Pvt Ltd',
            storeName: 'Fictional Solar',
            gstRegistrationType: 'regular',
            gstin: '27AAPFU0939F1ZV',
            gstStateCode: '27',
            eInvoiceApplicability: 'not_applicable',
            registeredAddressLine1: 'Plot 14, MIDC',
            registeredCity: 'Pune',
            registeredState: 'Maharashtra',
            registeredPincode: '411019',
            platformInvoiceAuthorized: 1,
            verificationStatus: 'approved',
            bankAccountNumber: 'SECRET_BANK_1234',
            panDocumentKey: 'SECRET_PAN_KEY',
          }]]
        }
        if (s.includes('FROM product_tax_assignments')) {
          return [[{ id: 8, productId: 50, taxProfileId: 1, basePriceExclGstPaise: 1000000, assignmentSource: 'seller_selected', effectiveFrom: '2025-01-01', effectiveTo: null, profileName: 'Fictional 18%', codeType: 'HSN', hsnSacCode: '99990001', taxability: 'taxable', gstRateBps: 1800, uqc: 'NOS', workflowStatus: 'active', profileActive: 1 }]]
        }
        if (s.includes('FROM category_tax_defaults')) return [[{ id: 1 }]]
        return [[]]
      }),
      execute: vi.fn(async (sql, params) => {
        capturedExecs.push({ sql: String(sql), params })
        if (String(sql).includes('UPDATE products')) return [{ affectedRows: 1 }]
        return [{ insertId: 100 }]
      }),
    }
    const pool = {
      conn,
      getConnection: vi.fn(async () => conn),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes("setting_key = 'gst.checkout_snapshots_enabled'")) return [[{ val: true }]]
        if (s.toLowerCase().includes('information_schema.tables') && s.includes('seller_order_tax_snapshots')) return [[{ tableName: 'seller_order_tax_snapshots' }]]
        if (s.toLowerCase().includes('information_schema.columns')) {
          return [[{ columnName: 'base_unit_price_excl_gst_paise' }, { columnName: 'taxable_value_paise' }, { columnName: 'total_gst_paise' }, { columnName: 'gross_line_total_paise' }]]
        }
        if (s.toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
        if (s.includes('FROM orders') && s.includes('buyer_id') && !s.includes('idempotency_key')) {
          return [[{ id: 100, orderNo: 'AW-028', grandTotalPaise: 1180000, addressSnapshot: '{}' }]]
        }
        return conn.query(sql)
      }),
    }

    const token = computePreviewToken({
      buyerId: 10,
      addressId: 1,
      items: [{ productId: 50, sellerId: 2, quantity: 1, unitPricePaise: 1180000 }],
      grandTotalPaise: 1180000,
    })

    const svc = createCheckoutService(pool, { emailService: { enqueueEmail: vi.fn() } })
    await svc.confirmCheckout(10, { addressId: 1, idempotencyKey: 'idem-028-full', previewToken: token })

    const sotsInsert = capturedExecs.find((e) => e.sql.includes('INSERT INTO seller_order_tax_snapshots'))
    expect(sotsInsert).toBeTruthy()
    expect(JSON.stringify(sotsInsert.params)).not.toContain('SECRET_BANK_1234')
    expect(JSON.stringify(sotsInsert.params)).not.toContain('SECRET_PAN_KEY')
    expect(sotsInsert.params).toContain('27AAPFU0939F1ZV')
    expect(sotsInsert.params).toContain('half_up_paise_v1')

    const oitsInsert = capturedExecs.find((e) => e.sql.includes('INSERT INTO order_item_tax_snapshots'))
    expect(oitsInsert).toBeTruthy()
    expect(oitsInsert.params).toContain(1000000) // base_unit_price_excl_gst_paise
    expect(oitsInsert.params).toContain(180000)  // total_gst_paise
    expect(oitsInsert.params).toContain(1180000) // gross_line_total_paise

    // Reconstruct order financial snapshots via repository without reading catalog/seller settings
    const repo = createGstRepository()
    const reconPool = {
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('FROM order_billing_snapshots')) return [[{ id: 1, orderId: 100, billingType: 'b2c', billingStateCode: 'MH', billingRecipientName: 'Fictional Buyer', billingAddressLine1: '12 Solar St', billingCity: 'Pune', billingPincode: '411001' }]]
        if (s.includes('FROM seller_order_tax_snapshots')) return [[{ sellerOrderId: 100, sellerId: 2, supplierLegalName: 'Fictional Solar Pvt Ltd', supplierGstin: '27AAPFU0939F1ZV', registeredAddressSnapshot: { line1: 'Plot 14, MIDC', city: 'Pune', state: 'Maharashtra', pincode: '411019' }, dispatchAddressSnapshot: null, sellerTaxablePaise: 1000000, sellerTotalGstPaise: 180000, sellerGrossTotalPaise: 1180000, calculationMethod: 'domestic_goods_b2c_pos', roundingPolicyVersion: 'half_up_paise_v1' }]]
        if (s.includes('FROM order_item_tax_snapshots')) return [[{ orderItemId: 100, titleSnapshot: 'Fictional Panel', unitPricePaise: 1180000, quantity: 1, lineTotalPaise: 1180000, baseUnitPriceExclGstPaise: 1000000, discountPaise: 0, taxableValuePaise: 1000000, cgstPaise: 90000, sgstPaise: 90000, utgstPaise: 0, igstPaise: 0, totalGstPaise: 180000, grossLineTotalPaise: 1180000, hsnSacCode: '99990001', gstRateBps: 1800 }]]
        return [[]]
      }),
    }
    const recon = await repo.findOrderFinancialSnapshots(reconPool, 100)
    expect(recon.sellerSnapshots[0].sellerGrossTotalPaise).toBe(1180000)
    expect(recon.sellerSnapshots[0].supplierLegalName).toBe('Fictional Solar Pvt Ltd')
    expect(recon.itemSnapshots[0].cgstPaise + recon.itemSnapshots[0].sgstPaise).toBe(recon.itemSnapshots[0].totalGstPaise)
    // Verify reconstruction never queries mutable catalog or seller settings tables
    const reconSqls = reconPool.query.mock.calls.map(([s]) => String(s))
    expect(reconSqls.some((s) => s.includes('FROM products') || s.includes('FROM seller_invoice_settings') || s.includes('FROM gst_tax_profiles'))).toBe(false)
  })

  it('rejects partially populated item/seller financial snapshots, invalid tax component combinations, and mismatched seller_id', async () => {
    const repo = createGstRepository()
    const dummyConn = { execute: vi.fn() }

    // Missing required field
    await expect(
      repo.insertOrderItemTaxSnapshot(dummyConn, 1, {
        taxProfileId: 1,
        hsnSacCode: '99990001',
        codeType: 'HSN',
        taxability: 'taxable',
        gstRateBps: 1800,
        uqc: 'NOS',
        baseUnitPriceExclGstPaise: null,
        discountPaise: 0,
        taxableValuePaise: 1000,
        cgstPaise: 90,
        sgstPaise: 90,
        utgstPaise: 0,
        igstPaise: 0,
        totalGstPaise: 180,
        grossLineTotalPaise: 1180,
        calculationMethod: 'domestic_goods_b2c_pos',
        roundingPolicyVersion: 'half_up_paise_v1',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'incomplete_financial_snapshot' })

    // IGST coexisting with CGST/SGST
    await expect(
      repo.insertOrderItemTaxSnapshot(dummyConn, 1, {
        taxProfileId: 1,
        hsnSacCode: '99990001',
        codeType: 'HSN',
        taxability: 'taxable',
        gstRateBps: 1800,
        uqc: 'NOS',
        baseUnitPriceExclGstPaise: 1000,
        discountPaise: 0,
        taxableValuePaise: 1000,
        cgstPaise: 90,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 90,
        totalGstPaise: 180,
        grossLineTotalPaise: 1180,
        calculationMethod: 'domestic_goods_b2c_pos',
        roundingPolicyVersion: 'half_up_paise_v1',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'incomplete_financial_snapshot' })

    // SGST coexisting with UTGST
    await expect(
      repo.insertOrderItemTaxSnapshot(dummyConn, 1, {
        taxProfileId: 1,
        hsnSacCode: '99990001',
        codeType: 'HSN',
        taxability: 'taxable',
        gstRateBps: 1800,
        uqc: 'NOS',
        baseUnitPriceExclGstPaise: 1000,
        discountPaise: 0,
        taxableValuePaise: 1000,
        cgstPaise: 60,
        sgstPaise: 60,
        utgstPaise: 60,
        igstPaise: 0,
        totalGstPaise: 180,
        grossLineTotalPaise: 1180,
        calculationMethod: 'domestic_goods_b2c_pos',
        roundingPolicyVersion: 'half_up_paise_v1',
      }),
    ).rejects.toMatchObject({ status: 422, code: 'incomplete_financial_snapshot' })
    expect(dummyConn.execute).not.toHaveBeenCalled()

    // Cross-seller ownership mismatch in checkout
    const mismatchConn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('FROM users')) return [[{ id: 10, email: 'b@fictional.test', fullName: 'Fictional Buyer', role: 'buyer', status: 'active' }]]
        if (s.includes('FROM orders') && s.includes('idempotency_key')) return [[]]
        if (s.includes('inventory_reservations')) return [[]]
        if (s.includes('FROM carts')) return [[{ id: 1, buyerId: 10 }]]
        if (s.includes('FROM cart_items')) return [[{ id: 1, cartId: 1, productId: 50, quantity: 1 }]]
        if (s.includes('addresses')) return [[{ id: 1, recipientName: 'Fictional Buyer', phone: '9876543210', line1: '12 Solar St', city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
        if (s.includes('FROM products')) {
          return [[{ id: 50, sellerId: 2, categoryId: 1, brandId: null, sku: 'FICT-1', slug: 'fict-1', title: 'Fictional Panel', pricePaise: 1180000, stockOnHand: 5, reservedQty: 0, status: 'approved', publishedAt: '2026-01-01', storeName: 'Fictional Solar', sellerStateCode: 'MH', sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, sellerCategoryApproved: 1 }]]
        }
        if (s.includes("setting_key = 'default_commission_bps'")) return [[]]
        if (s.includes('FROM seller_invoice_settings')) {
          return [[{ sellerId: 999, verificationStatus: 'approved', platformInvoiceAuthorized: 1 }]] // mismatched sellerId!
        }
        return [[]]
      }),
      execute: vi.fn(),
    }
    const mismatchPool = {
      getConnection: vi.fn(async () => mismatchConn),
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes("setting_key = 'gst.checkout_snapshots_enabled'")) return [[{ val: true }]]
        if (s.toLowerCase().includes('information_schema.tables') && s.includes('seller_order_tax_snapshots')) return [[{ tableName: 'seller_order_tax_snapshots' }]]
        if (s.toLowerCase().includes('information_schema.columns')) {
          return [[{ columnName: 'base_unit_price_excl_gst_paise' }, { columnName: 'taxable_value_paise' }, { columnName: 'total_gst_paise' }, { columnName: 'gross_line_total_paise' }]]
        }
        if (s.toLowerCase().includes('information_schema.tables')) return [Array.from({ length: 17 }, (_, i) => ({ tableName: `t${i}` }))]
        return mismatchConn.query(sql)
      }),
    }
    const svc = createCheckoutService(mismatchPool, { emailService: { enqueueEmail: vi.fn() } })
    await expect(
      svc.confirmCheckout(10, {
        addressId: 1,
        idempotencyKey: 'idem-mismatch-1',
        previewToken: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({ status: 403, code: 'cross_seller_data_mismatch' })
  })
})
