import { recordAuditLog } from '../audit/audit.repository.js'
import {
  createGstReportsRepository,
  formatIstDate,
  getIstFinancialYear,
  getIstMonthKey,
} from './gst-reports.repository.js'

export const MANAGEMENT_REPORT_LABEL = 'Management report - not a filed return'
export const DEFAULT_CSV_ROW_CAP = 5000

const VALID_SELLER_REPORT_TYPES = new Set([
  'sales_register',
  'invoice_register',
  'credit_note_register',
  'rate_wise',
  'hsn_sac_wise',
  'inter_intra_state',
  'b2b_b2c',
  'monthly',
])

function createReportError(status, code, message) {
  const err = new Error(message)
  err.status = status
  err.code = code
  err.publicMessage = message
  return err
}

function parseSnapshot(raw) {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function getBuyerCategory(buyerSnapshotRaw) {
  const snap = parseSnapshot(buyerSnapshotRaw)
  const isB2b = Boolean(snap?.isB2b && snap?.buyerGstin)
  return {
    isB2b,
    buyerType: isB2b ? 'B2B' : 'B2C',
    // Privacy: never expose B2C buyer name/address/GSTIN; only B2B GSTIN when B2B
    buyerGstin: isB2b ? String(snap.buyerGstin) : null,
  }
}

function paginateArray(items, { page = 1, pageSize = 25 } = {}) {
  const safePage = Math.max(1, Number(page) || 1)
  const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 25))
  const total = items.length
  const totalPages = Math.max(1, Math.ceil(total / safeSize))
  const offset = (safePage - 1) * safeSize
  return {
    items: items.slice(offset, offset + safeSize),
    pagination: {
      page: safePage,
      pageSize: safeSize,
      total,
      totalPages,
    },
  }
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) and applies RFC 4180 CSV escaping.
 */
