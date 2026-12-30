import crypto from 'node:crypto'
import { createPrivateStorage } from '../../services/storage/private-storage.js'
import { withSingleRunLease } from '../../utils/job-lease.js'
import { recordAuditLog } from '../audit/audit.repository.js'
import { createNotification } from '../notifications/notifications.repository.js'
import { normalizeGstStateCode } from './gst.calculator.js'
import { buyerBusinessBillingSchema } from './gst.validation.js'
import { createGstRepository } from './gst.repository.js'
import { createInvoiceRepository, DEFAULT_EWAY_BILL_RULES } from './invoice.repository.js'
import { allocateNextInvoiceNumber } from './invoice-numbering.service.js'
import { INVOICE_PDF_TEMPLATE_VERSION, renderInvoicePdfBuffer } from './invoice-pdf.service.js'

function createInvoiceError(status, code, publicMessage, details) {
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

function mapInvoiceSupplyType(calcSupplyType) {
  if (calcSupplyType === 'intra_utgst') return 'utgst'
  if (calcSupplyType === 'inter_igst') return 'inter_state'
  return 'intra_state'
}

export const EWAY_BILL_RULES = DEFAULT_EWAY_BILL_RULES

export const PDF_RETRY_POLICY = Object.freeze({
  maxRetries: 5,
  stalePendingSeconds: 120,
  generationTimeoutMs: 30_000,
  baseBackoffSeconds: 30,
  maxBackoffSeconds: 3600,
})

const BILLING_LOCKED_STATUSES = new Set(['packed', 'shipped', 'delivered', 'completed'])

export function computePdfBackoffSeconds(retryCount) {
  const n = Math.max(1, Number(retryCount) || 1)
  return Math.min(PDF_RETRY_POLICY.maxBackoffSeconds, PDF_RETRY_POLICY.baseBackoffSeconds * 2 ** (n - 1))
}

function isGenuineLegacyOrder(sub, goLiveAt) {
  const hasAnyGstSnapshot = Boolean(
    sub.sellerTaxSnapshot || sub.billingSnapshot || (Array.isArray(sub.items) && sub.items.some((i) => i.snapshotStatus)),
  )
  if (hasAnyGstSnapshot) return false
  if (!goLiveAt) return false
  const confirmedAt = sub.paymentCapturedAt || sub.orderCreatedAt
  if (!confirmedAt) return false
  const confirmedMs = new Date(confirmedAt).getTime()
  return !Number.isNaN(confirmedMs) && confirmedMs < goLiveAt.getTime()
}

function sanitizePdfFailureReason(err) {
  const code = String(err?.code || 'pdf_generation_failed').replace(/[^a-z0-9_.-]/gi, '_')
  if (code === 'storage_unavailable') return 'Encrypted document storage is temporarily unavailable.'
  if (code === 'invalid_encryption_key' || code === 'unencrypted_private_document') return 'Document encryption service is not configured.'
  return `PDF generation failed (${code}).`
}

function sanitizeInvoiceDownloadFilename(invoiceNumber) {
  const safe = String(invoiceNumber || 'invoice')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return `Tax-Invoice-${safe || 'document'}.pdf`
}

export function createInvoiceService(pool, { storage = null } = {}) {
  const repo = createInvoiceRepository()
  const activeStorage = storage || createPrivateStorage()

  function evaluateEligibilityFromLoaded(sub, sellerId, goLiveAt = null) {
    if (!sub || Number(sub.sellerId) !== Number(sellerId)) {
      return { eligible: false, status: 404, reasonCode: 'suborder_not_found', reason: 'Seller sub-order not found.' }
    }
    if (sub.sellerKycStatus !== 'approved' || sub.sellerUserStatus !== 'active') {
      return { eligible: false, status: 403, reasonCode: 'seller_ineligible', reason: 'Approved active seller account required.' }
    }
    if (sub.gstVerificationStatus !== 'approved' || !sub.platformInvoiceAuthorized) {
      return {
        eligible: false,
        status: 422,
        reasonCode: 'seller_invoice_settings_unapproved',
        reason: 'Approved GST & invoice settings with platform invoicing authorization are required.',
      }
    }
    if (sub.paymentState !== 'paid') {
      return {
        eligible: false,
        status: 409,
        reasonCode: 'payment_not_confirmed',
        reason: `Order payment state '${sub.paymentState}' is not eligible for tax invoice issuance.`,
      }
    }
    if (sub.suborderStatus !== 'packed') {
      return {
        eligible: false,
        status: 409,
        reasonCode: 'suborder_not_packed',
        reason: `Seller sub-order must be in 'packed' status before invoicing (current: '${sub.suborderStatus}').`,
      }
    }
    if (Array.isArray(sub.refundObligations) && sub.refundObligations.length > 0) {
      return {
        eligible: false,
        status: 409,
        reasonCode: 'suborder_refund_conflict',
        reason: 'This seller sub-order has an active or completed refund obligation.',
      }
    }

    if (isGenuineLegacyOrder(sub, goLiveAt)) {
      return {
        eligible: true,
        status: 200,
        reasonCode: 'legacy_order_no_gst_snapshots',
        reason: 'Legacy order placed before GST go-live.',
      }
    }
    const hasAnyGstSnapshot = Boolean(sub.sellerTaxSnapshot || sub.billingSnapshot || sub.items.some((i) => i.snapshotStatus))
    if (!hasAnyGstSnapshot && goLiveAt) {
      return {
        eligible: false,
        status: 422,
        reasonCode: 'missing_gst_snapshots',
        reason: 'Order placed on or after GST go-live is missing required GST snapshots.',
      }
    }
    if (
      !sub.sellerTaxSnapshot ||
      !sub.billingSnapshot ||
      sub.items.length === 0 ||
      sub.items.some((i) => i.snapshotStatus !== 'captured')
    ) {
      return {
        eligible: false,
        status: 422,
        reasonCode: 'missing_gst_snapshots',
        reason: 'Required immutable GST financial snapshots are incomplete for this sub-order.',
      }
    }

    if (sub.eInvoiceApplicability === 'applicable' && sub.billingSnapshot.billingType === 'b2b') {
      return {
        eligible: false,
        status: 422,
        reasonCode: 'einvoice_irp_required',
        reason: 'B2B e-invoicing requires live IRP IRN registration before issuing final tax invoices.',
      }
    }

    if (sub.existingInvoice) {
      return {
        eligible: false,
        status: 409,
        reasonCode: 'already_invoiced',
        reason: `Invoice ${sub.existingInvoice.invoiceNumber} has already been issued for this sub-order.`,
        existingInvoice: sub.existingInvoice,
      }
    }

    // Reconcile item snapshots + shipping against sellerTaxSnapshot.sellerGrossTotalPaise
    const itemsGrossSum = sub.items.reduce((sum, it) => sum + Number(it.grossLineTotalPaise), 0)
    const expectedSellerGross =
      itemsGrossSum +
      Number(sub.sellerTaxSnapshot.shippingTaxablePaise) +
      Number(sub.sellerTaxSnapshot.shippingTotalGstPaise)
    if (expectedSellerGross !== Number(sub.sellerTaxSnapshot.sellerGrossTotalPaise)) {
      return {
        eligible: false,
        status: 422,
        reasonCode: 'snapshot_reconciliation_mismatch',
        reason: 'Confirmed item and shipping snapshots do not reconcile with seller gross total.',
      }
    }

    return { eligible: true, status: 200, reasonCode: 'eligible', reason: 'Ready for invoice issuance.' }
  }

  return {
    async evaluateSellerInvoiceEligibility(suborderId, sellerId) {
      const [sub, goLiveAt] = await Promise.all([
        repo.findSuborderForInvoice(pool, suborderId),
        repo.getGstGoLiveAt(pool),
      ])
      return evaluateEligibilityFromLoaded(sub, sellerId, goLiveAt)
    },

    async getSellerInvoicePreview(auth, suborderId) {
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createInvoiceError(403, 'forbidden', 'Seller profile required.')
      const [sub, goLiveAt] = await Promise.all([
        repo.findSuborderForInvoice(pool, suborderId),
        repo.getGstGoLiveAt(pool),
      ])
      if (!sub || Number(sub.sellerId) !== Number(sellerId)) {
        throw createInvoiceError(404, 'suborder_not_found', 'Seller sub-order not found.')
      }

      const eligibility = evaluateEligibilityFromLoaded(sub, sellerId, goLiveAt)
      const sts = sub.sellerTaxSnapshot
      const bs = sub.billingSnapshot
      const itemsTaxSum = sub.items.reduce((s, it) => s + Number(it.totalGstPaise || 0), 0)
      const cgstSum = sub.items.reduce((s, it) => s + Number(it.cgstPaise || 0), 0) + Number(sts?.shippingCgstPaise || 0)
      const sgstSum = sub.items.reduce((s, it) => s + Number(it.sgstPaise || 0), 0) + Number(sts?.shippingSgstPaise || 0)
      const utgstSum = sub.items.reduce((s, it) => s + Number(it.utgstPaise || 0), 0) + Number(sts?.shippingUtgstPaise || 0)
      const igstSum = sub.items.reduce((s, it) => s + Number(it.igstPaise || 0), 0) + Number(sts?.shippingIgstPaise || 0)

      return {
        isPreview: true,
        bannerLabel: 'Invoice Preview — Not a Tax Invoice',
        suborderId: Number(sub.id),
        suborderNo: sub.suborderNo,
        orderNo: sub.orderNo,
        eligibility,
        supplier: sts
          ? {
              legalName: sts.supplierLegalName,
              storeName: sts.supplierStoreName,
              gstin: sts.supplierGstin,
              gstRegistrationType: sts.gstRegistrationType,
              gstStateCode: sts.supplierGstStateCode,
              registeredAddress: sts.registeredAddressSnapshot,
              dispatchAddress: sts.dispatchAddressSnapshot,
            }
          : null,
        buyerBilling: bs
          ? {
              billingType: bs.billingType,
              businessLegalName: bs.businessLegalName,
              buyerGstin: bs.buyerGstin,
              recipientName: bs.billingRecipientName,
              addressLine1: bs.billingAddressLine1,
              addressLine2: bs.billingAddressLine2,
              city: bs.billingCity,
              stateCode: bs.billingStateCode,
              pincode: bs.billingPincode,
            }
          : null,
        deliveryAddress: sub.deliveryAddressSnapshot,
        placeOfSupplyStateCode: sts?.placeOfSupplyStateCode || null,
        supplyType: sts?.supplyType || null,
        items: sub.items.map((it) => ({
          orderItemId: Number(it.orderItemId),
          productId: Number(it.productId),
          titleSnapshot: it.titleSnapshot,
          skuSnapshot: it.skuSnapshot,
          hsnSacCode: it.hsnSacCode,
          uqc: it.uqc,
          quantity: Number(it.quantity),
          baseUnitPriceExclGstPaise: it.baseUnitPriceExclGstPaise !== null ? Number(it.baseUnitPriceExclGstPaise) : null,
          discountPaise: it.discountPaise !== null ? Number(it.discountPaise) : null,
          taxableValuePaise: it.taxableValuePaise !== null ? Number(it.taxableValuePaise) : null,
          gstRateBps: it.gstRateBps !== null ? Number(it.gstRateBps) : null,
          cgstPaise: it.cgstPaise !== null ? Number(it.cgstPaise) : null,
          sgstPaise: it.sgstPaise !== null ? Number(it.sgstPaise) : null,
          utgstPaise: it.utgstPaise !== null ? Number(it.utgstPaise) : null,
          igstPaise: it.igstPaise !== null ? Number(it.igstPaise) : null,
          totalGstPaise: it.totalGstPaise !== null ? Number(it.totalGstPaise) : null,
          grossLineTotalPaise: it.grossLineTotalPaise !== null ? Number(it.grossLineTotalPaise) : Number(it.lineTotalPaise),
        })),
        totals: sts
          ? {
              taxableValuePaise: Number(sts.sellerTaxablePaise),
              cgstPaise: cgstSum,
              sgstPaise: sgstSum,
              utgstPaise: utgstSum,
              igstPaise: igstSum,
              itemsTotalGstPaise: itemsTaxSum,
              shippingTaxablePaise: Number(sts.shippingTaxablePaise),
              shippingTaxPaise: Number(sts.shippingTotalGstPaise),
              totalGstPaise: Number(sts.sellerTotalGstPaise) + Number(sts.shippingTotalGstPaise),
              grandTotalPaise: Number(sts.sellerGrossTotalPaise),
            }
          : null,
      }
    },

    async issueSellerInvoice(auth, suborderId, { idempotencyKey }) {
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createInvoiceError(403, 'forbidden', 'Seller profile required.')
      const cleanIdem = String(idempotencyKey || '').trim()
      if (cleanIdem.length < 8) {
        throw createInvoiceError(422, 'invalid_idempotency_key', 'Idempotency key (min 8 chars) is required.')
      }

      const issuanceEnabled = await repo.isInvoiceIssuanceEnabled(pool)
      if (!issuanceEnabled) {
        throw createInvoiceError(
          503,
          'invoice_issuance_disabled',
          'Live tax invoice issuance is not enabled yet.',
        )
      }

      return withTransaction(pool, async (conn) => {
        const sub = await repo.findSuborderForInvoice(conn, suborderId, { forUpdate: true })
        if (!sub || Number(sub.sellerId) !== Number(sellerId)) {
          throw createInvoiceError(404, 'suborder_not_found', 'Seller sub-order not found.')
        }

        const supplyKey = `suborder:${sub.id}`
        const existingByKey = await repo.findInvoiceBySupplyKey(conn, supplyKey)
        if (existingByKey) {
          const events = await repo.listInvoiceEvents(conn, existingByKey.id)
          const issuedEvent = events.find((ev) => ev.eventType === 'invoice.issued')
          if (issuedEvent?.metadata?.idempotencyKey === cleanIdem) {
            const hydrated = await repo.findSellerInvoiceDetail(conn, existingByKey.id, sellerId)
            return { invoice: hydrated, idempotentReplay: true }
          }
          throw createInvoiceError(
            409,
            'duplicate_invoice_blocked',
            `Invoice ${existingByKey.invoiceNumber} has already been issued for this seller sub-order.`,
          )
        }

        const goLiveAt = await repo.getGstGoLiveAt(conn)
        const eligibility = evaluateEligibilityFromLoaded(sub, sellerId, goLiveAt)
        if (!eligibility.eligible) {
          throw createInvoiceError(eligibility.status, eligibility.reasonCode, eligibility.reason)
        }

        const sts = sub.sellerTaxSnapshot
        const bs = sub.billingSnapshot
        const issuedAt = new Date()
        const seq = await allocateNextInvoiceNumber(conn, {
          sellerId,
          sellerGstin: sts.supplierGstin || 'UNREGISTERED',
          documentType: 'tax_invoice',
          prefix: sub.invoicePrefix || 'INV',
          issuedAt,
        })

        const itemsCgst = sub.items.reduce((s, it) => s + Number(it.cgstPaise), 0) + Number(sts.shippingCgstPaise)
        const itemsSgst = sub.items.reduce((s, it) => s + Number(it.sgstPaise), 0) + Number(sts.shippingSgstPaise)
        const itemsUtgst = sub.items.reduce((s, it) => s + Number(it.utgstPaise), 0) + Number(sts.shippingUtgstPaise)
        const itemsIgst = sub.items.reduce((s, it) => s + Number(it.igstPaise), 0) + Number(sts.shippingIgstPaise)
        const totalDiscount = sub.items.reduce((s, it) => s + Number(it.discountPaise), 0)
        const totalTax = Number(sts.sellerTotalGstPaise) + Number(sts.shippingTotalGstPaise)

        const gstRepo = createGstRepository()
        const logoMeta = await gstRepo.findSellerLogoMetadata(conn, sellerId).catch(() => ({
          logoObjectKey: null,
          logoSha256: null,
        }))

        const mappedSupplyType = mapInvoiceSupplyType(sts.supplyType)
        if (
          sts.gstRegistrationType !== 'sez' &&
          sts.supplierGstStateCode &&
          sts.placeOfSupplyStateCode
        ) {
          const sameState = String(sts.supplierGstStateCode) === String(sts.placeOfSupplyStateCode)
          if (sameState && mappedSupplyType === 'inter_state') {
            throw createInvoiceError(
              422,
              'inconsistent_gst_supply_classification',
              'Same-state domestic supply cannot be classified as Inter-State (IGST).',
            )
          }
          if (!sameState && (mappedSupplyType === 'intra_state' || mappedSupplyType === 'utgst')) {
            throw createInvoiceError(
              422,
              'inconsistent_gst_supply_classification',
              'Cross-state domestic supply cannot be classified as Intra-State (CGST/SGST).',
            )
          }
        }

        const invoiceId = await repo.insertInvoiceHeader(conn, {
          orderId: sub.orderId,
          sellerOrderId: sub.id,
          shipmentId: sub.shipment?.id ?? null,
          supplyKey,
          sellerId,
          buyerId: sub.buyerId,
          supplierGstin: sts.supplierGstin || 'UNREGISTERED',
          financialYear: seq.financialYear,
          invoiceNumber: seq.invoiceNumber,
          supplyType: mapInvoiceSupplyType(sts.supplyType),
          placeOfSupplyStateCode: sts.placeOfSupplyStateCode,
          taxableValuePaise: Number(sts.sellerTaxablePaise),
          cgstPaise: itemsCgst,
          sgstPaise: itemsSgst,
          utgstPaise: itemsUtgst,
          igstPaise: itemsIgst,
          shippingTaxablePaise: Number(sts.shippingTaxablePaise),
          shippingTaxPaise: Number(sts.shippingTotalGstPaise),
          discountPaise: totalDiscount,
          totalTaxPaise: totalTax,
          grandTotalPaise: Number(sts.sellerGrossTotalPaise),
          supplierSnapshot: {
            legalName: sts.supplierLegalName,
            storeName: sts.supplierStoreName,
            gstin: sts.supplierGstin,
            gstRegistrationType: sts.gstRegistrationType,
            gstStateCode: sts.supplierGstStateCode,
            registeredAddress: sts.registeredAddressSnapshot,
            dispatchAddress: sts.dispatchAddressSnapshot,
            ...(logoMeta?.logoObjectKey
              ? { logoObjectKey: logoMeta.logoObjectKey, logoSha256: logoMeta.logoSha256 || null }
              : {}),
          },
          buyerBillingSnapshot: {
            billingType: bs.billingType,
            businessLegalName: bs.businessLegalName,
            buyerGstin: bs.buyerGstin,
            recipientName: bs.billingRecipientName,
            phone: bs.billingPhone,
            addressLine1: bs.billingAddressLine1,
            addressLine2: bs.billingAddressLine2,
            city: bs.billingCity,
            stateCode: bs.billingStateCode,
            pincode: bs.billingPincode,
          },
          issuedAt,
        })

        await repo.insertInvoiceItems(
          conn,
          invoiceId,
          sub.items.map((it) => ({
            orderItemId: it.orderItemId,
            productId: it.productId,
            titleSnapshot: it.titleSnapshot,
            skuSnapshot: it.skuSnapshot,
            hsnSacCode: it.hsnSacCode,
            uqc: it.uqc,
            quantity: Number(it.quantity),
            unitPricePaise: Number(it.unitPricePaise),
            discountPaise: Number(it.discountPaise),
            taxableValuePaise: Number(it.taxableValuePaise),
            gstRateBps: Number(it.gstRateBps),
            cgstPaise: Number(it.cgstPaise),
            sgstPaise: Number(it.sgstPaise),
            utgstPaise: Number(it.utgstPaise),
            igstPaise: Number(it.igstPaise),
            lineTotalPaise: Number(it.grossLineTotalPaise),
          })),
        )

        // Group tax breakdowns by (hsnSacCode, gstRateBps)
        const breakdownMap = new Map()
        for (const it of sub.items) {
          const key = `${it.hsnSacCode}:${it.gstRateBps}`
          const cur = breakdownMap.get(key) || {
            hsnSacCode: it.hsnSacCode,
            gstRateBps: Number(it.gstRateBps),
            taxableValuePaise: 0,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 0,
            totalTaxPaise: 0,
          }
          cur.taxableValuePaise += Number(it.taxableValuePaise)
          cur.cgstPaise += Number(it.cgstPaise)
          cur.sgstPaise += Number(it.sgstPaise)
          cur.utgstPaise += Number(it.utgstPaise)
          cur.igstPaise += Number(it.igstPaise)
          cur.totalTaxPaise += Number(it.totalGstPaise)
          breakdownMap.set(key, cur)
        }
        await repo.insertInvoiceTaxBreakdowns(conn, invoiceId, [...breakdownMap.values()])

        await repo.insertInvoiceEvent(conn, {
          invoiceId,
          actorId: auth.user.id,
          eventType: 'invoice.issued',
          metadata: { idempotencyKey: cleanIdem, invoiceNumber: seq.invoiceNumber, sellerOrderId: sub.id },
        })

        const hydrated = await repo.findSellerInvoiceDetail(conn, invoiceId, sellerId)
        return { invoice: hydrated, idempotentReplay: false }
      })
        .then(async (result) => {
          if (!result.idempotentReplay && result.invoice?.id) {
            await generateInvoicePdfInternal(result.invoice.id, { actorId: auth.user.id, retry: false }).catch(() => {})
            const refreshed = await repo.findSellerInvoiceDetail(pool, result.invoice.id, sellerId).catch(() => null)
            if (refreshed) return { ...result, invoice: refreshed }
          }
          return result
        })
    },

    // --- Buyer Billing Corrections (Part G) ---
    async correctBuyerOrderBilling(buyerId, orderId, rawInput) {
      const parsed = buyerBusinessBillingSchema.safeParse(rawInput)
      if (!parsed.success) {
        throw createInvoiceError(
          422,
          'invalid_billing_correction',
          parsed.error.issues[0]?.message || 'Invalid billing details.',
        )
      }
      const input = parsed.data
      const changeReason = typeof rawInput?.changeReason === 'string' ? rawInput.changeReason.trim().slice(0, 255) : 'Buyer pre-invoice billing update'

      return withTransaction(pool, async (conn) => {
        const locked = await repo.lockOrderAndSubordersForBilling(conn, orderId, buyerId)
        if (!locked) {
          throw createInvoiceError(404, 'order_not_found', 'Order not found.')
        }
        if (locked.hasInvoices) {
          throw createInvoiceError(409, 'billing_correction_locked', 'Billing details cannot be modified after an invoice is issued.')
        }
        const blockedSub = locked.suborders.find((s) => BILLING_LOCKED_STATUSES.has(s.status))
        if (blockedSub) {
          throw createInvoiceError(
            409,
            'billing_correction_locked',
            `Billing details cannot be modified once a sub-order is ${blockedSub.status}.`,
          )
        }
        if (!locked.billingSnapshot) {
          throw createInvoiceError(
            422,
            'legacy_order_no_billing_snapshot',
            'Legacy order placed before GST billing snapshots cannot be updated through GST billing.',
          )
        }

        const deliveryAddr = locked.order.addressSnapshot || {}
        const deliveryGstState = normalizeGstStateCode(deliveryAddr.stateCode, 'deliveryStateCode')
        const nextBillingState = input.sameAsDelivery
          ? deliveryGstState
          : normalizeGstStateCode(input.billingStateCode, 'billingStateCode')

        if (locked.sellerTaxSnapshots.length > 0 && nextBillingState !== locked.billingSnapshot.billingStateCode) {
          throw createInvoiceError(
            422,
            'tax_affecting_correction_unsupported',
            'Billing state changes that alter place-of-supply tax splits are not supported after checkout confirmation.',
          )
        }

        if (input.isBusinessPurchase && locked.billingSnapshot.billingType === 'b2c') {
          const eInvoiceSeller = locked.suborders.find((s) => s.eInvoiceApplicability === 'applicable')
          if (eInvoiceSeller) {
            throw createInvoiceError(
              422,
              'b2b_einvoice_seller_blocked',
              'Business (B2B) billing cannot be enabled for orders containing sellers subject to mandatory e-invoicing.',
            )
          }
        }

        const nextRevisionNo = Number(locked.billingSnapshot.revisionNo || 1) + 1
        const nextSnap = {
          billingType: input.isBusinessPurchase ? 'b2b' : 'b2c',
          businessLegalName: input.isBusinessPurchase ? input.businessLegalName.trim() : null,
          buyerGstin: input.isBusinessPurchase ? input.buyerGstin.trim().toUpperCase() : null,
          billingAddressLine1: input.sameAsDelivery ? (deliveryAddr.line1 || locked.billingSnapshot.billingAddressLine1) : input.billingAddressLine1.trim(),
          billingAddressLine2: input.sameAsDelivery ? (deliveryAddr.line2 || null) : (input.billingAddressLine2?.trim() || null),
          billingCity: input.sameAsDelivery ? (deliveryAddr.city || locked.billingSnapshot.billingCity) : input.billingCity.trim(),
          billingStateCode: nextBillingState,
          billingPincode: input.sameAsDelivery ? (deliveryAddr.pincode || locked.billingSnapshot.billingPincode) : input.billingPincode.trim(),
          sameAsDelivery: Boolean(input.sameAsDelivery),
          revisionNo: nextRevisionNo,
        }

        await repo.insertBillingRevision(conn, {
          orderId,
          revisionNo: nextRevisionNo,
          snapshotJson: { previous: locked.billingSnapshot, next: nextSnap },
          changedBy: buyerId,
          changeReason,
        })
        await repo.updateOrderBillingSnapshot(conn, orderId, nextSnap)

        await recordAuditLog(conn, {
          actorId: buyerId,
          action: 'buyer.order_billing_corrected',
          entityType: 'order',
          entityId: String(orderId),
          metadata: { revisionNo: nextRevisionNo, billingType: nextSnap.billingType },
        })

        return { orderId: Number(orderId), revisionNo: nextRevisionNo, billingSnapshot: nextSnap }
      })
    },

    // --- E-Way Bill Thresholds & Manual Entry (Part I) ---
    async listAdminEwayThresholds() {
      return { items: await repo.listEwayBillThresholds(pool) }
    },

    async createAdminEwayThreshold(adminUserId, rawInput) {
      const scope = rawInput?.scope
      if (!['inter_state', 'intra_state'].includes(scope)) {
        throw createInvoiceError(422, 'invalid_scope', 'Scope must be inter_state or intra_state.')
      }
      const thresholdPaise = Number(rawInput?.thresholdPaise)
      if (!Number.isSafeInteger(thresholdPaise) || thresholdPaise <= 0) {
        throw createInvoiceError(422, 'invalid_threshold', 'Threshold amount in paise must be a positive integer.')
      }
      const effectiveFrom = String(rawInput?.effectiveFrom || '').slice(0, 10)
      const effectiveTo = rawInput?.effectiveTo ? String(rawInput.effectiveTo).slice(0, 10) : null
      if (!effectiveFrom) throw createInvoiceError(422, 'invalid_effective_dates', 'Effective from date is required.')
      if (effectiveTo && effectiveTo < effectiveFrom) {
        throw createInvoiceError(422, 'invalid_effective_dates', 'Effective-to date cannot precede effective-from date.')
      }

      const stateCode = rawInput?.stateCode ? normalizeGstStateCode(rawInput.stateCode, 'stateCode') : null
      if (scope === 'intra_state' && !stateCode) {
        throw createInvoiceError(422, 'state_required', 'State code is required for intra_state e-way bill thresholds.')
      }

      return withTransaction(pool, async (conn) => {
        const overlap = await repo.findOverlappingEwayThreshold(conn, { scope, stateCode, effectiveFrom, effectiveTo })
        if (overlap) {
          throw createInvoiceError(409, 'overlapping_eway_threshold', 'An overlapping e-way bill threshold already exists for this scope and period.')
        }
        const approvalStatus = rawInput?.approvalStatus === 'approved' ? 'approved' : 'pending_ca_confirmation'
        const id = await repo.createEwayBillThreshold(
          conn,
          {
            scope,
            stateCode,
            thresholdPaise,
            effectiveFrom,
            effectiveTo,
            approvalStatus,
            isActive: approvalStatus === 'approved' && Boolean(rawInput?.isActive),
            exemptionsNote: rawInput?.exemptionsNote || null,
            officialReference: rawInput?.officialReference || null,
          },
          adminUserId,
        )
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'admin.gst_eway_threshold_created',
          entityType: 'gst_eway_bill_threshold',
          entityId: String(id),
          metadata: { scope, stateCode, thresholdPaise, approvalStatus },
        })
        return { id }
      })
    },

    async toggleAdminEwayThreshold(adminUserId, id, { isActive }) {
      return withTransaction(pool, async (conn) => {
        const rows = await repo.listEwayBillThresholds(conn)
        const target = rows.find((r) => Number(r.id) === Number(id))
        if (!target) throw createInvoiceError(404, 'threshold_not_found', 'E-way bill threshold not found.')
        if (isActive && target.approvalStatus !== 'approved') {
          throw createInvoiceError(
            409,
            'threshold_not_approved',
            'E-way bill threshold must be approved before it can be activated.',
          )
        }
        await repo.updateEwayBillThresholdStatus(conn, id, { approvalStatus: target.approvalStatus, isActive: Boolean(isActive) })
        return { id: Number(id), isActive: Boolean(isActive) }
      })
    },

    async getEwayBillRules() {
      return repo.getEwayBillRules(pool)
    },

    async recordSellerManualEwayBill(auth, invoiceId, { ewayBillNo, validUntil }) {
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createInvoiceError(403, 'forbidden', 'Seller profile required.')
      const rules = await repo.getEwayBillRules(pool)
      const patternRegex = new RegExp(rules.pattern)
      const cleanNo = String(ewayBillNo || '').trim()
      if (!patternRegex.test(cleanNo)) {
        throw createInvoiceError(
          422,
          'invalid_eway_bill_no',
          `E-way bill number must be a valid ${rules.digitLength}-digit number.`,
        )
      }
      const validDate = validUntil ? new Date(validUntil) : null
      if (!validDate || Number.isNaN(validDate.getTime())) {
        throw createInvoiceError(422, 'invalid_eway_valid_until', 'Valid-until timestamp is required for manual e-way bill entry.')
      }

      return withTransaction(pool, async (conn) => {
        const rec = await repo.findInvoicePdfRecord(conn, invoiceId)
        if (!rec || Number(rec.sellerId) !== Number(sellerId)) {
          throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
        }
        if (rec.invoiceStatus !== 'issued') {
          throw createInvoiceError(409, 'invoice_not_issued', 'E-way bill details can only be recorded on issued invoices.')
        }
        if (rules.lockedSuborderStatuses.includes(rec.suborderStatus)) {
          throw createInvoiceError(
            409,
            'eway_bill_locked_after_dispatch',
            `E-way bill details cannot be modified once the sub-order is ${rec.suborderStatus}.`,
          )
        }
        await repo.upsertManualEwayBill(conn, {
          invoiceId,
          ewayBillNo: cleanNo,
          validUntil: validDate,
          enteredBy: auth.user.id,
        })
        await repo.insertInvoiceEvent(conn, {
          invoiceId,
          actorId: auth.user.id,
          eventType: 'eway_bill.manual_recorded',
          metadata: { ewayBillNo: cleanNo, validUntil: validDate.toISOString(), verificationSource: 'manual_seller_entry' },
        })
        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'seller.invoice_eway_bill_recorded',
          entityType: 'invoice',
          entityId: String(invoiceId),
          metadata: { invoiceNumber: rec.invoiceNumber },
        })
        return repo.findEwayBillByInvoiceId(conn, invoiceId)
      })
    },

    // --- Dispatch Eligibility (Part J + D19.4 Part A) ---
    async evaluateDispatchEligibility(suborderId, { sellerId = null, isAdminOverride = false, executor = pool } = {}) {
      const sub = await repo.findSuborderForInvoice(executor, suborderId)
      if (!sub || (sellerId !== null && Number(sub.sellerId) !== Number(sellerId))) {
        throw createInvoiceError(404, 'suborder_not_found', 'Seller sub-order not found.')
      }

      const [dispatchEnforcementEnabled, issuanceEnabled, goLiveAt] = await Promise.all([
        repo.isDispatchEnforcementEnabled(executor),
        repo.isInvoiceIssuanceEnabled(executor),
        repo.getGstGoLiveAt(executor),
      ])

      // Genuine legacy orders have zero GST snapshots AND were created prior to gst.go_live_at (or go_live_at is null)
      if (isGenuineLegacyOrder(sub, goLiveAt)) {
        return {
          eligible: true,
          enforcementEnabled: issuanceEnabled,
          dispatchEnforcementEnabled,
          isAdminOverride,
          isLegacyOrder: true,
          complianceReviewRequired: false,
          ewayBillRequired: false,
          reasons: [],
        }
      }

      const reasons = []
      const hasCompleteSnapshots = Boolean(
        sub.sellerTaxSnapshot &&
        sub.billingSnapshot &&
        Array.isArray(sub.items) &&
        sub.items.length > 0 &&
        sub.items.every((i) => i.snapshotStatus === 'captured'),
      )
      if (!hasCompleteSnapshots) {
        reasons.push({
          code: 'missing_gst_snapshots',
          message: 'Required immutable GST financial snapshots are incomplete for this sub-order.',
        })
        return {
          eligible: false,
          enforcementEnabled: issuanceEnabled,
          dispatchEnforcementEnabled,
          isAdminOverride,
          isLegacyOrder: false,
          complianceReviewRequired: true,
          ewayBillRequired: false,
          reasons,
        }
      }

      const inv = sub.existingInvoice
      if (!inv || inv.invoiceStatus !== 'issued') {
        reasons.push({ code: 'invoice_required', message: 'Issued tax invoice is required before dispatch.' })
      } else {
        if (inv.pdfStatus !== 'generated') {
          reasons.push({ code: 'invoice_pdf_not_ready', message: 'Invoice PDF has not been generated yet.' })
        }
        if (sub.eInvoiceApplicability === 'applicable' && sub.billingSnapshot?.billingType === 'b2b' && !inv.irn) {
          reasons.push({ code: 'irn_required', message: 'IRP IRN is required for B2B e-invoice dispatch.' })
        }
      }

      // Evaluate e-way bill using consignment movement route (supplier dispatch -> delivery state), NOT parent order total
      const sts = sub.sellerTaxSnapshot
      const deliveryState = normalizeGstStateCode(sub.deliveryAddressSnapshot?.stateCode || sts.placeOfSupplyStateCode, 'deliveryStateCode')
      const movementScope = sts.supplierGstStateCode === deliveryState ? 'intra_state' : 'inter_state'
      const threshold = await repo.findActiveEwayThresholdForSupply(executor, {
        scope: movementScope,
        stateCode: movementScope === 'intra_state' ? deliveryState : null,
      })

      let complianceReviewRequired = false
      let ewayBillRequired = false
      if (!threshold) {
        complianceReviewRequired = true
        reasons.push({
          code: 'compliance_review_required',
          message: 'Approved e-way bill threshold configuration is missing for this consignment route.',
        })
      } else if (Number(sts.sellerGrossTotalPaise) >= Number(threshold.thresholdPaise)) {
        ewayBillRequired = true
        const eway = inv ? await repo.findEwayBillByInvoiceId(executor, inv.id) : null
        if (!eway) {
          reasons.push({ code: 'eway_bill_required', message: 'E-way bill number is required for this consignment value.' })
        } else if (eway.validUntil && new Date(eway.validUntil).getTime() <= Date.now()) {
          reasons.push({ code: 'eway_bill_expired', message: 'Recorded e-way bill has expired.' })
        }
      }

      return {
        eligible: reasons.length === 0,
        enforcementEnabled: issuanceEnabled,
        dispatchEnforcementEnabled,
        isAdminOverride,
        isLegacyOrder: false,
        complianceReviewRequired,
        ewayBillRequired,
        reasons,
      }
    },

    // --- Role-Protected Read Endpoints (Part K) ---
    async listSellerInvoices(auth, query) {
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createInvoiceError(403, 'forbidden', 'Seller profile required.')
      return repo.listSellerInvoices(pool, sellerId, query)
    },

    async getSellerInvoiceDetail(auth, invoiceId) {
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createInvoiceError(403, 'forbidden', 'Seller profile required.')
      const inv = await repo.findSellerInvoiceDetail(pool, invoiceId, sellerId)
      if (!inv) throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      const ewayBillRules = await repo.getEwayBillRules(pool)
      return { ...inv, ewayBillRules }
    },

    async listBuyerOrderInvoices(buyerId, orderId) {
      const order = await repo.findBuyerOrderHeader(pool, orderId, buyerId)
      if (!order) throw createInvoiceError(404, 'order_not_found', 'Order not found.')
      const items = await repo.listBuyerOrderInvoices(pool, orderId, buyerId)
      return { items }
    },

    async getBuyerInvoiceDetail(buyerId, invoiceId) {
      const inv = await repo.findBuyerInvoiceDetail(pool, invoiceId, buyerId)
      if (!inv) throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      return inv
    },

    async listAdminInvoices(query) {
      return repo.listAdminInvoices(pool, query)
    },

    async getAdminInvoiceDetail(invoiceId) {
      const inv = await repo.findAdminInvoiceDetail(pool, invoiceId)
      if (!inv) throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      return inv
    },

    async getAdminInvoiceEvents(invoiceId) {
      const inv = await repo.findAdminInvoiceDetail(pool, invoiceId)
      if (!inv) throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      return { items: await repo.listInvoiceEvents(pool, invoiceId) }
    },

    // --- PDF Generation, Encrypted Storage, Retry & Streaming (Parts C & D) ---
    generateInvoicePdf: generateInvoicePdfInternal,

    async getBuyerInvoicePdf(buyerId, invoiceId) {
      const rec = await repo.findInvoicePdfRecord(pool, invoiceId)
      if (!rec || Number(rec.buyerId) !== Number(buyerId)) {
        throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      }
      return readAuthorizedInvoicePdf(rec, { actorId: buyerId, actorRole: 'buyer' })
    },

    async getSellerInvoicePdf(auth, invoiceId) {
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createInvoiceError(403, 'forbidden', 'Seller profile required.')
      const rec = await repo.findInvoicePdfRecord(pool, invoiceId)
      if (!rec || Number(rec.sellerId) !== Number(sellerId)) {
        throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      }
      return readAuthorizedInvoicePdf(rec, { actorId: auth.user.id, actorRole: 'seller' })
    },

    async getAdminInvoicePdf(invoiceId, actorId = null) {
      const rec = await repo.findInvoicePdfRecord(pool, invoiceId)
      if (!rec) {
        throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      }
      return readAuthorizedInvoicePdf(rec, { actorId, actorRole: 'admin' })
    },

    async adminRetryInvoicePdf(adminUserId, invoiceId) {
      const rec = await repo.findInvoicePdfRecord(pool, invoiceId)
      if (!rec) throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      if (rec.invoiceStatus !== 'issued') {
        throw createInvoiceError(409, 'invoice_not_issued', 'Only issued invoices can generate a PDF.')
      }
      if (rec.pdfStatus === 'generated' && rec.pdfObjectKey) {
        throw createInvoiceError(409, 'pdf_already_generated', 'Original issued invoice PDF already exists and cannot be overwritten.')
      }
      const retryCount = await getEffectivePdfRetryCount(rec)
      if (retryCount >= PDF_RETRY_POLICY.maxRetries) {
        throw createInvoiceError(409, 'pdf_retry_cap_reached', 'Maximum PDF generation retry attempts reached. Manual investigation required.')
      }
      await withTransaction(pool, async (conn) => {
        await repo.insertInvoiceEvent(conn, {
          invoiceId,
          actorId: adminUserId,
          eventType: 'pdf.retry_requested',
          metadata: { templateVersion: INVOICE_PDF_TEMPLATE_VERSION, actorRole: 'admin' },
        })
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'admin.invoice_pdf_retry_requested',
          entityType: 'invoice',
          entityId: String(invoiceId),
          metadata: { invoiceNumber: rec.invoiceNumber },
        })
      })
      await generateInvoicePdfInternal(invoiceId, { actorId: adminUserId, retry: true })
      return repo.findAdminInvoiceDetail(pool, invoiceId)
    },

    async sellerRetryInvoicePdf(auth, invoiceId) {
      const sellerId = auth.sellerProfile?.id
      if (!sellerId) throw createInvoiceError(403, 'forbidden', 'Seller profile required.')
      const rec = await repo.findInvoicePdfRecord(pool, invoiceId)
      if (!rec || Number(rec.sellerId) !== Number(sellerId)) {
        throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      }
      if (rec.invoiceStatus !== 'issued') {
        throw createInvoiceError(409, 'invoice_not_issued', 'Only issued invoices can generate a PDF.')
      }
      if (rec.pdfStatus === 'generated' && rec.pdfObjectKey) {
        return repo.findSellerInvoiceDetail(pool, invoiceId, sellerId)
      }
      const retryCount = await getEffectivePdfRetryCount(rec)
      if (retryCount >= PDF_RETRY_POLICY.maxRetries) {
        throw createInvoiceError(409, 'pdf_retry_cap_reached', 'Maximum automatic/manual PDF retry attempts reached. Please contact support.')
      }
      await withTransaction(pool, async (conn) => {
        await repo.insertInvoiceEvent(conn, {
          invoiceId,
          actorId: auth.user.id,
          eventType: 'pdf.retry_requested',
          metadata: { templateVersion: INVOICE_PDF_TEMPLATE_VERSION, actorRole: 'seller' },
        })
        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'seller.invoice_pdf_retry_requested',
          entityType: 'invoice',
          entityId: String(invoiceId),
          metadata: { invoiceNumber: rec.invoiceNumber },
        })
      })
      await generateInvoicePdfInternal(invoiceId, { actorId: auth.user.id, retry: true })
      return repo.findSellerInvoiceDetail(pool, invoiceId, sellerId)
    },

    processPendingInvoicePdfs({ limit = 20 } = {}) {
      return withSingleRunLease(pool, 'aminoweb_job_invoice_pdf_retry', async () => {
        const issuanceEnabled = await repo.isInvoiceIssuanceEnabled(pool)
        if (!issuanceEnabled) {
          return { skipped: 'gst_disabled', checked: 0, retried: 0, succeeded: 0, exhausted: 0 }
        }
        const has029 = await repo.hasPdfMetadataColumns(pool)
        if (!has029) {
          return { skipped: 'migration_029_required', checked: 0, retried: 0, succeeded: 0, exhausted: 0 }
        }
        const candidates = await repo.listInvoicesDueForPdfRetry(pool, {
          stalePendingSeconds: PDF_RETRY_POLICY.stalePendingSeconds,
          maxRetries: PDF_RETRY_POLICY.maxRetries,
          limit,
        })
        let retried = 0
        let succeeded = 0
        let exhausted = 0
        for (const c of candidates) {
          const rec = await repo.findInvoicePdfRecord(pool, c.id)
          if (!rec || rec.pdfStatus === 'generated') continue
          const retryCount = await getEffectivePdfRetryCount(rec)
          if (retryCount >= PDF_RETRY_POLICY.maxRetries) {
            await notifyAdminsPdfRetryExhausted(rec, retryCount)
            exhausted += 1
            continue
          }
          if (rec.pdfStatus === 'failed' && retryCount > 0 && c.updatedAt) {
            const backoffMs = computePdfBackoffSeconds(retryCount) * 1000
            const elapsedMs = Date.now() - new Date(c.updatedAt).getTime()
            if (elapsedMs < backoffMs) continue
          }
          retried += 1
          try {
            await generateInvoicePdfInternal(c.id, { actorId: null, retry: true })
            succeeded += 1
          } catch {
            const updatedRec = await repo.findInvoicePdfRecord(pool, c.id).catch(() => null)
            const nextCount = updatedRec ? await getEffectivePdfRetryCount(updatedRec) : retryCount + 1
            if (nextCount >= PDF_RETRY_POLICY.maxRetries) {
              await notifyAdminsPdfRetryExhausted(rec, nextCount)
              exhausted += 1
            }
          }
        }
        return { checked: candidates.length, retried, succeeded, exhausted }
      })
    },
  }

  async function getEffectivePdfRetryCount(rec) {
    if (Number(rec.pdfRetryCount) > 0) return Number(rec.pdfRetryCount)
    const events = await repo.listInvoiceEvents(pool, rec.id).catch(() => [])
    return events.filter((e) => e.eventType === 'pdf.failed').length
  }

  async function notifyAdminsPdfRetryExhausted(rec, retryCount) {
    await withTransaction(pool, async (conn) => {
      const existingEvents = await repo.listInvoiceEvents(conn, rec.id)
      if (existingEvents.some((e) => e.eventType === 'pdf.retry_exhausted')) return
      await repo.insertInvoiceEvent(conn, {
        invoiceId: rec.id,
        actorId: null,
        eventType: 'pdf.retry_exhausted',
        metadata: { retryCount, maxRetries: PDF_RETRY_POLICY.maxRetries },
      })
      const [admins] = await conn.query(`SELECT id FROM users WHERE role = 'admin' AND status = 'active'`)
      for (const admin of admins) {
        await createNotification(conn, {
          userId: admin.id,
          type: 'invoice_pdf_retry_exhausted',
          title: `Invoice PDF retry cap reached (${rec.invoiceNumber})`,
          body: `PDF generation for invoice ${rec.invoiceNumber} failed after ${retryCount} attempts and requires manual admin review.`,
          entityType: 'invoice',
          entityId: rec.id,
        })
      }
    }).catch(() => {})
  }

  async function generateInvoicePdfInternal(invoiceId, { actorId = null, retry = false, generationTimeoutMs = PDF_RETRY_POLICY.generationTimeoutMs } = {}) {
    const claimToken = crypto.randomUUID()
    const claimed = await withTransaction(pool, async (conn) =>
      repo.claimInvoicePdfGeneration(conn, invoiceId, {
        claimToken,
        allowRetry: retry,
        stalePendingSeconds: PDF_RETRY_POLICY.stalePendingSeconds,
        maxRetries: PDF_RETRY_POLICY.maxRetries,
      }),
    )
    if (!claimed) {
      const existing = await repo.findInvoicePdfRecord(pool, invoiceId)
      if (existing?.pdfStatus === 'generated') {
        return { invoiceId: Number(invoiceId), pdfStatus: 'generated', alreadyGenerated: true }
      }
      return { invoiceId: Number(invoiceId), pdfStatus: existing?.pdfStatus || 'not_generated', skipped: true }
    }

    try {
      const hydrated = await repo.findAdminInvoiceDetail(pool, invoiceId)
      if (!hydrated) {
        throw createInvoiceError(404, 'invoice_not_found', 'Invoice not found.')
      }

      const workPromise = (async () => {
        let logoBuffer = null
        if (hydrated?.supplierSnapshot?.logoObjectKey) {
          try {
            const logoRead = await activeStorage.readByPurpose({
              purpose: 'seller_logo',
              objectKey: hydrated.supplierSnapshot.logoObjectKey,
            })
            const actualLogoSha = crypto.createHash('sha256').update(logoRead.buffer).digest('hex')
            if (!hydrated.supplierSnapshot.logoSha256 || actualLogoSha === hydrated.supplierSnapshot.logoSha256) {
              logoBuffer = logoRead.buffer
            }
          } catch {
            logoBuffer = null
          }
        }
        const { buffer, sha256, templateVersion } = await renderInvoicePdfBuffer(hydrated, { logoBuffer })
        const saved = await activeStorage.saveByPurpose({
          purpose: 'invoice',
          entityId: hydrated.orderId,
          buffer,
          ext: 'pdf',
        })
        return { sha256, templateVersion, saved }
      })()

      let timeoutHandle = null
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(createInvoiceError(504, 'pdf_generation_timeout', 'PDF generation exceeded maximum allowed time.'))
        }, generationTimeoutMs)
      })
      const { sha256, templateVersion, saved } = await Promise.race([workPromise, timeoutPromise]).finally(() => {
        if (timeoutHandle) clearTimeout(timeoutHandle)
      })
      const generatedAt = new Date().toISOString()

      await withTransaction(pool, async (conn) => {
        const updated = await repo.markInvoicePdfGenerated(conn, invoiceId, {
          claimToken,
          pdfObjectKey: saved.objectKey,
          sha256,
          templateVersion,
          generatedAt,
        })
        if (!updated) {
          throw createInvoiceError(409, 'stale_pdf_claim', 'PDF generation claim expired or was superseded.')
        }
        await repo.insertInvoiceEvent(conn, {
          invoiceId,
          actorId,
          eventType: 'pdf.generated',
          metadata: {
            sha256,
            templateVersion,
            generatedAt,
            encrypted: Boolean(saved.encrypted),
          },
        })
      })
      return { invoiceId: Number(invoiceId), pdfStatus: 'generated', sha256, templateVersion }
    } catch (err) {
      if (err?.code === 'stale_pdf_claim') {
        throw err
      }
      const failureReason = sanitizePdfFailureReason(err)
      await withTransaction(pool, async (conn) => {
        const marked = await repo.markInvoicePdfFailed(conn, invoiceId, { claimToken, failureReason })
        if (!marked) return
        await repo.insertInvoiceEvent(conn, {
          invoiceId,
          actorId,
          eventType: 'pdf.failed',
          metadata: {
            templateVersion: INVOICE_PDF_TEMPLATE_VERSION,
            failureReason,
          },
        })
      }).catch(() => {})
      throw err
    }
  }

  async function readAuthorizedInvoicePdf(rec, { actorId = null, actorRole = 'buyer' } = {}) {
    if (rec.invoiceStatus !== 'issued') {
      throw createInvoiceError(409, 'invoice_not_issued', 'PDF is only available for issued invoices.')
    }
    if (rec.pdfStatus === 'pending' || rec.pdfStatus === 'not_generated') {
      throw createInvoiceError(409, 'pdf_generation_pending', 'Invoice PDF is still being prepared. Please check back shortly.')
    }
    if (rec.pdfStatus === 'failed' || !rec.pdfObjectKey) {
      throw createInvoiceError(409, 'pdf_generation_failed', 'Invoice PDF generation failed. An administrator can retry generation.')
    }

    let readResult
    try {
      readResult = await activeStorage.readByPurpose({
        purpose: 'invoice',
        objectKey: rec.pdfObjectKey,
      })
    } catch {
      throw createInvoiceError(503, 'pdf_document_unavailable', 'Invoice PDF document could not be retrieved securely.')
    }

    const events = await repo.listInvoiceEvents(pool, rec.id).catch(() => [])
    const genEv = events.find((e) => e.eventType === 'pdf.generated')
    const expectedSha = genEv?.metadata?.sha256
    const actualSha = crypto.createHash('sha256').update(readResult.buffer).digest('hex')
    if (expectedSha && actualSha !== expectedSha) {
      throw createInvoiceError(500, 'pdf_integrity_mismatch', 'Invoice PDF integrity verification failed.')
    }

    if (actorRole === 'admin' && actorId) {
      await withTransaction(pool, async (conn) => {
        await recordAuditLog(conn, {
          actorId,
          action: 'admin.invoice_pdf_downloaded',
          entityType: 'invoice',
          entityId: String(rec.id),
          metadata: { invoiceNumber: rec.invoiceNumber },
        })
      }).catch(() => {})
    }

    return {
      buffer: readResult.buffer,
      filename: sanitizeInvoiceDownloadFilename(rec.invoiceNumber),
      sha256: actualSha,
    }
  }
}
