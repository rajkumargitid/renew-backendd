import crypto from 'node:crypto'
import { createPrivateStorage } from '../../services/storage/private-storage.js'
import { recordAuditLog } from '../audit/audit.repository.js'
import { createNotification } from '../notifications/notifications.repository.js'
import { createCreditNoteRepository } from './credit-note.repository.js'
import { allocateNextInvoiceNumber } from './invoice-numbering.service.js'
import { INVOICE_PDF_TEMPLATE_VERSION, renderCreditNotePdfBuffer } from './invoice-pdf.service.js'
import { createInvoiceRepository } from './invoice.repository.js'
import { PDF_RETRY_POLICY } from './invoice.service.js'

function createCnError(status, code, publicMessage, details) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  if (details) err.details = details
  return err
}

async function withTransaction(pool, work) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const result = await work(conn)
    await conn.commit()
    return result
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

const VALID_ADJUSTMENT_TYPES = new Set([
  'return',
  'price_correction',
  'tax_rate_correction',
  'goodwill_tax_adjustment',
  'post_invoice_cancellation',
])

const NON_TAX_REFUND_TYPES = new Set(['goodwill', 'chargeback', 'payment_only'])
const FORBIDDEN_CLIENT_TAX_FIELDS = [
  'taxableValuePaise',
  'cgstPaise',
  'sgstPaise',
  'utgstPaise',
  'igstPaise',
  'totalTaxPaise',
  'grandTotalPaise',
  'gstRateBps',
]

function sanitizeCnPdfFailureReason(err) {
  const code = String(err?.code || 'pdf_generation_failed').replace(/[^a-z0-9_.-]/gi, '_')
  if (code === 'storage_unavailable') return 'Encrypted document storage is temporarily unavailable.'
  if (code === 'invalid_encryption_key' || code === 'unencrypted_private_document') return 'Document encryption service is not configured.'
  return `PDF generation failed (${code}).`
}

function sanitizeCnDownloadFilename(creditNoteNumber) {
  const safe = String(creditNoteNumber || 'credit-note')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return `Credit-Note-${safe || 'document'}.pdf`
}

/**
 * Largest-remainder integer allocation with stable tie-break by index/id ascending.
 * Ensures sum of allocated paise equals `totalPaise` exactly.
 */
export function allocateLargestRemainder(totalPaise, weights) {
  const total = Math.max(0, Math.round(Number(totalPaise) || 0))
  if (!Array.isArray(weights) || weights.length === 0 || total === 0) {
    return weights.map(() => 0)
  }
  const sumWeights = weights.reduce((s, w) => s + Math.max(0, Number(w) || 0), 0)
  if (sumWeights <= 0) return weights.map(() => 0)

  const parts = weights.map((w, idx) => {
    const exact = (total * Math.max(0, Number(w) || 0)) / sumWeights
    const floorVal = Math.floor(exact)
    return { idx, floorVal, rem: exact - floorVal }
  })

  let remainder = total - parts.reduce((s, p) => s + p.floorVal, 0)
  const sorted = [...parts].sort((a, b) => (b.rem !== a.rem ? b.rem - a.rem : a.idx - b.idx))
  for (let i = 0; i < sorted.length && remainder > 0; i += 1) {
    parts[sorted[i].idx].floorVal += 1
    remainder -= 1
  }
  return parts.map((p) => p.floorVal)
}

/**
 * Pure deterministic calculation of credit note line & header amounts exclusively from
 * immutable original invoice & invoice_items records and prior issued credit notes.
 */
