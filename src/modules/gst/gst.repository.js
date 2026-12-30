const GST_SCHEMA_CACHE_TTL_FALSE_MS = 10_000
const gstSchemaCache = new WeakMap()
const gst028SchemaCache = new WeakMap()

export const GST_FOUNDATION_TABLES = [
  'seller_invoice_settings',
  'gst_tax_profile_keys',
  'gst_tax_profiles',
  'category_tax_defaults',
  'product_tax_assignments',
  'order_billing_snapshots',
  'order_billing_snapshot_revisions',
  'order_item_tax_snapshots',
  'invoice_sequences',
  'invoices',
  'invoice_items',
  'invoice_tax_breakdowns',
  'gst_eway_bill_thresholds',
  'invoice_eway_bills',
  'credit_notes',
  'credit_note_items',
  'invoice_events',
]

/**
 * Pool-scoped schema availability check for migration 027.
 * Caches `true` per pool; caches `false` for 10s so applying 027 refreshes automatically.
 * Never swallows genuine DB connection errors.
 */
export async function hasGstFoundationTables(pool) {
  const cached = gstSchemaCache.get(pool)
  if (cached) {
    if (cached.value === true || Date.now() < cached.expiresAt) {
      return cached.value
    }
  }

  const placeholders = GST_FOUNDATION_TABLES.map(() => '?').join(', ')
  const [rows] = await pool.query(
    `SELECT TABLE_NAME AS tableName
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME IN (${placeholders})`,
    GST_FOUNDATION_TABLES,
  )
  const ready = Array.isArray(rows) && rows.length === GST_FOUNDATION_TABLES.length
  gstSchemaCache.set(pool, {
    value: ready,
    expiresAt: ready ? Number.POSITIVE_INFINITY : Date.now() + GST_SCHEMA_CACHE_TTL_FALSE_MS,
  })
  return ready
}

/**
 * Pool-scoped schema availability check for migration 028 (immutable financial & supplier snapshots).
 * Caches `true` per pool; caches `false` for 10s so applying 028 refreshes automatically.
 */
export async function hasGstSnapshotAmountsSchema(pool) {
  const cached = gst028SchemaCache.get(pool)
  if (cached) {
    if (cached.value === true || Date.now() < cached.expiresAt) {
      return cached.value
    }
  }

  const [tableRows] = await pool.query(
    `SELECT TABLE_NAME AS tableName
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'seller_order_tax_snapshots'`,
  )
  const [colRows] = await pool.query(
    `SELECT COLUMN_NAME AS columnName
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'order_item_tax_snapshots'
       AND COLUMN_NAME IN ('base_unit_price_excl_gst_paise', 'taxable_value_paise', 'total_gst_paise', 'gross_line_total_paise')`,
  )
  const ready = Array.isArray(tableRows) && tableRows.length === 1 && Array.isArray(colRows) && colRows.length === 4
  gst028SchemaCache.set(pool, {
    value: ready,
    expiresAt: ready ? Number.POSITIVE_INFINITY : Date.now() + GST_SCHEMA_CACHE_TTL_FALSE_MS,
  })
  return ready
}

