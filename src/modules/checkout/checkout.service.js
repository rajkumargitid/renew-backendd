import crypto from 'node:crypto'
import { recordAuditLog } from '../audit/audit.repository.js'
import { findBuyerAddressById, findBuyerOrderDetail } from '../buyer/buyer.repository.js'
import { createNotification } from '../notifications/notifications.repository.js'
import { createGstRepository, hasGstFoundationTables, hasGstSnapshotAmountsSchema } from '../gst/gst.repository.js'
import { calculateOrderGstBreakdown } from '../gst/gst.calculator.js'
import { buyerBusinessBillingSchema } from '../gst/gst.validation.js'
import { evaluateProductPurchaseEligibility } from '../products/product-eligibility.js'
import { createTransactionalEmailService } from '../../services/email/index.js'
import { computeCommissionPaise, computeLineTotalPaise, computePreviewToken } from './checkout.money.js'
import {
  findActiveUnpaidOrderForBuyer,
  findBuyerCartItemsForCheckout,
  findBuyerUserForCheckout,
  findOrderByIdempotencyKey,
  getDefaultCommissionBps,
  insertOrderItemSnapshot,
  insertParentOrder,
  insertSellerOrder,
  loadProductsForCheckout,
  reserveProductStockAtomically,
} from './checkout.repository.js'
import { reclaimExpiredReservationsForProducts } from './inventory-reservations.service.js'

function createError(status, code, publicMessage, details) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  if (details) err.details = details
  return err
}

function generateOrderNumber() {
  const d = new Date()
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase()
  return `AW-${ymd}-${rand}`
}

async function withDeadlockRetry(pool, work, maxRetries = 2) {
  let attempt = 0
  while (true) {
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      const result = await work(conn)
      await conn.commit()
      return result
    } catch (err) {
      await conn.rollback().catch(() => {})
      if (err?.code === 'ER_LOCK_DEADLOCK' && attempt < maxRetries) {
        attempt += 1
        continue
      }
      throw err
    } finally {
      conn.release()
    }
  }
}

function evaluateCheckoutLine(cartItem, productRow) {
  if (!productRow) {
    return {
      isEligible: false,
      reason: 'This product is no longer available.',
      eligibility: { availableQty: 0, isVisible: false, isPurchasable: false },
    }
  }
  const eligibility = evaluateProductPurchaseEligibility({
    status: productRow.status,
    publishedAt: productRow.publishedAt,
    sellerKycStatus: productRow.sellerKycStatus,
    sellerUserStatus: productRow.sellerUserStatus,
    categoryActive: Boolean(productRow.categoryActive),
    brandId: productRow.brandId,
    brandActive: productRow.brandId === null ? true : Boolean(productRow.brandActive),
    sellerCategoryApproved: Boolean(productRow.sellerCategoryApproved),
    stockOnHand: Number(productRow.stockOnHand),
    reservedQty: Number(productRow.reservedQty),
    pricePaise: Number(productRow.pricePaise),
  })

  if (!eligibility.isVisible) {
    return { isEligible: false, reason: 'Product is no longer eligible or published for sale.', eligibility }
  }
  if (eligibility.availableQty <= 0) {
    return { isEligible: false, reason: 'Product is currently out of stock.', eligibility }
  }
  if (Number(cartItem.quantity) > eligibility.availableQty) {
    return {
      isEligible: false,
      reason: `Only ${eligibility.availableQty} unit(s) available; reduce quantity in cart.`,
      eligibility,
    }
  }
  if (!eligibility.isPurchasable) {
    return { isEligible: false, reason: 'Product is currently unavailable for purchase.', eligibility }
  }
  return { isEligible: true, reason: null, eligibility }
}

