function parseJson(val) {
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

export const DEFAULT_EWAY_BILL_RULES = Object.freeze({
  digitLength: 12,
  pattern: '^\\d{12}$',
  lockedSuborderStatuses: Object.freeze(['shipped', 'delivered', 'completed', 'cancelled']),
})

let cachedPdfMetadataCols = null

export function clearInvoiceSchemaCache() {
  cachedPdfMetadataCols = null
}

export function createInvoiceRepository() {
  async function hasPdfMetadataColumns(executor) {
    if (cachedPdfMetadataCols !== null) return cachedPdfMetadataCols
    try {
      const [rows] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'invoices'
           AND COLUMN_NAME IN ('pdf_sha256', 'pdf_template_version', 'pdf_generated_at', 'pdf_retry_count', 'pdf_last_error', 'pdf_claim_token', 'pdf_claimed_at')`,
      )
      cachedPdfMetadataCols = Number(rows?.[0]?.cnt || 0) === 7
    } catch {
      cachedPdfMetadataCols = false
    }
    return cachedPdfMetadataCols
  }

  return {
    hasPdfMetadataColumns,

    async getEwayBillRules(executor) {
      try {
        const [rows] = await executor.query(
          `SELECT setting_value AS val
           FROM settings
           WHERE setting_key = 'gst.eway_bill_rules'
           LIMIT 1`,
        )
        const raw = rows[0]?.val
        const parsed = typeof raw === 'string' ? parseJson(raw) : raw
        if (parsed && typeof parsed === 'object') {
          const digitLength = Number.isInteger(Number(parsed.digitLength)) && Number(parsed.digitLength) > 0
            ? Number(parsed.digitLength)
            : DEFAULT_EWAY_BILL_RULES.digitLength
          const pattern = typeof parsed.pattern === 'string' && parsed.pattern.trim()
            ? parsed.pattern.trim()
            : DEFAULT_EWAY_BILL_RULES.pattern
          const lockedSuborderStatuses = Array.isArray(parsed.lockedSuborderStatuses) && parsed.lockedSuborderStatuses.length > 0
            ? parsed.lockedSuborderStatuses.map((s) => String(s))
            : DEFAULT_EWAY_BILL_RULES.lockedSuborderStatuses
          return { digitLength, pattern, lockedSuborderStatuses }
        }
      } catch {
        // Fall back to default rules when settings row/table is absent
      }
      return { ...DEFAULT_EWAY_BILL_RULES }
    },

    async getGstGoLiveAt(executor) {
      const [rows] = await executor.query(
        `SELECT setting_value AS val
         FROM settings
         WHERE setting_key = 'gst.go_live_at'
         LIMIT 1`,
      )
      const row = rows[0]
      if (!row || row.val === null || row.val === undefined) return null
      const parsed = typeof row.val === 'string' ? (() => { try { return JSON.parse(row.val) } catch { return row.val } })() : row.val
      if (!parsed) return null
      const d = new Date(parsed)
      return Number.isNaN(d.getTime()) ? null : d
    },
    async isInvoiceIssuanceEnabled(executor) {
      const [rows] = await executor.query(
        `SELECT setting_value AS val
         FROM settings
         WHERE setting_key = 'gst.invoice_issuance_enabled'
         LIMIT 1`,
      )
      const row = rows[0]
      if (!row) return false
      const parsed = typeof row.val === 'string' ? (() => { try { return JSON.parse(row.val) } catch { return null } })() : row.val
      return parsed === true
    },

    async isDispatchEnforcementEnabled(executor) {
      const [rows] = await executor.query(
        `SELECT setting_value AS val
         FROM settings
         WHERE setting_key = 'gst.dispatch_enforcement_enabled'
         LIMIT 1`,
      )
      const row = rows[0]
      if (!row) return false
      const parsed = typeof row.val === 'string' ? (() => { try { return JSON.parse(row.val) } catch { return null } })() : row.val
      return parsed === true
    },

    async findSuborderForInvoice(executor, suborderId, { forUpdate = false } = {}) {
      const lockSql = forUpdate ? ' FOR UPDATE' : ''
      const [[suborder]] = await executor.query(
        `SELECT so.id, so.order_id AS orderId, so.seller_id AS sellerId, so.suborder_no AS suborderNo,
                so.status AS suborderStatus, so.item_subtotal_paise AS itemSubtotalPaise,
                so.shipping_total_paise AS shippingTotalPaise,
                o.order_no AS orderNo, o.buyer_id AS buyerId, o.payment_state AS paymentState,
                o.address_snapshot AS deliveryAddressSnapshot, o.grand_total_paise AS orderGrandTotalPaise,
                o.created_at AS orderCreatedAt,
                (SELECT MIN(p.captured_at) FROM payments p WHERE p.order_id = o.id AND p.status = 'captured' AND p.captured_at IS NOT NULL) AS paymentCapturedAt,
                sp.kyc_status AS sellerKycStatus, sp.store_name AS sellerStoreName,
                u.status AS sellerUserStatus,
                sis.invoice_prefix AS invoicePrefix, sis.credit_note_prefix AS creditNotePrefix,
                sis.verification_status AS gstVerificationStatus,
                sis.platform_invoice_authorized AS platformInvoiceAuthorized,
                sis.e_invoice_applicability AS eInvoiceApplicability,
                sis.external_accounting_mode AS externalAccountingMode
         FROM seller_orders so
         INNER JOIN orders o ON o.id = so.order_id
         INNER JOIN seller_profiles sp ON sp.id = so.seller_id
         INNER JOIN users u ON u.id = sp.user_id
         LEFT JOIN seller_invoice_settings sis ON sis.seller_id = so.seller_id
         WHERE so.id = ?
         LIMIT 1${lockSql}`,
        [suborderId],
      )
      if (!suborder) return null

      const [[sellerTaxSnapshot]] = await executor.query(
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
                revision_no AS revisionNo
         FROM seller_order_tax_snapshots
         WHERE seller_order_id = ?
         LIMIT 1`,
        [suborderId],
      )

      const [[billingSnapshot]] = await executor.query(
        `SELECT id, order_id AS orderId, billing_type AS billingType, business_legal_name AS businessLegalName,
                buyer_gstin AS buyerGstin, billing_recipient_name AS billingRecipientName,
                billing_phone AS billingPhone, billing_address_line1 AS billingAddressLine1,
                billing_address_line2 AS billingAddressLine2, billing_city AS billingCity,
                billing_state_code AS billingStateCode, billing_pincode AS billingPincode,
                same_as_delivery AS sameAsDelivery, revision_no AS revisionNo
         FROM order_billing_snapshots
         WHERE order_id = ?
         LIMIT 1`,
        [suborder.orderId],
      )

      const [items] = await executor.query(
        `SELECT oi.id AS orderItemId, oi.seller_order_id AS sellerOrderId, oi.product_id AS productId,
                oi.title_snapshot AS titleSnapshot, oi.sku_snapshot AS skuSnapshot,
                oi.unit_price_paise AS unitPricePaise, oi.quantity, oi.line_total_paise AS lineTotalPaise,
                oits.tax_profile_id AS taxProfileId, oits.hsn_sac_code AS hsnSacCode,
                oits.code_type AS codeType, oits.taxability, oits.gst_rate_bps AS gstRateBps, oits.uqc,
                oits.base_unit_price_excl_gst_paise AS baseUnitPriceExclGstPaise,
                oits.discount_paise AS discountPaise, oits.taxable_value_paise AS taxableValuePaise,
                oits.cgst_paise AS cgstPaise, oits.sgst_paise AS sgstPaise,
                oits.utgst_paise AS utgstPaise, oits.igst_paise AS igstPaise,
                oits.total_gst_paise AS totalGstPaise, oits.gross_line_total_paise AS grossLineTotalPaise,
                oits.calculation_method AS calculationMethod, oits.rounding_policy_version AS roundingPolicyVersion,
                oits.snapshot_status AS snapshotStatus
         FROM order_items oi
         LEFT JOIN order_item_tax_snapshots oits ON oits.order_item_id = oi.id
         WHERE oi.seller_order_id = ?
         ORDER BY oi.id ASC`,
        [suborderId],
      )

      const [[existingInvoice]] = await executor.query(
        `SELECT id, invoice_number AS invoiceNumber, invoice_status AS invoiceStatus,
                supply_key AS supplyKey, pdf_status AS pdfStatus, irn,
                grand_total_paise AS grandTotalPaise, issued_at AS issuedAt
         FROM invoices
         WHERE seller_order_id = ?
           AND invoice_status IN ('draft', 'issued')
         ORDER BY id DESC
         LIMIT 1`,
        [suborderId],
      )

      const [refundObligations] = await executor.query(
        `SELECT id, status, obligated_paise AS obligatedPaise, refunded_paise AS refundedPaise
         FROM seller_order_refund_obligations
         WHERE seller_order_id = ?
           AND status IN ('pending', 'processing', 'completed', 'partially_refunded')`,
        [suborderId],
      )

      const [[shipment]] = await executor.query(
        `SELECT id, status, courier_name AS courierName, tracking_number AS trackingNumber
         FROM shipments
         WHERE seller_order_id = ?
         ORDER BY id DESC
         LIMIT 1`,
        [suborderId],
      )

      return {
        ...suborder,
        deliveryAddressSnapshot: parseJson(suborder.deliveryAddressSnapshot),
        sellerTaxSnapshot: sellerTaxSnapshot
          ? {
              ...sellerTaxSnapshot,
              registeredAddressSnapshot: parseJson(sellerTaxSnapshot.registeredAddressSnapshot),
              dispatchAddressSnapshot: parseJson(sellerTaxSnapshot.dispatchAddressSnapshot),
            }
          : null,
        billingSnapshot: billingSnapshot || null,
        items,
        existingInvoice: existingInvoice || null,
        refundObligations,
        shipment: shipment || null,
      }
    },

    async findInvoiceBySupplyKey(executor, supplyKey) {
      const [[row]] = await executor.query(
        `SELECT id, order_id AS orderId, seller_order_id AS sellerOrderId, supply_key AS supplyKey,
                seller_id AS sellerId, buyer_id AS buyerId, supplier_gstin AS supplierGstin,
                financial_year AS financialYear, invoice_number AS invoiceNumber,
                invoice_status AS invoiceStatus, pdf_status AS pdfStatus,
                supply_type AS supplyType, place_of_supply_state_code AS placeOfSupplyStateCode,
                taxable_value_paise AS taxableValuePaise, cgst_paise AS cgstPaise,
                sgst_paise AS sgstPaise, utgst_paise AS utgstPaise, igst_paise AS igstPaise,
                shipping_taxable_paise AS shippingTaxablePaise, shipping_tax_paise AS shippingTaxPaise,
                discount_paise AS discountPaise, total_tax_paise AS totalTaxPaise,
                grand_total_paise AS grandTotalPaise, issued_at AS issuedAt
         FROM invoices
         WHERE supply_key = ?
         LIMIT 1`,
        [supplyKey],
      )
      return row || null
    },

    async insertInvoiceHeader(conn, inv) {
      const [res] = await conn.execute(
        `INSERT INTO invoices (
           order_id, seller_order_id, shipment_id, supply_key, seller_id, buyer_id,
           supplier_gstin, financial_year, invoice_number, invoice_status, pdf_status,
           supply_type, place_of_supply_state_code, reverse_charge, currency,
           taxable_value_paise, cgst_paise, sgst_paise, utgst_paise, igst_paise,
           shipping_taxable_paise, shipping_tax_paise, discount_paise,
           total_tax_paise, grand_total_paise,
           supplier_snapshot, buyer_billing_snapshot, issued_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', 'not_generated', ?, ?, FALSE, 'INR', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          inv.orderId,
          inv.sellerOrderId,
          inv.shipmentId ?? null,
          inv.supplyKey,
          inv.sellerId,
          inv.buyerId,
          inv.supplierGstin,
          inv.financialYear,
          inv.invoiceNumber,
          inv.supplyType,
          inv.placeOfSupplyStateCode,
          inv.taxableValuePaise,
          inv.cgstPaise,
          inv.sgstPaise,
          inv.utgstPaise,
          inv.igstPaise,
          inv.shippingTaxablePaise,
          inv.shippingTaxPaise,
          inv.discountPaise,
          inv.totalTaxPaise,
          inv.grandTotalPaise,
          JSON.stringify(inv.supplierSnapshot),
          JSON.stringify(inv.buyerBillingSnapshot),
          inv.issuedAt,
        ],
      )
      return Number(res.insertId)
    },

    async insertInvoiceItems(conn, invoiceId, items) {
      for (const it of items) {
        await conn.execute(
          `INSERT INTO invoice_items (
             invoice_id, order_item_id, product_id, title_snapshot, sku_snapshot,
             hsn_sac_code, uqc, quantity, unit_price_paise, discount_paise,
             taxable_value_paise, gst_rate_bps, cgst_paise, sgst_paise, utgst_paise, igst_paise,
             line_total_paise
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            invoiceId,
            it.orderItemId,
            it.productId,
            it.titleSnapshot,
            it.skuSnapshot,
            it.hsnSacCode,
            it.uqc,
            it.quantity,
            it.unitPricePaise,
            it.discountPaise,
            it.taxableValuePaise,
            it.gstRateBps,
            it.cgstPaise,
            it.sgstPaise,
            it.utgstPaise,
            it.igstPaise,
            it.lineTotalPaise,
          ],
        )
      }
    },

    async insertInvoiceTaxBreakdowns(conn, invoiceId, rows) {
      for (const r of rows) {
        await conn.execute(
          `INSERT INTO invoice_tax_breakdowns (
             invoice_id, hsn_sac_code, gst_rate_bps, taxable_value_paise,
             cgst_paise, sgst_paise, utgst_paise, igst_paise, total_tax_paise
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            invoiceId,
            r.hsnSacCode,
            r.gstRateBps,
            r.taxableValuePaise,
            r.cgstPaise,
            r.sgstPaise,
            r.utgstPaise,
            r.igstPaise,
            r.totalTaxPaise,
          ],
        )
      }
    },

    async insertInvoiceEvent(conn, { invoiceId = null, creditNoteId = null, actorId = null, eventType, metadata = null }) {
      await conn.execute(
        `INSERT INTO invoice_events (invoice_id, credit_note_id, actor_id, event_type, metadata)
         VALUES (?, ?, ?, ?, ?)`,
        [invoiceId, creditNoteId, actorId, eventType, metadata ? JSON.stringify(metadata) : null],
      )
    },

    async listSellerInvoices(executor, sellerId, { status = '', search = '', fromDate = '', toDate = '', page = 1, pageSize = 20 } = {}) {
      const where = ['i.seller_id = ?']
      const params = [sellerId]
      if (status) {
        where.push('i.invoice_status = ?')
        params.push(status)
      }
      if (search) {
        where.push('(i.invoice_number LIKE ? OR so.suborder_no LIKE ?)')
        params.push(`%${search}%`, `%${search}%`)
      }
      if (fromDate) {
        where.push('DATE(i.issued_at) >= ?')
        params.push(fromDate)
      }
      if (toDate) {
        where.push('DATE(i.issued_at) <= ?')
        params.push(toDate)
      }
      const whereSql = where.join(' AND ')
      const limit = Math.min(Math.max(Number(pageSize) || 20, 1), 100)
      const offset = (Math.max(Number(page) || 1, 1) - 1) * limit

      const [[{ total }]] = await executor.query(
        `SELECT COUNT(*) AS total FROM invoices i INNER JOIN seller_orders so ON so.id = i.seller_order_id WHERE ${whereSql}`,
        params,
      )
      const [items] = await executor.query(
        `SELECT i.id, i.order_id AS orderId, i.seller_order_id AS sellerOrderId,
                so.suborder_no AS suborderNo, i.invoice_number AS invoiceNumber,
                i.financial_year AS financialYear, i.invoice_status AS invoiceStatus,
                i.pdf_status AS pdfStatus, i.supply_type AS supplyType,
                i.place_of_supply_state_code AS placeOfSupplyStateCode,
                i.taxable_value_paise AS taxableValuePaise, i.total_tax_paise AS totalTaxPaise,
                i.grand_total_paise AS grandTotalPaise, i.issued_at AS issuedAt
         FROM invoices i
         INNER JOIN seller_orders so ON so.id = i.seller_order_id
         WHERE ${whereSql}
         ORDER BY i.issued_at DESC, i.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      )
      return { items, total: Number(total), page: Number(page) || 1, pageSize: limit }
    },

    async findSellerInvoiceDetail(executor, invoiceId, sellerId) {
      const [[inv]] = await executor.query(
        `SELECT i.*, so.suborder_no AS suborderNo, o.order_no AS orderNo
         FROM invoices i
         INNER JOIN seller_orders so ON so.id = i.seller_order_id
         INNER JOIN orders o ON o.id = i.order_id
         WHERE i.id = ? AND i.seller_id = ?
         LIMIT 1`,
        [invoiceId, sellerId],
      )
      if (!inv) return null
      return this._hydrateInvoiceDetail(executor, inv)
    },

    async findBuyerOrderHeader(executor, orderId, buyerId) {
      const [[row]] = await executor.query(
        `SELECT id, buyer_id AS buyerId FROM orders WHERE id = ? AND buyer_id = ? LIMIT 1`,
        [orderId, buyerId],
      )
      return row || null
    },

    async listBuyerOrderInvoices(executor, orderId, buyerId) {
      const [items] = await executor.query(
        `SELECT i.id, i.order_id AS orderId, i.seller_order_id AS sellerOrderId,
                so.suborder_no AS suborderNo, sp.store_name AS storeName,
                i.invoice_number AS invoiceNumber, i.financial_year AS financialYear,
                i.invoice_status AS invoiceStatus, i.pdf_status AS pdfStatus,
                i.taxable_value_paise AS taxableValuePaise, i.total_tax_paise AS totalTaxPaise,
                i.grand_total_paise AS grandTotalPaise, i.issued_at AS issuedAt
         FROM invoices i
         INNER JOIN seller_orders so ON so.id = i.seller_order_id
         INNER JOIN seller_profiles sp ON sp.id = i.seller_id
         WHERE i.order_id = ? AND i.buyer_id = ?
         ORDER BY i.seller_id ASC, i.id ASC`,
        [orderId, buyerId],
      )
      return items
    },

    async findBuyerInvoiceDetail(executor, invoiceId, buyerId) {
      const [[inv]] = await executor.query(
        `SELECT i.*, so.suborder_no AS suborderNo, o.order_no AS orderNo, sp.store_name AS storeName
         FROM invoices i
         INNER JOIN seller_orders so ON so.id = i.seller_order_id
         INNER JOIN orders o ON o.id = i.order_id
         INNER JOIN seller_profiles sp ON sp.id = i.seller_id
         WHERE i.id = ? AND i.buyer_id = ?
         LIMIT 1`,
        [invoiceId, buyerId],
      )
      if (!inv) return null
      return this._hydrateInvoiceDetail(executor, inv)
    },

    async listAdminInvoices(executor, { sellerId = '', status = '', search = '', fromDate = '', toDate = '', page = 1, pageSize = 20 } = {}) {
      const where = ['1 = 1']
      const params = []
      if (sellerId) {
        where.push('i.seller_id = ?')
        params.push(Number(sellerId))
      }
      if (status) {
        where.push('i.invoice_status = ?')
        params.push(status)
      }
      if (search) {
        where.push('(i.invoice_number LIKE ? OR o.order_no LIKE ? OR sp.store_name LIKE ?)')
        params.push(`%${search}%`, `%${search}%`, `%${search}%`)
      }
      if (fromDate) {
        where.push('DATE(i.issued_at) >= ?')
        params.push(fromDate)
      }
      if (toDate) {
        where.push('DATE(i.issued_at) <= ?')
        params.push(toDate)
      }
      const whereSql = where.join(' AND ')
      const limit = Math.min(Math.max(Number(pageSize) || 20, 1), 100)
      const offset = (Math.max(Number(page) || 1, 1) - 1) * limit

      const [[{ total }]] = await executor.query(
        `SELECT COUNT(*) AS total
         FROM invoices i
         INNER JOIN orders o ON o.id = i.order_id
         INNER JOIN seller_profiles sp ON sp.id = i.seller_id
         WHERE ${whereSql}`,
        params,
      )
      const [items] = await executor.query(
        `SELECT i.id, i.order_id AS orderId, o.order_no AS orderNo,
                i.seller_order_id AS sellerOrderId, so.suborder_no AS suborderNo,
                i.seller_id AS sellerId, sp.store_name AS storeName,
                i.invoice_number AS invoiceNumber, i.financial_year AS financialYear,
                i.invoice_status AS invoiceStatus, i.pdf_status AS pdfStatus,
                i.supply_type AS supplyType, i.taxable_value_paise AS taxableValuePaise,
                i.total_tax_paise AS totalTaxPaise, i.grand_total_paise AS grandTotalPaise,
                i.issued_at AS issuedAt
         FROM invoices i
         INNER JOIN orders o ON o.id = i.order_id
         INNER JOIN seller_orders so ON so.id = i.seller_order_id
         INNER JOIN seller_profiles sp ON sp.id = i.seller_id
         WHERE ${whereSql}
         ORDER BY i.issued_at DESC, i.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      )
      return { items, total: Number(total), page: Number(page) || 1, pageSize: limit }
    },

    async findAdminInvoiceDetail(executor, invoiceId) {
      const [[inv]] = await executor.query(
        `SELECT i.*, so.suborder_no AS suborderNo, o.order_no AS orderNo, sp.store_name AS storeName
         FROM invoices i
         INNER JOIN seller_orders so ON so.id = i.seller_order_id
         INNER JOIN orders o ON o.id = i.order_id
         INNER JOIN seller_profiles sp ON sp.id = i.seller_id
         WHERE i.id = ?
         LIMIT 1`,
        [invoiceId],
      )
      if (!inv) return null
      return this._hydrateInvoiceDetail(executor, inv)
    },

    async listInvoiceEvents(executor, invoiceId) {
      const [rows] = await executor.query(
        `SELECT ie.id, ie.invoice_id AS invoiceId, ie.actor_id AS actorId,
                ie.event_type AS eventType, ie.metadata, ie.created_at AS createdAt
         FROM invoice_events ie
         WHERE ie.invoice_id = ?
         ORDER BY ie.created_at DESC, ie.id DESC`,
        [invoiceId],
      )
      return rows.map((r) => ({ ...r, metadata: parseJson(r.metadata) }))
    },

    async _hydrateInvoiceDetail(executor, inv) {
      const [items] = await executor.query(
        `SELECT id, order_item_id AS orderItemId, product_id AS productId,
                title_snapshot AS titleSnapshot, sku_snapshot AS skuSnapshot,
                hsn_sac_code AS hsnSacCode, uqc, quantity, unit_price_paise AS unitPricePaise,
                discount_paise AS discountPaise, taxable_value_paise AS taxableValuePaise,
                gst_rate_bps AS gstRateBps, cgst_paise AS cgstPaise, sgst_paise AS sgstPaise,
                utgst_paise AS utgstPaise, igst_paise AS igstPaise, line_total_paise AS lineTotalPaise
         FROM invoice_items
         WHERE invoice_id = ?
         ORDER BY id ASC`,
        [inv.id],
      )
      const [taxBreakdowns] = await executor.query(
        `SELECT id, hsn_sac_code AS hsnSacCode, gst_rate_bps AS gstRateBps,
                taxable_value_paise AS taxableValuePaise, cgst_paise AS cgstPaise,
                sgst_paise AS sgstPaise, utgst_paise AS utgstPaise,
                igst_paise AS igstPaise, total_tax_paise AS totalTaxPaise
         FROM invoice_tax_breakdowns
         WHERE invoice_id = ?
         ORDER BY hsn_sac_code ASC, gst_rate_bps ASC`,
        [inv.id],
      )
      const [[ewayBill]] = await executor.query(
        `SELECT id, eway_bill_no AS ewayBillNo, valid_until AS validUntil,
                entered_by AS enteredBy, entered_at AS enteredAt
         FROM invoice_eway_bills
         WHERE invoice_id = ?
         LIMIT 1`,
        [inv.id],
      )
      const [pdfEvents] = await executor.query(
        `SELECT event_type AS eventType, metadata, created_at AS createdAt
         FROM invoice_events
         WHERE invoice_id = ?
           AND event_type IN ('pdf.generated', 'pdf.failed', 'pdf.retry_requested')
         ORDER BY id DESC
         LIMIT 10`,
        [inv.id],
      )
      let pdfMetadata = null
      if (Array.isArray(pdfEvents) && pdfEvents.length > 0) {
        const genEv = pdfEvents.find((e) => e.eventType === 'pdf.generated')
        const failEv = pdfEvents.find((e) => e.eventType === 'pdf.failed')
        const retryCount = pdfEvents.filter((e) => e.eventType === 'pdf.retry_requested').length
        const genMeta = genEv ? parseJson(genEv.metadata) : null
        const failMeta = failEv ? parseJson(failEv.metadata) : null
        const has029Cols = Boolean(inv.pdf_sha256 || inv.pdf_template_version || inv.pdf_generated_at || inv.pdf_retry_count || inv.pdf_last_error)
        const eventRetryCount = Math.max(retryCount, Number(genMeta?.retryCount || failMeta?.retryCount || 0))
        pdfMetadata = {
          sha256: (has029Cols ? inv.pdf_sha256 : null) || genMeta?.sha256 || null,
          templateVersion: (has029Cols ? inv.pdf_template_version : null) || genMeta?.templateVersion || failMeta?.templateVersion || null,
          generatedAt: (has029Cols ? inv.pdf_generated_at : null) || genMeta?.generatedAt || genEv?.createdAt || null,
          retryCount: has029Cols ? Math.max(Number(inv.pdf_retry_count || 0), eventRetryCount) : eventRetryCount,
          failureReason: (inv.pdf_status ?? inv.pdfStatus) === 'failed' ? ((has029Cols ? inv.pdf_last_error : null) || failMeta?.failureReason || null) : null,
          retryExhausted: pdfEvents.some((e) => e.eventType === 'pdf.retry_exhausted'),
        }
      } else if (inv.pdf_sha256 || inv.pdf_template_version || inv.pdf_generated_at || inv.pdf_retry_count || inv.pdf_last_error) {
        pdfMetadata = {
          sha256: inv.pdf_sha256 || null,
          templateVersion: inv.pdf_template_version || null,
          generatedAt: inv.pdf_generated_at || null,
          retryCount: Number(inv.pdf_retry_count || 0),
          failureReason: (inv.pdf_status ?? inv.pdfStatus) === 'failed' ? (inv.pdf_last_error || null) : null,
          retryExhausted: false,
        }
      }
      return {
        id: Number(inv.id),
        orderId: Number(inv.order_id ?? inv.orderId),
        orderNo: inv.orderNo,
        sellerOrderId: Number(inv.seller_order_id ?? inv.sellerOrderId),
        suborderNo: inv.suborderNo,
        sellerId: Number(inv.seller_id ?? inv.sellerId),
        storeName: inv.storeName || undefined,
        buyerId: Number(inv.buyer_id ?? inv.buyerId),
        supplierGstin: inv.supplier_gstin ?? inv.supplierGstin,
        financialYear: inv.financial_year ?? inv.financialYear,
        invoiceNumber: inv.invoice_number ?? inv.invoiceNumber,
        invoiceStatus: inv.invoice_status ?? inv.invoiceStatus,
        pdfStatus: inv.pdf_status ?? inv.pdfStatus,
        supplyType: inv.supply_type ?? inv.supplyType,
        placeOfSupplyStateCode: inv.place_of_supply_state_code ?? inv.placeOfSupplyStateCode,
        reverseCharge: Boolean(inv.reverse_charge ?? inv.reverseCharge),
        currency: inv.currency || 'INR',
        taxableValuePaise: Number(inv.taxable_value_paise ?? inv.taxableValuePaise),
        cgstPaise: Number(inv.cgst_paise ?? inv.cgstPaise),
        sgstPaise: Number(inv.sgst_paise ?? inv.sgstPaise),
        utgstPaise: Number(inv.utgst_paise ?? inv.utgstPaise),
        igstPaise: Number(inv.igst_paise ?? inv.igstPaise),
        shippingTaxablePaise: Number(inv.shipping_taxable_paise ?? inv.shippingTaxablePaise),
        shippingTaxPaise: Number(inv.shipping_tax_paise ?? inv.shippingTaxPaise),
        discountPaise: Number(inv.discount_paise ?? inv.discountPaise),
        totalTaxPaise: Number(inv.total_tax_paise ?? inv.totalTaxPaise),
        grandTotalPaise: Number(inv.grand_total_paise ?? inv.grandTotalPaise),
        supplierSnapshot: parseJson(inv.supplier_snapshot ?? inv.supplierSnapshot),
        buyerBillingSnapshot: parseJson(inv.buyer_billing_snapshot ?? inv.buyerBillingSnapshot),
        issuedAt: inv.issued_at ?? inv.issuedAt,
        items,
        taxBreakdowns,
        ewayBill: ewayBill || null,
        pdfMetadata,
      }
    },

    // --- PDF Lifecycle & Secure Storage Metadata ---
    async findInvoicePdfRecord(executor, invoiceId) {
      const has029 = await hasPdfMetadataColumns(executor)
      const extraCols = has029
        ? ', i.pdf_sha256 AS pdfSha256, i.pdf_template_version AS pdfTemplateVersion, i.pdf_generated_at AS pdfGeneratedAt, i.pdf_retry_count AS pdfRetryCount, i.pdf_last_error AS pdfLastError'
        : ''
      const [[row]] = await executor.query(
        `SELECT i.id, i.order_id AS orderId, i.seller_order_id AS sellerOrderId,
                i.seller_id AS sellerId, i.buyer_id AS buyerId,
                i.invoice_number AS invoiceNumber, i.invoice_status AS invoiceStatus,
                i.pdf_status AS pdfStatus, i.pdf_object_key AS pdfObjectKey,
                so.status AS suborderStatus${extraCols}
         FROM invoices i
         LEFT JOIN seller_orders so ON so.id = i.seller_order_id
         WHERE i.id = ?
         LIMIT 1`,
        [invoiceId],
      )
      return row || null
    },

    async claimInvoicePdfGeneration(conn, invoiceId, { claimToken, allowRetry = false, stalePendingSeconds = 120, maxRetries = 5 } = {}) {
      const has029 = await hasPdfMetadataColumns(conn)
      if (has029) {
        const statusClause = allowRetry
          ? "(pdf_status IN ('not_generated', 'failed') OR (pdf_status = 'pending' AND COALESCE(pdf_claimed_at, updated_at) < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND)))"
          : "pdf_status = 'not_generated'"
        const params = [claimToken, invoiceId]
        if (allowRetry) params.push(stalePendingSeconds)
        params.push(maxRetries)
        const [res] = await conn.execute(
          `UPDATE invoices
           SET pdf_status = 'pending',
               pdf_claim_token = ?,
               pdf_claimed_at = UTC_TIMESTAMP(3)
           WHERE id = ?
             AND invoice_status = 'issued'
             AND ${statusClause}
             AND pdf_object_key IS NULL
             AND pdf_retry_count < ?`,
          params,
        )
        return res.affectedRows === 1
      }
      const allowedFrom = allowRetry ? "('not_generated', 'failed')" : "('not_generated')"
      const [res] = await conn.execute(
        `UPDATE invoices
         SET pdf_status = 'pending'
         WHERE id = ?
           AND invoice_status = 'issued'
           AND pdf_status IN ${allowedFrom}
           AND pdf_object_key IS NULL`,
        [invoiceId],
      )
      return res.affectedRows === 1
    },

    async markInvoicePdfGenerated(conn, invoiceId, { claimToken = null, pdfObjectKey, sha256 = null, templateVersion = null, generatedAt = null }) {
      const has029 = await hasPdfMetadataColumns(conn)
      if (has029) {
        const [res] = await conn.execute(
          `UPDATE invoices
           SET pdf_status = 'generated',
               pdf_object_key = ?,
               pdf_sha256 = ?,
               pdf_template_version = ?,
               pdf_generated_at = ?,
               pdf_last_error = NULL,
               pdf_claim_token = NULL,
               pdf_claimed_at = NULL
           WHERE id = ?
             AND pdf_status = 'pending'
             AND pdf_claim_token = ?
             AND pdf_object_key IS NULL`,
          [pdfObjectKey, sha256, templateVersion, generatedAt ? new Date(generatedAt) : new Date(), invoiceId, claimToken],
        )
        return res.affectedRows === 1
      }
      const [res] = await conn.execute(
        `UPDATE invoices
         SET pdf_status = 'generated', pdf_object_key = ?
         WHERE id = ?
           AND pdf_status = 'pending'
           AND pdf_object_key IS NULL`,
        [pdfObjectKey, invoiceId],
      )
      return res.affectedRows === 1
    },

    async markInvoicePdfFailed(conn, invoiceId, { claimToken = null, failureReason = null } = {}) {
      const has029 = await hasPdfMetadataColumns(conn)
      if (has029) {
        const [res] = await conn.execute(
          `UPDATE invoices
           SET pdf_status = 'failed',
               pdf_retry_count = pdf_retry_count + 1,
               pdf_last_error = ?,
               pdf_claim_token = NULL,
               pdf_claimed_at = NULL
           WHERE id = ?
             AND pdf_status = 'pending'
             AND pdf_claim_token = ?`,
          [failureReason ? String(failureReason).slice(0, 255) : null, invoiceId, claimToken],
        )
        return res.affectedRows === 1
      }
      const [res] = await conn.execute(
        `UPDATE invoices
         SET pdf_status = 'failed'
         WHERE id = ? AND pdf_status = 'pending'`,
        [invoiceId],
      )
      return res.affectedRows === 1
    },

    async listInvoicesDueForPdfRetry(executor, { stalePendingSeconds = 120, maxRetries = 5, limit = 20 } = {}) {
      const has029 = await hasPdfMetadataColumns(executor)
      if (!has029) return []
      const [rows] = await executor.query(
        `SELECT i.id, i.invoice_number AS invoiceNumber, i.pdf_status AS pdfStatus,
                COALESCE(i.pdf_claimed_at, i.updated_at) AS updatedAt, i.pdf_retry_count AS pdfRetryCount
         FROM invoices i
         WHERE i.invoice_status = 'issued'
           AND i.pdf_object_key IS NULL
           AND (
             i.pdf_status = 'failed'
             OR (i.pdf_status = 'pending' AND COALESCE(i.pdf_claimed_at, i.updated_at) < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND))
           )
           AND i.pdf_retry_count < ?
         ORDER BY COALESCE(i.pdf_claimed_at, i.updated_at) ASC, i.id ASC
         LIMIT ?`,
        [stalePendingSeconds, maxRetries, Math.min(Math.max(Number(limit) || 20, 1), 100)],
      )
      return rows
    },

    // --- Buyer Billing Corrections ---
    async lockOrderAndSubordersForBilling(conn, orderId, buyerId) {
      const [[order]] = await conn.query(
        `SELECT id, order_no AS orderNo, buyer_id AS buyerId, payment_state AS paymentState,
                address_snapshot AS addressSnapshot, grand_total_paise AS grandTotalPaise
         FROM orders
         WHERE id = ?
         LIMIT 1 FOR UPDATE`,
        [orderId],
      )
      if (!order || Number(order.buyerId) !== Number(buyerId)) return null

      const [suborders] = await conn.query(
        `SELECT so.id, so.seller_id AS sellerId, so.status,
                sgs.e_invoice_applicability AS eInvoiceApplicability
         FROM seller_orders so
         LEFT JOIN seller_gst_settings sgs ON sgs.seller_id = so.seller_id
         WHERE so.order_id = ?
         ORDER BY so.id ASC FOR UPDATE`,
        [orderId],
      )
      const [existingInvoices] = await conn.query(
        `SELECT id FROM invoices WHERE order_id = ? AND invoice_status IN ('draft', 'issued') LIMIT 1`,
        [orderId],
      )
      const [[billingSnapshot]] = await conn.query(
        `SELECT id, order_id AS orderId, billing_type AS billingType, business_legal_name AS businessLegalName,
                buyer_gstin AS buyerGstin, billing_recipient_name AS billingRecipientName,
                billing_phone AS billingPhone, billing_address_line1 AS billingAddressLine1,
                billing_address_line2 AS billingAddressLine2, billing_city AS billingCity,
                billing_state_code AS billingStateCode, billing_pincode AS billingPincode,
                same_as_delivery AS sameAsDelivery, revision_no AS revisionNo
         FROM order_billing_snapshots
         WHERE order_id = ?
         LIMIT 1 FOR UPDATE`,
        [orderId],
      )
      const [sellerTaxSnapshots] = await conn.query(
        `SELECT id, seller_order_id AS sellerOrderId, seller_id AS sellerId,
                supplier_gst_state_code AS supplierGstStateCode,
                place_of_supply_state_code AS placeOfSupplyStateCode,
                billing_type AS billingType, supply_type AS supplyType,
                gst_registration_type AS gstRegistrationType
         FROM seller_order_tax_snapshots
         WHERE order_id = ?`,
        [orderId],
      )
      return {
        order: { ...order, addressSnapshot: parseJson(order.addressSnapshot) },
        suborders,
        hasInvoices: existingInvoices.length > 0,
        billingSnapshot: billingSnapshot || null,
        sellerTaxSnapshots,
      }
    },

    async insertBillingRevision(conn, { orderId, revisionNo, snapshotJson, changedBy, changeReason }) {
      await conn.execute(
        `INSERT INTO order_billing_snapshot_revisions (order_id, revision_no, snapshot_json, changed_by, change_reason)
         VALUES (?, ?, ?, ?, ?)`,
        [orderId, revisionNo, JSON.stringify(snapshotJson), changedBy, changeReason || null],
      )
    },

    async updateOrderBillingSnapshot(conn, orderId, nextSnap) {
      await conn.execute(
        `UPDATE order_billing_snapshots
         SET billing_type = ?, business_legal_name = ?, buyer_gstin = ?,
             billing_address_line1 = ?, billing_address_line2 = ?, billing_city = ?,
             billing_state_code = ?, billing_pincode = ?, same_as_delivery = ?,
             revision_no = ?
         WHERE order_id = ?`,
        [
          nextSnap.billingType,
          nextSnap.businessLegalName ?? null,
          nextSnap.buyerGstin ?? null,
          nextSnap.billingAddressLine1,
          nextSnap.billingAddressLine2 ?? null,
          nextSnap.billingCity,
          nextSnap.billingStateCode,
          nextSnap.billingPincode,
          nextSnap.sameAsDelivery ? 1 : 0,
          nextSnap.revisionNo,
          orderId,
        ],
      )
    },

    // --- E-Way Bill Thresholds & Manual Entries ---
    async listEwayBillThresholds(executor) {
      const [rows] = await executor.query(
        `SELECT id, scope, state_code AS stateCode, threshold_paise AS thresholdPaise,
                effective_from AS effectiveFrom, effective_to AS effectiveTo,
                approval_status AS approvalStatus, is_active AS isActive,
                exemptions_note AS exemptionsNote, official_reference AS officialReference,
                created_by AS createdBy, created_at AS createdAt
         FROM gst_eway_bill_thresholds
         ORDER BY is_active DESC, effective_from DESC, id DESC`,
      )
      return rows.map((r) => ({ ...r, thresholdPaise: Number(r.thresholdPaise), isActive: Boolean(r.isActive) }))
    },

    async findOverlappingEwayThreshold(executor, { scope, stateCode, effectiveFrom, effectiveTo, excludeId = null }) {
      const [rows] = await executor.query(
        `SELECT id FROM gst_eway_bill_thresholds
         WHERE scope = ?
           AND ((? IS NULL AND state_code IS NULL) OR state_code = ?)
           AND approval_status <> 'retired'
           AND (? IS NULL OR id <> ?)
           AND effective_from <= COALESCE(?, '9999-12-31')
           AND COALESCE(effective_to, '9999-12-31') >= ?
         LIMIT 1`,
        [scope, stateCode || null, stateCode || null, excludeId, excludeId, effectiveTo || null, effectiveFrom],
      )
      return rows[0] || null
    },

    async createEwayBillThreshold(conn, data, actorId) {
      const [res] = await conn.execute(
        `INSERT INTO gst_eway_bill_thresholds (
           scope, state_code, threshold_paise, effective_from, effective_to,
           approval_status, is_active, exemptions_note, official_reference, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.scope,
          data.stateCode || null,
          data.thresholdPaise,
          data.effectiveFrom,
          data.effectiveTo || null,
          data.approvalStatus || 'pending_ca_confirmation',
          data.approvalStatus === 'approved' && data.isActive ? 1 : 0,
          data.exemptionsNote || null,
          data.officialReference || null,
          actorId,
        ],
      )
      return Number(res.insertId)
    },

    async updateEwayBillThresholdStatus(conn, id, { approvalStatus, isActive }) {
      await conn.execute(
        `UPDATE gst_eway_bill_thresholds
         SET approval_status = ?, is_active = ?
         WHERE id = ?`,
        [approvalStatus, isActive ? 1 : 0, id],
      )
    },

    async findActiveEwayThresholdForSupply(executor, { scope, stateCode = null, onDate = null }) {
      const refDate = onDate || new Date().toISOString().slice(0, 10)
      const [rows] = await executor.query(
        `SELECT id, scope, state_code AS stateCode, threshold_paise AS thresholdPaise,
                effective_from AS effectiveFrom, effective_to AS effectiveTo,
                approval_status AS approvalStatus, exemptions_note AS exemptionsNote,
                official_reference AS officialReference
         FROM gst_eway_bill_thresholds
         WHERE scope = ?
           AND approval_status = 'approved'
           AND is_active = TRUE
           AND effective_from <= ?
           AND (effective_to IS NULL OR effective_to >= ?)
           AND (state_code = ? OR state_code IS NULL)
         ORDER BY CASE WHEN state_code = ? THEN 0 ELSE 1 END, effective_from DESC, id DESC
         LIMIT 1`,
        [scope, refDate, refDate, stateCode, stateCode],
      )
      const r = rows[0]
      return r ? { ...r, thresholdPaise: Number(r.thresholdPaise) } : null
    },

    async findEwayBillByInvoiceId(executor, invoiceId) {
      const [[row]] = await executor.query(
        `SELECT id, invoice_id AS invoiceId, eway_bill_no AS ewayBillNo,
                valid_until AS validUntil, entered_by AS enteredBy, entered_at AS enteredAt
         FROM invoice_eway_bills
         WHERE invoice_id = ?
         LIMIT 1`,
        [invoiceId],
      )
      return row || null
    },

    async upsertManualEwayBill(conn, { invoiceId, ewayBillNo, validUntil, enteredBy }) {
      await conn.execute(
        `INSERT INTO invoice_eway_bills (invoice_id, eway_bill_no, valid_until, entered_by)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           eway_bill_no = VALUES(eway_bill_no),
           valid_until = VALUES(valid_until),
           entered_by = VALUES(entered_by),
           entered_at = UTC_TIMESTAMP(3)`,
        [invoiceId, ewayBillNo, validUntil, enteredBy],
      )
    },
  }
}