export function computeCreditNoteAmounts({
  invoice,
  items,
  priorItemSums = [],
  priorHeaderSums = { shippingTaxablePaise: 0, shippingTaxPaise: 0, discountPaise: 0 },
  lineRequests = [],
  requestedShippingTaxablePaise = 0,
  requestedShippingTaxPaise = 0,
  includeRemainingShipping = false,
}) {
  if (!Array.isArray(lineRequests) || lineRequests.length === 0) {
    throw createCnError(422, 'invalid_credit_lines', 'At least one invoice line allocation is required.')
  }

  const itemById = new Map(items.map((it) => [Number(it.id), it]))
  const priorByItemId = new Map(priorItemSums.map((p) => [Number(p.invoiceItemId), p]))
  const seenItemIds = new Set()

  const computedLines = []
  for (const req of lineRequests) {
    const invoiceItemId = Number(req.invoiceItemId)
    if (seenItemIds.has(invoiceItemId)) {
      throw createCnError(422, 'duplicate_line_allocation', `Duplicate allocation for invoice item ${invoiceItemId}.`)
    }
    seenItemIds.add(invoiceItemId)

    const orig = itemById.get(invoiceItemId)
    if (!orig) {
      throw createCnError(422, 'invoice_item_not_found', `Invoice item ${invoiceItemId} does not belong to this invoice.`)
    }

    const reqQty = Number(req.quantity)
    if (!Number.isInteger(reqQty) || reqQty <= 0) {
      throw createCnError(422, 'invalid_credit_quantity', `Credit quantity for item ${invoiceItemId} must be a positive integer.`)
    }

    const prior = priorByItemId.get(invoiceItemId) || {
      quantity: 0,
      taxableValuePaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 0,
      lineTotalPaise: 0,
    }

    const remQty = Number(orig.quantity) - Number(prior.quantity)
    const remTaxable = Number(orig.taxableValuePaise) - Number(prior.taxableValuePaise)
    const remCgst = Number(orig.cgstPaise) - Number(prior.cgstPaise)
    const remSgst = Number(orig.sgstPaise) - Number(prior.sgstPaise)
    const remUtgst = Number(orig.utgstPaise) - Number(prior.utgstPaise)
    const remIgst = Number(orig.igstPaise) - Number(prior.igstPaise)
    const remLineTotal = Number(orig.lineTotalPaise) - Number(prior.lineTotalPaise)

    if (reqQty > remQty || remQty <= 0) {
      throw createCnError(
        409,
        'over_credit_blocked',
        `Requested quantity (${reqQty}) exceeds remaining creditable quantity (${Math.max(0, remQty)}) for item ${invoiceItemId}.`,
      )
    }

    const isFinalLineCredit = reqQty === remQty
    const ratio = reqQty / Number(orig.quantity)

    const taxableValuePaise = isFinalLineCredit ? remTaxable : Math.round(Number(orig.taxableValuePaise) * ratio)
    const cgstPaise = isFinalLineCredit ? remCgst : Math.round(Number(orig.cgstPaise) * ratio)
    const sgstPaise = isFinalLineCredit ? remSgst : Math.round(Number(orig.sgstPaise) * ratio)
    const utgstPaise = isFinalLineCredit ? remUtgst : Math.round(Number(orig.utgstPaise) * ratio)
    const igstPaise = isFinalLineCredit ? remIgst : Math.round(Number(orig.igstPaise) * ratio)
    const lineTotalPaise = isFinalLineCredit
      ? remLineTotal
      : taxableValuePaise + cgstPaise + sgstPaise + utgstPaise + igstPaise

    if (
      taxableValuePaise > remTaxable ||
      cgstPaise > remCgst ||
      sgstPaise > remSgst ||
      utgstPaise > remUtgst ||
      igstPaise > remIgst ||
      lineTotalPaise > remLineTotal
    ) {
      throw createCnError(409, 'over_credit_blocked', `Computed credit exceeds remaining cap on invoice item ${invoiceItemId}.`)
    }

    computedLines.push({
      invoiceItemId,
      quantity: reqQty,
      taxableValuePaise,
      cgstPaise,
      sgstPaise,
      utgstPaise,
      igstPaise,
      lineTotalPaise,
    })
  }

  const remShipTaxable = Math.max(0, Number(invoice.shippingTaxablePaise || 0) - Number(priorHeaderSums.shippingTaxablePaise || 0))
  const remShipTax = Math.max(0, Number(invoice.shippingTaxPaise || 0) - Number(priorHeaderSums.shippingTaxPaise || 0))
  const shippingTaxablePaise = includeRemainingShipping ? remShipTaxable : Math.round(Number(requestedShippingTaxablePaise) || 0)
  const shippingTaxPaise = includeRemainingShipping ? remShipTax : Math.round(Number(requestedShippingTaxPaise) || 0)

  if (shippingTaxablePaise < 0 || shippingTaxablePaise > remShipTaxable || shippingTaxPaise < 0 || shippingTaxPaise > remShipTax) {
    throw createCnError(409, 'over_credit_blocked', 'Requested shipping credit exceeds remaining original invoice shipping.')
  }

  // Allocate shipping proportionally across lines if needed for breakdown traceability (stable largest remainder)
  allocateLargestRemainder(shippingTaxablePaise, computedLines.map((l) => l.taxableValuePaise))

  const itemsTaxable = computedLines.reduce((s, l) => s + l.taxableValuePaise, 0)
  const cgstPaise = computedLines.reduce((s, l) => s + l.cgstPaise, 0)
  const sgstPaise = computedLines.reduce((s, l) => s + l.sgstPaise, 0)
  const utgstPaise = computedLines.reduce((s, l) => s + l.utgstPaise, 0)
  const igstPaise = computedLines.reduce((s, l) => s + l.igstPaise, 0)
  const totalTaxPaise = cgstPaise + sgstPaise + utgstPaise + igstPaise + shippingTaxPaise
  const taxableValuePaise = itemsTaxable + shippingTaxablePaise
  const grandTotalPaise = taxableValuePaise + totalTaxPaise

  return {
    lines: computedLines,
    taxableValuePaise,
    cgstPaise,
    sgstPaise,
    utgstPaise,
    igstPaise,
    shippingTaxablePaise,
    shippingTaxPaise,
    discountPaise: 0,
    totalTaxPaise,
    grandTotalPaise,
  }
}