function buildSellerGroupsAndTotals(cartItems, productsMap, defaultCommissionBps) {
  const sellerGroupsMap = new Map()
  const unavailableItems = []
  const validItems = []
  let itemSubtotalPaise = 0

  for (const ci of cartItems) {
    const product = productsMap.get(Number(ci.productId))
    const check = evaluateCheckoutLine(ci, product)
    if (!check.isEligible) {
      unavailableItems.push({
        cartItemId: ci.id,
        productId: ci.productId,
        title: product?.title || `Product #${ci.productId}`,
        quantity: Number(ci.quantity),
        availableQty: check.eligibility.availableQty,
        reason: check.reason,
      })
      continue
    }

    const unitPricePaise = Number(product.pricePaise)
    const quantity = Number(ci.quantity)
    const lineTotalPaise = computeLineTotalPaise(unitPricePaise, quantity)
    itemSubtotalPaise += lineTotalPaise

    validItems.push({
      cartItemId: ci.id,
      productId: Number(product.id),
      sellerId: Number(product.sellerId),
      categoryId: Number(product.categoryId),
      title: product.title,
      sku: product.sku,
      slug: product.slug,
      unitPricePaise,
      quantity,
      lineTotalPaise,
      availableQty: check.eligibility.availableQty,
    })

    const sellerId = Number(product.sellerId)
    if (!sellerGroupsMap.has(sellerId)) {
      // When platform commission is disabled globally (defaultCommissionBps === 0 from effectiveBps),
      // new orders record 0 commission regardless of product override until commission is enabled.
      const commissionBps =
        defaultCommissionBps === 0
          ? 0
          : product.commissionOverrideBps !== null && product.commissionOverrideBps !== undefined
            ? Number(product.commissionOverrideBps)
            : defaultCommissionBps
      sellerGroupsMap.set(sellerId, {
        sellerId,
        storeName: product.storeName,
        sellerStateCode: product.sellerStateCode,
        commissionBps,
        itemSubtotalPaise: 0,
        shippingTotalPaise: 0,
        items: [],
      })
    }
    const grp = sellerGroupsMap.get(sellerId)
    grp.itemSubtotalPaise += lineTotalPaise
    grp.items.push({
      cartItemId: ci.id,
      productId: Number(product.id),
      categoryId: Number(product.categoryId),
      title: product.title,
      sku: product.sku,
      slug: product.slug,
      unitPricePaise,
      quantity,
      lineTotalPaise,
      availableQty: check.eligibility.availableQty,
    })
  }

  const sellerGroups = [...sellerGroupsMap.values()]
    .sort((a, b) => a.sellerId - b.sellerId)
    .map((grp) => {
      const { commissionPaise, sellerEarningPaise } = computeCommissionPaise(grp.itemSubtotalPaise, grp.commissionBps)
      return {
        ...grp,
        commissionPaise,
        sellerEarningPaise,
      }
    })

  return {
    sellerGroups,
    unavailableItems,
    validItems,
    itemSubtotalPaise,
    shippingTotalPaise: 0,
    grandTotalPaise: itemSubtotalPaise,
  }
}

