const IST_OFFSET_MS = 330 * 60 * 1000

/**
 * Converts a UTC Date/ISO string into an IST (+05:30) wall-clock Date object
 * whose UTC getters (getUTCFullYear, getUTCMonth, etc.) reflect IST calendar fields.
 */
export function toIstWallClock(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput)
  if (Number.isNaN(d.getTime())) return null
  return new Date(d.getTime() + IST_OFFSET_MS)
}

export function formatIstDate(dateInput) {
  const w = toIstWallClock(dateInput)
  if (!w) return ''
  const y = w.getUTCFullYear()
  const m = String(w.getUTCMonth() + 1).padStart(2, '0')
  const d = String(w.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function getIstMonthKey(dateInput) {
  const w = toIstWallClock(dateInput)
  if (!w) return ''
  const y = w.getUTCFullYear()
  const m = String(w.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

export function getIstFinancialYear(dateInput) {
  const w = toIstWallClock(dateInput)
  if (!w) return ''
  const y = w.getUTCFullYear()
  const m = w.getUTCMonth() + 1 // 1..12
  const startYear = m >= 4 ? y : y - 1
  const endShort = String((startYear + 1) % 100).padStart(2, '0')
  return `${startYear}-${endShort}`
}

function istMidnightToUtc(year, month1Based, day) {
  return new Date(Date.UTC(year, month1Based - 1, day, 0, 0, 0, 0) - IST_OFFSET_MS)
}

/**
 * Resolves IST-aligned [startUtc, endExclusiveUtc) bounds from FY, month, or custom date range.
 */
export function resolveIstDateRange({ financialYear, month, fromDate, toDate } = {}) {
  let startUtc = null
  let endExclusiveUtc = null

  if (month && /^\d{4}-\d{2}$/.test(String(month).trim())) {
    const [y, m] = String(month).trim().split('-').map(Number)
    if (m >= 1 && m <= 12) {
      startUtc = istMidnightToUtc(y, m, 1)
      const nextY = m === 12 ? y + 1 : y
      const nextM = m === 12 ? 1 : m + 1
      endExclusiveUtc = istMidnightToUtc(nextY, nextM, 1)
    }
  } else if (financialYear && /^\d{4}-\d{2}$/.test(String(financialYear).trim())) {
    const startYear = Number(String(financialYear).trim().slice(0, 4))
    startUtc = istMidnightToUtc(startYear, 4, 1)
    endExclusiveUtc = istMidnightToUtc(startYear + 1, 4, 1)
  } else {
    if (fromDate && /^\d{4}-\d{2}-\d{2}$/.test(String(fromDate).trim())) {
      const [y, m, d] = String(fromDate).trim().split('-').map(Number)
      startUtc = istMidnightToUtc(y, m, d)
    }
    if (toDate && /^\d{4}-\d{2}-\d{2}$/.test(String(toDate).trim())) {
      const [y, m, d] = String(toDate).trim().split('-').map(Number)
      const base = istMidnightToUtc(y, m, d)
      endExclusiveUtc = new Date(base.getTime() + 24 * 60 * 60 * 1000)
    }
  }

  return { startUtc, endExclusiveUtc }
}

function buildInvoiceWhere(filters, { forceIssuedOnly = true } = {}) {
  const clauses = []
  const params = []
  const { startUtc, endExclusiveUtc } = resolveIstDateRange(filters)

  if (forceIssuedOnly) {
    clauses.push("i.invoice_status = 'issued'")
  } else if (filters.invoiceStatus) {
    clauses.push('i.invoice_status = ?')
    params.push(String(filters.invoiceStatus))
  }

  if (filters.sellerId) {
    clauses.push('i.seller_id = ?')
    params.push(Number(filters.sellerId))
  }
  if (filters.state) {
    clauses.push('i.place_of_supply_state_code = ?')
    params.push(String(filters.state).trim())
  }
  if (filters.buyerType === 'b2b') {
    clauses.push("JSON_EXTRACT(i.buyer_billing_snapshot, '$.isB2b') = true")
  } else if (filters.buyerType === 'b2c') {
    clauses.push("COALESCE(JSON_EXTRACT(i.buyer_billing_snapshot, '$.isB2b'), false) = false")
  }
  if (startUtc) {
    clauses.push('i.issued_at >= ?')
    params.push(startUtc)
  }
  if (endExclusiveUtc) {
    clauses.push('i.issued_at < ?')
    params.push(endExclusiveUtc)
  }

  return {
    whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  }
}

function buildCreditNoteWhere(filters) {
  const clauses = ["cn.status = 'issued'"]
  const params = []
  const { startUtc, endExclusiveUtc } = resolveIstDateRange(filters)

  if (filters.sellerId) {
    clauses.push('cn.seller_id = ?')
    params.push(Number(filters.sellerId))
  }
  if (filters.state) {
    clauses.push('i.place_of_supply_state_code = ?')
    params.push(String(filters.state).trim())
  }
  if (filters.buyerType === 'b2b') {
    clauses.push("JSON_EXTRACT(i.buyer_billing_snapshot, '$.isB2b') = true")
  } else if (filters.buyerType === 'b2c') {
    clauses.push("COALESCE(JSON_EXTRACT(i.buyer_billing_snapshot, '$.isB2b'), false) = false")
  }
  if (startUtc) {
    clauses.push('cn.issued_at >= ?')
    params.push(startUtc)
  }
  if (endExclusiveUtc) {
    clauses.push('cn.issued_at < ?')
    params.push(endExclusiveUtc)
  }

  return {
    whereSql: `WHERE ${clauses.join(' AND ')}`,
    params,
  }
}

export function createGstReportsRepository() {
  return {
    async listIssuedInvoicesForReport(executor, filters = {}) {
      const { whereSql, params } = buildInvoiceWhere(filters, { forceIssuedOnly: true })
      const [rows] = await executor.query(
        `SELECT i.id, i.order_id AS orderId, i.seller_order_id AS sellerOrderId,
                i.seller_id AS sellerId, i.supplier_gstin AS supplierGstin,
                i.financial_year AS financialYear, i.invoice_number AS invoiceNumber,
                i.invoice_status AS invoiceStatus, i.pdf_status AS pdfStatus,
                i.supply_type AS supplyType, i.place_of_supply_state_code AS placeOfSupplyStateCode,
                i.taxable_value_paise AS taxableValuePaise,
                i.cgst_paise AS cgstPaise, i.sgst_paise AS sgstPaise,
                i.utgst_paise AS utgstPaise, i.igst_paise AS igstPaise,
                i.shipping_taxable_paise AS shippingTaxablePaise, i.shipping_tax_paise AS shippingTaxPaise,
                i.discount_paise AS discountPaise,
                i.total_tax_paise AS totalTaxPaise, i.grand_total_paise AS grandTotalPaise,
                i.buyer_billing_snapshot AS buyerBillingSnapshot,
                i.issued_at AS issuedAt
         FROM invoices i
         ${whereSql}
         ORDER BY i.issued_at DESC, i.id DESC`,
        params,
      )
      return rows
    },

    async listIssuedCreditNotesForReport(executor, filters = {}) {
      const { whereSql, params } = buildCreditNoteWhere(filters)
      const [rows] = await executor.query(
        `SELECT cn.id, cn.invoice_id AS invoiceId, cn.seller_order_id AS sellerOrderId,
                cn.refund_id AS refundId, cn.adjustment_id AS adjustmentId,
                cn.seller_id AS sellerId, cn.supplier_gstin AS supplierGstin,
                cn.financial_year AS financialYear, cn.credit_note_number AS creditNoteNumber,
                cn.status, cn.pdf_status AS pdfStatus, cn.reason,
                cn.taxable_value_paise AS taxableValuePaise,
                cn.cgst_paise AS cgstPaise, cn.sgst_paise AS sgstPaise,
                cn.utgst_paise AS utgstPaise, cn.igst_paise AS igstPaise,
                cn.shipping_taxable_paise AS shippingTaxablePaise, cn.shipping_tax_paise AS shippingTaxPaise,
                cn.total_tax_paise AS totalTaxPaise, cn.grand_total_paise AS grandTotalPaise,
                cn.commercial_refund_paise AS commercialRefundPaise,
                cn.issued_at AS issuedAt,
                i.order_id AS orderId,
                i.invoice_number AS originalInvoiceNumber,
                i.issued_at AS originalInvoiceIssuedAt,
                i.supply_type AS supplyType,
                i.place_of_supply_state_code AS placeOfSupplyStateCode,
                i.buyer_billing_snapshot AS buyerBillingSnapshot
         FROM credit_notes cn
         INNER JOIN invoices i ON i.id = cn.invoice_id
         ${whereSql}
         ORDER BY cn.issued_at DESC, cn.id DESC`,
        params,
      )
      return rows
    },

    async listIssuedInvoiceItemsForReport(executor, filters = {}) {
      const { whereSql, params } = buildInvoiceWhere(filters, { forceIssuedOnly: true })
      const rateClause = filters.gstRateBps != null && filters.gstRateBps !== ''
        ? `${whereSql ? 'AND' : 'WHERE'} ii.gst_rate_bps = ?`
        : ''
      if (rateClause) params.push(Number(filters.gstRateBps))

      const [rows] = await executor.query(
        `SELECT ii.id, ii.invoice_id AS invoiceId, ii.hsn_sac_code AS hsnSacCode,
                ii.uqc, ii.gst_rate_bps AS gstRateBps, ii.quantity,
                ii.taxable_value_paise AS taxableValuePaise,
                ii.cgst_paise AS cgstPaise, ii.sgst_paise AS sgstPaise,
                ii.utgst_paise AS utgstPaise, ii.igst_paise AS igstPaise,
                ii.line_total_paise AS lineTotalPaise
         FROM invoice_items ii
         INNER JOIN invoices i ON i.id = ii.invoice_id
         ${whereSql} ${rateClause}`,
        params,
      )
      return rows
    },

    async listIssuedCreditNoteItemsForReport(executor, filters = {}) {
      const { whereSql, params } = buildCreditNoteWhere(filters)
      const rateClause = filters.gstRateBps != null && filters.gstRateBps !== ''
        ? 'AND ii.gst_rate_bps = ?'
        : ''
      if (rateClause) params.push(Number(filters.gstRateBps))

      const [rows] = await executor.query(
        `SELECT cni.id, cni.credit_note_id AS creditNoteId, cni.invoice_item_id AS invoiceItemId,
                cni.quantity, cni.taxable_value_paise AS taxableValuePaise,
                cni.cgst_paise AS cgstPaise, cni.sgst_paise AS sgstPaise,
                cni.utgst_paise AS utgstPaise, cni.igst_paise AS igstPaise,
                cni.line_total_paise AS lineTotalPaise,
                ii.hsn_sac_code AS hsnSacCode, ii.uqc, ii.gst_rate_bps AS gstRateBps
         FROM credit_note_items cni
         INNER JOIN credit_notes cn ON cn.id = cni.credit_note_id
         INNER JOIN invoices i ON i.id = cn.invoice_id
         LEFT JOIN invoice_items ii ON ii.id = cni.invoice_item_id
         ${whereSql} ${rateClause}`,
        params,
      )
      return rows
    },

    async getOperationalHealthCounts(executor, filters = {}) {
      const sellerClause = filters.sellerId ? 'AND seller_id = ?' : ''
      const sellerParams = filters.sellerId ? [Number(filters.sellerId)] : []

      const [[invOps]] = await executor.query(
        `SELECT
           SUM(CASE WHEN invoice_status = 'draft' THEN 1 ELSE 0 END) AS draftInvoices,
           SUM(CASE WHEN pdf_status = 'failed' THEN 1 ELSE 0 END) AS failedInvoicePdfs
         FROM invoices
         WHERE 1=1 ${sellerClause}`,
        sellerParams,
      )

      const [[cnTableRow]] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME IN ('credit_notes', 'credit_note_adjustments')`,
      )
      const has030Tables = Number(cnTableRow?.cnt || 0) >= 2

      let failedCnPdfs = 0
      let pendingAdj = 0
      let unreconciledAdj = 0
      if (has030Tables) {
        const [[cnOps]] = await executor.query(
          `SELECT SUM(CASE WHEN pdf_status = 'failed' THEN 1 ELSE 0 END) AS failedCnPdfs
           FROM credit_notes
           WHERE 1=1 ${sellerClause}`,
          sellerParams,
        )
        failedCnPdfs = Number(cnOps?.failedCnPdfs || 0)

        const [[adjOps]] = await executor.query(
          `SELECT
             SUM(CASE WHEN status IN ('requested', 'approved', 'review_required') THEN 1 ELSE 0 END) AS pendingAdj,
             SUM(CASE WHEN status = 'approved' AND credit_note_id IS NULL THEN 1 ELSE 0 END) AS unreconciledAdj
           FROM credit_note_adjustments
           WHERE 1=1 ${sellerClause}`,
          sellerParams,
        )
        pendingAdj = Number(adjOps?.pendingAdj || 0)
        unreconciledAdj = Number(adjOps?.unreconciledAdj || 0)
      }

      const [[compTableRow]] = await executor.query(
        `SELECT COUNT(*) AS cnt
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'seller_invoice_settings'`,
      )
      let missingCompliance = 0
      if (Number(compTableRow?.cnt || 0) >= 1) {
        const [[comp]] = await executor.query(
          `SELECT COUNT(*) AS missingCompliance
           FROM seller_invoice_settings
           WHERE verification_status <> 'approved' OR gstin IS NULL OR gstin = ''`,
        )
        missingCompliance = Number(comp?.missingCompliance || 0)
      }

      return {
        pendingDocumentsCount: Number(invOps?.draftInvoices || 0) + pendingAdj,
        failedPdfsCount: Number(invOps?.failedInvoicePdfs || 0) + failedCnPdfs,
        missingComplianceInfoCount: missingCompliance,
        unreconciledAdjustmentsCount: unreconciledAdj,
      }
    },

    async listOrdersForReconciliation(executor, filters = {}) {
      const clauses = []
      const params = []
      const { startUtc, endExclusiveUtc } = resolveIstDateRange(filters)

      if (filters.sellerId) {
        clauses.push('so.seller_id = ?')
        params.push(Number(filters.sellerId))
      }
      if (startUtc) {
        clauses.push('o.created_at >= ?')
        params.push(startUtc)
      }
      if (endExclusiveUtc) {
        clauses.push('o.created_at < ?')
        params.push(endExclusiveUtc)
      }

      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
      const [rows] = await executor.query(
        `SELECT so.id AS sellerOrderId, so.order_id AS orderId, so.seller_id AS sellerId,
                (so.item_subtotal_paise + so.shipping_total_paise) AS sellerOrderTotalPaise,
                so.status AS sellerOrderStatus,
                o.grand_total_paise AS orderTotalPaise, o.payment_state AS paymentStatus,
                o.created_at AS orderCreatedAt
         FROM seller_orders so
         INNER JOIN orders o ON o.id = so.order_id
         ${whereSql}
         ORDER BY o.created_at DESC, so.id DESC`,
        params,
      )
      return rows
    },

    async listConfirmedPaymentsForOrders(executor, orderIds) {
      if (!orderIds.length) return []
      const [rows] = await executor.query(
        `SELECT order_id AS orderId, SUM(amount_paise) AS confirmedPaymentPaise
         FROM payments
         WHERE order_id IN (${orderIds.map(() => '?').join(',')})
           AND status IN ('paid', 'refunded')
         GROUP BY order_id`,
        orderIds,
      )
      return rows
    },

    async listCompletedRefundsForSellerOrders(executor, sellerOrderIds) {
      if (!sellerOrderIds.length) return []
      const [rows] = await executor.query(
        `SELECT seller_order_id AS sellerOrderId, SUM(amount_paise) AS completedRefundPaise
         FROM refunds
         WHERE seller_order_id IN (${sellerOrderIds.map(() => '?').join(',')})
           AND status = 'processed'
         GROUP BY seller_order_id`,
        sellerOrderIds,
      )
      return rows
    },
  }
}
