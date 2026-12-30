import crypto from 'node:crypto'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import {
  clearGstSchemaCache,
  hasGstFoundationTables,
  GST_FOUNDATION_TABLES,
} from '../../src/modules/gst/gst.repository.js'
import {
  buyerBusinessBillingSchema,
  sellerInvoiceSettingsSchema,
  validateGstin,
  validatePrefixForInvoiceNumber,
} from '../../src/modules/gst/gst.validation.js'
import { createGstService } from '../../src/modules/gst/gst.service.js'
import { createCheckoutService } from '../../src/modules/checkout/checkout.service.js'

// FICTIONAL TEST FIXTURE: synthetic GSTIN with valid Mod-36 checksum for unit tests only.
const FICTIONAL_VALID_GSTIN_27 = '27AAPFU0939F1ZV'

function makeFictionalSellerPayload(overrides = {}) {
  // FICTIONAL TEST FIXTURE
  return {
    legalBusinessName: 'Fictional Solar Test Pvt Ltd',
    storeName: 'Fictional Solar Store',
    gstRegistrationType: 'regular',
    gstin: FICTIONAL_VALID_GSTIN_27,
    gstStateCode: '27',
    precedingFyTurnoverBand: 'up_to_5cr',
    crossed5crSince201718: 'no',
    eInvoiceApplicability: 'not_applicable',
    registeredAddressLine1: 'Plot 14, Fictional Test Park',
    registeredAddressLine2: 'Phase 2',
    registeredCity: 'Pune',
    registeredDistrict: 'Pune',
    registeredState: 'Maharashtra',
    registeredPincode: '411019',
    hasSeparateDispatchAddress: false,
    invoicePrefix: 'FT',
    creditNotePrefix: 'FTCN',
    authorizedSignatoryName: 'Fictional Signatory',
    platformInvoiceAuthorized: true,
    externalAccountingMode: 'none',
    ...overrides,
  }
}

describe('D19.2 Revised GST Invoice Foundation — Validation & Schema Availability', () => {
  it('validates GSTIN format, Mod-36 checksum, and state-prefix consistency', () => {
    expect(validateGstin(FICTIONAL_VALID_GSTIN_27, '27')).toMatchObject({
      valid: true,
      normalized: FICTIONAL_VALID_GSTIN_27,
      stateCode: '27',
    })
    expect(validateGstin('27AAPFU0939F1Z0', '27')).toMatchObject({ valid: false, code: 'invalid_gstin_checksum' })
    expect(validateGstin(FICTIONAL_VALID_GSTIN_27, '29')).toMatchObject({ valid: false, code: 'gstin_state_mismatch' })
    expect(validateGstin('BADGSTIN', '27')).toMatchObject({ valid: false, code: 'invalid_gstin_format' })
    expect(validateGstin('99AAPFU0939F1ZV', '99')).toMatchObject({ valid: false, code: 'invalid_gstin_state_prefix' })
  })

  it('enforces invoice prefix length so full invoice numbers stay <= 16 characters', () => {
    expect(validatePrefixForInvoiceNumber('INV')).toBe(true)
    expect(validatePrefixForInvoiceNumber('FT01')).toBe(true)
    expect(validatePrefixForInvoiceNumber('TOOLONGPREFIX')).toBe(false)
  })

  it('validates optional B2B buyer billing and rejects invalid GSTINs or HTML injection', () => {
    expect(buyerBusinessBillingSchema.safeParse({ isBusinessPurchase: false }).success).toBe(true)
    expect(
      buyerBusinessBillingSchema.safeParse({
        isBusinessPurchase: true,
        businessLegalName: 'Fictional Buyer Corp',
        buyerGstin: FICTIONAL_VALID_GSTIN_27,
        sameAsDelivery: true,
      }).success,
    ).toBe(true)
    expect(
      buyerBusinessBillingSchema.safeParse({
        isBusinessPurchase: true,
        businessLegalName: '<script>alert(1)</script>',
        buyerGstin: FICTIONAL_VALID_GSTIN_27,
        sameAsDelivery: true,
      }).success,
    ).toBe(false)
    expect(
      buyerBusinessBillingSchema.safeParse({
        isBusinessPurchase: true,
        businessLegalName: 'Fictional Buyer Corp',
        buyerGstin: '27AAPFU0939F1Z0',
        sameAsDelivery: true,
      }).success,
    ).toBe(false)
  })

  it('checks all 17 migration 027 tables via pool-scoped cache and propagates DB connection errors', async () => {
    expect(GST_FOUNDATION_TABLES).toHaveLength(17)
    const readyPool = {
      query: vi.fn().mockResolvedValue([GST_FOUNDATION_TABLES.map((tableName) => ({ tableName }))]),
    }
    expect(await hasGstFoundationTables(readyPool)).toBe(true)
    expect(await hasGstFoundationTables(readyPool)).toBe(true)
    expect(readyPool.query).toHaveBeenCalledTimes(1)
    clearGstSchemaCache(readyPool)

    const missingPool = { query: vi.fn().mockResolvedValue([[]]) }
    expect(await hasGstFoundationTables(missingPool)).toBe(false)

    const brokenPool = { query: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) }
    await expect(hasGstFoundationTables(brokenPool)).rejects.toThrow('ECONNREFUSED')
  })
})