export function sanitizeCsvCell(value) {
  if (value == null) return ''
  let str = String(value)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

export function sanitizeReportFilename(base) {
  const cleaned = String(base || 'gst-report')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return `${cleaned || 'gst-report'}.csv`
}

export function buildCsvDocument({ headers, rows, maxRows = DEFAULT_CSV_ROW_CAP, reportLabel = MANAGEMENT_REPORT_LABEL }) {
  const cap = Math.max(1, Number(maxRows) || DEFAULT_CSV_ROW_CAP)
  const capped = rows.length > cap
  const sliced = capped ? rows.slice(0, cap) : rows

  const lines = [
    [sanitizeCsvCell(reportLabel)].join(','),
    headers.map(sanitizeCsvCell).join(','),
    ...sliced.map((row) => headers.map((h) => sanitizeCsvCell(row[h])).join(',')),
  ]
  if (capped) {
    lines.push(sanitizeCsvCell(`Row cap reached (${cap} rows). Narrow date or seller filters to export remaining records.`))
  }

  return {
    csv: lines.join('\r\n'),
    rowCount: sliced.length,
    totalAvailableRows: rows.length,
    capped,
    maxRows: cap,
    notice: capped ? `Export capped at ${cap} rows (${rows.length} total). Narrow filters to export all rows.` : null,
  }
}

function summarizeDocuments(invoices, creditNotes) {
  const inv = invoices.reduce(
    (acc, r) => {
      acc.grossInvoicedSalesPaise += Number(r.grandTotalPaise || 0)
      acc.taxableSalesPaise += Number(r.taxableValuePaise || 0)
      acc.cgstPaise += Number(r.cgstPaise || 0)
      acc.sgstPaise += Number(r.sgstPaise || 0)
      acc.utgstPaise += Number(r.utgstPaise || 0)
      acc.igstPaise += Number(r.igstPaise || 0)
      acc.totalGstPaise += Number(r.totalTaxPaise || 0)
      return acc
    },
    {
      grossInvoicedSalesPaise: 0,
      taxableSalesPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 0,
      totalGstPaise: 0,
    },
  )

  const cn = creditNotes.reduce(
    (acc, r) => {
      acc.creditNotesGrossPaise += Number(r.grandTotalPaise || 0)
      acc.creditNotesTaxablePaise += Number(r.taxableValuePaise || 0)
      acc.creditNotesCgstPaise += Number(r.cgstPaise || 0)
      acc.creditNotesSgstPaise += Number(r.sgstPaise || 0)
      acc.creditNotesUtgstPaise += Number(r.utgstPaise || 0)
      acc.creditNotesIgstPaise += Number(r.igstPaise || 0)
      acc.creditNotesTotalGstPaise += Number(r.totalTaxPaise || 0)
      return acc
    },
    {
      creditNotesGrossPaise: 0,
      creditNotesTaxablePaise: 0,
      creditNotesCgstPaise: 0,
      creditNotesSgstPaise: 0,
      creditNotesUtgstPaise: 0,
      creditNotesIgstPaise: 0,
      creditNotesTotalGstPaise: 0,
    },
  )

  return {
    ...inv,
    ...cn,
    netTaxableSalesPaise: inv.taxableSalesPaise - cn.creditNotesTaxablePaise,
    netCgstPaise: inv.cgstPaise - cn.creditNotesCgstPaise,
    netSgstPaise: inv.sgstPaise - cn.creditNotesSgstPaise,
    netUtgstPaise: inv.utgstPaise - cn.creditNotesUtgstPaise,
    netIgstPaise: inv.igstPaise - cn.creditNotesIgstPaise,
    netGstPaise: inv.totalGstPaise - cn.creditNotesTotalGstPaise,
    netSalesGrandTotalPaise: inv.grossInvoicedSalesPaise - cn.creditNotesGrossPaise,
    invoiceCount: invoices.length,
    creditNoteCount: creditNotes.length,
  }
}

export function createGstReportsService(pool, { repo = createGstReportsRepository(), csvRowCap = DEFAULT_CSV_ROW_CAP } = {}) {
  function assertSellerAuth(auth) {
    const sellerId = auth?.sellerProfile?.id
    if (!auth?.user?.id || auth.user.role !== 'seller' || !sellerId) {
      throw createReportError(403, 'forbidden', 'Seller account required.')
    }
    return Number(sellerId)
  }

  function assertAdminAuth(auth) {
    if (!auth?.user?.id || auth.user.role !== 'admin') {
      throw createReportError(403, 'forbidden', 'Admin account required.')
    }
  }

  async function buildSellerReportData(sellerId, reportType, filters = {}) {
    if (!VALID_SELLER_REPORT_TYPES.has(reportType)) {
      throw createReportError(422, 'invalid_report_type', 'Unsupported seller GST report type.')
    }
    const scopedFilters = { ...filters, sellerId }

    if (reportType === 'invoice_register') {
      const invoices = await repo.listIssuedInvoicesForReport(pool, scopedFilters)
      const rows = invoices.map((inv) => {
        const buyer = getBuyerCategory(inv.buyerBillingSnapshot)
        return {
          documentType: 'invoice',
          documentNumber: inv.invoiceNumber,
          documentDateIst: formatIstDate(inv.issuedAt),
          istMonth: getIstMonthKey(inv.issuedAt),
          financialYear: getIstFinancialYear(inv.issuedAt),
          placeOfSupplyStateCode: inv.placeOfSupplyStateCode,
          supplyType: inv.supplyType,
          buyerType: buyer.buyerType,
          buyerGstin: buyer.buyerGstin,
          taxableValuePaise: Number(inv.taxableValuePaise || 0),
          cgstPaise: Number(inv.cgstPaise || 0),
          sgstPaise: Number(inv.sgstPaise || 0),
          utgstPaise: Number(inv.utgstPaise || 0),
          igstPaise: Number(inv.igstPaise || 0),
          totalTaxPaise: Number(inv.totalTaxPaise || 0),
          grandTotalPaise: Number(inv.grandTotalPaise || 0),
        }
      })
      return { rows, headers: ['documentType', 'documentNumber', 'documentDateIst', 'istMonth', 'financialYear', 'placeOfSupplyStateCode', 'supplyType', 'buyerType', 'buyerGstin', 'taxableValuePaise', 'cgstPaise', 'sgstPaise', 'utgstPaise', 'igstPaise', 'totalTaxPaise', 'grandTotalPaise'] }
    }

    if (reportType === 'credit_note_register') {
      const creditNotes = await repo.listIssuedCreditNotesForReport(pool, scopedFilters)
      const rows = creditNotes.map((cn) => {
        const buyer = getBuyerCategory(cn.buyerBillingSnapshot)
        return {
          documentType: 'credit_note',
          documentNumber: cn.creditNoteNumber,
          documentDateIst: formatIstDate(cn.issuedAt),
          istMonth: getIstMonthKey(cn.issuedAt),
          financialYear: getIstFinancialYear(cn.issuedAt),
          originalInvoiceNumber: cn.originalInvoiceNumber,
          originalInvoiceDateIst: formatIstDate(cn.originalInvoiceIssuedAt),
          originalInvoicePeriod: getIstMonthKey(cn.originalInvoiceIssuedAt),
          placeOfSupplyStateCode: cn.placeOfSupplyStateCode,
          supplyType: cn.supplyType,
          buyerType: buyer.buyerType,
          buyerGstin: buyer.buyerGstin,
          taxableValuePaise: Number(cn.taxableValuePaise || 0),
          cgstPaise: Number(cn.cgstPaise || 0),
          sgstPaise: Number(cn.sgstPaise || 0),
          utgstPaise: Number(cn.utgstPaise || 0),
          igstPaise: Number(cn.igstPaise || 0),
          totalTaxPaise: Number(cn.totalTaxPaise || 0),
          grandTotalPaise: Number(cn.grandTotalPaise || 0),
        }
      })
      return { rows, headers: ['documentType', 'documentNumber', 'documentDateIst', 'istMonth', 'financialYear', 'originalInvoiceNumber', 'originalInvoiceDateIst', 'originalInvoicePeriod', 'placeOfSupplyStateCode', 'supplyType', 'buyerType', 'buyerGstin', 'taxableValuePaise', 'cgstPaise', 'sgstPaise', 'utgstPaise', 'igstPaise', 'totalTaxPaise', 'grandTotalPaise'] }
    }

    if (reportType === 'sales_register') {
      const [invoices, creditNotes] = await Promise.all([
        repo.listIssuedInvoicesForReport(pool, scopedFilters),
        repo.listIssuedCreditNotesForReport(pool, scopedFilters),
      ])
      const rows = [
        ...invoices.map((inv) => {
          const buyer = getBuyerCategory(inv.buyerBillingSnapshot)
          return {
            documentType: 'invoice',
            documentNumber: inv.invoiceNumber,
            documentDateIst: formatIstDate(inv.issuedAt),
            istMonth: getIstMonthKey(inv.issuedAt),
            originalInvoiceNumber: '',
            originalInvoicePeriod: '',
            placeOfSupplyStateCode: inv.placeOfSupplyStateCode,
            supplyType: inv.supplyType,
            buyerType: buyer.buyerType,
            signedTaxablePaise: Number(inv.taxableValuePaise || 0),
            signedTotalGstPaise: Number(inv.totalTaxPaise || 0),
            signedGrandTotalPaise: Number(inv.grandTotalPaise || 0),
            _sortTs: new Date(inv.issuedAt).getTime(),
          }
        }),
        ...creditNotes.map((cn) => {
          const buyer = getBuyerCategory(cn.buyerBillingSnapshot)
          return {
            documentType: 'credit_note',
            documentNumber: cn.creditNoteNumber,
            documentDateIst: formatIstDate(cn.issuedAt),
            istMonth: getIstMonthKey(cn.issuedAt),
            originalInvoiceNumber: cn.originalInvoiceNumber || '',
            originalInvoicePeriod: getIstMonthKey(cn.originalInvoiceIssuedAt),
            placeOfSupplyStateCode: cn.placeOfSupplyStateCode,
            supplyType: cn.supplyType,
            buyerType: buyer.buyerType,
            signedTaxablePaise: -Number(cn.taxableValuePaise || 0),
            signedTotalGstPaise: -Number(cn.totalTaxPaise || 0),
            signedGrandTotalPaise: -Number(cn.grandTotalPaise || 0),
            _sortTs: new Date(cn.issuedAt).getTime(),
          }
        }),
      ]
        .sort((a, b) => b._sortTs - a._sortTs)
        .map(({ _sortTs, ...rest }) => rest)

      return { rows, headers: ['documentType', 'documentNumber', 'documentDateIst', 'istMonth', 'originalInvoiceNumber', 'originalInvoicePeriod', 'placeOfSupplyStateCode', 'supplyType', 'buyerType', 'signedTaxablePaise', 'signedTotalGstPaise', 'signedGrandTotalPaise'] }
    }

    if (reportType === 'rate_wise' || reportType === 'hsn_sac_wise') {
      const [invItems, cnItems] = await Promise.all([
        repo.listIssuedInvoiceItemsForReport(pool, scopedFilters),
        repo.listIssuedCreditNoteItemsForReport(pool, scopedFilters),
      ])
      const map = new Map()
      const keyFn =
        reportType === 'rate_wise'
          ? (it) => String(Number(it.gstRateBps || 0))
          : (it) => `${it.hsnSacCode || 'UNKNOWN'}|${it.uqc || 'NOS'}`

      const applyItem = (it, sign) => {
        const key = keyFn(it)
        if (!map.has(key)) {
          map.set(
            key,
            reportType === 'rate_wise'
              ? { gstRateBps: Number(it.gstRateBps || 0), netQuantity: 0, netTaxablePaise: 0, netCgstPaise: 0, netSgstPaise: 0, netUtgstPaise: 0, netIgstPaise: 0, netTotalPaise: 0 }
              : { hsnSacCode: it.hsnSacCode || 'UNKNOWN', uqc: it.uqc || 'NOS', netQuantity: 0, netTaxablePaise: 0, netCgstPaise: 0, netSgstPaise: 0, netUtgstPaise: 0, netIgstPaise: 0, netTotalPaise: 0 },
          )
        }
        const entry = map.get(key)
        entry.netQuantity += sign * Number(it.quantity || 0)
        entry.netTaxablePaise += sign * Number(it.taxableValuePaise || 0)
        entry.netCgstPaise += sign * Number(it.cgstPaise || 0)
        entry.netSgstPaise += sign * Number(it.sgstPaise || 0)
        entry.netUtgstPaise += sign * Number(it.utgstPaise || 0)
        entry.netIgstPaise += sign * Number(it.igstPaise || 0)
        entry.netTotalPaise += sign * Number(it.lineTotalPaise || 0)
      }

      invItems.forEach((it) => applyItem(it, 1))
      cnItems.forEach((it) => applyItem(it, -1))
      const rows = [...map.values()]
      const headers =
        reportType === 'rate_wise'
          ? ['gstRateBps', 'netQuantity', 'netTaxablePaise', 'netCgstPaise', 'netSgstPaise', 'netUtgstPaise', 'netIgstPaise', 'netTotalPaise']
          : ['hsnSacCode', 'uqc', 'netQuantity', 'netTaxablePaise', 'netCgstPaise', 'netSgstPaise', 'netUtgstPaise', 'netIgstPaise', 'netTotalPaise']
      return { rows, headers }
    }

    // inter_intra_state | b2b_b2c | monthly (header-level separate queries combined in code)
    const [invoices, creditNotes] = await Promise.all([
      repo.listIssuedInvoicesForReport(pool, scopedFilters),
      repo.listIssuedCreditNotesForReport(pool, scopedFilters),
    ])
    const groups = new Map()
    const groupMeta = (doc) => {
      if (reportType === 'inter_intra_state') {
        return {
          key: `${doc.supplyType}|${doc.placeOfSupplyStateCode}`,
          base: { supplyType: doc.supplyType, placeOfSupplyStateCode: doc.placeOfSupplyStateCode },
        }
      }
      if (reportType === 'b2b_b2c') {
        const b = getBuyerCategory(doc.buyerBillingSnapshot)
        return { key: b.buyerType, base: { buyerType: b.buyerType } }
      }
      const m = getIstMonthKey(doc.issuedAt)
      return { key: m, base: { istMonth: m, financialYear: getIstFinancialYear(doc.issuedAt) } }
    }

    const applyDoc = (doc, isCn) => {
      const { key, base } = groupMeta(doc)
      if (!groups.has(key)) {
        groups.set(key, {
          ...base,
          invoiceCount: 0,
          creditNoteCount: 0,
          grossSalesPaise: 0,
          creditNotesPaise: 0,
          netTaxablePaise: 0,
          netGstPaise: 0,
        })
      }
      const g = groups.get(key)
      const sign = isCn ? -1 : 1
      if (isCn) {
        g.creditNoteCount += 1
        g.creditNotesPaise += Number(doc.grandTotalPaise || 0)
      } else {
        g.invoiceCount += 1
        g.grossSalesPaise += Number(doc.grandTotalPaise || 0)
      }
      g.netTaxablePaise += sign * Number(doc.taxableValuePaise || 0)
      g.netGstPaise += sign * Number(doc.totalTaxPaise || 0)
    }

    invoices.forEach((d) => applyDoc(d, false))
    creditNotes.forEach((d) => applyDoc(d, true))
    const rows = [...groups.values()]
    const headers =
      reportType === 'inter_intra_state'
        ? ['supplyType', 'placeOfSupplyStateCode', 'invoiceCount', 'creditNoteCount', 'grossSalesPaise', 'creditNotesPaise', 'netTaxablePaise', 'netGstPaise']
        : reportType === 'b2b_b2c'
          ? ['buyerType', 'invoiceCount', 'creditNoteCount', 'grossSalesPaise', 'creditNotesPaise', 'netTaxablePaise', 'netGstPaise']
          : ['istMonth', 'financialYear', 'invoiceCount', 'creditNoteCount', 'grossSalesPaise', 'creditNotesPaise', 'netTaxablePaise', 'netGstPaise']
    return { rows, headers }
  }

  async function buildReconciliationRows(filters = {}) {
    const [sellerOrders, invoices, creditNotes] = await Promise.all([
      repo.listOrdersForReconciliation(pool, filters),
      repo.listIssuedInvoicesForReport(pool, filters),
      repo.listIssuedCreditNotesForReport(pool, filters),
    ])

    const orderIds = [...new Set(sellerOrders.map((so) => Number(so.orderId)).filter(Boolean))]
    const sellerOrderIds = [...new Set(sellerOrders.map((so) => Number(so.sellerOrderId)).filter(Boolean))]

    const [payments, refunds] = await Promise.all([
      repo.listConfirmedPaymentsForOrders(pool, orderIds),
      repo.listCompletedRefundsForSellerOrders(pool, sellerOrderIds),
    ])

    const paymentByOrder = new Map(payments.map((p) => [Number(p.orderId), Number(p.confirmedPaymentPaise || 0)]))
    const refundBySo = new Map(refunds.map((r) => [Number(r.sellerOrderId), Number(r.completedRefundPaise || 0)]))

    const invBySo = new Map()
    for (const inv of invoices) {
      const k = Number(inv.sellerOrderId)
      if (!invBySo.has(k)) invBySo.set(k, [])
      invBySo.get(k).push(inv)
    }

    const cnBySo = new Map()
    for (const cn of creditNotes) {
      const k = Number(cn.sellerOrderId)
      if (!cnBySo.has(k)) cnBySo.set(k, [])
      cnBySo.get(k).push(cn)
    }

    const rows = sellerOrders.map((so) => {
      const soInvoices = invBySo.get(Number(so.sellerOrderId)) || []
      const soCns = cnBySo.get(Number(so.sellerOrderId)) || []
      const orderValuePaise = Number(so.sellerOrderTotalPaise || 0)
      const confirmedPaymentPaise = paymentByOrder.get(Number(so.orderId)) || 0
      const invoicedAmountPaise = soInvoices.reduce((s, i) => s + Number(i.grandTotalPaise || 0), 0)
      const completedRefundPaise = refundBySo.get(Number(so.sellerOrderId)) || 0
      const creditNoteAmountPaise = soCns.reduce((s, c) => s + Number(c.grandTotalPaise || 0), 0)
      const netGstDocumentPaise = invoicedAmountPaise - creditNoteAmountPaise

      const timingDifferences = []
      if (confirmedPaymentPaise > 0 && invoicedAmountPaise === 0) {
        timingDifferences.push('payment_without_invoice')
      }
      if (completedRefundPaise > 0 && creditNoteAmountPaise === 0) {
        timingDifferences.push('refund_without_credit_note')
      }
      for (const cn of soCns) {
        if (getIstMonthKey(cn.issuedAt) !== getIstMonthKey(cn.originalInvoiceIssuedAt)) {
          timingDifferences.push('credit_note_in_later_period')
          break
        }
      }
      if (invoicedAmountPaise > 0 && completedRefundPaise !== creditNoteAmountPaise) {
        timingDifferences.push('refund_credit_note_amount_diff')
      }

      return {
        orderId: Number(so.orderId),
        sellerOrderId: Number(so.sellerOrderId),
        sellerId: Number(so.sellerId),
        orderDateIst: formatIstDate(so.orderCreatedAt),
        orderValuePaise,
        confirmedPaymentPaise,
        invoicedAmountPaise,
        completedRefundPaise,
        creditNoteAmountPaise,
        netGstDocumentPaise,
        remainingBalancePaise: orderValuePaise - netGstDocumentPaise,
        timingDifferences,
      }
    })

    return {
      rows,
      headers: [
        'orderId',
        'sellerOrderId',
        'sellerId',
        'orderDateIst',
        'orderValuePaise',
        'confirmedPaymentPaise',
        'invoicedAmountPaise',
        'completedRefundPaise',
        'creditNoteAmountPaise',
        'netGstDocumentPaise',
        'remainingBalancePaise',
      ],
    }
  }

  return {
    async getAdminReportSummary(auth, filters = {}) {
      assertAdminAuth(auth)
      const [invoices, creditNotes, health] = await Promise.all([
        repo.listIssuedInvoicesForReport(pool, filters),
        repo.listIssuedCreditNotesForReport(pool, filters),
        repo.getOperationalHealthCounts(pool, filters),
      ])
      return {
        reportLabel: MANAGEMENT_REPORT_LABEL,
        filters,
        summary: {
          ...summarizeDocuments(invoices, creditNotes),
          ...health,
        },
      }
    },

    async getSellerReport(auth, reportType, filters = {}) {
      const sellerId = assertSellerAuth(auth)
      const { rows } = await buildSellerReportData(sellerId, reportType, filters)
      const paged = paginateArray(rows, filters)
      return {
        reportLabel: MANAGEMENT_REPORT_LABEL,
        reportType,
        sellerId,
        ...paged,
      }
    },

    async getReconciliationReport(auth, filters = {}) {
      let scopedFilters = { ...filters }
      if (auth?.user?.role === 'seller') {
        scopedFilters.sellerId = assertSellerAuth(auth)
      } else {
        assertAdminAuth(auth)
      }
      const { rows } = await buildReconciliationRows(scopedFilters)
      const paged = paginateArray(rows, filters)
      return {
        reportLabel: MANAGEMENT_REPORT_LABEL,
        ...paged,
      }
    },

    async exportReportCsv(auth, { scope = 'seller', reportType = 'sales_register', filters = {}, maxRows = csvRowCap } = {}) {
      let actorRole = 'seller'
      let data
      if (scope === 'admin') {
        assertAdminAuth(auth)
        actorRole = 'admin'
        if (reportType === 'reconciliation') {
          data = await buildReconciliationRows(filters)
        } else {
          const [invoices, creditNotes] = await Promise.all([
            repo.listIssuedInvoicesForReport(pool, filters),
            repo.listIssuedCreditNotesForReport(pool, filters),
          ])
          const summary = summarizeDocuments(invoices, creditNotes)
          data = {
            rows: [summary],
            headers: Object.keys(summary),
          }
        }
      } else {
        const sellerId = assertSellerAuth(auth)
        if (reportType === 'reconciliation') {
          data = await buildReconciliationRows({ ...filters, sellerId })
        } else {
          data = await buildSellerReportData(sellerId, reportType, filters)
        }
      }

      const csvResult = buildCsvDocument({
        headers: data.headers,
        rows: data.rows,
        maxRows,
      })
      const filename = sanitizeReportFilename(`gst-${actorRole}-${reportType}-${formatIstDate(new Date()) || 'export'}`)

      await recordAuditLog(pool, {
        actorId: auth.user.id,
        action: 'gst.report_exported',
        entityType: 'gst_report',
        entityId: `${actorRole}:${reportType}`,
        metadata: {
          role: actorRole,
          reportType,
          filters: {
            financialYear: filters.financialYear || null,
            month: filters.month || null,
            fromDate: filters.fromDate || null,
            toDate: filters.toDate || null,
            state: filters.state || null,
          },
          rowCount: csvResult.rowCount,
          capped: csvResult.capped,
          exportedAt: new Date().toISOString(),
        },
      })

      return {
        ...csvResult,
        filename,
        reportLabel: MANAGEMENT_REPORT_LABEL,
      }
    },
  }
}
