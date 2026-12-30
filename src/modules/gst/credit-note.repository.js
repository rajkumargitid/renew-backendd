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

let cachedCreditNotesSchemaReady = null

export function clearCreditNoteSchemaCache() {
  cachedCreditNotesSchemaReady = null
}

export function createCreditNoteRepository() {
  async function hasCreditNotesSchema(executor) {
    if (cachedCreditNotesSchemaReady !== null) return cachedCreditNotesSchemaReady
    try {
      const [tables] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME IN ('credit_notes', 'credit_note_items', 'credit_note_adjustments')`,
      )
      if (Number(tables?.[0]?.cnt || 0) !== 3) {
        cachedCreditNotesSchemaReady = false
        return false
      }
      const [cols] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'credit_notes'
           AND COLUMN_NAME IN ('adjustment_id', 'idempotency_event_id', 'commercial_refund_paise')`,
      )
      cachedCreditNotesSchemaReady = Number(cols?.[0]?.cnt || 0) === 3
    } catch {
      cachedCreditNotesSchemaReady = false
    }
    return cachedCreditNotesSchemaReady
  }

  return {
    hasCreditNotesSchema,

    async isCreditNotesEnabled(executor) {
      try {
        const [rows] = await executor.query(
          `SELECT setting_value AS val
           FROM settings
           WHERE setting_key = 'gst.credit_notes_enabled'
           LIMIT 1`,
        )
        const row = rows[0]
        if (!row) return false
        const parsed = typeof row.val === 'string' ? parseJson(row.val) : row.val
        return parsed === true
      } catch {
        return false
      }
    },

    async getCreditNoteStatutoryDays(executor) {
      try {
        const [rows] = await executor.query(
          `SELECT setting_value AS val
           FROM settings
           WHERE setting_key = 'gst.credit_note_statutory_days'
           LIMIT 1`,
        )
        const row = rows[0]
        if (!row || row.val === null) return null
        const parsed = typeof row.val === 'string' ? parseJson(row.val) : row.val
        const num = Number(parsed)
        return Number.isInteger(num) && num > 0 ? num : null
      } catch {
        return null
      }
    },

    /**
     * Documented lock order for credit note issuance:
     * 1. seller_orders -> 2. invoices -> 3. invoice_items (ORDER BY id ASC) ->
     * 4. credit_note_adjustments -> 5. invoice_sequences
     */
    async lockInvoiceAndItemsForCreditNote(conn, invoiceId) {
      const [[invMeta]] = await conn.query(
        `SELECT i.id, i.seller_order_id AS sellerOrderId
         FROM invoices i
         WHERE i.id = ?
         LIMIT 1`,
        [invoiceId],
      )
      if (!invMeta) return null

      const [[sellerOrder]] = await conn.query(
        `SELECT so.id, so.order_id AS orderId, so.seller_id AS sellerId, so.suborder_no AS suborderNo,
                so.status AS suborderStatus, o.buyer_id AS buyerId, o.order_no AS orderNo,
                o.payment_state AS paymentState,
                sis.credit_note_prefix AS creditNotePrefix, sis.invoice_prefix AS invoicePrefix
         FROM seller_orders so
         INNER JOIN orders o ON o.id = so.order_id
         LEFT JOIN seller_invoice_settings sis ON sis.seller_id = so.seller_id
         WHERE so.id = ?
         LIMIT 1
         FOR UPDATE`,
        [invMeta.sellerOrderId],
      )
      if (!sellerOrder) return null

      const [[invoice]] = await conn.query(
        `SELECT id, order_id AS orderId, seller_order_id AS sellerOrderId,
                seller_id AS sellerId, buyer_id AS buyerId,
                supplier_gstin AS supplierGstin, financial_year AS financialYear,
                invoice_number AS invoiceNumber, invoice_status AS invoiceStatus,
                supply_type AS supplyType, place_of_supply_state_code AS placeOfSupplyStateCode,
                taxable_value_paise AS taxableValuePaise, cgst_paise AS cgstPaise,
                sgst_paise AS sgstPaise, utgst_paise AS utgstPaise, igst_paise AS igstPaise,
                shipping_taxable_paise AS shippingTaxablePaise, shipping_tax_paise AS shippingTaxPaise,
                discount_paise AS discountPaise, total_tax_paise AS totalTaxPaise,
                grand_total_paise AS grandTotalPaise, issued_at AS issuedAt
         FROM invoices
         WHERE id = ?
         LIMIT 1
         FOR UPDATE`,
        [invoiceId],
      )
      if (!invoice) return null

      const [items] = await conn.query(
        `SELECT id, order_item_id AS orderItemId, product_id AS productId,
                title_snapshot AS titleSnapshot, hsn_sac_code AS hsnSacCode, uqc,
                quantity, unit_price_paise AS unitPricePaise, discount_paise AS discountPaise,
                taxable_value_paise AS taxableValuePaise, gst_rate_bps AS gstRateBps,
                cgst_paise AS cgstPaise, sgst_paise AS sgstPaise,
                utgst_paise AS utgstPaise, igst_paise AS igstPaise,
                line_total_paise AS lineTotalPaise
         FROM invoice_items
         WHERE invoice_id = ?
         ORDER BY id ASC
         FOR UPDATE`,
        [invoiceId],
      )

      const [priorItemSums] = await conn.query(
        `SELECT cni.invoice_item_id AS invoiceItemId,
                COALESCE(SUM(cni.quantity), 0) AS quantity,
                COALESCE(SUM(cni.taxable_value_paise), 0) AS taxableValuePaise,
                COALESCE(SUM(cni.cgst_paise), 0) AS cgstPaise,
                COALESCE(SUM(cni.sgst_paise), 0) AS sgstPaise,
                COALESCE(SUM(cni.utgst_paise), 0) AS utgstPaise,
                COALESCE(SUM(cni.igst_paise), 0) AS igstPaise,
                COALESCE(SUM(cni.line_total_paise), 0) AS lineTotalPaise
         FROM credit_note_items cni
         INNER JOIN credit_notes cn ON cn.id = cni.credit_note_id
         WHERE cn.invoice_id = ? AND cn.status = 'issued'
         GROUP BY cni.invoice_item_id`,
        [invoiceId],
      )

      const [[priorHeaderSums]] = await conn.query(
        `SELECT COALESCE(SUM(shipping_taxable_paise), 0) AS shippingTaxablePaise,
                COALESCE(SUM(shipping_tax_paise), 0) AS shippingTaxPaise,
                COALESCE(SUM(discount_paise), 0) AS discountPaise
         FROM credit_notes
         WHERE invoice_id = ? AND status = 'issued'`,
        [invoiceId],
      )

      return {
        sellerOrder,
        invoice,
        items,
        priorItemSums,
        priorHeaderSums: priorHeaderSums || { shippingTaxablePaise: 0, shippingTaxPaise: 0, discountPaise: 0 },
      }
    },

    async findRefundForCreditNote(executor, refundId) {
      const [[row]] = await executor.query(
        `SELECT id, order_id AS orderId, payment_id AS paymentId,
                seller_order_id AS sellerOrderId, amount_paise AS amountPaise,
                refund_type AS refundType, status, reason, confirmed_at AS confirmedAt
         FROM refunds
         WHERE id = ?
         LIMIT 1`,
        [refundId],
      )
      return row || null
    },

    async sumIssuedCreditsForRefund(executor, refundId) {
      const [[row]] = await executor.query(
        `SELECT COALESCE(SUM(grand_total_paise), 0) AS totalCreditedPaise
         FROM credit_notes
         WHERE refund_id = ? AND status = 'issued'`,
        [refundId],
      )
      return Number(row?.totalCreditedPaise || 0)
    },

    async findCreditNoteByIdempotencyEvent(executor, idempotencyEventId) {
      const [[row]] = await executor.query(
        `SELECT id, invoice_id AS invoiceId, seller_order_id AS sellerOrderId,
                refund_id AS refundId, adjustment_id AS adjustmentId,
                seller_id AS sellerId, credit_note_number AS creditNoteNumber,
                financial_year AS financialYear, status,
                taxable_value_paise AS taxableValuePaise, total_tax_paise AS totalTaxPaise,
                grand_total_paise AS grandTotalPaise, commercial_refund_paise AS commercialRefundPaise,
                issued_at AS issuedAt
         FROM credit_notes
         WHERE idempotency_event_id = ?
         LIMIT 1`,
        [idempotencyEventId],
      )
      return row || null
    },

    async insertCreditNoteAdjustment(conn, adj) {
      const [res] = await conn.execute(
        `INSERT INTO credit_note_adjustments (
           invoice_id, seller_order_id, seller_id, refund_id, adjustment_type,
           reason_code, reason_note, commercial_refund_paise, computed_credit_paise,
           shipping_taxable_paise, shipping_tax_paise, discount_paise,
           line_allocations, status, requested_by, statutory_deadline_warning, review_note
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          adj.invoiceId,
          adj.sellerOrderId,
          adj.sellerId,
          adj.refundId ?? null,
          adj.adjustmentType,
          adj.reasonCode,
          adj.reasonNote ?? null,
          adj.commercialRefundPaise,
          adj.computedCreditPaise,
          adj.shippingTaxablePaise,
          adj.shippingTaxPaise,
          adj.discountPaise,
          JSON.stringify(adj.lineAllocations),
          adj.status,
          adj.requestedBy,
          adj.statutoryDeadlineWarning ? 1 : 0,
          adj.reviewNote ?? null,
        ],
      )
      return Number(res.insertId)
    },

    async lockCreditNoteAdjustment(conn, adjustmentId) {
      const [[row]] = await conn.query(
        `SELECT id, invoice_id AS invoiceId, seller_order_id AS sellerOrderId,
                seller_id AS sellerId, refund_id AS refundId,
                adjustment_type AS adjustmentType, reason_code AS reasonCode, reason_note AS reasonNote,
                commercial_refund_paise AS commercialRefundPaise,
                computed_credit_paise AS computedCreditPaise,
                shipping_taxable_paise AS shippingTaxablePaise,
                shipping_tax_paise AS shippingTaxPaise,
                discount_paise AS discountPaise,
                line_allocations AS lineAllocations, status,
                requested_by AS requestedBy, approved_by AS approvedBy,
                statutory_deadline_warning AS statutoryDeadlineWarning,
                credit_note_id AS creditNoteId
         FROM credit_note_adjustments
         WHERE id = ?
         LIMIT 1
         FOR UPDATE`,
        [adjustmentId],
      )
      if (!row) return null
      return { ...row, lineAllocations: parseJson(row.lineAllocations) || [] }
    },

    async updateCreditNoteAdjustmentReview(conn, adjustmentId, { status, approvedBy, rejectionReason = null, reviewNote = null }) {
      await conn.execute(
        `UPDATE credit_note_adjustments
         SET status = ?, approved_by = ?, approved_at = UTC_TIMESTAMP(3), rejection_reason = ?,
             review_note = COALESCE(?, review_note)
         WHERE id = ?`,
        [status, approvedBy, rejectionReason, reviewNote, adjustmentId],
      )
    },

    async markAdjustmentIssued(conn, adjustmentId, creditNoteId) {
      await conn.execute(
        `UPDATE credit_note_adjustments
         SET status = 'issued', credit_note_id = ?
         WHERE id = ?`,
        [creditNoteId, adjustmentId],
      )
    },

    async insertCreditNote(conn, cn) {
      const [res] = await conn.execute(
        `INSERT INTO credit_notes (
           invoice_id, seller_order_id, refund_id, adjustment_id, idempotency_event_id,
           seller_id, supplier_gstin, financial_year, credit_note_number, status,
           pdf_status, reason, taxable_value_paise, cgst_paise, sgst_paise, utgst_paise, igst_paise,
           shipping_taxable_paise, shipping_tax_paise, discount_paise,
           total_tax_paise, grand_total_paise, commercial_refund_paise, issued_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', 'not_generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          cn.invoiceId,
          cn.sellerOrderId,
          cn.refundId ?? null,
          cn.adjustmentId ?? null,
          cn.idempotencyEventId,
          cn.sellerId,
          cn.supplierGstin,
          cn.financialYear,
          cn.creditNoteNumber,
          cn.reason,
          cn.taxableValuePaise,
          cn.cgstPaise,
          cn.sgstPaise,
          cn.utgstPaise,
          cn.igstPaise,
          cn.shippingTaxablePaise,
          cn.shippingTaxPaise,
          cn.discountPaise,
          cn.totalTaxPaise,
          cn.grandTotalPaise,
          cn.commercialRefundPaise,
          cn.issuedAt,
        ],
      )
      return Number(res.insertId)
    },

    async insertCreditNoteItems(conn, creditNoteId, items) {
      for (const it of items) {
        await conn.execute(
          `INSERT INTO credit_note_items (
             credit_note_id, invoice_item_id, quantity, taxable_value_paise,
             cgst_paise, sgst_paise, utgst_paise, igst_paise, line_total_paise
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            creditNoteId,
            it.invoiceItemId,
            it.quantity,
            it.taxableValuePaise,
            it.cgstPaise,
            it.sgstPaise,
            it.utgstPaise,
            it.igstPaise,
            it.lineTotalPaise,
          ],
        )
      }
    },

    async findCreditNoteDetail(executor, creditNoteId) {
      const [[cn]] = await executor.query(
        `SELECT cn.id, cn.invoice_id AS invoiceId, cn.seller_order_id AS sellerOrderId,
                cn.refund_id AS refundId, cn.adjustment_id AS adjustmentId,
                cn.idempotency_event_id AS idempotencyEventId,
                cn.seller_id AS sellerId, cn.supplier_gstin AS supplierGstin,
                cn.financial_year AS financialYear, cn.credit_note_number AS creditNoteNumber,
                cn.status, cn.pdf_status AS pdfStatus, cn.pdf_sha256 AS pdfSha256,
                cn.pdf_template_version AS pdfTemplateVersion, cn.pdf_generated_at AS pdfGeneratedAt,
                cn.pdf_retry_count AS pdfRetryCount, cn.pdf_last_error AS pdfLastError,
                cn.reason,
                cn.taxable_value_paise AS taxableValuePaise, cn.cgst_paise AS cgstPaise,
                cn.sgst_paise AS sgstPaise, cn.utgst_paise AS utgstPaise, cn.igst_paise AS igstPaise,
                cn.shipping_taxable_paise AS shippingTaxablePaise, cn.shipping_tax_paise AS shippingTaxPaise,
                cn.discount_paise AS discountPaise, cn.total_tax_paise AS totalTaxPaise,
                cn.grand_total_paise AS grandTotalPaise, cn.commercial_refund_paise AS commercialRefundPaise,
                cn.issued_at AS issuedAt,
                i.order_id AS orderId, i.buyer_id AS buyerId,
                i.invoice_number AS originalInvoiceNumber, i.issued_at AS originalInvoiceIssuedAt,
                i.supply_type AS supplyType, i.place_of_supply_state_code AS placeOfSupplyStateCode,
                i.supplier_snapshot AS supplierSnapshot, i.buyer_billing_snapshot AS buyerBillingSnapshot
         FROM credit_notes cn
         INNER JOIN invoices i ON i.id = cn.invoice_id
         WHERE cn.id = ?
         LIMIT 1`,
        [creditNoteId],
      )
      if (!cn) return null
      const [items] = await executor.query(
        `SELECT cni.id, cni.invoice_item_id AS invoiceItemId, cni.quantity,
                cni.taxable_value_paise AS taxableValuePaise, cni.cgst_paise AS cgstPaise,
                cni.sgst_paise AS sgstPaise, cni.utgst_paise AS utgstPaise, cni.igst_paise AS igstPaise,
                cni.line_total_paise AS lineTotalPaise,
                ii.title_snapshot AS titleSnapshot, ii.hsn_sac_code AS hsnSacCode,
                ii.uqc, ii.gst_rate_bps AS gstRateBps
         FROM credit_note_items cni
         LEFT JOIN invoice_items ii ON ii.id = cni.invoice_item_id
         WHERE cni.credit_note_id = ?
         ORDER BY cni.id ASC`,
        [creditNoteId],
      )
      return {
        ...cn,
        supplierSnapshot: parseJson(cn.supplierSnapshot),
        buyerBillingSnapshot: parseJson(cn.buyerBillingSnapshot),
        items,
      }
    },

    async findCreditNotePdfRecord(executor, creditNoteId) {
      const [[row]] = await executor.query(
        `SELECT cn.id, cn.invoice_id AS invoiceId, cn.seller_id AS sellerId,
                cn.credit_note_number AS creditNoteNumber, cn.status,
                cn.pdf_status AS pdfStatus, cn.pdf_object_key AS pdfObjectKey,
                cn.pdf_sha256 AS pdfSha256, cn.pdf_retry_count AS pdfRetryCount,
                i.order_id AS orderId, i.buyer_id AS buyerId
         FROM credit_notes cn
         INNER JOIN invoices i ON i.id = cn.invoice_id
         WHERE cn.id = ?
         LIMIT 1`,
        [creditNoteId],
      )
      return row || null
    },

    async claimCreditNotePdfGeneration(conn, creditNoteId, { claimToken, allowRetry = false, stalePendingSeconds = 120, maxRetries = 5 } = {}) {
      const statusClause = allowRetry
        ? "(pdf_status IN ('not_generated', 'failed') OR (pdf_status = 'pending' AND COALESCE(pdf_claimed_at, updated_at) < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND)))"
        : "pdf_status = 'not_generated'"
      const params = [claimToken, creditNoteId]
      if (allowRetry) params.push(stalePendingSeconds)
      params.push(maxRetries)
      const [res] = await conn.execute(
        `UPDATE credit_notes
         SET pdf_status = 'pending',
             pdf_claim_token = ?,
             pdf_claimed_at = UTC_TIMESTAMP(3)
         WHERE id = ?
           AND status = 'issued'
           AND ${statusClause}
           AND pdf_object_key IS NULL
           AND pdf_retry_count < ?`,
        params,
      )
      return res.affectedRows === 1
    },

    async markCreditNotePdfGenerated(conn, creditNoteId, { claimToken, pdfObjectKey, sha256, templateVersion, generatedAt }) {
      const [res] = await conn.execute(
        `UPDATE credit_notes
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
        [pdfObjectKey, sha256, templateVersion, generatedAt ? new Date(generatedAt) : new Date(), creditNoteId, claimToken],
      )
      return res.affectedRows === 1
    },

    async markCreditNotePdfFailed(conn, creditNoteId, { claimToken, failureReason = null } = {}) {
      const [res] = await conn.execute(
        `UPDATE credit_notes
         SET pdf_status = 'failed',
             pdf_retry_count = pdf_retry_count + 1,
             pdf_last_error = ?,
             pdf_claim_token = NULL,
             pdf_claimed_at = NULL
         WHERE id = ?
           AND pdf_status = 'pending'
           AND pdf_claim_token = ?`,
        [failureReason ? String(failureReason).slice(0, 255) : null, creditNoteId, claimToken],
      )
      return res.affectedRows === 1
    },

    async findBuyerOrderHeader(executor, orderId, buyerId) {
      const [[row]] = await executor.query(
        `SELECT id, buyer_id AS buyerId FROM orders WHERE id = ? AND buyer_id = ? LIMIT 1`,
        [orderId, buyerId],
      )
      return row || null
    },

    async listBuyerOrderCreditNotes(executor, orderId, buyerId) {
      const [items] = await executor.query(
        `SELECT cn.id, cn.invoice_id AS invoiceId, i.invoice_number AS originalInvoiceNumber,
                cn.seller_id AS sellerId, sp.store_name AS storeName,
                cn.credit_note_number AS creditNoteNumber, cn.financial_year AS financialYear,
                cn.status, cn.pdf_status AS pdfStatus, cn.reason,
                cn.taxable_value_paise AS taxableValuePaise, cn.total_tax_paise AS totalTaxPaise,
                cn.grand_total_paise AS grandTotalPaise, cn.issued_at AS issuedAt
         FROM credit_notes cn
         INNER JOIN invoices i ON i.id = cn.invoice_id
         INNER JOIN seller_profiles sp ON sp.id = cn.seller_id
         WHERE i.order_id = ? AND i.buyer_id = ?
         ORDER BY cn.id ASC`,
        [orderId, buyerId],
      )
      return items
    },

    async listSellerCreditNotes(executor, sellerId, { status = '', search = '', page = 1, pageSize = 20 } = {}) {
      const where = ['cn.seller_id = ?']
      const params = [sellerId]
      if (status) {
        where.push('cn.status = ?')
        params.push(status)
      }
      if (search) {
        where.push('(cn.credit_note_number LIKE ? OR i.invoice_number LIKE ?)')
        params.push(`%${search}%`, `%${search}%`)
      }
      const whereSql = where.join(' AND ')
      const limit = Math.min(Math.max(Number(pageSize) || 20, 1), 100)
      const offset = (Math.max(Number(page) || 1, 1) - 1) * limit
      const [[{ total }]] = await executor.query(
        `SELECT COUNT(*) AS total FROM credit_notes cn INNER JOIN invoices i ON i.id = cn.invoice_id WHERE ${whereSql}`,
        params,
      )
      const [items] = await executor.query(
        `SELECT cn.id, cn.invoice_id AS invoiceId, i.invoice_number AS originalInvoiceNumber,
                cn.credit_note_number AS creditNoteNumber, cn.financial_year AS financialYear,
                cn.status, cn.pdf_status AS pdfStatus, cn.reason,
                cn.taxable_value_paise AS taxableValuePaise, cn.total_tax_paise AS totalTaxPaise,
                cn.grand_total_paise AS grandTotalPaise, cn.issued_at AS issuedAt
         FROM credit_notes cn
         INNER JOIN invoices i ON i.id = cn.invoice_id
         WHERE ${whereSql}
         ORDER BY cn.issued_at DESC, cn.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      )
      return { items, total: Number(total), page: Number(page) || 1, pageSize: limit }
    },

    async listAdminCreditNotes(executor, { sellerId = '', status = '', search = '', page = 1, pageSize = 20 } = {}) {
      const where = ['1 = 1']
      const params = []
      if (sellerId) {
        where.push('cn.seller_id = ?')
        params.push(Number(sellerId))
      }
      if (status) {
        where.push('cn.status = ?')
        params.push(status)
      }
      if (search) {
        where.push('(cn.credit_note_number LIKE ? OR i.invoice_number LIKE ? OR sp.store_name LIKE ?)')
        params.push(`%${search}%`, `%${search}%`, `%${search}%`)
      }
      const whereSql = where.join(' AND ')
      const limit = Math.min(Math.max(Number(pageSize) || 20, 1), 100)
      const offset = (Math.max(Number(page) || 1, 1) - 1) * limit
      const [[{ total }]] = await executor.query(
        `SELECT COUNT(*) AS total FROM credit_notes cn INNER JOIN invoices i ON i.id = cn.invoice_id INNER JOIN seller_profiles sp ON sp.id = cn.seller_id WHERE ${whereSql}`,
        params,
      )
      const [items] = await executor.query(
        `SELECT cn.id, cn.invoice_id AS invoiceId, i.invoice_number AS originalInvoiceNumber,
                cn.seller_id AS sellerId, sp.store_name AS storeName,
                cn.credit_note_number AS creditNoteNumber, cn.financial_year AS financialYear,
                cn.status, cn.pdf_status AS pdfStatus, cn.reason,
                cn.taxable_value_paise AS taxableValuePaise, cn.total_tax_paise AS totalTaxPaise,
                cn.grand_total_paise AS grandTotalPaise, cn.issued_at AS issuedAt
         FROM credit_notes cn
         INNER JOIN invoices i ON i.id = cn.invoice_id
         INNER JOIN seller_profiles sp ON sp.id = cn.seller_id
         WHERE ${whereSql}
         ORDER BY cn.issued_at DESC, cn.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      )
      return { items, total: Number(total), page: Number(page) || 1, pageSize: limit }
    },
  }
}