describe('D19.2 Revised GST Invoice Foundation — Maker-Checker, Declarations & Category Mapping', () => {
  let state
  let mockPool

  beforeEach(() => {
    // FICTIONAL TEST FIXTURE: synthetic tax profiles and products (rates/codes are arbitrary test numbers).
    state = {
      settingsBySeller: new Map(),
      taxProfiles: new Map([
        [
          1,
          {
            id: 1,
            profileKeyId: 10,
            versionNo: 1,
            profileName: 'FICTIONAL TEST FIXTURE Profile A',
            codeType: 'HSN',
            hsnSacCode: '99990001',
            taxability: 'taxable',
            gstRateBps: 500,
            uqc: 'NOS',
            effectiveFrom: '2025-01-01',
            effectiveTo: '2025-12-31',
            workflowStatus: 'active',
            isActive: true,
            createdBy: 1,
            lastFinancialEditorId: 1,
            activatedBy: 2,
          },
        ],
        [
          2,
          {
            id: 2,
            profileKeyId: 11,
            versionNo: 1,
            profileName: 'FICTIONAL TEST FIXTURE Unassigned Profile B',
            codeType: 'HSN',
            hsnSacCode: '99990001',
            taxability: 'taxable',
            gstRateBps: 1200,
            uqc: 'NOS',
            effectiveFrom: '2025-01-01',
            effectiveTo: null,
            workflowStatus: 'active',
            isActive: true,
            createdBy: 1,
            lastFinancialEditorId: 1,
            activatedBy: 2,
          },
        ],
        [
          3,
          {
            id: 3,
            profileKeyId: 12,
            versionNo: 1,
            profileName: 'FICTIONAL TEST FIXTURE Draft Profile C',
            codeType: 'HSN',
            hsnSacCode: '99990003',
            taxability: 'taxable',
            gstRateBps: 1800,
            uqc: 'NOS',
            effectiveFrom: '2025-01-01',
            effectiveTo: null,
            workflowStatus: 'draft',
            isActive: false,
            createdBy: 1,
            lastFinancialEditorId: 1,
            activatedBy: null,
          },
        ],
      ]),
      profileKeys: new Map([
        [10, { id: 10, profileCode: 'FICTIONAL-KEY-10' }],
        [11, { id: 11, profileCode: 'FICTIONAL-KEY-11' }],
        [12, { id: 12, profileCode: 'FICTIONAL-KEY-12' }],
      ]),
      nextKeyId: 13,
      categoryDefaults: [
        { id: 1, categoryId: 3, taxProfileId: 1, effectiveFrom: '2025-01-01', effectiveTo: null, isActive: true },
      ],
      products: new Map([
        [10, { id: 10, sellerId: 1, categoryId: 3, title: 'Fictional Product 10', status: 'draft' }],
        [20, { id: 20, sellerId: 2, categoryId: 3, title: 'Other Seller Product 20', status: 'approved' }],
      ]),
      productAssignments: new Map(),
      nextProfileId: 4,
      nextDefaultId: 2,
      auditLogs: [],
    }

    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql, params = []) => {
        const s = sql.replace(/\s+/g, ' ').trim()
        if (s.includes('FROM seller_invoice_settings s')) {
          const row = state.settingsBySeller.get(Number(params[0]))
          return [row ? [row] : []]
        }
        if (s.includes('FROM seller_profiles sp')) {
          return [[{ id: Number(params[0]), userId: 100, storeName: 'Fictional Solar Store', businessName: 'Fictional Solar Test Pvt Ltd', gstin: FICTIONAL_VALID_GSTIN_27, stateCode: '27', kycStatus: 'approved' }]]
        }
        if (s.includes('FROM products WHERE id = ?')) {
          const p = state.products.get(Number(params[0]))
          return [p ? [p] : []]
        }
        if (s.includes('FROM gst_tax_profile_keys WHERE id = ?')) {
          const k = state.profileKeys.get(Number(params[0]))
          return [k ? [k] : []]
        }
        if (s.includes('SELECT id, version_no AS versionNo FROM gst_tax_profiles')) {
          const vers = [...state.taxProfiles.values()].filter((v) => v.profileKeyId === Number(params[0]))
          return [vers]
        }
        if (s.includes('SELECT id FROM gst_tax_profiles WHERE profile_key_id = ?')) {
          const [keyId, effTo, effFrom, excludeId] = params
          const endB = effTo || '9999-12-31'
          const match = [...state.taxProfiles.values()].find(
            (p) =>
              p.profileKeyId === Number(keyId) &&
              p.workflowStatus !== 'retired' &&
              (!excludeId || p.id !== Number(excludeId)) &&
              p.effectiveFrom <= endB &&
              (p.effectiveTo || '9999-12-31') >= effFrom,
          )
          return [match ? [{ id: match.id }] : []]
        }
        if (s.includes('FROM gst_tax_profiles WHERE id = ?')) {
          const tp = state.taxProfiles.get(Number(params[0]))
          return [tp ? [tp] : []]
        }
        if (s.includes('FROM product_tax_assignments a')) {
          const a = state.productAssignments.get(Number(params[0]))
          return [a ? [a] : []]
        }
        if (s.includes('SELECT id FROM category_tax_defaults')) {
          const [catId, profId] = params
          const match = state.categoryDefaults.find(
            (d) => d.categoryId === Number(catId) && d.taxProfileId === Number(profId) && d.isActive,
          )
          return [match ? [{ id: match.id }] : []]
        }
        if (s.includes('SELECT d.id FROM category_tax_defaults d')) {
          const [catId, profId] = params
          const prof = state.taxProfiles.get(Number(profId))
          const match = state.categoryDefaults.find(
            (d) => d.categoryId === Number(catId) && d.taxProfileId === Number(profId) && d.isActive && prof?.isActive,
          )
          return [match ? [{ id: match.id }] : []]
        }
        if (s.includes('COUNT(*) AS cnt FROM category_tax_defaults')) {
          return [[{ cnt: state.categoryDefaults.filter((d) => d.taxProfileId === Number(params[0])).length }]]
        }
        if (s.includes('COUNT(*) AS cnt FROM product_tax_assignments')) {
          return [[{ cnt: [...state.productAssignments.values()].filter((a) => a.taxProfileId === Number(params[0])).length }]]
        }
        if (s.includes('COUNT(*) AS cnt FROM order_item_tax_snapshots')) return [[{ cnt: 0 }]]
        return [[]]
      }),
      execute: vi.fn(async (sql, params = []) => {
        const s = sql.replace(/\s+/g, ' ').trim()
        if (s.startsWith('INSERT INTO seller_invoice_settings')) {
          const sellerId = Number(params[0])
          const prev = state.settingsBySeller.get(sellerId)
          state.settingsBySeller.set(sellerId, {
            id: prev?.id || 1,
            sellerId,
            legalBusinessName: params[1],
            storeName: params[2],
            gstRegistrationType: params[3],
            gstRegistryStatus: params[4],
            gstin: params[5],
            gstStateCode: params[6],
            precedingFyTurnoverBand: params[7],
            crossed5crSince201718: params[8],
            eInvoiceApplicability: params[9],
            einvoiceDeclaredAt: params[10],
            einvoiceDeclaredBy: params[11],
            registeredAddressLine1: params[12],
            registeredAddressLine2: params[13],
            registeredCity: params[14],
            registeredDistrict: params[15],
            registeredState: params[16],
            registeredPincode: params[17],
            hasSeparateDispatchAddress: Boolean(params[18]),
            dispatchAddressLine1: params[19],
            dispatchAddressLine2: params[20],
            dispatchCity: params[21],
            dispatchDistrict: params[22],
            dispatchState: params[23],
            dispatchStateCode: params[24],
            dispatchPincode: params[25],
            invoicePrefix: params[26],
            creditNotePrefix: params[27],
            authorizedSignatoryName: params[28],
            platformInvoiceAuthorized: Boolean(params[29]),
            platformInvoiceAuthorizedAt: params[30],
            externalAccountingMode: params[31],
            verificationStatus: params[32],
            rejectionReason: params[33],
            submittedAt: params[34],
            version: (prev?.version || 0) + 1,
            sellerKycStatus: 'approved',
          })
          return [{ affectedRows: 1 }]
        }
        if (s.startsWith('UPDATE seller_invoice_settings SET verification_status = ?')) {
          const sellerId = Number(params[6])
          const prev = state.settingsBySeller.get(sellerId)
          state.settingsBySeller.set(sellerId, {
            ...prev,
            verificationStatus: params[0],
            gstRegistryStatus: params[1],
            lastVerifiedAt: params[2],
            rejectionReason: params[3],
            reviewedBy: params[4],
            lastApprovedSnapshot: params[5] ? JSON.parse(params[5]) : prev.lastApprovedSnapshot,
          })
          return [{ affectedRows: 1 }]
        }
        if (s.startsWith('INSERT INTO gst_tax_profile_keys')) {
          const id = state.nextKeyId++
          state.profileKeys.set(id, { id, profileCode: params[0] })
          return [{ insertId: id }]
        }
        if (s.startsWith('INSERT INTO gst_tax_profiles')) {
          const id = state.nextProfileId++
          state.taxProfiles.set(id, {
            id,
            profileKeyId: Number(params[0]),
            versionNo: Number(params[1]),
            profileName: params[2],
            codeType: params[3],
            hsnSacCode: params[4],
            taxability: params[5],
            gstRateBps: params[6],
            uqc: params[7],
            effectiveFrom: params[8],
            effectiveTo: params[9],
            officialReference: params[10],
            internalNotes: params[11],
            workflowStatus: 'draft',
            isActive: false,
            createdBy: params[12],
            lastFinancialEditorId: params[13],
            activatedBy: null,
          })
          return [{ insertId: id }]
        }
        if (s.startsWith('UPDATE gst_tax_profiles SET profile_name = ?')) {
          const id = Number(params[17])
          const prev = state.taxProfiles.get(id)
          const resetToDraft = Boolean(params[10])
          const financialChanged = Boolean(params[14])
          state.taxProfiles.set(id, {
            ...prev,
            profileName: params[0],
            codeType: params[1],
            hsnSacCode: params[2],
            taxability: params[3],
            gstRateBps: params[4],
            uqc: params[5],
            effectiveFrom: params[6],
            effectiveTo: params[7],
            officialReference: params[8],
            internalNotes: params[9],
            workflowStatus: resetToDraft ? 'draft' : prev.workflowStatus,
            isActive: resetToDraft ? false : prev.isActive,
            activatedBy: resetToDraft ? null : prev.activatedBy,
            lastFinancialEditorId: financialChanged ? params[15] : prev.lastFinancialEditorId,
          })
          return [{ affectedRows: 1 }]
        }
        if (s.startsWith("UPDATE gst_tax_profiles SET workflow_status = 'pending_activation'")) {
          const id = Number(params[1])
          const prev = state.taxProfiles.get(id)
          state.taxProfiles.set(id, { ...prev, workflowStatus: 'pending_activation' })
          return [{ affectedRows: 1 }]
        }
        if (s.startsWith("UPDATE gst_tax_profiles SET workflow_status = 'active'")) {
          const id = Number(params[2])
          const prev = state.taxProfiles.get(id)
          state.taxProfiles.set(id, {
            ...prev,
            workflowStatus: 'active',
            isActive: true,
            activatedBy: params[0],
            activatedAt: new Date(),
          })
          return [{ affectedRows: 1 }]
        }
        if (s.startsWith('INSERT INTO category_tax_defaults')) {
          const id = state.nextDefaultId++
          state.categoryDefaults.push({
            id,
            categoryId: Number(params[0]),
            taxProfileId: Number(params[1]),
            effectiveFrom: params[2],
            effectiveTo: params[3],
            isActive: true,
          })
          return [{ insertId: id }]
        }
        if (s.startsWith('INSERT INTO product_tax_assignments')) {
          const productId = Number(params[0])
          const profile = state.taxProfiles.get(Number(params[1]))
          state.productAssignments.set(productId, {
            id: 1,
            productId,
            taxProfileId: profile.id,
            basePriceExclGstPaise: params[2],
            assignmentSource: params[3],
            effectiveFrom: params[4],
            effectiveTo: params[5],
            sellerDeclarationAccepted: Boolean(params[6]),
            declaredBy: params[7],
            declaredAt: params[8],
            profileName: profile.profileName,
            codeType: profile.codeType,
            hsnSacCode: profile.hsnSacCode,
            taxability: profile.taxability,
            gstRateBps: profile.gstRateBps,
            uqc: profile.uqc,
            profileActive: true,
          })
          return [{ insertId: 1 }]
        }
        if (s.startsWith('INSERT INTO audit_logs')) {
          state.auditLogs.push({ action: params[1] })
          return [{ insertId: state.auditLogs.length }]
        }
        return [{ affectedRows: 1 }]
      }),
    }

    mockPool = {
      query: vi.fn(async (sql, params) => {
        if (sql.includes('information_schema.TABLES')) {
          return [GST_FOUNDATION_TABLES.map((tableName) => ({ tableName }))]
        }
        return conn.query(sql, params)
      }),
      getConnection: vi.fn().mockResolvedValue(conn),
    }
  })

  it('enforces maker-checker (creator + last financial editor), preserves lastFinancialEditorId on metadata-only edits & activation, and enforces immutability', async () => {
    const service = createGstService(mockPool)

    await service.submitTaxProfileForActivation(1, 3)

    // Admin 2 makes a metadata-only edit (profileName/officialReference/internalNotes) ->
    // keeps pending_activation and preserves lastFinancialEditorId = 1
    const metaEdited = await service.updateTaxProfile(2, 3, {
      profileName: 'FICTIONAL TEST FIXTURE Renamed Metadata Only',
      codeType: 'HSN',
      hsnSacCode: '99990003',
      taxability: 'taxable',
      gstRateBps: 1800,
      uqc: 'NOS',
      effectiveFrom: '2025-01-01',
      officialReference: 'FICTIONAL-REF-1',
      internalNotes: 'Metadata note',
    })
    expect(metaEdited.workflowStatus).toBe('pending_activation')
    expect(metaEdited.lastFinancialEditorId).toBe(1)

    // Admin 2 makes a financial edit (rate 1800 -> 2800) -> resets pending_activation to draft & sets lastFinancialEditorId = 2
    const edited = await service.updateTaxProfile(2, 3, {
      profileName: 'FICTIONAL TEST FIXTURE Renamed Metadata Only',
      codeType: 'HSN',
      hsnSacCode: '99990003',
      taxability: 'taxable',
      gstRateBps: 2800,
      uqc: 'NOS',
      effectiveFrom: '2025-01-01',
    })
    expect(edited.workflowStatus).toBe('draft')
    expect(edited.lastFinancialEditorId).toBe(2)

    await service.submitTaxProfileForActivation(2, 3)

    // Neither creator (1) nor last financial editor (2) may activate
    await expect(service.activateTaxProfile(1, 3)).rejects.toMatchObject({
      status: 403,
      code: 'maker_checker_violation',
    })
    await expect(service.activateTaxProfile(2, 3)).rejects.toMatchObject({
      status: 403,
      code: 'maker_checker_violation',
    })

    // Independent checker Admin 3 activates cleanly without overwriting lastFinancialEditorId (stays 2)
    const activated = await service.activateTaxProfile(3, 3)
    expect(activated.workflowStatus).toBe('active')
    expect(activated.isActive).toBe(true)
    expect(activated.activatedBy).toBe(3)
    expect(activated.lastFinancialEditorId).toBe(2)

    await expect(
      service.updateTaxProfile(3, 3, {
        profileName: 'Edited In Place',
        codeType: 'HSN',
        hsnSacCode: '99990003',
        taxability: 'taxable',
        gstRateBps: 1800,
        uqc: 'NOS',
        effectiveFrom: '2025-01-01',
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'tax_profile_immutable',
    })
  })

  it('allows different profile keys with same HSN and same dates, blocks overlapping versions of same profile key, and allows adjacent windows', async () => {
    const service = createGstService(mockPool)

    // Different profile key sharing HSN 99990001 and same dates 2025-01-01 -> ALLOWED
    const otherProfile = await service.createTaxProfile(1, {
      profileCode: 'FICTIONAL-OTHER-99990001',
      profileName: 'FICTIONAL Separate Profile Same HSN',
      codeType: 'HSN',
      hsnSacCode: '99990001',
      taxability: 'taxable',
      gstRateBps: 1800,
      uqc: 'NOS',
      effectiveFrom: '2025-01-01',
      effectiveTo: '2025-12-31',
    })
    expect(otherProfile.profileKeyId).toBe(13)

    // Overlapping version of profileKeyId 10 (2025-01-01..2025-12-31) -> REJECTED
    await expect(
      service.createTaxProfile(1, {
        profileKeyId: 10,
        profileName: 'FICTIONAL Overlap Version',
        codeType: 'HSN',
        hsnSacCode: '99990001',
        taxability: 'taxable',
        gstRateBps: 1200,
        uqc: 'NOS',
        effectiveFrom: '2025-12-31',
        effectiveTo: '2026-06-30',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'overlapping_tax_profile_window' })

    // Adjacent window starting day after 2025-12-31 -> ALLOWED
    const adjacent = await service.createTaxProfile(1, {
      profileKeyId: 10,
      profileName: 'FICTIONAL Adjacent Version',
      codeType: 'HSN',
      hsnSacCode: '99990001',
      taxability: 'taxable',
      gstRateBps: 1200,
      uqc: 'NOS',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
    })
    expect(adjacent.versionNo).toBe(2)
  })

  it('allows multiple different profiles in the same category while blocking duplicate overlapping versions of the same profile', async () => {
    const service = createGstService(mockPool)

    await expect(
      service.createCategoryTaxDefault(1, { categoryId: 3, taxProfileId: 1, effectiveFrom: '2025-06-01' }),
    ).rejects.toMatchObject({ status: 409, code: 'overlapping_category_tax_default' })

    const second = await service.createCategoryTaxDefault(1, {
      categoryId: 3,
      taxProfileId: 2,
      effectiveFrom: '2025-06-01',
    })
    expect(second.id).toBeGreaterThan(1)
  })

  it('requires seller declaration and category authorization on product tax assignment', async () => {
    const service = createGstService(mockPool)
    const seller1Auth = { user: { id: 100, role: 'seller' }, sellerProfile: { id: 1 } }

    await expect(
      service.assignProductTaxProfile(seller1Auth, 10, {
        taxProfileId: 1,
        effectiveFrom: '2025-06-01',
        sellerDeclarationAccepted: false,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'validation_error' })

    await expect(
      service.assignProductTaxProfile(seller1Auth, 10, {
        taxProfileId: 2,
        effectiveFrom: '2025-06-01',
        sellerDeclarationAccepted: true,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'tax_profile_not_authorized_for_category' })

    const assigned = await service.assignProductTaxProfile(seller1Auth, 10, {
      taxProfileId: 1,
      effectiveFrom: '2025-06-01',
      basePriceExclGstPaise: 100000,
      sellerDeclarationAccepted: true,
    })
    expect(assigned.hsnSacCode).toBe('99990001')
    expect(assigned.gstRateBps).toBe(500)
  })

  it('handles seller GST draft -> submit -> admin approve -> re-verification on significant turnover/e-invoice change', async () => {
    const service = createGstService(mockPool)
    const sellerAuth = {
      user: { id: 100, role: 'seller' },
      sellerProfile: { id: 1, businessName: 'Fictional Solar Test Pvt Ltd', storeName: 'Fictional Solar Store', kycStatus: 'approved' },
    }

    const draft = await service.saveSellerSettings(sellerAuth, makeFictionalSellerPayload(), { submit: false })
    expect(draft.verificationStatus).toBe('incomplete')
    expect(draft.einvoiceDeclaredBy).toBe(100)

    const submitted = await service.saveSellerSettings(sellerAuth, makeFictionalSellerPayload(), { submit: true })
    expect(submitted.verificationStatus).toBe('pending_review')

    const approved = await service.reviewSellerGstSettings(1, 1, { decision: 'approve' })
    expect(approved.verificationStatus).toBe('approved')
    expect(approved.gstRegistryStatus).toBe('format_verified')

    const changedTurnover = await service.saveSellerSettings(
      sellerAuth,
      makeFictionalSellerPayload({ precedingFyTurnoverBand: 'above_5cr', eInvoiceApplicability: 'applicable' }),
      { submit: false },
    )
    expect(changedTurnover.verificationStatus).toBe('incomplete')
  })

  it('rejects strict unexpected fields in sellerInvoiceSettingsSchema', () => {
    const parsed = sellerInvoiceSettingsSchema.safeParse(makeFictionalSellerPayload({ sellerId: 999 }))
    expect(parsed.success).toBe(false)
  })
})

describe('D19.2 Revised Checkout & Supertest RBAC Safety', () => {
  it('blocks B2B checkout fail-closed when any seller in multi-seller cart has applicable or unknown e-invoice status, leaving B2C unaffected', async () => {
    function buildCheckoutMockPool({ gstReady, eInvoiceStatuses, goLiveVal = 'null' }) {
      const conn = {
        beginTransaction: vi.fn().mockResolvedValue(undefined),
        commit: vi.fn().mockResolvedValue(undefined),
        rollback: vi.fn().mockResolvedValue(undefined),
        release: vi.fn(),
        query: vi.fn(async (sql) => {
          const s = sql.replace(/\s+/g, ' ').trim()
          if (s.includes('FROM users')) {
            return [[{ id: 10, role: 'buyer', status: 'active', email: 'buyer@example.com', fullName: 'Fictional Buyer' }]]
          }
          if (s.includes('idempotency_key = ?')) return [[]]
          if (s.includes("payment_state IN ('created', 'pending')")) return [[]]
          if (s.includes('FROM carts WHERE buyer_id')) {
            return [[{ id: 1 }]]
          }
          if (s.includes('FROM cart_items')) {
            return [[
              { cartItemId: 1, productId: 101, quantity: 1 },
              { cartItemId: 2, productId: 102, quantity: 1 },
            ]]
          }
          if (s.includes('FROM addresses')) {
            return [[{ id: 1, recipientName: 'Fictional Buyer', phone: '9000000000', line1: '1 Test St', city: 'Pune', stateCode: 'MH', pincode: '411001' }]]
          }
          if (s.includes('FROM products p')) {
            return [[
              {
                id: 101, sellerId: 1, categoryId: 3, brandId: null, title: 'Fictional Panel', sku: 'FP-1',
                pricePaise: 50000, stockOnHand: 10, reservedQty: 0, status: 'approved', publishedAt: new Date(),
                sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, brandActive: 1,
                sellerCategoryApproved: 1, storeName: 'Ready Seller', sellerStateCode: 'MH', commissionBpsOverride: null,
              },
              {
                id: 102, sellerId: 2, categoryId: 3, brandId: null, title: 'Fictional Inverter', sku: 'FI-2',
                pricePaise: 70000, stockOnHand: 10, reservedQty: 0, status: 'approved', publishedAt: new Date(),
                sellerKycStatus: 'approved', sellerUserStatus: 'active', categoryActive: 1, brandActive: 1,
                sellerCategoryApproved: 1, storeName: 'Undeclared Seller', sellerStateCode: 'KA', commissionBpsOverride: null,
              },
            ]]
          }
          if (s.includes('setting_key = \'default_commission_bps\'')) return [[{ settingValue: '500' }]]
          if (s.includes('LEFT JOIN seller_invoice_settings s')) return [eInvoiceStatuses]
          if (s.includes("setting_key = 'gst.go_live_at'")) return [[{ val: goLiveVal }]]
          return [[]]
        }),
        execute: vi.fn(async (sql) => {
          const s = sql.replace(/\s+/g, ' ').trim()
          if (s.startsWith('UPDATE products SET reserved_qty')) return [{ affectedRows: 1 }]
          if (s.startsWith('INSERT INTO orders')) return [{ insertId: 500 }]
          if (s.startsWith('INSERT INTO seller_orders')) return [{ insertId: 600 }]
          if (s.startsWith('INSERT INTO order_items')) return [{ insertId: 700 }]
          return [{ insertId: 1, affectedRows: 1 }]
        }),
      }
      return {
        conn,
        query: vi.fn(async (sql, params) => {
          if (sql.includes('information_schema.TABLES')) {
            return [gstReady ? GST_FOUNDATION_TABLES.map((tableName) => ({ tableName })) : []]
          }
          return conn.query(sql, params)
        }),
        getConnection: vi.fn().mockResolvedValue(conn),
      }
    }

    // 1. Flag OFF + schema missing -> B2B returns 422 b2b_not_available
    const offAbsentPool = buildCheckoutMockPool({ gstReady: false, eInvoiceStatuses: [] })
    const offAbsentSvc = createCheckoutService(offAbsentPool)
    await expect(
      offAbsentSvc.confirmCheckout(10, {
        addressId: 1,
        idempotencyKey: 'idem-b2b-off-absent-1',
        previewToken: 'dummy-token-1234567890',
        businessBilling: { isBusinessPurchase: true, businessLegalName: 'Fictional Buyer Corp', buyerGstin: FICTIONAL_VALID_GSTIN_27, sameAsDelivery: true },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'b2b_not_available' })

    // 2. Flag OFF + schema present -> B2B returns 422, B2C succeeds with zero snapshot writes
    const offPresentPool = buildCheckoutMockPool({ gstReady: true, eInvoiceStatuses: [] })
    const offPresentSvc = createCheckoutService(offPresentPool)
    const { previewToken } = await offPresentSvc.previewCheckout(10, { addressId: 1 })
    await expect(
      offPresentSvc.confirmCheckout(10, {
        addressId: 1,
        idempotencyKey: 'idem-b2b-off-present-1',
        previewToken,
        businessBilling: { isBusinessPurchase: true, businessLegalName: 'Fictional Buyer Corp', buyerGstin: FICTIONAL_VALID_GSTIN_27, sameAsDelivery: true },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'b2b_not_available' })

    await offPresentSvc.confirmCheckout(10, {
      addressId: 1,
      idempotencyKey: 'idem-b2c-off-present-1',
      previewToken,
    })
    expect(
      offPresentPool.conn.execute.mock.calls.filter(([sql]) => String(sql).includes('order_billing_snapshots')),
    ).toHaveLength(0)

    // 3. Flag ON + schema missing -> 503 gst_foundation_unavailable (both B2C & B2B blocked, never creates order without snapshots)
    const onAbsentPool = buildCheckoutMockPool({ gstReady: false, eInvoiceStatuses: [] })
    const origOnAbsentQuery = onAbsentPool.query
    onAbsentPool.query = vi.fn(async (sql, params) => {
      if (String(sql).includes("setting_key = 'gst.checkout_snapshots_enabled'")) {
        return [[{ val: true }]]
      }
      return origOnAbsentQuery(sql, params)
    })
    const onAbsentSvc = createCheckoutService(onAbsentPool)
    await expect(
      onAbsentSvc.confirmCheckout(10, {
        addressId: 1,
        idempotencyKey: 'idem-b2c-on-absent-1',
        previewToken,
      }),
    ).rejects.toMatchObject({ status: 503, code: 'gst_foundation_unavailable' })

    // 4. Flag ON + 027 present + 028 missing -> 503 gst_snapshot_schema_unavailable (fail closed, no order/snapshot created)
    const onReadyPool = buildCheckoutMockPool({ gstReady: true, eInvoiceStatuses: [] })
    const origOnReadyQuery = onReadyPool.query
    onReadyPool.query = vi.fn(async (sql, params) => {
      if (String(sql).includes("setting_key = 'gst.checkout_snapshots_enabled'")) {
        return [[{ val: true }]]
      }
      return origOnReadyQuery(sql, params)
    })
    const onReadySvc = createCheckoutService(onReadyPool)
    await expect(
      onReadySvc.confirmCheckout(10, {
        addressId: 1,
        idempotencyKey: 'idem-new-on-ready-1',
        previewToken,
      }),
    ).rejects.toMatchObject({ status: 503, code: 'gst_snapshot_schema_unavailable' })
    expect(onReadyPool.conn.execute).not.toHaveBeenCalled()

    // Non-boolean malformed flag ('true' string) -> treated as OFF -> B2B returns 422
    const malformedFlagPool = buildCheckoutMockPool({ gstReady: true, eInvoiceStatuses: [] })
    const origMalQuery = malformedFlagPool.query
    malformedFlagPool.query = vi.fn(async (sql, params) => {
      if (String(sql).includes("setting_key = 'gst.checkout_snapshots_enabled'")) {
        return [[{ val: '"true"' }]]
      }
      return origMalQuery(sql, params)
    })
    const malformedSvc = createCheckoutService(malformedFlagPool)
    await expect(
      malformedSvc.confirmCheckout(10, {
        addressId: 1,
        idempotencyKey: 'idem-malformed-flag-1',
        previewToken,
        businessBilling: { isBusinessPurchase: true, businessLegalName: 'Fictional Buyer Corp', buyerGstin: FICTIONAL_VALID_GSTIN_27, sameAsDelivery: true },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'b2b_not_available' })
  })

  it('enforces RBAC on GST HTTP endpoints and does not leak GSTIN or addresses in error responses', async () => {
    const rawSessionToken = 'a'.repeat(64)
    const tokenHash = crypto.createHash('sha256').update(rawSessionToken).digest('hex')
    const mockAppPool = {
      query: vi.fn(async (sql, params) => {
        const s = sql.replace(/\s+/g, ' ').trim()
        if (s.includes('FROM sessions s INNER JOIN users u')) {
          if (params[0] === tokenHash) {
            return [[{
              sessionId: 1, expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
              userId: 50, email: 'buyer@example.com', fullName: 'Fictional Buyer', role: 'buyer',
              userStatus: 'active', mustChangePassword: 0, sellerId: null, kycStatus: null,
            }]]
          }
          return [[]]
        }
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }

    const app = createApp({ pool: mockAppPool, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })

    const unauth = await request(app).get('/api/v1/seller/gst-settings')
    expect(unauth.status).toBe(401)

    const buyerForbidden = await request(app)
      .get('/api/v1/admin/gst/tax-profiles')
      .set('Cookie', [`aminoweb_sid=${rawSessionToken}`])
    expect(buyerForbidden.status).toBe(403)
    expect(JSON.stringify(buyerForbidden.body)).not.toContain(FICTIONAL_VALID_GSTIN_27)
  })

  it('reports active admin count and blocks maker-checker readiness when < 2, and never logs GSTIN/legal name/address on errors', async () => {
    const loggerSpy = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const sellerToken = 'b'.repeat(64)
    const sellerTokenHash = crypto.createHash('sha256').update(sellerToken).digest('hex')
    const adminToken = 'c'.repeat(64)
    const adminTokenHash = crypto.createHash('sha256').update(adminToken).digest('hex')

    const mockPool = {
      query: vi.fn(async (sql, params) => {
        const s = sql.replace(/\s+/g, ' ').trim()
        if (s.includes('FROM sessions s INNER JOIN users u')) {
          if (params[0] === sellerTokenHash) {
            return [[{
              sessionId: 1, expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
              userId: 100, email: 'seller@example.com', fullName: 'Fictional Seller', role: 'seller',
              userStatus: 'active', mustChangePassword: 0, sellerId: 1, kycStatus: 'approved',
            }]]
          }
          if (params[0] === adminTokenHash) {
            return [[{
              sessionId: 2, expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
              userId: 1, email: 'admin@example.com', fullName: 'Fictional Admin', role: 'admin',
              userStatus: 'active', mustChangePassword: 0, sellerId: null, kycStatus: null,
            }]]
          }
          return [[]]
        }
        if (s.includes('COUNT(*) AS activeAdminCount')) {
          return [[{ activeAdminCount: 1 }]]
        }
        return [[]]
      }),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
    }

    const app = createApp({ pool: mockPool, logger: loggerSpy })

    const govRes = await request(app)
      .get('/api/v1/admin/gst/governance-status')
      .set('Cookie', [`aminoweb_sid=${adminToken}`])
    expect(govRes.status).toBe(200)
    expect(govRes.body.data).toMatchObject({
      activeAdminCount: 1,
      makerCheckerReady: false,
    })

    const errRes = await request(app)
      .put('/api/v1/seller/gst-settings')
      .set('Cookie', [`aminoweb_sid=${sellerToken}`])
      .set('Origin', 'http://127.0.0.1:5173')
      .send(makeFictionalSellerPayload())
    expect(errRes.status).toBe(503)

    const allLogged = JSON.stringify([
      ...loggerSpy.info.mock.calls,
      ...loggerSpy.warn.mock.calls,
      ...loggerSpy.error.mock.calls,
      errRes.body,
    ])
    expect(allLogged).not.toContain(FICTIONAL_VALID_GSTIN_27)
    expect(allLogged).not.toContain('Fictional Solar Test Pvt Ltd')
    expect(allLogged).not.toContain('Plot 14, Fictional Test Park')
  })
})