async function resolveAuthoritativeGstForCheckout(executor, gstRepo, { built, productsMap, address, businessBilling, defaultCommissionBps }) {
  const isB2B = Boolean(businessBilling?.isBusinessPurchase)
  let validatedBilling = null
  if (isB2B) {
    const parsed = buyerBusinessBillingSchema.safeParse(businessBilling)
    if (!parsed.success) {
      throw createError(
        422,
        'invalid_business_billing',
        parsed.error.issues[0]?.message || 'Invalid business billing details.',
      )
    }
    validatedBilling = parsed.data
  }

  const today = new Date().toISOString().slice(0, 10)
  const blockedEInvoiceSellers = []
  const gstInputGroups = []
  const assignmentsByProductId = new Map()
  const sellerSettingsBySellerId = new Map()

  for (const grp of built.sellerGroups) {
    const sellerSettings = await gstRepo.findSellerInvoiceSettings(executor, grp.sellerId)
    if (!sellerSettings || sellerSettings.verificationStatus !== 'approved' || !sellerSettings.platformInvoiceAuthorized) {
      throw createError(
        422,
        'seller_gst_incomplete',
        `Seller "${grp.storeName || grp.sellerId}" has not completed GST & invoice verification.`,
        { sellerId: grp.sellerId },
      )
    }
    if (Number(sellerSettings.sellerId) !== Number(grp.sellerId)) {
      throw createError(403, 'cross_seller_data_mismatch', 'Seller GST configuration does not match sub-order seller.')
    }
    sellerSettingsBySellerId.set(Number(grp.sellerId), sellerSettings)

    if (isB2B && (sellerSettings.eInvoiceApplicability === 'unknown' || sellerSettings.eInvoiceApplicability === 'applicable')) {
      blockedEInvoiceSellers.push({
        sellerId: grp.sellerId,
        storeName: grp.storeName,
        eInvoiceApplicability: sellerSettings.eInvoiceApplicability,
      })
    }

    const calcItems = []
    for (const item of grp.items) {
      const assignment = await gstRepo.findActiveProductTaxAssignment(executor, item.productId, today)
      if (!assignment || !assignment.basePriceExclGstPaise || assignment.basePriceExclGstPaise <= 0) {
        throw createError(
          422,
          'product_tax_incomplete',
          `Product "${item.title}" does not have an approved GST tax classification and base price.`,
          { productId: item.productId },
        )
      }
      const productRow = productsMap.get(Number(item.productId))
      const categoryId = Number(item.categoryId || productRow?.categoryId)
      const authorized = await gstRepo.isTaxProfileAuthorizedForCategory(executor, categoryId, assignment.taxProfileId, today)
      if (!authorized) {
        throw createError(
          422,
          'tax_profile_not_authorized_for_category',
          `Product "${item.title}" has a tax profile not authorized for its category.`,
          { productId: item.productId, taxProfileId: assignment.taxProfileId },
        )
      }
      assignmentsByProductId.set(Number(item.productId), assignment)
      calcItems.push({
        productId: item.productId,
        title: item.title,
        sku: item.sku,
        slug: item.slug,
        cartItemId: item.cartItemId,
        availableQty: item.availableQty,
        baseUnitPriceExclGstPaise: assignment.basePriceExclGstPaise,
        quantity: item.quantity,
        discountPaise: 0,
        gstRateBps: assignment.gstRateBps,
        taxability: assignment.taxability,
      })
    }

    gstInputGroups.push({
      sellerId: grp.sellerId,
      storeName: grp.storeName,
      gstRegistrationType: sellerSettings.gstRegistrationType,
      sellerGstStateCode: sellerSettings.gstStateCode || grp.sellerStateCode,
      shippingTaxablePaise: grp.shippingTotalPaise || 0,
      commissionBps: grp.commissionBps ?? defaultCommissionBps,
      items: calcItems,
    })
  }

  if (blockedEInvoiceSellers.length > 0) {
    throw createError(
      422,
      'b2b_einvoice_seller_blocked',
      'Some sellers in your cart cannot currently fulfill business GST purchases.',
      { blockedSellers: blockedEInvoiceSellers },
    )
  }

  const billingType = isB2B ? 'b2b' : 'b2c'
  const buyerBillingStateCode =
    isB2B && validatedBilling && !validatedBilling.sameAsDelivery
      ? validatedBilling.billingStateCode
      : address.stateCode

  const gstOrder = calculateOrderGstBreakdown({
    sellerGroups: gstInputGroups,
    billingType,
    buyerBillingStateCode,
    deliveryStateCode: address.stateCode,
  })

  const authoritativeSellerGroups = gstOrder.sellerGroups.map((sg) => {
    const origGrp = built.sellerGroups.find((g) => g.sellerId === sg.sellerId)
    const sellerSettings = sellerSettingsBySellerId.get(Number(sg.sellerId))
    const commBps = origGrp ? origGrp.commissionBps : defaultCommissionBps
    const itemSubtotal = sg.items.reduce((sum, it) => sum + it.grossLineTotalPaise, 0)
    const { commissionPaise, sellerEarningPaise } = computeCommissionPaise(itemSubtotal, commBps)
    const registeredAddressSnapshot = {
      line1: sellerSettings.registeredAddressLine1 || '',
      line2: sellerSettings.registeredAddressLine2 || null,
      city: sellerSettings.registeredCity || '',
      district: sellerSettings.registeredDistrict || null,
      state: sellerSettings.registeredState || '',
      pincode: sellerSettings.registeredPincode || '',
    }
    const dispatchAddressSnapshot = sellerSettings.hasSeparateDispatchAddress
      ? {
          line1: sellerSettings.dispatchAddressLine1 || '',
          line2: sellerSettings.dispatchAddressLine2 || null,
          city: sellerSettings.dispatchCity || '',
          district: sellerSettings.dispatchDistrict || null,
          state: sellerSettings.dispatchState || '',
          stateCode: sellerSettings.dispatchStateCode || null,
          pincode: sellerSettings.dispatchPincode || '',
        }
      : null

    return {
      ...origGrp,
      itemSubtotalPaise: itemSubtotal,
      shippingTotalPaise: sg.shippingTaxablePaise + sg.shippingGstPaise,
      commissionBps: commBps,
      commissionPaise,
      sellerEarningPaise,
      sellerTaxSnapshot: {
        sellerId: sg.sellerId,
        supplierGstin: sellerSettings.gstin || null,
        supplierLegalName: sellerSettings.legalBusinessName || sellerSettings.storeName || origGrp?.storeName || '',
        supplierStoreName: sellerSettings.storeName || origGrp?.storeName || '',
        gstRegistrationType: sellerSettings.gstRegistrationType || 'unregistered',
        supplierGstStateCode: sg.supplierStateCode,
        registeredAddressSnapshot,
        dispatchAddressSnapshot,
        placeOfSupplyStateCode: sg.placeOfSupplyStateCode,
        posDeterminationMethod: sg.calculationMethod,
        billingType,
        supplyType: sg.supplyType,
        taxTreatment: sellerSettings.gstRegistrationType === 'unregistered' ? 'unregistered_supplier' : 'regular_goods',
        shippingTaxablePaise: sg.shippingTaxablePaise,
        shippingGstRateBps: sg.shippingGstRateBps,
        shippingCgstPaise: sg.shippingCgstPaise,
        shippingSgstPaise: sg.shippingSgstPaise,
        shippingUtgstPaise: sg.shippingUtgstPaise,
        shippingIgstPaise: sg.shippingIgstPaise,
        shippingTotalGstPaise: sg.shippingGstPaise,
        sellerTaxablePaise: sg.taxableValuePaise,
        sellerTotalGstPaise: sg.itemsTotalGstPaise,
        sellerGrossTotalPaise: sg.grandTotalPaise,
        calculationMethod: sg.calculationMethod,
        roundingPolicyVersion: sg.roundingPolicyVersion,
        revisionNo: 1,
      },
      gstSummary: {
        supplierStateCode: sg.supplierStateCode,
        placeOfSupplyStateCode: sg.placeOfSupplyStateCode,
        supplyType: sg.supplyType,
        calculationMethod: sg.calculationMethod,
        taxableValuePaise: sg.taxableValuePaise,
        cgstPaise: sg.cgstPaise,
        sgstPaise: sg.sgstPaise,
        utgstPaise: sg.utgstPaise,
        igstPaise: sg.igstPaise,
        totalGstPaise: sg.totalGstPaise,
        grandTotalPaise: sg.grandTotalPaise,
      },
      items: sg.items.map((it) => {
        const assignment = assignmentsByProductId.get(Number(it.productId))
        return {
          cartItemId: it.cartItemId,
          productId: it.productId,
          title: it.title,
          sku: it.sku,
          slug: it.slug,
          unitPricePaise: it.customerUnitPriceInclGstPaise,
          quantity: it.quantity,
          lineTotalPaise: it.grossLineTotalPaise,
          availableQty: it.availableQty,
          itemTaxSnapshot: {
            taxProfileId: assignment.taxProfileId,
            hsnSacCode: assignment.hsnSacCode,
            codeType: assignment.codeType,
            taxability: assignment.taxability,
            gstRateBps: it.gstRateBps,
            uqc: assignment.uqc,
            baseUnitPriceExclGstPaise: it.baseUnitPriceExclGstPaise,
            discountPaise: it.discountPaise,
            taxableValuePaise: it.taxableValuePaise,
            cgstPaise: it.cgstPaise,
            sgstPaise: it.sgstPaise,
            utgstPaise: it.utgstPaise,
            igstPaise: it.igstPaise,
            totalGstPaise: it.totalGstPaise,
            grossLineTotalPaise: it.grossLineTotalPaise,
            calculationMethod: it.calculationMethod,
            roundingPolicyVersion: sg.roundingPolicyVersion,
          },
          taxBreakdown: {
            baseUnitPriceExclGstPaise: it.baseUnitPriceExclGstPaise,
            taxableValuePaise: it.taxableValuePaise,
            gstRateBps: it.gstRateBps,
            cgstPaise: it.cgstPaise,
            sgstPaise: it.sgstPaise,
            utgstPaise: it.utgstPaise,
            igstPaise: it.igstPaise,
            totalGstPaise: it.totalGstPaise,
            supplyType: it.supplyType,
          },
        }
      }),
    }
  })

  const authoritativeValidItems = authoritativeSellerGroups.flatMap((sg) =>
    sg.items.map((it) => ({
      ...it,
      sellerId: sg.sellerId,
    })),
  )

  const itemSubtotalPaise = authoritativeSellerGroups.reduce((sum, sg) => sum + sg.itemSubtotalPaise, 0)

  return {
    sellerGroups: authoritativeSellerGroups,
    validItems: authoritativeValidItems,
    itemSubtotalPaise,
    shippingTotalPaise: gstOrder.totals.shippingTaxablePaise + gstOrder.totals.shippingGstPaise,
    grandTotalPaise: gstOrder.totals.grandTotalPaise,
    gstBreakdown: gstOrder.totals,
    assignmentsByProductId,
    billingSnapshot: {
      billingType,
      businessLegalName: isB2B ? validatedBilling.businessLegalName.trim() : null,
      buyerGstin: isB2B ? validatedBilling.buyerGstin.trim().toUpperCase() : null,
      billingRecipientName: address.recipientName,
      billingPhone: address.phone || null,
      billingAddressLine1: isB2B && !validatedBilling.sameAsDelivery ? validatedBilling.billingAddressLine1 : address.line1,
      billingAddressLine2: isB2B && !validatedBilling.sameAsDelivery ? (validatedBilling.billingAddressLine2 || null) : (address.line2 || null),
      billingCity: isB2B && !validatedBilling.sameAsDelivery ? validatedBilling.billingCity : address.city,
      billingStateCode: buyerBillingStateCode,
      billingPincode: isB2B && !validatedBilling.sameAsDelivery ? validatedBilling.billingPincode : address.pincode,
      sameAsDelivery: !isB2B || Boolean(validatedBilling?.sameAsDelivery),
    },
  }
}