function assertSafeSnapshotInt(val, label) {
  if (!Number.isSafeInteger(val) || val < 0) {
    const err = new Error(`Invalid or missing financial snapshot field: ${label}`)
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  return val
}

function assertValidItemTaxSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    const err = new Error('Financial snapshot is required for captured order item.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  const baseUnit = assertSafeSnapshotInt(snapshot.baseUnitPriceExclGstPaise, 'baseUnitPriceExclGstPaise')
  const discount = assertSafeSnapshotInt(snapshot.discountPaise, 'discountPaise')
  const taxable = assertSafeSnapshotInt(snapshot.taxableValuePaise, 'taxableValuePaise')
  const cgst = assertSafeSnapshotInt(snapshot.cgstPaise, 'cgstPaise')
  const sgst = assertSafeSnapshotInt(snapshot.sgstPaise, 'sgstPaise')
  const utgst = assertSafeSnapshotInt(snapshot.utgstPaise, 'utgstPaise')
  const igst = assertSafeSnapshotInt(snapshot.igstPaise, 'igstPaise')
  const totalGst = assertSafeSnapshotInt(snapshot.totalGstPaise, 'totalGstPaise')
  const gross = assertSafeSnapshotInt(snapshot.grossLineTotalPaise, 'grossLineTotalPaise')

  if (baseUnit <= 0 || !snapshot.calculationMethod || !snapshot.roundingPolicyVersion) {
    const err = new Error('Incomplete item financial snapshot metadata.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  if (cgst + sgst + utgst + igst !== totalGst || taxable + totalGst !== gross || discount < 0) {
    const err = new Error('Order item financial snapshot amounts do not reconcile.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  if (igst > 0 && (cgst > 0 || sgst > 0 || utgst > 0)) {
    const err = new Error('IGST cannot coexist with intra-state tax components.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  if (sgst > 0 && utgst > 0) {
    const err = new Error('SGST and UTGST cannot coexist on the same item.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
}

function assertValidSellerTaxSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.sellerId || !snapshot.orderId) {
    const err = new Error('Seller tax snapshot requires valid sellerId and orderId.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  const shipTaxable = assertSafeSnapshotInt(snapshot.shippingTaxablePaise, 'shippingTaxablePaise')
  const shipCgst = assertSafeSnapshotInt(snapshot.shippingCgstPaise, 'shippingCgstPaise')
  const shipSgst = assertSafeSnapshotInt(snapshot.shippingSgstPaise, 'shippingSgstPaise')
  const shipUtgst = assertSafeSnapshotInt(snapshot.shippingUtgstPaise, 'shippingUtgstPaise')
  const shipIgst = assertSafeSnapshotInt(snapshot.shippingIgstPaise, 'shippingIgstPaise')
  const shipTotal = assertSafeSnapshotInt(snapshot.shippingTotalGstPaise, 'shippingTotalGstPaise')
  const sellerTaxable = assertSafeSnapshotInt(snapshot.sellerTaxablePaise, 'sellerTaxablePaise')
  const sellerTotalGst = assertSafeSnapshotInt(snapshot.sellerTotalGstPaise, 'sellerTotalGstPaise')
  const sellerGross = assertSafeSnapshotInt(snapshot.sellerGrossTotalPaise, 'sellerGrossTotalPaise')

  if (!snapshot.calculationMethod || !snapshot.roundingPolicyVersion || !snapshot.placeOfSupplyStateCode) {
    const err = new Error('Incomplete seller financial snapshot metadata.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  if (
    shipCgst + shipSgst + shipUtgst + shipIgst !== shipTotal ||
    sellerTaxable + sellerTotalGst + shipTaxable + shipTotal !== sellerGross
  ) {
    const err = new Error('Seller order financial snapshot amounts do not reconcile.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  if (shipIgst > 0 && (shipCgst > 0 || shipSgst > 0 || shipUtgst > 0)) {
    const err = new Error('Shipping IGST cannot coexist with intra-state components.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
  if (shipSgst > 0 && shipUtgst > 0) {
    const err = new Error('Shipping SGST and UTGST cannot coexist.')
    err.status = 422
    err.code = 'incomplete_financial_snapshot'
    throw err
  }
}

export function clearGstSchemaCache(pool) {
  if (pool) {
    gstSchemaCache.delete(pool)
    gst028SchemaCache.delete(pool)
  }
}

function parseJsonField(val) {
  if (!val) return null
  if (typeof val === 'string') {
    try {
      return JSON.parse(val)
    } catch {
      return null
    }
  }
  return val
}

function mapSellerSettingsRow(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    sellerId: Number(row.sellerId),
    legalBusinessName: row.legalBusinessName,
    storeName: row.storeName,
    gstRegistrationType: row.gstRegistrationType,
    gstRegistryStatus: row.gstRegistryStatus,
    lastVerifiedAt: row.lastVerifiedAt || null,
    nextVerificationDueAt: row.nextVerificationDueAt || null,
    gstin: row.gstin,
    gstStateCode: row.gstStateCode,
    precedingFyTurnoverBand: row.precedingFyTurnoverBand || 'unknown',
    crossed5crSince201718: row.crossed5crSince201718 || 'unknown',
    eInvoiceApplicability: row.eInvoiceApplicability || 'unknown',
    einvoiceDeclaredAt: row.einvoiceDeclaredAt || null,
    einvoiceDeclaredBy: row.einvoiceDeclaredBy ? Number(row.einvoiceDeclaredBy) : null,
    registeredAddressLine1: row.registeredAddressLine1,
    registeredAddressLine2: row.registeredAddressLine2,
    registeredCity: row.registeredCity,
    registeredDistrict: row.registeredDistrict,
    registeredState: row.registeredState,
    registeredPincode: row.registeredPincode,
    hasSeparateDispatchAddress: Boolean(row.hasSeparateDispatchAddress),
    dispatchAddressLine1: row.dispatchAddressLine1,
    dispatchAddressLine2: row.dispatchAddressLine2,
    dispatchCity: row.dispatchCity,
    dispatchDistrict: row.dispatchDistrict,
    dispatchState: row.dispatchState,
    dispatchStateCode: row.dispatchStateCode,
    dispatchPincode: row.dispatchPincode,
    invoicePrefix: row.invoicePrefix,
    creditNotePrefix: row.creditNotePrefix,
    authorizedSignatoryName: row.authorizedSignatoryName,
    platformInvoiceAuthorized: Boolean(row.platformInvoiceAuthorized),
    platformInvoiceAuthorizedAt: row.platformInvoiceAuthorizedAt,
    externalAccountingMode: row.externalAccountingMode,
    verificationStatus: row.verificationStatus,
    rejectionReason: row.rejectionReason,
    submittedAt: row.submittedAt,
    reviewedBy: row.reviewedBy ? Number(row.reviewedBy) : null,
    reviewedAt: row.reviewedAt,
    lastApprovedSnapshot: parseJsonField(row.lastApprovedSnapshot),
    version: Number(row.version),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    sellerKycStatus: row.sellerKycStatus || null,
    sellerProfileBusinessName: row.sellerProfileBusinessName || null,
    sellerProfileStoreName: row.sellerProfileStoreName || null,
    sellerProfileGstin: row.sellerProfileGstin || null,
    sellerProfileStateCode: row.sellerProfileStateCode || null,
    sellerEmail: row.sellerEmail || null,
  }
}

function mapTaxProfileRow(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    profileKeyId: row.profileKeyId ? Number(row.profileKeyId) : null,
    versionNo: row.versionNo ? Number(row.versionNo) : 1,
    profileName: row.profileName,
    codeType: row.codeType,
    hsnSacCode: row.hsnSacCode,
    taxability: row.taxability,
    gstRateBps: Number(row.gstRateBps),
    gstRatePercent: Number(row.gstRateBps) / 100,
    uqc: row.uqc,
    effectiveFrom: row.effectiveFrom instanceof Date ? row.effectiveFrom.toISOString().slice(0, 10) : String(row.effectiveFrom).slice(0, 10),
    effectiveTo: row.effectiveTo
      ? row.effectiveTo instanceof Date
        ? row.effectiveTo.toISOString().slice(0, 10)
        : String(row.effectiveTo).slice(0, 10)
      : null,
    workflowStatus: row.workflowStatus || (row.isActive ? 'active' : 'draft'),
    isActive: Boolean(row.isActive),
    createdBy: row.createdBy ? Number(row.createdBy) : null,
    lastFinancialEditorId: row.lastFinancialEditorId ? Number(row.lastFinancialEditorId) : null,
    activatedBy: row.activatedBy ? Number(row.activatedBy) : null,
    activatedAt: row.activatedAt || null,
    officialReference: row.officialReference,
    internalNotes: row.internalNotes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function createGstRepository() {
  return {
    async findSellerProfileById(executor, sellerId) {
      const [[row]] = await executor.query(
        `SELECT sp.id, sp.user_id AS userId, sp.store_name AS storeName, sp.business_name AS businessName,
                sp.gstin, sp.state_code AS stateCode, sp.kyc_status AS kycStatus, sp.service_region AS serviceRegion
         FROM seller_profiles sp
         WHERE sp.id = ?
         LIMIT 1`,
        [sellerId],
      )
      return row || null
    },

    async findSellerInvoiceSettings(executor, sellerId, { forUpdate = false } = {}) {
      const lockClause = forUpdate ? ' FOR UPDATE' : ''
      const [[row]] = await executor.query(
        `SELECT s.id, s.seller_id AS sellerId, s.legal_business_name AS legalBusinessName, s.store_name AS storeName,
                s.gst_registration_type AS gstRegistrationType, s.gst_registry_status AS gstRegistryStatus,
                s.last_verified_at AS lastVerifiedAt, s.next_verification_due_at AS nextVerificationDueAt,
                s.gstin, s.gst_state_code AS gstStateCode,
                s.preceding_fy_turnover_band AS precedingFyTurnoverBand,
                s.crossed_5cr_since_2017_18 AS crossed5crSince201718,
                s.e_invoice_applicability AS eInvoiceApplicability,
                s.einvoice_declared_at AS einvoiceDeclaredAt, s.einvoice_declared_by AS einvoiceDeclaredBy,
                s.registered_address_line1 AS registeredAddressLine1, s.registered_address_line2 AS registeredAddressLine2,
                s.registered_city AS registeredCity, s.registered_district AS registeredDistrict,
                s.registered_state AS registeredState, s.registered_pincode AS registeredPincode,
                s.has_separate_dispatch_address AS hasSeparateDispatchAddress,
                s.dispatch_address_line1 AS dispatchAddressLine1, s.dispatch_address_line2 AS dispatchAddressLine2,
                s.dispatch_city AS dispatchCity, s.dispatch_district AS dispatchDistrict,
                s.dispatch_state AS dispatchState, s.dispatch_state_code AS dispatchStateCode,
                s.dispatch_pincode AS dispatchPincode,
                s.invoice_prefix AS invoicePrefix, s.credit_note_prefix AS creditNotePrefix,
                s.authorized_signatory_name AS authorizedSignatoryName,
                s.platform_invoice_authorized AS platformInvoiceAuthorized,
                s.platform_invoice_authorized_at AS platformInvoiceAuthorizedAt,
                s.external_accounting_mode AS externalAccountingMode,
                s.verification_status AS verificationStatus, s.rejection_reason AS rejectionReason,
                s.submitted_at AS submittedAt, s.reviewed_by AS reviewedBy, s.reviewed_at AS reviewedAt,
                s.last_approved_snapshot AS lastApprovedSnapshot, s.version,
                s.created_at AS createdAt, s.updated_at AS updatedAt,
                sp.kyc_status AS sellerKycStatus, sp.business_name AS sellerProfileBusinessName,
                sp.store_name AS sellerProfileStoreName, sp.gstin AS sellerProfileGstin,
                sp.state_code AS sellerProfileStateCode
         FROM seller_invoice_settings s
         INNER JOIN seller_profiles sp ON sp.id = s.seller_id
         WHERE s.seller_id = ?
         LIMIT 1${lockClause}`,
        [sellerId],
      )
      return mapSellerSettingsRow(row)
    },

    async upsertSellerInvoiceSettings(conn, sellerId, data) {
      await conn.execute(
        `INSERT INTO seller_invoice_settings (
           seller_id, legal_business_name, store_name, gst_registration_type, gst_registry_status,
           gstin, gst_state_code, preceding_fy_turnover_band, crossed_5cr_since_2017_18,
           e_invoice_applicability, einvoice_declared_at, einvoice_declared_by,
           registered_address_line1, registered_address_line2, registered_city,
           registered_district, registered_state, registered_pincode, has_separate_dispatch_address,
           dispatch_address_line1, dispatch_address_line2, dispatch_city, dispatch_district,
           dispatch_state, dispatch_state_code, dispatch_pincode, invoice_prefix, credit_note_prefix,
           authorized_signatory_name, platform_invoice_authorized, platform_invoice_authorized_at,
           external_accounting_mode, verification_status, rejection_reason,
           submitted_at, version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           legal_business_name = VALUES(legal_business_name),
           store_name = VALUES(store_name),
           gst_registration_type = VALUES(gst_registration_type),
           gst_registry_status = VALUES(gst_registry_status),
           gstin = VALUES(gstin),
           gst_state_code = VALUES(gst_state_code),
           preceding_fy_turnover_band = VALUES(preceding_fy_turnover_band),
           crossed_5cr_since_2017_18 = VALUES(crossed_5cr_since_2017_18),
           e_invoice_applicability = VALUES(e_invoice_applicability),
           einvoice_declared_at = VALUES(einvoice_declared_at),
           einvoice_declared_by = VALUES(einvoice_declared_by),
           registered_address_line1 = VALUES(registered_address_line1),
           registered_address_line2 = VALUES(registered_address_line2),
           registered_city = VALUES(registered_city),
           registered_district = VALUES(registered_district),
           registered_state = VALUES(registered_state),
           registered_pincode = VALUES(registered_pincode),
           has_separate_dispatch_address = VALUES(has_separate_dispatch_address),
           dispatch_address_line1 = VALUES(dispatch_address_line1),
           dispatch_address_line2 = VALUES(dispatch_address_line2),
           dispatch_city = VALUES(dispatch_city),
           dispatch_district = VALUES(dispatch_district),
           dispatch_state = VALUES(dispatch_state),
           dispatch_state_code = VALUES(dispatch_state_code),
           dispatch_pincode = VALUES(dispatch_pincode),
           invoice_prefix = VALUES(invoice_prefix),
           credit_note_prefix = VALUES(credit_note_prefix),
           authorized_signatory_name = VALUES(authorized_signatory_name),
           platform_invoice_authorized = VALUES(platform_invoice_authorized),
           platform_invoice_authorized_at = COALESCE(platform_invoice_authorized_at, VALUES(platform_invoice_authorized_at)),
           external_accounting_mode = VALUES(external_accounting_mode),
           verification_status = VALUES(verification_status),
           rejection_reason = VALUES(rejection_reason),
           submitted_at = VALUES(submitted_at),
           version = version + 1,
           updated_at = NOW(3)`,
        [
          sellerId,
          data.legalBusinessName,
          data.storeName,
          data.gstRegistrationType,
          data.gstRegistryStatus,
          data.gstin ?? null,
          data.gstStateCode ?? null,
          data.precedingFyTurnoverBand || 'unknown',
          data.crossed5crSince201718 || 'unknown',
          data.eInvoiceApplicability || 'unknown',
          data.einvoiceDeclaredAt ?? null,
          data.einvoiceDeclaredBy ?? null,
          data.registeredAddressLine1,
          data.registeredAddressLine2 ?? null,
          data.registeredCity,
          data.registeredDistrict ?? null,
          data.registeredState,
          data.registeredPincode,
          data.hasSeparateDispatchAddress ? 1 : 0,
          data.dispatchAddressLine1 ?? null,
          data.dispatchAddressLine2 ?? null,
          data.dispatchCity ?? null,
          data.dispatchDistrict ?? null,
          data.dispatchState ?? null,
          data.dispatchStateCode ?? null,
          data.dispatchPincode ?? null,
          data.invoicePrefix,
          data.creditNotePrefix,
          data.authorizedSignatoryName,
          data.platformInvoiceAuthorized ? 1 : 0,
          data.platformInvoiceAuthorized ? new Date() : null,
          data.externalAccountingMode,
          data.verificationStatus,
          data.rejectionReason ?? null,
          data.submittedAt ?? null,
        ],
      )
    },

    async updateSellerGstReview(conn, sellerId, { verificationStatus, gstRegistryStatus, lastVerifiedAt, rejectionReason, reviewedBy, lastApprovedSnapshot }) {
      await conn.execute(
        `UPDATE seller_invoice_settings
         SET verification_status = ?,
             gst_registry_status = ?,
             last_verified_at = COALESCE(?, last_verified_at),
             rejection_reason = ?,
             reviewed_by = ?,
             reviewed_at = NOW(3),
             last_approved_snapshot = COALESCE(?, last_approved_snapshot),
             version = version + 1,
             updated_at = NOW(3)
         WHERE seller_id = ?`,
        [
          verificationStatus,
          gstRegistryStatus,
          lastVerifiedAt ?? null,
          rejectionReason ?? null,
          reviewedBy,
          lastApprovedSnapshot ? JSON.stringify(lastApprovedSnapshot) : null,
          sellerId,
        ],
      )
    },

    async findSellerEInvoiceStatuses(executor, sellerIds) {
      if (!sellerIds.length) return []
      const placeholders = sellerIds.map(() => '?').join(', ')
      const [rows] = await executor.query(
        `SELECT sp.id AS sellerId, sp.store_name AS storeName,
                COALESCE(s.e_invoice_applicability, 'unknown') AS eInvoiceApplicability
         FROM seller_profiles sp
         LEFT JOIN seller_invoice_settings s ON s.seller_id = sp.id
         WHERE sp.id IN (${placeholders})`,
        sellerIds,
      )
      return rows.map((r) => ({
        sellerId: Number(r.sellerId),
        storeName: r.storeName,
        eInvoiceApplicability: r.eInvoiceApplicability || 'unknown',
      }))
    },

    async listSellerGstQueue(executor, { status = '', search = '', page = 1, pageSize = 20 } = {}) {
      const where = []
      const params = []
      if (status) {
        where.push('s.verification_status = ?')
        params.push(status)
      }
      if (search) {
        where.push('(s.legal_business_name LIKE ? OR s.store_name LIKE ? OR s.gstin LIKE ?)')
        const q = `%${search}%`
        params.push(q, q, q)
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const [[countRow]] = await executor.query(
        `SELECT COUNT(*) AS total FROM seller_invoice_settings s ${whereSql}`,
        params,
      )
      const offset = (page - 1) * pageSize
      const [rows] = await executor.query(
        `SELECT s.id, s.seller_id AS sellerId, s.legal_business_name AS legalBusinessName, s.store_name AS storeName,
                s.gst_registration_type AS gstRegistrationType, s.gst_registry_status AS gstRegistryStatus,
                s.gstin, s.gst_state_code AS gstStateCode,
                s.registered_city AS registeredCity, s.registered_state AS registeredState, s.registered_pincode AS registeredPincode,
                s.verification_status AS verificationStatus, s.rejection_reason AS rejectionReason,
                s.submitted_at AS submittedAt, s.reviewed_at AS reviewedAt, s.updated_at AS updatedAt,
                sp.kyc_status AS sellerKycStatus
         FROM seller_invoice_settings s
         INNER JOIN seller_profiles sp ON sp.id = s.seller_id
         ${whereSql}
         ORDER BY FIELD(s.verification_status, 'pending_review', 'rejected', 'incomplete', 'approved'), s.updated_at DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )
      return {
        items: rows.map((r) => ({
          id: Number(r.id),
          sellerId: Number(r.sellerId),
          legalBusinessName: r.legalBusinessName,
          storeName: r.storeName,
          gstRegistrationType: r.gstRegistrationType,
          gstRegistryStatus: r.gstRegistryStatus,
          gstin: r.gstin,
          gstStateCode: r.gstStateCode,
          registeredCity: r.registeredCity,
          registeredState: r.registeredState,
          registeredPincode: r.registeredPincode,
          verificationStatus: r.verificationStatus,
          rejectionReason: r.rejectionReason,
          submittedAt: r.submittedAt,
          reviewedAt: r.reviewedAt,
          updatedAt: r.updatedAt,
          sellerKycStatus: r.sellerKycStatus,
        })),
        total: Number(countRow?.total || 0),
        page,
        pageSize,
      }
    },

    // --- Tax Profiles ---
    async listTaxProfiles(executor, { activeOnly = false, search = '' } = {}) {
      const where = []
      const params = []
      if (activeOnly) {
        where.push('is_active = TRUE')
      }
      if (search) {
        where.push('(profile_name LIKE ? OR hsn_sac_code LIKE ?)')
        const q = `%${search}%`
        params.push(q, q)
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
      const [rows] = await executor.query(
        `SELECT id, profile_key_id AS profileKeyId, version_no AS versionNo,
                profile_name AS profileName, code_type AS codeType, hsn_sac_code AS hsnSacCode,
                taxability, gst_rate_bps AS gstRateBps, uqc, effective_from AS effectiveFrom,
                effective_to AS effectiveTo, workflow_status AS workflowStatus, is_active AS isActive,
                official_reference AS officialReference, internal_notes AS internalNotes,
                created_by AS createdBy, last_financial_editor_id AS lastFinancialEditorId,
                activated_by AS activatedBy, activated_at AS activatedAt,
                created_at AS createdAt, updated_at AS updatedAt
         FROM gst_tax_profiles
         ${whereSql}
         ORDER BY is_active DESC, profile_name ASC, effective_from DESC`,
        params,
      )
      return rows.map(mapTaxProfileRow)
    },

    async findTaxProfileById(executor, id) {
      const [[row]] = await executor.query(
        `SELECT id, profile_key_id AS profileKeyId, version_no AS versionNo,
                profile_name AS profileName, code_type AS codeType, hsn_sac_code AS hsnSacCode,
                taxability, gst_rate_bps AS gstRateBps, uqc, effective_from AS effectiveFrom,
                effective_to AS effectiveTo, workflow_status AS workflowStatus, is_active AS isActive,
                official_reference AS officialReference, internal_notes AS internalNotes,
                created_by AS createdBy, last_financial_editor_id AS lastFinancialEditorId,
                activated_by AS activatedBy, activated_at AS activatedAt,
                created_at AS createdAt, updated_at AS updatedAt
         FROM gst_tax_profiles
         WHERE id = ?
         LIMIT 1`,
        [id],
      )
      return mapTaxProfileRow(row)
    },

    async createTaxProfileKey(conn, data, actorId) {
      const code =
        data.profileCode ||
        `${data.codeType}-${data.hsnSacCode}-${Date.now().toString(36)}`.slice(0, 80)
      const [res] = await conn.execute(
        `INSERT INTO gst_tax_profile_keys (profile_code, profile_name, code_type, hsn_sac_code, created_by)
         VALUES (?, ?, ?, ?, ?)`,
        [code, data.profileName, data.codeType, data.hsnSacCode, actorId],
      )
      return res.insertId
    },

    async lockTaxProfileKey(conn, profileKeyId) {
      const [[row]] = await conn.query(
        `SELECT id, profile_code AS profileCode FROM gst_tax_profile_keys WHERE id = ? LIMIT 1 FOR UPDATE`,
        [profileKeyId],
      )
      return row || null
    },

    async lockTaxProfileVersionsByKey(conn, profileKeyId) {
      const [rows] = await conn.query(
        `SELECT id, version_no AS versionNo FROM gst_tax_profiles WHERE profile_key_id = ? ORDER BY id ASC FOR UPDATE`,
        [profileKeyId],
      )
      return rows
    },

    async createTaxProfile(conn, data, actorId) {
      const [res] = await conn.execute(
        `INSERT INTO gst_tax_profiles (
           profile_key_id, version_no, profile_name, code_type, hsn_sac_code, taxability, gst_rate_bps, uqc,
           effective_from, effective_to, workflow_status, is_active, official_reference, internal_notes,
           created_by, last_financial_editor_id, updated_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', FALSE, ?, ?, ?, ?, ?)`,
        [
          data.profileKeyId,
          data.versionNo || 1,
          data.profileName,
          data.codeType,
          data.hsnSacCode,
          data.taxability,
          data.gstRateBps,
          data.uqc,
          data.effectiveFrom,
          data.effectiveTo ?? null,
          data.officialReference ?? null,
          data.internalNotes ?? null,
          actorId,
          actorId,
          actorId,
        ],
      )
      return res.insertId
    },

    async updateTaxProfile(conn, id, data, actorId, { financialChanged = true, resetToDraft = false } = {}) {
      await conn.execute(
        `UPDATE gst_tax_profiles
         SET profile_name = ?, code_type = ?, hsn_sac_code = ?, taxability = ?, gst_rate_bps = ?, uqc = ?,
             effective_from = ?, effective_to = ?, official_reference = ?, internal_notes = ?,
             workflow_status = IF(?, 'draft', workflow_status),
             is_active = IF(?, FALSE, is_active),
             activated_by = IF(?, NULL, activated_by),
             activated_at = IF(?, NULL, activated_at),
             last_financial_editor_id = IF(?, ?, last_financial_editor_id),
             updated_by = ?, updated_at = NOW(3)
         WHERE id = ?`,
        [
          data.profileName,
          data.codeType,
          data.hsnSacCode,
          data.taxability,
          data.gstRateBps,
          data.uqc,
          data.effectiveFrom,
          data.effectiveTo ?? null,
          data.officialReference ?? null,
          data.internalNotes ?? null,
          resetToDraft ? 1 : 0,
          resetToDraft ? 1 : 0,
          resetToDraft ? 1 : 0,
          resetToDraft ? 1 : 0,
          financialChanged ? 1 : 0,
          actorId,
          actorId,
          id,
        ],
      )
    },

    async submitTaxProfileForActivation(conn, id, actorId) {
      await conn.execute(
        `UPDATE gst_tax_profiles
         SET workflow_status = 'pending_activation',
             updated_by = ?,
             updated_at = NOW(3)
         WHERE id = ?`,
        [actorId, id],
      )
    },

    async activateTaxProfile(conn, id, checkerAdminId) {
      await conn.execute(
        `UPDATE gst_tax_profiles
         SET workflow_status = 'active',
             is_active = TRUE,
             activated_by = ?,
             activated_at = NOW(3),
             updated_by = ?,
             updated_at = NOW(3)
         WHERE id = ?`,
        [checkerAdminId, checkerAdminId, id],
      )
    },

    async retireTaxProfile(conn, id, adminUserId) {
      await conn.execute(
        `UPDATE gst_tax_profiles
         SET workflow_status = 'retired',
             is_active = FALSE,
             retired_by = ?,
             retired_at = NOW(3),
             updated_by = ?,
             updated_at = NOW(3)
         WHERE id = ?`,
        [adminUserId, adminUserId, id],
      )
    },

    async countActiveProductAssignmentsForProfile(executor, profileId) {
      const [[row]] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM product_tax_assignments pta
         INNER JOIN products p ON p.id = pta.product_id
         WHERE pta.tax_profile_id = ?
           AND pta.is_active = TRUE
           AND p.status IN ('draft', 'pending_review', 'approved')`,
        [profileId],
      )
      return Number(row?.cnt || 0)
    },

    async countActiveCategoryDefaultsForProfile(executor, profileId) {
      const [[row]] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM category_tax_defaults
         WHERE tax_profile_id = ?
           AND is_active = TRUE`,
        [profileId],
      )
      return Number(row?.cnt || 0)
    },

    async countTaxProfileReferences(executor, id) {
      const [[catRef]] = await executor.query(
        'SELECT COUNT(*) AS cnt FROM category_tax_defaults WHERE tax_profile_id = ?',
        [id],
      )
      const [[prodRef]] = await executor.query(
        'SELECT COUNT(*) AS cnt FROM product_tax_assignments WHERE tax_profile_id = ?',
        [id],
      )
      const [[orderRef]] = await executor.query(
        'SELECT COUNT(*) AS cnt FROM order_item_tax_snapshots WHERE tax_profile_id = ?',
        [id],
      )
      return Number(catRef?.cnt || 0) + Number(prodRef?.cnt || 0) + Number(orderRef?.cnt || 0)
    },

    async deleteTaxProfile(conn, id) {
      await conn.execute('DELETE FROM gst_tax_profiles WHERE id = ?', [id])
    },

    // --- Category Tax Defaults ---
    async listCategoryTaxDefaults(executor) {
      const [rows] = await executor.query(
        `SELECT d.id, d.category_id AS categoryId, c.name AS categoryName, c.slug AS categorySlug,
                d.tax_profile_id AS taxProfileId, p.profile_name AS profileName,
                p.code_type AS codeType, p.hsn_sac_code AS hsnSacCode, p.gst_rate_bps AS gstRateBps,
                p.uqc, d.effective_from AS effectiveFrom, d.effective_to AS effectiveTo,
                d.is_active AS isActive, d.notes
         FROM category_tax_defaults d
         INNER JOIN categories c ON c.id = d.category_id
         INNER JOIN gst_tax_profiles p ON p.id = d.tax_profile_id
         WHERE d.is_active = TRUE
         ORDER BY c.name ASC, d.effective_from DESC`,
      )
      return rows.map((r) => ({
        id: Number(r.id),
        categoryId: Number(r.categoryId),
        categoryName: r.categoryName,
        categorySlug: r.categorySlug,
        taxProfileId: Number(r.taxProfileId),
        profileName: r.profileName,
        codeType: r.codeType,
        hsnSacCode: r.hsnSacCode,
        gstRateBps: Number(r.gstRateBps),
        gstRatePercent: Number(r.gstRateBps) / 100,
        uqc: r.uqc,
        effectiveFrom: r.effectiveFrom instanceof Date ? r.effectiveFrom.toISOString().slice(0, 10) : String(r.effectiveFrom).slice(0, 10),
        effectiveTo: r.effectiveTo
          ? r.effectiveTo instanceof Date
            ? r.effectiveTo.toISOString().slice(0, 10)
            : String(r.effectiveTo).slice(0, 10)
          : null,
        isActive: Boolean(r.isActive),
        notes: r.notes,
      }))
    },

    async findOverlappingCategoryDefault(executor, { categoryId, taxProfileId, effectiveFrom, effectiveTo }) {
      const [[row]] = await executor.query(
        `SELECT id FROM category_tax_defaults
         WHERE category_id = ?
           AND tax_profile_id = ?
           AND is_active = TRUE
           AND effective_from <= COALESCE(?, '9999-12-31')
           AND COALESCE(effective_to, '9999-12-31') >= ?
         LIMIT 1`,
        [categoryId, taxProfileId, effectiveTo ?? null, effectiveFrom],
      )
      return row || null
    },

    async isTaxProfileAuthorizedForCategory(executor, categoryId, taxProfileId, onDate = null) {
      const refDate = onDate || new Date().toISOString().slice(0, 10)
      const [[row]] = await executor.query(
        `SELECT d.id FROM category_tax_defaults d
         INNER JOIN gst_tax_profiles p ON p.id = d.tax_profile_id
         WHERE d.category_id = ?
           AND d.tax_profile_id = ?
           AND d.is_active = TRUE
           AND p.is_active = TRUE
           AND d.effective_from <= ?
           AND (d.effective_to IS NULL OR d.effective_to >= ?)
         LIMIT 1`,
        [categoryId, taxProfileId, refDate, refDate],
      )
      return Boolean(row)
    },

    async createCategoryTaxDefault(conn, data, actorId) {
      const [res] = await conn.execute(
        `INSERT INTO category_tax_defaults (category_id, tax_profile_id, effective_from, effective_to, is_active, notes, created_by)
         VALUES (?, ?, ?, ?, TRUE, ?, ?)`,
        [data.categoryId, data.taxProfileId, data.effectiveFrom, data.effectiveTo ?? null, data.notes ?? null, actorId],
      )
      return res.insertId
    },

    async deactivateCategoryTaxDefault(conn, id) {
      const [res] = await conn.execute(
        `UPDATE category_tax_defaults SET is_active = FALSE, updated_at = NOW(3) WHERE id = ?`,
        [id],
      )
      return res.affectedRows > 0
    },

    // --- Product Tax Assignment ---
    async findProductForSeller(executor, productId) {
      const [[row]] = await executor.query(
        `SELECT id, seller_id AS sellerId, category_id AS categoryId, title, status
         FROM products WHERE id = ? LIMIT 1`,
        [productId],
      )
      return row || null
    },

    async findActiveProductTaxAssignment(executor, productId, onDate = null) {
      const refDate = onDate || new Date().toISOString().slice(0, 10)
      const [[row]] = await executor.query(
        `SELECT a.id, a.product_id AS productId, a.tax_profile_id AS taxProfileId,
                a.base_price_excl_gst_paise AS basePriceExclGstPaise,
                a.assignment_source AS assignmentSource, a.effective_from AS effectiveFrom, a.effective_to AS effectiveTo,
                p.profile_name AS profileName, p.code_type AS codeType, p.hsn_sac_code AS hsnSacCode,
                p.taxability, p.gst_rate_bps AS gstRateBps, p.uqc,
                p.workflow_status AS workflowStatus, p.is_active AS profileActive
         FROM product_tax_assignments a
         INNER JOIN gst_tax_profiles p ON p.id = a.tax_profile_id
         WHERE a.product_id = ?
           AND a.is_active = TRUE
           AND p.is_active = TRUE
           AND p.workflow_status = 'active'
           AND a.effective_from <= ?
           AND (a.effective_to IS NULL OR a.effective_to >= ?)
           AND p.effective_from <= ?
           AND (p.effective_to IS NULL OR p.effective_to >= ?)
         ORDER BY a.effective_from DESC, a.id DESC
         LIMIT 1`,
        [productId, refDate, refDate, refDate, refDate],
      )
      if (!row) return null
      return {
        id: Number(row.id),
        productId: Number(row.productId),
        taxProfileId: Number(row.taxProfileId),
        basePriceExclGstPaise:
          row.basePriceExclGstPaise !== null && row.basePriceExclGstPaise !== undefined
            ? Number(row.basePriceExclGstPaise)
            : null,
        assignmentSource: row.assignmentSource,
        effectiveFrom: row.effectiveFrom instanceof Date ? row.effectiveFrom.toISOString().slice(0, 10) : String(row.effectiveFrom).slice(0, 10),
        effectiveTo: row.effectiveTo
          ? row.effectiveTo instanceof Date
            ? row.effectiveTo.toISOString().slice(0, 10)
            : String(row.effectiveTo).slice(0, 10)
          : null,
        profileName: row.profileName,
        codeType: row.codeType,
        hsnSacCode: row.hsnSacCode,
        taxability: row.taxability,
        gstRateBps: Number(row.gstRateBps),
        gstRatePercent: Number(row.gstRateBps) / 100,
        uqc: row.uqc,
      }
    },

    async findSuggestedCategoryTaxDefault(executor, categoryId, onDate = null) {
      const refDate = onDate || new Date().toISOString().slice(0, 10)
      const [[row]] = await executor.query(
        `SELECT d.id, d.category_id AS categoryId, d.tax_profile_id AS taxProfileId,
                p.profile_name AS profileName, p.code_type AS codeType, p.hsn_sac_code AS hsnSacCode,
                p.taxability, p.gst_rate_bps AS gstRateBps, p.uqc
         FROM category_tax_defaults d
         INNER JOIN gst_tax_profiles p ON p.id = d.tax_profile_id
         WHERE d.category_id = ?
           AND d.is_active = TRUE
           AND p.is_active = TRUE
           AND d.effective_from <= ?
           AND (d.effective_to IS NULL OR d.effective_to >= ?)
         ORDER BY d.effective_from DESC, d.id DESC
         LIMIT 1`,
        [categoryId, refDate, refDate],
      )
      if (!row) return null
      return {
        taxProfileId: Number(row.taxProfileId),
        profileName: row.profileName,
        codeType: row.codeType,
        hsnSacCode: row.hsnSacCode,
        taxability: row.taxability,
        gstRateBps: Number(row.gstRateBps),
        gstRatePercent: Number(row.gstRateBps) / 100,
        uqc: row.uqc,
      }
    },

    async replaceProductTaxAssignment(conn, { productId, taxProfileId, basePriceExclGstPaise = null, assignmentSource, effectiveFrom, effectiveTo, sellerDeclarationAccepted = false, declaredBy = null, assignedBy }) {
      await conn.execute(
        `UPDATE product_tax_assignments
         SET is_active = FALSE, updated_at = NOW(3)
         WHERE product_id = ? AND is_active = TRUE`,
        [productId],
      )
      const [res] = await conn.execute(
        `INSERT INTO product_tax_assignments (
           product_id, tax_profile_id, base_price_excl_gst_paise, assignment_source, effective_from, effective_to, is_active,
           seller_declaration_accepted, declared_by, declared_at, assigned_by
         ) VALUES (?, ?, ?, ?, ?, ?, TRUE, ?, ?, ?, ?)`,
        [
          productId,
          taxProfileId,
          basePriceExclGstPaise,
          assignmentSource,
          effectiveFrom,
          effectiveTo ?? null,
          sellerDeclarationAccepted ? 1 : 0,
          declaredBy,
          sellerDeclarationAccepted ? new Date() : null,
          assignedBy,
        ],
      )
      return res.insertId
    },

    // --- Checkout Snapshots ---
    async insertOrderBillingSnapshot(conn, orderId, snapshot) {
      await conn.execute(
        `INSERT INTO order_billing_snapshots (
           order_id, billing_type, business_legal_name, buyer_gstin, billing_recipient_name,
           billing_phone, billing_address_line1, billing_address_line2, billing_city,
           billing_state_code, billing_pincode, same_as_delivery
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = id`,
        [
          orderId,
          snapshot.billingType,
          snapshot.businessLegalName ?? null,
          snapshot.buyerGstin ?? null,
          snapshot.billingRecipientName,
          snapshot.billingPhone ?? null,
          snapshot.billingAddressLine1,
          snapshot.billingAddressLine2 ?? null,
          snapshot.billingCity,
          snapshot.billingStateCode,
          snapshot.billingPincode,
          snapshot.sameAsDelivery ? 1 : 0,
        ],
      )
    },

    async insertOrderItemTaxSnapshot(conn, orderItemId, snapshot) {
      assertValidItemTaxSnapshot(snapshot)
      await conn.execute(
        `INSERT INTO order_item_tax_snapshots (
           order_item_id, tax_profile_id, hsn_sac_code, code_type, taxability,
           gst_rate_bps, uqc, base_unit_price_excl_gst_paise, discount_paise,
           taxable_value_paise, cgst_paise, sgst_paise, utgst_paise, igst_paise,
           total_gst_paise, gross_line_total_paise, calculation_method, rounding_policy_version,
           tax_inclusive, snapshot_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?)`,
        [
          orderItemId,
          snapshot ? snapshot.taxProfileId : null,
          snapshot ? snapshot.hsnSacCode : null,
          snapshot ? snapshot.codeType : null,
          snapshot ? snapshot.taxability : null,
          snapshot ? snapshot.gstRateBps : null,
          snapshot ? snapshot.uqc : null,
          snapshot ? snapshot.baseUnitPriceExclGstPaise : null,
          snapshot ? snapshot.discountPaise : null,
          snapshot ? snapshot.taxableValuePaise : null,
          snapshot ? snapshot.cgstPaise : null,
          snapshot ? snapshot.sgstPaise : null,
          snapshot ? snapshot.utgstPaise : null,
          snapshot ? snapshot.igstPaise : null,
          snapshot ? snapshot.totalGstPaise : null,
          snapshot ? snapshot.grossLineTotalPaise : null,
          snapshot ? snapshot.calculationMethod : null,
          snapshot ? snapshot.roundingPolicyVersion : null,
          snapshot ? 'captured' : 'incomplete',
        ],
      )
    },

    async insertSellerOrderTaxSnapshot(conn, sellerOrderId, snapshot) {
      assertValidSellerTaxSnapshot(snapshot)
      await conn.execute(
        `INSERT INTO seller_order_tax_snapshots (
           seller_order_id, order_id, seller_id,
           supplier_gstin, supplier_legal_name, supplier_store_name,
           gst_registration_type, supplier_gst_state_code,
           registered_address_snapshot, dispatch_address_snapshot,
           place_of_supply_state_code, pos_determination_method,
           billing_type, supply_type, tax_treatment,
           shipping_taxable_paise, shipping_gst_rate_bps,
           shipping_cgst_paise, shipping_sgst_paise, shipping_utgst_paise, shipping_igst_paise,
           shipping_total_gst_paise,
           seller_taxable_paise, seller_total_gst_paise, seller_gross_total_paise,
           calculation_method, rounding_policy_version, revision_no
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sellerOrderId,
          snapshot.orderId,
          snapshot.sellerId,
          snapshot.supplierGstin ?? null,
          snapshot.supplierLegalName,
          snapshot.supplierStoreName,
          snapshot.gstRegistrationType,
          snapshot.supplierGstStateCode,
          JSON.stringify(snapshot.registeredAddressSnapshot),
          snapshot.dispatchAddressSnapshot ? JSON.stringify(snapshot.dispatchAddressSnapshot) : null,
          snapshot.placeOfSupplyStateCode,
          snapshot.posDeterminationMethod,
          snapshot.billingType,
          snapshot.supplyType,
          snapshot.taxTreatment || 'regular_goods',
          snapshot.shippingTaxablePaise,
          snapshot.shippingGstRateBps,
          snapshot.shippingCgstPaise,
          snapshot.shippingSgstPaise,
          snapshot.shippingUtgstPaise,
          snapshot.shippingIgstPaise,
          snapshot.shippingTotalGstPaise,
          snapshot.sellerTaxablePaise,
          snapshot.sellerTotalGstPaise,
          snapshot.sellerGrossTotalPaise,
          snapshot.calculationMethod,
          snapshot.roundingPolicyVersion,
          snapshot.revisionNo || 1,
        ],
      )
    },

    async findOrderFinancialSnapshots(executor, orderId) {
      const billingSnapshot = await this.findOrderBillingSnapshot(executor, orderId)
      const [sellerSnapshots] = await executor.query(
        `SELECT id, seller_order_id AS sellerOrderId, order_id AS orderId, seller_id AS sellerId,
                supplier_gstin AS supplierGstin, supplier_legal_name AS supplierLegalName,
                supplier_store_name AS supplierStoreName, gst_registration_type AS gstRegistrationType,
                supplier_gst_state_code AS supplierGstStateCode,
                registered_address_snapshot AS registeredAddressSnapshot,
                dispatch_address_snapshot AS dispatchAddressSnapshot,
                place_of_supply_state_code AS placeOfSupplyStateCode,
                pos_determination_method AS posDeterminationMethod,
                billing_type AS billingType, supply_type AS supplyType, tax_treatment AS taxTreatment,
                shipping_taxable_paise AS shippingTaxablePaise, shipping_gst_rate_bps AS shippingGstRateBps,
                shipping_cgst_paise AS shippingCgstPaise, shipping_sgst_paise AS shippingSgstPaise,
                shipping_utgst_paise AS shippingUtgstPaise, shipping_igst_paise AS shippingIgstPaise,
                shipping_total_gst_paise AS shippingTotalGstPaise,
                seller_taxable_paise AS sellerTaxablePaise, seller_total_gst_paise AS sellerTotalGstPaise,
                seller_gross_total_paise AS sellerGrossTotalPaise,
                calculation_method AS calculationMethod, rounding_policy_version AS roundingPolicyVersion,
                revision_no AS revisionNo, created_at AS createdAt
         FROM seller_order_tax_snapshots
         WHERE order_id = ?
         ORDER BY seller_id ASC`,
        [orderId],
      )
      const [itemSnapshots] = await executor.query(
        `SELECT oits.id, oits.order_item_id AS orderItemId, oi.seller_order_id AS sellerOrderId,
                oi.product_id AS productId, oi.title_snapshot AS titleSnapshot, oi.sku_snapshot AS skuSnapshot,
                oi.quantity, oi.unit_price_paise AS unitPricePaise, oi.line_total_paise AS lineTotalPaise,
                oits.tax_profile_id AS taxProfileId, oits.hsn_sac_code AS hsnSacCode,
                oits.code_type AS codeType, oits.taxability, oits.gst_rate_bps AS gstRateBps, oits.uqc,
                oits.base_unit_price_excl_gst_paise AS baseUnitPriceExclGstPaise,
                oits.discount_paise AS discountPaise, oits.taxable_value_paise AS taxableValuePaise,
                oits.cgst_paise AS cgstPaise, oits.sgst_paise AS sgstPaise,
                oits.utgst_paise AS utgstPaise, oits.igst_paise AS igstPaise,
                oits.total_gst_paise AS totalGstPaise, oits.gross_line_total_paise AS grossLineTotalPaise,
                oits.calculation_method AS calculationMethod, oits.rounding_policy_version AS roundingPolicyVersion,
                oits.snapshot_status AS snapshotStatus
         FROM order_item_tax_snapshots oits
         INNER JOIN order_items oi ON oi.id = oits.order_item_id
         INNER JOIN seller_orders so ON so.id = oi.seller_order_id
         WHERE so.order_id = ?
         ORDER BY oi.seller_order_id ASC, oi.id ASC`,
        [orderId],
      )
      return { billingSnapshot, sellerSnapshots, itemSnapshots }
    },

    async findOrderBillingSnapshot(executor, orderId) {
      const [[row]] = await executor.query(
        `SELECT id, order_id AS orderId, billing_type AS billingType, business_legal_name AS businessLegalName,
                buyer_gstin AS buyerGstin, billing_recipient_name AS billingRecipientName,
                billing_phone AS billingPhone, billing_address_line1 AS billingAddressLine1,
                billing_address_line2 AS billingAddressLine2, billing_city AS billingCity,
                billing_state_code AS billingStateCode, billing_pincode AS billingPincode,
                same_as_delivery AS sameAsDelivery, created_at AS createdAt
         FROM order_billing_snapshots
         WHERE order_id = ?
         LIMIT 1`,
        [orderId],
      )
      if (!row) return null
      return {
        ...row,
        id: Number(row.id),
        orderId: Number(row.orderId),
        sameAsDelivery: Boolean(row.sameAsDelivery),
      }
    },

    async findOverlappingTaxProfileVersion(executor, { profileKeyId, effectiveFrom, effectiveTo, excludeId = null }) {
      const excludeClause = excludeId ? 'AND id <> ?' : ''
      const params = [profileKeyId, effectiveTo ?? null, effectiveFrom]
      if (excludeId) params.push(excludeId)
      const [[row]] = await executor.query(
        `SELECT id FROM gst_tax_profiles
         WHERE profile_key_id = ?
           AND workflow_status <> 'retired'
           AND effective_from <= COALESCE(?, '9999-12-31')
           AND COALESCE(effective_to, '9999-12-31') >= ?
           ${excludeClause}
         ORDER BY id ASC
         LIMIT 1
         FOR UPDATE`,
        params,
      )
      return row || null
    },

    async countActiveAdmins(executor) {
      const [[row]] = await executor.query(
        `SELECT COUNT(*) AS activeAdminCount FROM users WHERE role = 'admin' AND status = 'active'`,
      )
      return Number(row?.activeAdminCount || 0)
    },

    async isCheckoutSnapshotsEnabled(executor) {
      try {
        const [[row]] = await executor.query(
          `SELECT setting_value AS val FROM settings WHERE setting_key = 'gst.checkout_snapshots_enabled' LIMIT 1`,
        )
        if (!row) return false
        const parsed = typeof row.val === 'string' ? JSON.parse(row.val) : row.val
        return parsed === true
      } catch {
        return false
      }
    },

    async hasSellerLogoColumns(executor) {
      if (sellerLogoSchemaCache === true) return true
      const [[row]] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'seller_invoice_settings'
           AND COLUMN_NAME IN ('logo_object_key', 'logo_sha256')`,
      )
      const ready = Number(row?.cnt || 0) >= 2
      if (ready) sellerLogoSchemaCache = true
      return ready
    },

    async findSellerLogoMetadata(executor, sellerId) {
      const ready = await this.hasSellerLogoColumns(executor)
      if (!ready) return { logoSupported: false, logoObjectKey: null, logoSha256: null }
      const [[row]] = await executor.query(
        `SELECT logo_object_key AS logoObjectKey, logo_sha256 AS logoSha256
         FROM seller_invoice_settings
         WHERE seller_id = ?
         LIMIT 1`,
        [sellerId],
      )
      return {
        logoSupported: true,
        logoObjectKey: row?.logoObjectKey || null,
        logoSha256: row?.logoSha256 || null,
      }
    },

    async updateSellerLogoMetadata(conn, sellerId, { logoObjectKey = null, logoSha256 = null }) {
      const [res] = await conn.execute(
        `UPDATE seller_invoice_settings
         SET logo_object_key = ?, logo_sha256 = ?
         WHERE seller_id = ?`,
        [logoObjectKey, logoSha256, sellerId],
      )
      return res.affectedRows === 1
    },
  }
}

let sellerLogoSchemaCache = null
export function clearSellerLogoSchemaCache() {
  sellerLogoSchemaCache = null
}