export function createCreditNoteService(pool, { storage = null } = {}) {
  const cnRepo = createCreditNoteRepository()
  const invRepo = createInvoiceRepository()
  const activeStorage = storage || createPrivateStorage()

  async function assertCreditNotesAvailable() {
    const schemaReady = await cnRepo.hasCreditNotesSchema(pool)
    if (!schemaReady) {
      throw createCnError(503, 'gst_credit_notes_unavailable', 'GST credit note functionality is not available yet.')
    }
    const enabled = await cnRepo.isCreditNotesEnabled(pool)
    if (!enabled) {
      throw createCnError(503, 'gst_credit_notes_unavailable', 'GST credit note functionality is currently disabled.')
    }
  }

  return {
    async requestCreditNoteAdjustment(auth, rawInput) {
      await assertCreditNotesAvailable()
      const actorId = auth.user?.id
      const actorRole = auth.user?.role
      const sellerProfileId = auth.sellerProfile?.id ?? null

      if (!actorId || !['seller', 'admin'].includes(actorRole)) {
        throw createCnError(403, 'forbidden', 'Seller or admin role required to request a credit note adjustment.')
      }
      const hasForbiddenLineTaxField = [...(Array.isArray(rawInput?.items) ? rawInput.items : []), ...(Array.isArray(rawInput?.lineAllocations) ? rawInput.lineAllocations : [])].some(
        (line) => line && FORBIDDEN_CLIENT_TAX_FIELDS.some((f) => line[f] !== undefined),
      )
      if (FORBIDDEN_CLIENT_TAX_FIELDS.some((f) => rawInput?.[f] !== undefined) || hasForbiddenLineTaxField) {
        throw createCnError(422, 'client_tax_amount_forbidden', 'Client-supplied tax amounts are not accepted; GST credit amounts are computed server-side.')
      }

      const invoiceId = Number(rawInput?.invoiceId)
      if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
        throw createCnError(422, 'invalid_invoice_id', 'Valid invoiceId is required.')
      }

      const refundCategory = String(rawInput?.refundCategory || '').trim().toLowerCase()
      const adjustmentType = String(rawInput?.adjustmentType || '').trim()
      const reasonCode = String(rawInput?.reasonCode || '').trim().slice(0, 64)
      const reasonNote = typeof rawInput?.reasonNote === 'string' ? rawInput.reasonNote.trim().slice(0, 500) : ''

      if (NON_TAX_REFUND_TYPES.has(refundCategory) && adjustmentType !== 'goodwill_tax_adjustment') {
        throw createCnError(
          422,
          'non_tax_refund_excluded',
          'Goodwill, chargeback, and payment-only refunds do not create a GST credit note unless explicitly submitted as goodwill_tax_adjustment.',
        )
      }
      if (!VALID_ADJUSTMENT_TYPES.has(adjustmentType)) {
        throw createCnError(422, 'invalid_adjustment_type', 'Invalid credit note adjustment type.')
      }
      if (adjustmentType === 'goodwill_tax_adjustment' && reasonNote.length < 10) {
        throw createCnError(
          422,
          'explicit_tax_adjustment_note_required',
          'Explicit tax adjustment note (min 10 chars) is required for goodwill tax adjustments.',
        )
      }
      if (!reasonCode) {
        throw createCnError(422, 'reason_code_required', 'Reason code is required.')
      }

      return withTransaction(pool, async (conn) => {
        const locked = await cnRepo.lockInvoiceAndItemsForCreditNote(conn, invoiceId)
        if (!locked) {
          throw createCnError(404, 'invoice_not_found', 'Invoice not found.')
        }
        const { sellerOrder, invoice, items, priorItemSums, priorHeaderSums } = locked

        if (actorRole === 'seller' && Number(invoice.sellerId) !== Number(sellerProfileId)) {
          throw createCnError(404, 'invoice_not_found', 'Invoice not found.')
        }
        if (invoice.invoiceStatus !== 'issued') {
          throw createCnError(409, 'invoice_not_issued', 'Credit notes can only be requested against issued tax invoices.')
        }

        const calc = computeCreditNoteAmounts({
          invoice,
          items,
          priorItemSums,
          priorHeaderSums,
          lineRequests: rawInput?.lineAllocations || [],
          requestedShippingTaxablePaise: rawInput?.shippingTaxablePaise,
          requestedShippingTaxPaise: rawInput?.shippingTaxPaise,
          includeRemainingShipping: Boolean(rawInput?.includeRemainingShipping),
        })

        // Statutory deadline warning (configurable data, never hardcoded)
        const statutoryDays = await cnRepo.getCreditNoteStatutoryDays(conn)
        let statutoryDeadlineWarning = false
        if (statutoryDays && invoice.issuedAt) {
          const deadlineMs = new Date(invoice.issuedAt).getTime() + statutoryDays * 86400_000
          if (Date.now() > deadlineMs) statutoryDeadlineWarning = true
        }

        let refundId = rawInput?.refundId ? Number(rawInput.refundId) : null
        let commercialRefundPaise = Number(rawInput?.commercialRefundPaise || 0)
        let initialStatus = 'requested'
        let reviewNote = null

        if (refundId !== null) {
          const refund = await cnRepo.findRefundForCreditNote(conn, refundId)
          if (!refund || Number(refund.orderId) !== Number(invoice.orderId)) {
            throw createCnError(404, 'refund_not_found', 'Linked refund record not found for this order.')
          }
          if (refund.sellerOrderId && Number(refund.sellerOrderId) !== Number(invoice.sellerOrderId)) {
            throw createCnError(409, 'cross_seller_refund_forbidden', 'Cross-seller refund adjustment is not allowed.')
          }
          if (refund.status !== 'processed') {
            throw createCnError(
              409,
              'refund_not_processed',
              `Only processed refunds qualify for GST credit notes (current status: '${refund.status}').`,
            )
          }
          commercialRefundPaise = Number(refund.amountPaise)
          const alreadyCredited = await cnRepo.sumIssuedCreditsForRefund(conn, refundId)
          const remainingRefundBudget = Number(refund.amountPaise) - alreadyCredited
          if (calc.grandTotalPaise > remainingRefundBudget) {
            initialStatus = 'review_required'
            reviewNote = `Computed credit (${calc.grandTotalPaise} paise) exceeds remaining processed refund amount (${remainingRefundBudget} paise).`
          } else if (refund.refundType === 'full' && alreadyCredited === 0 && calc.grandTotalPaise !== Number(refund.amountPaise)) {
            initialStatus = 'review_required'
            reviewNote = `Full refund (${refund.amountPaise} paise) disagrees with computed GST credit (${calc.grandTotalPaise} paise).`
          }
        } else {
          refundId = null
        }

        const adjustmentId = await cnRepo.insertCreditNoteAdjustment(conn, {
          invoiceId,
          sellerOrderId: sellerOrder.id,
          sellerId: invoice.sellerId,
          refundId,
          adjustmentType,
          reasonCode,
          reasonNote,
          commercialRefundPaise,
          computedCreditPaise: calc.grandTotalPaise,
          shippingTaxablePaise: calc.shippingTaxablePaise,
          shippingTaxPaise: calc.shippingTaxPaise,
          discountPaise: calc.discountPaise,
          lineAllocations: calc.lines,
          status: initialStatus,
          requestedBy: actorId,
          statutoryDeadlineWarning,
          reviewNote,
        })

        await invRepo.insertInvoiceEvent(conn, {
          invoiceId,
          actorId,
          eventType: 'credit_note.adjustment_requested',
          metadata: { adjustmentId, adjustmentType, status: initialStatus, statutoryDeadlineWarning },
        })

        return {
          adjustmentId,
          status: initialStatus,
          statutoryDeadlineWarning,
          reviewNote,
          computedCreditPaise: calc.grandTotalPaise,
          commercialRefundPaise,
        }
      })
    },

    async reviewCreditNoteAdjustment(adminUserId, adjustmentId, { decision, rejectionReason = null, reviewNote = null }) {
      await assertCreditNotesAvailable()
      if (!['approved', 'rejected'].includes(decision)) {
        throw createCnError(422, 'invalid_decision', 'Decision must be approved or rejected.')
      }
      const cleanReviewNote = typeof reviewNote === 'string' ? reviewNote.trim().slice(0, 500) : ''
      return withTransaction(pool, async (conn) => {
        const adj = await cnRepo.lockCreditNoteAdjustment(conn, adjustmentId)
        if (!adj) throw createCnError(404, 'adjustment_not_found', 'Credit note adjustment not found.')
        if (!['requested', 'review_required'].includes(adj.status)) {
          throw createCnError(409, 'invalid_adjustment_status', `Adjustment in '${adj.status}' status cannot be reviewed.`)
        }
        if (Number(adj.requestedBy) === Number(adminUserId)) {
          throw createCnError(403, 'maker_checker_violation', 'Credit note approver must differ from the requester.')
        }
        if (adj.status === 'review_required' && decision === 'approved' && cleanReviewNote.length < 10) {
          throw createCnError(
            422,
            'discrepancy_resolution_note_required',
            'Explicit discrepancy resolution note (min 10 chars) is required before approving a review_required adjustment.',
          )
        }
        await cnRepo.updateCreditNoteAdjustmentReview(conn, adjustmentId, {
          status: decision,
          approvedBy: adminUserId,
          rejectionReason: decision === 'rejected' ? (rejectionReason || cleanReviewNote || 'Rejected by admin') : null,
          reviewNote: cleanReviewNote || null,
        })
        await invRepo.insertInvoiceEvent(conn, {
          invoiceId: adj.invoiceId,
          actorId: adminUserId,
          eventType: decision === 'approved' ? 'credit_note.adjustment_approved' : 'credit_note.adjustment_rejected',
          metadata: { adjustmentId, priorStatus: adj.status, resolutionNoteProvided: Boolean(cleanReviewNote) },
        })
        return { adjustmentId: Number(adjustmentId), status: decision }
      })
    },

    async issueCreditNote(auth, adjustmentId, { idempotencyEventId }) {
      await assertCreditNotesAvailable()
      if (auth.user?.role !== 'admin') {
        throw createCnError(403, 'forbidden', 'Only Super Admin may issue credit notes; sellers cannot self-issue.')
      }
      const cleanEventId = String(idempotencyEventId || '').trim()
      if (cleanEventId.length < 8) {
        throw createCnError(422, 'invalid_idempotency_event_id', 'Stable idempotencyEventId (min 8 chars) is required.')
      }

      const existing = await cnRepo.findCreditNoteByIdempotencyEvent(pool, cleanEventId)
      if (existing) {
        return { creditNote: await cnRepo.findCreditNoteDetail(pool, existing.id), idempotentReplay: true }
      }

      const txResult = await withTransaction(pool, async (conn) => {
        // Pre-read adjustment to get invoiceId, then acquire locks in strict documented order:
        // seller_orders -> invoices -> invoice_items (ASC) -> credit_note_adjustments -> invoice_sequences
        const adjPreview = await cnRepo.lockCreditNoteAdjustment(conn, adjustmentId)
        if (!adjPreview) throw createCnError(404, 'adjustment_not_found', 'Credit note adjustment not found.')

        const locked = await cnRepo.lockInvoiceAndItemsForCreditNote(conn, adjPreview.invoiceId)
        if (!locked) throw createCnError(404, 'invoice_not_found', 'Original invoice not found.')

        const adj = await cnRepo.lockCreditNoteAdjustment(conn, adjustmentId)
        if (adj.status === 'issued' && adj.creditNoteId) {
          return { creditNote: await cnRepo.findCreditNoteDetail(conn, adj.creditNoteId), idempotentReplay: true, notify: null }
        }
        if (adj.status !== 'approved') {
          throw createCnError(409, 'adjustment_not_approved', `Approved adjustment required before issuance (current: '${adj.status}').`)
        }
        if (Number(adj.approvedBy) === Number(adj.requestedBy)) {
          throw createCnError(403, 'maker_checker_violation', 'Approver must differ from requester.')
        }

        const { sellerOrder, invoice, items, priorItemSums, priorHeaderSums } = locked
        if (invoice.invoiceStatus !== 'issued') {
          throw createCnError(409, 'invoice_not_issued', 'Original invoice must be in issued status.')
        }

        const calc = computeCreditNoteAmounts({
          invoice,
          items,
          priorItemSums,
          priorHeaderSums,
          lineRequests: adj.lineAllocations,
          requestedShippingTaxablePaise: adj.shippingTaxablePaise,
          requestedShippingTaxPaise: adj.shippingTaxPaise,
        })

        const issuedAt = new Date()
        const seq = await allocateNextInvoiceNumber(conn, {
          sellerId: invoice.sellerId,
          sellerGstin: invoice.supplierGstin || 'UNREGISTERED',
          documentType: 'credit_note',
          prefix: sellerOrder.creditNotePrefix || sellerOrder.invoicePrefix || 'CN',
          issuedAt,
        })

        const creditNoteId = await cnRepo.insertCreditNote(conn, {
          invoiceId: invoice.id,
          sellerOrderId: sellerOrder.id,
          refundId: adj.refundId,
          adjustmentId: adj.id,
          idempotencyEventId: cleanEventId,
          sellerId: invoice.sellerId,
          supplierGstin: invoice.supplierGstin,
          financialYear: seq.financialYear,
          creditNoteNumber: seq.invoiceNumber,
          reason: `${adj.reasonCode}${adj.reasonNote ? `: ${adj.reasonNote}` : ''}`.slice(0, 255),
          taxableValuePaise: calc.taxableValuePaise,
          cgstPaise: calc.cgstPaise,
          sgstPaise: calc.sgstPaise,
          utgstPaise: calc.utgstPaise,
          igstPaise: calc.igstPaise,
          shippingTaxablePaise: calc.shippingTaxablePaise,
          shippingTaxPaise: calc.shippingTaxPaise,
          discountPaise: calc.discountPaise,
          totalTaxPaise: calc.totalTaxPaise,
          grandTotalPaise: calc.grandTotalPaise,
          commercialRefundPaise: adj.commercialRefundPaise,
          issuedAt,
        })

        await cnRepo.insertCreditNoteItems(conn, creditNoteId, calc.lines)
        await cnRepo.markAdjustmentIssued(conn, adj.id, creditNoteId)

        await invRepo.insertInvoiceEvent(conn, {
          invoiceId: invoice.id,
          creditNoteId,
          actorId: auth.user.id,
          eventType: 'credit_note.issued',
          metadata: { creditNoteNumber: seq.invoiceNumber, adjustmentId: adj.id, grandTotalPaise: calc.grandTotalPaise },
        })

        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'admin.credit_note_issued',
          entityType: 'credit_note',
          entityId: String(creditNoteId),
          metadata: { creditNoteNumber: seq.invoiceNumber, invoiceId: invoice.id },
        })

        const detail = await cnRepo.findCreditNoteDetail(conn, creditNoteId)
        return {
          creditNote: detail,
          idempotentReplay: false,
          notify: { buyerId: sellerOrder.buyerId, creditNoteNumber: seq.invoiceNumber, creditNoteId },
        }
      })

      // Post-commit PDF generation & buyer notification (failures never affect credit note issuance)
      if (!txResult.idempotentReplay && txResult.creditNote?.id) {
        await generateCreditNotePdfInternal(txResult.creditNote.id, { actorId: auth.user.id, retry: false }).catch(() => {})
        const refreshed = await cnRepo.findCreditNoteDetail(pool, txResult.creditNote.id).catch(() => null)
        if (refreshed) txResult.creditNote = refreshed
      }
      if (!txResult.idempotentReplay && txResult.notify) {
        await createNotification(pool, {
          userId: txResult.notify.buyerId,
          type: 'credit_note_issued',
          title: `GST Credit Note issued (${txResult.notify.creditNoteNumber})`,
          body: `A GST credit note (${txResult.notify.creditNoteNumber}) has been issued for your order adjustment.`,
          entityType: 'credit_note',
          entityId: txResult.notify.creditNoteId,
        }).catch(() => {})
      }

      return { creditNote: txResult.creditNote, idempotentReplay: txResult.idempotentReplay }
    },

    // --- D19.5 Role-Protected Read, PDF Streaming & Retry APIs ---
    async listBuyerOrderCreditNotes(buyerId, orderId) {
      await assertCreditNotesAvailable()
      const order = await cnRepo.findBuyerOrderHeader(pool, orderId, buyerId)
      if (!order) throw createCnError(404, 'order_not_found', 'Order not found.')
      return { items: await cnRepo.listBuyerOrderCreditNotes(pool, orderId, buyerId) }
    },

    async getBuyerCreditNoteDetail(buyerId, creditNoteId) {
      await assertCreditNotesAvailable()
      const detail = await cnRepo.findCreditNoteDetail(pool, creditNoteId)
      if (!detail || Number(detail.buyerId) !== Number(buyerId)) {
        throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      }
      return detail
    },

    async getBuyerCreditNotePdf(buyerId, creditNoteId) {
      await assertCreditNotesAvailable()
      const rec = await cnRepo.findCreditNotePdfRecord(pool, creditNoteId)
      if (!rec || Number(rec.buyerId) !== Number(buyerId)) {
        throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      }
      return readAuthorizedCreditNotePdf(rec, { actorId: buyerId, actorRole: 'buyer' })
    },

    async listSellerCreditNotes(auth, query) {
      await assertCreditNotesAvailable()
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createCnError(403, 'forbidden', 'Seller profile required.')
      return cnRepo.listSellerCreditNotes(pool, sellerId, query)
    },

    async getSellerCreditNoteDetail(auth, creditNoteId) {
      await assertCreditNotesAvailable()
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createCnError(403, 'forbidden', 'Seller profile required.')
      const detail = await cnRepo.findCreditNoteDetail(pool, creditNoteId)
      if (!detail || Number(detail.sellerId) !== Number(sellerId)) {
        throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      }
      return detail
    },

    async getSellerCreditNotePdf(auth, creditNoteId) {
      await assertCreditNotesAvailable()
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createCnError(403, 'forbidden', 'Seller profile required.')
      const rec = await cnRepo.findCreditNotePdfRecord(pool, creditNoteId)
      if (!rec || Number(rec.sellerId) !== Number(sellerId)) {
        throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      }
      return readAuthorizedCreditNotePdf(rec, { actorId: auth.user.id, actorRole: 'seller' })
    },

    async sellerRetryCreditNotePdf(auth, creditNoteId) {
      await assertCreditNotesAvailable()
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createCnError(403, 'forbidden', 'Seller profile required.')
      const rec = await cnRepo.findCreditNotePdfRecord(pool, creditNoteId)
      if (!rec || Number(rec.sellerId) !== Number(sellerId)) {
        throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      }
      if (rec.status !== 'issued') {
        throw createCnError(409, 'credit_note_not_issued', 'Only issued credit notes can generate a PDF.')
      }
      if (rec.pdfStatus === 'generated' && rec.pdfObjectKey) {
        return cnRepo.findCreditNoteDetail(pool, creditNoteId)
      }
      if (Number(rec.pdfRetryCount) >= PDF_RETRY_POLICY.maxRetries) {
        throw createCnError(409, 'pdf_retry_cap_reached', 'Maximum PDF generation retry attempts reached.')
      }
      await withTransaction(pool, async (conn) => {
        await invRepo.insertInvoiceEvent(conn, {
          invoiceId: rec.invoiceId,
          creditNoteId,
          actorId: auth.user.id,
          eventType: 'credit_note.pdf_retry_requested',
          metadata: { templateVersion: INVOICE_PDF_TEMPLATE_VERSION, actorRole: 'seller' },
        })
        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'seller.credit_note_pdf_retry_requested',
          entityType: 'credit_note',
          entityId: String(creditNoteId),
          metadata: { creditNoteNumber: rec.creditNoteNumber },
        })
      })
      await generateCreditNotePdfInternal(creditNoteId, { actorId: auth.user.id, retry: true })
      return cnRepo.findCreditNoteDetail(pool, creditNoteId)
    },

    async listAdminCreditNotes(query) {
      await assertCreditNotesAvailable()
      return cnRepo.listAdminCreditNotes(pool, query)
    },

    async getAdminCreditNoteDetail(creditNoteId) {
      await assertCreditNotesAvailable()
      const detail = await cnRepo.findCreditNoteDetail(pool, creditNoteId)
      if (!detail) throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      return detail
    },

    async getAdminCreditNotePdf(creditNoteId, adminUserId = null) {
      await assertCreditNotesAvailable()
      const rec = await cnRepo.findCreditNotePdfRecord(pool, creditNoteId)
      if (!rec) throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      return readAuthorizedCreditNotePdf(rec, { actorId: adminUserId, actorRole: 'admin' })
    },

    async adminRetryCreditNotePdf(adminUserId, creditNoteId) {
      await assertCreditNotesAvailable()
      const rec = await cnRepo.findCreditNotePdfRecord(pool, creditNoteId)
      if (!rec) throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')
      if (rec.status !== 'issued') {
        throw createCnError(409, 'credit_note_not_issued', 'Only issued credit notes can generate a PDF.')
      }
      if (rec.pdfStatus === 'generated' && rec.pdfObjectKey) {
        throw createCnError(409, 'pdf_already_generated', 'Original credit note PDF already exists and cannot be overwritten.')
      }
      if (Number(rec.pdfRetryCount) >= PDF_RETRY_POLICY.maxRetries) {
        throw createCnError(409, 'pdf_retry_cap_reached', 'Maximum PDF generation retry attempts reached.')
      }
      await withTransaction(pool, async (conn) => {
        await invRepo.insertInvoiceEvent(conn, {
          invoiceId: rec.invoiceId,
          creditNoteId,
          actorId: adminUserId,
          eventType: 'credit_note.pdf_retry_requested',
          metadata: { templateVersion: INVOICE_PDF_TEMPLATE_VERSION, actorRole: 'admin' },
        })
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'admin.credit_note_pdf_retry_requested',
          entityType: 'credit_note',
          entityId: String(creditNoteId),
          metadata: { creditNoteNumber: rec.creditNoteNumber },
        })
      })
      await generateCreditNotePdfInternal(creditNoteId, { actorId: adminUserId, retry: true })
      return cnRepo.findCreditNoteDetail(pool, creditNoteId)
    },

    generateCreditNotePdf: generateCreditNotePdfInternal,
  }

  async function generateCreditNotePdfInternal(creditNoteId, { actorId = null, retry = false, generationTimeoutMs = PDF_RETRY_POLICY.generationTimeoutMs } = {}) {
    const claimToken = crypto.randomUUID()
    const claimed = await withTransaction(pool, async (conn) =>
      cnRepo.claimCreditNotePdfGeneration(conn, creditNoteId, {
        claimToken,
        allowRetry: retry,
        stalePendingSeconds: PDF_RETRY_POLICY.stalePendingSeconds,
        maxRetries: PDF_RETRY_POLICY.maxRetries,
      }),
    )
    if (!claimed) {
      const existing = await cnRepo.findCreditNotePdfRecord(pool, creditNoteId)
      if (existing?.pdfStatus === 'generated') {
        return { creditNoteId: Number(creditNoteId), pdfStatus: 'generated', alreadyGenerated: true }
      }
      return { creditNoteId: Number(creditNoteId), pdfStatus: existing?.pdfStatus || 'not_generated', skipped: true }
    }

    let detail = null
    try {
      detail = await cnRepo.findCreditNoteDetail(pool, creditNoteId)
      if (!detail) throw createCnError(404, 'credit_note_not_found', 'Credit note not found.')

      const workPromise = (async () => {
        let logoBuffer = null
        if (detail?.supplierSnapshot?.logoObjectKey) {
          try {
            const logoRead = await activeStorage.readByPurpose({
              purpose: 'seller_logo',
              objectKey: detail.supplierSnapshot.logoObjectKey,
            })
            const actualLogoSha = crypto.createHash('sha256').update(logoRead.buffer).digest('hex')
            if (!detail.supplierSnapshot.logoSha256 || actualLogoSha === detail.supplierSnapshot.logoSha256) {
              logoBuffer = logoRead.buffer
            }
          } catch {
            logoBuffer = null
          }
        }
        const { buffer, sha256, templateVersion } = await renderCreditNotePdfBuffer(detail, { logoBuffer })
        const saved = await activeStorage.saveByPurpose({
          purpose: 'invoice',
          entityId: detail.orderId,
          buffer,
          ext: 'pdf',
        })
        return { sha256, templateVersion, saved }
      })()

      let timeoutHandle = null
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(createCnError(504, 'pdf_generation_timeout', 'PDF generation exceeded maximum allowed time.'))
        }, generationTimeoutMs)
      })
      const { sha256, templateVersion, saved } = await Promise.race([workPromise, timeoutPromise]).finally(() => {
        if (timeoutHandle) clearTimeout(timeoutHandle)
      })
      const generatedAt = new Date().toISOString()

      await withTransaction(pool, async (conn) => {
        const updated = await cnRepo.markCreditNotePdfGenerated(conn, creditNoteId, {
          claimToken,
          pdfObjectKey: saved.objectKey,
          sha256,
          templateVersion,
          generatedAt,
        })
        if (!updated) {
          throw createCnError(409, 'stale_pdf_claim', 'Credit note PDF generation claim expired or was superseded.')
        }
        await invRepo.insertInvoiceEvent(conn, {
          invoiceId: detail.invoiceId,
          creditNoteId,
          actorId,
          eventType: 'credit_note.pdf_generated',
          metadata: { sha256, templateVersion, generatedAt, encrypted: Boolean(saved.encrypted) },
        })
      })
      return { creditNoteId: Number(creditNoteId), pdfStatus: 'generated', sha256, templateVersion }
    } catch (err) {
      if (err?.code === 'stale_pdf_claim') throw err
      const failureReason = sanitizeCnPdfFailureReason(err)
      await withTransaction(pool, async (conn) => {
        const marked = await cnRepo.markCreditNotePdfFailed(conn, creditNoteId, { claimToken, failureReason })
        if (!marked) return
        if (detail?.invoiceId) {
          await invRepo.insertInvoiceEvent(conn, {
            invoiceId: detail.invoiceId,
            creditNoteId,
            actorId,
            eventType: 'credit_note.pdf_failed',
            metadata: { templateVersion: INVOICE_PDF_TEMPLATE_VERSION, failureReason },
          })
        }
      }).catch(() => {})
      throw err
    }
  }

  async function readAuthorizedCreditNotePdf(rec, { actorId = null, actorRole = 'buyer' } = {}) {
    if (rec.status !== 'issued') {
      throw createCnError(409, 'credit_note_not_issued', 'PDF is only available for issued credit notes.')
    }
    if (rec.pdfStatus === 'pending' || rec.pdfStatus === 'not_generated') {
      throw createCnError(409, 'pdf_generation_pending', 'Credit note PDF is still being prepared.')
    }
    if (rec.pdfStatus === 'failed' || !rec.pdfObjectKey) {
      throw createCnError(409, 'pdf_generation_failed', 'Credit note PDF generation failed.')
    }

    let readResult
    try {
      readResult = await activeStorage.readByPurpose({ purpose: 'invoice', objectKey: rec.pdfObjectKey })
    } catch {
      throw createCnError(503, 'pdf_document_unavailable', 'Credit note PDF document could not be retrieved securely.')
    }

    const actualSha = crypto.createHash('sha256').update(readResult.buffer).digest('hex')
    if (rec.pdfSha256 && actualSha !== rec.pdfSha256) {
      throw createCnError(500, 'pdf_integrity_mismatch', 'Credit note PDF integrity verification failed.')
    }

    if (actorRole === 'admin' && actorId) {
      await withTransaction(pool, async (conn) => {
        await recordAuditLog(conn, {
          actorId,
          action: 'admin.credit_note_pdf_downloaded',
          entityType: 'credit_note',
          entityId: String(rec.id),
          metadata: { creditNoteNumber: rec.creditNoteNumber },
        })
      }).catch(() => {})
    }

    return {
      buffer: readResult.buffer,
      filename: sanitizeCnDownloadFilename(rec.creditNoteNumber),
      sha256: actualSha,
    }
  }
}