export function createCheckoutService(pool, { emailService = createTransactionalEmailService({ env: process.env }) } = {}) {
  return {
    async previewCheckout(buyerId, { addressId }) {
      const user = await findBuyerUserForCheckout(pool, buyerId)
      if (!user || user.role !== 'buyer' || user.status !== 'active') {
        throw createError(403, 'account_ineligible', 'Active buyer account is required for checkout.')
      }

      const address = await findBuyerAddressById(pool, addressId, buyerId)
      if (!address) {
        throw createError(404, 'address_not_found', 'Delivery address not found.')
      }

      const { items: cartItems } = await findBuyerCartItemsForCheckout(pool, buyerId)
      if (cartItems.length === 0) {
        throw createError(422, 'empty_cart', 'Your shopping cart is empty.')
      }

      const sortedProductIds = [...new Set(cartItems.map((i) => Number(i.productId)))].sort((a, b) => a - b)
      const products = await loadProductsForCheckout(pool, sortedProductIds)
      const productsMap = new Map(products.map((p) => [Number(p.id), p]))
      const defaultCommissionBps = await getDefaultCommissionBps(pool)

      const built = buildSellerGroupsAndTotals(cartItems, productsMap, defaultCommissionBps)
      const flagRepo = createGstRepository()
      const snapshotsEnabled = await flagRepo.isCheckoutSnapshotsEnabled(pool)

      let effectiveCheckout = built
      let gstBreakdown = null
      if (snapshotsEnabled && built.unavailableItems.length === 0 && built.validItems.length > 0) {
        const gstReady = await hasGstFoundationTables(pool)
        if (!gstReady) {
          throw createError(
            503,
            'gst_foundation_unavailable',
            'GST invoice configuration is temporarily unavailable until database migration 027 is applied.',
          )
        }
        const gst028Ready = await hasGstSnapshotAmountsSchema(pool)
        if (!gst028Ready) {
          throw createError(
            503,
            'gst_snapshot_schema_unavailable',
            'Immutable GST financial snapshot schema (migration 028) is not yet applied.',
          )
        }
        const gstResolved = await resolveAuthoritativeGstForCheckout(pool, flagRepo, {
          built,
          productsMap,
          address,
          businessBilling: null,
          defaultCommissionBps,
        })
        effectiveCheckout = gstResolved
        gstBreakdown = gstResolved.gstBreakdown
      }

      const valid = built.unavailableItems.length === 0 && effectiveCheckout.validItems.length > 0
      const previewToken = valid
        ? computePreviewToken({
            buyerId,
            addressId,
            items: effectiveCheckout.validItems,
            grandTotalPaise: effectiveCheckout.grandTotalPaise,
          })
        : null

      return {
        valid,
        address,
        sellerGroups: effectiveCheckout.sellerGroups,
        unavailableItems: built.unavailableItems,
        summary: {
          currency: 'INR',
          taxInclusive: true,
          shippingPolicy: 'free_demo',
          itemSubtotalPaise: effectiveCheckout.itemSubtotalPaise,
          shippingTotalPaise: effectiveCheckout.shippingTotalPaise,
          grandTotalPaise: effectiveCheckout.grandTotalPaise,
          sellerOrderCount: effectiveCheckout.sellerGroups.length,
          gstBreakdown,
          note: gstBreakdown
            ? 'Authoritative GST tax breakdown applied.'
            : 'Tax-inclusive demo pricing with free shipping. Payment gateway integration opens in Phase 11B.',
        },
        previewToken,
        errors: built.unavailableItems.map((u) => `${u.title}: ${u.reason}`),
      }
    },

    async confirmCheckout(buyerId, { addressId, idempotencyKey, previewToken, businessBilling }, requestMeta = {}) {
      const flagRepo = createGstRepository()
      const snapshotsEnabled = await flagRepo.isCheckoutSnapshotsEnabled(pool)

      if (!snapshotsEnabled) {
        if (businessBilling?.isBusinessPurchase) {
          throw createError(
            422,
            'b2b_not_available',
            'Business purchase is not available yet. You may continue as an individual purchase.',
          )
        }
      } else {
        const gstReady = await hasGstFoundationTables(pool)
        if (!gstReady) {
          throw createError(
            503,
            'gst_foundation_unavailable',
            'GST invoice configuration is temporarily unavailable until database migration 027 is applied.',
          )
        }
        const gst028Ready = await hasGstSnapshotAmountsSchema(pool)
        if (!gst028Ready) {
          throw createError(
            503,
            'gst_snapshot_schema_unavailable',
            'Immutable GST financial snapshot schema (migration 028) is not yet applied.',
          )
        }
      }

      const outcome = await withDeadlockRetry(pool, async (conn) => {
        const user = await findBuyerUserForCheckout(conn, buyerId, { forUpdate: true })
        if (!user || user.role !== 'buyer' || user.status !== 'active') {
          throw createError(403, 'account_ineligible', 'Active buyer account is required for checkout.')
        }

        const existingByKey = await findOrderByIdempotencyKey(conn, buyerId, idempotencyKey, { forUpdate: true })
        if (existingByKey) {
          const snap =
            typeof existingByKey.addressSnapshot === 'string'
              ? JSON.parse(existingByKey.addressSnapshot)
              : existingByKey.addressSnapshot || {}
          if (
            Number(snap.sourceAddressId) !== Number(addressId) ||
            (snap.previewToken && snap.previewToken !== previewToken)
          ) {
            throw createError(
              409,
              'idempotency_conflict',
              'This idempotency key was already used for a different checkout payload.',
            )
          }
          return { orderId: existingByKey.id, idempotentReplay: true }
        }

        const activeUnpaid = await findActiveUnpaidOrderForBuyer(conn, buyerId)
        if (activeUnpaid) {
          throw createError(
            409,
            'active_unpaid_order_exists',
            `You already have an awaiting-payment order (${activeUnpaid.orderNo}). Inspect or cancel it before creating a new order.`,
            { orderId: activeUnpaid.id, orderNo: activeUnpaid.orderNo },
          )
        }

        const { items: cartItems } = await findBuyerCartItemsForCheckout(conn, buyerId, { forUpdate: true })
        if (cartItems.length === 0) {
          throw createError(422, 'empty_cart', 'Your shopping cart is empty.')
        }

        const address = await findBuyerAddressById(conn, addressId, buyerId)
        if (!address) {
          throw createError(404, 'address_not_found', 'Delivery address not found.')
        }

        const sortedProductIds = [...new Set(cartItems.map((i) => Number(i.productId)))].sort((a, b) => a - b)
        // Lock product rows in ascending product_id order before lazy expiry & reservation
        await loadProductsForCheckout(conn, sortedProductIds, { forUpdate: true })
        await reclaimExpiredReservationsForProducts(conn, sortedProductIds)
        const freshProducts = await loadProductsForCheckout(conn, sortedProductIds, { forUpdate: true })
        const productsMap = new Map(freshProducts.map((p) => [Number(p.id), p]))
        const defaultCommissionBps = await getDefaultCommissionBps(conn)

        const built = buildSellerGroupsAndTotals(cartItems, productsMap, defaultCommissionBps)
        if (built.unavailableItems.length > 0 || built.validItems.length === 0) {
          throw createError(
            422,
            'checkout_ineligible',
            'Some items in your cart are unavailable or exceed available stock. Remove or update them before confirming.',
            { unavailableItems: built.unavailableItems },
          )
        }

        const effectiveCheckout = snapshotsEnabled
          ? await resolveAuthoritativeGstForCheckout(conn, flagRepo, {
              built,
              productsMap,
              address,
              businessBilling,
              defaultCommissionBps,
            })
          : built

        const currentPreviewToken = computePreviewToken({
          buyerId,
          addressId,
          items: effectiveCheckout.validItems,
          grandTotalPaise: effectiveCheckout.grandTotalPaise,
        })
        if (currentPreviewToken !== previewToken) {
          throw createError(
            409,
            'preview_stale',
            'Product prices, GST rates, or cart quantities changed since your checkout summary. Please review the updated summary and confirm again.',
          )
        }

        const orderNo = generateOrderNumber()
        const addressSnapshot = {
          sourceAddressId: address.id,
          label: address.label || null,
          recipientName: address.recipientName,
          phone: address.phone,
          line1: address.line1,
          line2: address.line2 || null,
          city: address.city,
          stateCode: address.stateCode,
          pincode: address.pincode,
          previewToken: currentPreviewToken,
        }

        const orderId = await insertParentOrder(conn, {
          orderNo,
          buyerId,
          idempotencyKey,
          addressSnapshot,
          itemSubtotalPaise: effectiveCheckout.itemSubtotalPaise,
          shippingTotalPaise: effectiveCheckout.shippingTotalPaise,
          grandTotalPaise: effectiveCheckout.grandTotalPaise,
        })

        if (snapshotsEnabled && effectiveCheckout.billingSnapshot) {
          await flagRepo.insertOrderBillingSnapshot(conn, orderId, effectiveCheckout.billingSnapshot)
        }

        for (const grp of effectiveCheckout.sellerGroups) {
          const suborderNo = `${orderNo}-S${grp.sellerId}`
          const sellerOrderId = await insertSellerOrder(conn, {
            orderId,
            sellerId: grp.sellerId,
            suborderNo,
            itemSubtotalPaise: grp.itemSubtotalPaise,
            shippingTotalPaise: grp.shippingTotalPaise,
            commissionBps: grp.commissionBps,
            commissionPaise: grp.commissionPaise,
            sellerEarningPaise: grp.sellerEarningPaise,
          })

          if (snapshotsEnabled && grp.sellerTaxSnapshot) {
            await flagRepo.insertSellerOrderTaxSnapshot(conn, sellerOrderId, {
              ...grp.sellerTaxSnapshot,
              orderId,
            })
          }

          for (const item of grp.items) {
            const orderItemId = await insertOrderItemSnapshot(conn, {
              sellerOrderId,
              productId: item.productId,
              titleSnapshot: item.title,
              skuSnapshot: item.sku,
              unitPricePaise: item.unitPricePaise,
              quantity: item.quantity,
              lineTotalPaise: item.lineTotalPaise,
            })
            if (snapshotsEnabled && item.itemTaxSnapshot) {
              await flagRepo.insertOrderItemTaxSnapshot(conn, orderItemId, item.itemTaxSnapshot)
            }
          }
        }

        // Reserve stock in sorted product_id order
        for (const item of [...effectiveCheckout.validItems].sort((a, b) => a.productId - b.productId)) {
          const reserved = await reserveProductStockAtomically(conn, {
            orderId,
            productId: item.productId,
            quantity: item.quantity,
            reservationMinutes: 15,
          })
          if (!reserved) {
            throw createError(409, 'insufficient_stock', `Insufficient stock available for ${item.title}.`)
          }
        }

        await createNotification(conn, {
          userId: buyerId,
          type: 'order_awaiting_payment',
          title: `Order ${orderNo} created (awaiting payment)`,
          body: `Your order ${orderNo} across ${built.sellerGroups.length} seller(s) is awaiting payment.`,
          entityType: 'order',
          entityId: orderId,
        })

        await recordAuditLog(conn, {
          actorId: buyerId,
          action: 'buyer.checkout_created',
          entityType: 'order',
          entityId: String(orderId),
          metadata: {
            orderNo,
            sellerOrderCount: effectiveCheckout.sellerGroups.length,
            grandTotalPaise: effectiveCheckout.grandTotalPaise,
          },
          ipAddress: requestMeta.ipAddress,
          userAgent: requestMeta.userAgent,
        })

        await emailService.enqueueEmail(conn, {
          eventType: 'buyer_order_received',
          dedupeKey: `order:${orderId}:received`,
          recipientUserId: buyerId,
          recipientEmail: user.email,
          templateKey: 'buyer_order_received',
          templateVersion: 'v1',
          relatedEntityType: 'order',
          relatedEntityId: orderId,
          payload: {
            orderId,
            orderNo,
            buyerName: user.fullName || 'Customer',
            orderCreatedAt: new Date().toISOString(),
            paymentState: 'created',
            itemSubtotalPaise: effectiveCheckout.itemSubtotalPaise,
            shippingTotalPaise: effectiveCheckout.shippingTotalPaise,
            grandTotalPaise: effectiveCheckout.grandTotalPaise,
            sellerGroups: effectiveCheckout.sellerGroups.map((grp) => ({
              sellerId: grp.sellerId,
              storeName: grp.storeName,
              shippingTotalPaise: grp.shippingTotalPaise,
              items: grp.items.map((item) => ({
                title: item.title,
                quantity: item.quantity,
                unitPricePaise: item.unitPricePaise,
                lineTotalPaise: item.lineTotalPaise,
              })),
            })),
          },
        })

        return { orderId, idempotentReplay: false }
      })

      const order = await findBuyerOrderDetail(pool, outcome.orderId, buyerId)
      return { order, idempotentReplay: outcome.idempotentReplay }
    },
  }
}
