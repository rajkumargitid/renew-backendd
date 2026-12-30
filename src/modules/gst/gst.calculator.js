import { assertSafeNonNegativeInt, assertSafePositiveInt } from '../checkout/checkout.money.js'

// Explicit GST state & Union Territory codes (2-digit) -> canonical names
export const GST_STATE_CODE_MAP = Object.freeze({
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
})

// Union Territories without a separate legislature -> intra-state split is CGST + UTGST.
// UTs with legislatures (01 J&K, 07 Delhi, 34 Puducherry) use CGST + SGST.
export const UTGST_STATE_CODES = new Set(['04', '26', '31', '35', '38', '97'])

// Explicit 2-letter postal state code -> 2-digit GST state code
export const POSTAL_TO_GST_STATE_CODE = Object.freeze({
  JK: '01',
  HP: '02',
  PB: '03',
  CH: '04',
  UK: '05',
  UA: '05',
  HR: '06',
  DL: '07',
  RJ: '08',
  UP: '09',
  BR: '10',
  SK: '11',
  AR: '12',
  NL: '13',
  MN: '14',
  MZ: '15',
  TR: '16',
  ML: '17',
  AS: '18',
  WB: '19',
  JH: '20',
  OD: '21',
  OR: '21',
  CG: '22',
  CT: '22',
  MP: '23',
  GJ: '24',
  DN: '26',
  DD: '26',
  DH: '26',
  MH: '27',
  KA: '29',
  GA: '30',
  LD: '31',
  KL: '32',
  TN: '33',
  PY: '34',
  AN: '35',
  TS: '36',
  TG: '36',
  AP: '37',
  LA: '38',
})

export const SUPPORTED_TAXABILITIES = new Set(['taxable', 'exempt', 'nil_rated'])
export const SUPPORTED_SELLER_REG_TYPES = new Set(['regular', 'unregistered'])

function createGstCalcError(status, code, publicMessage, details) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  if (details) err.details = details
  return err
}

function toSafeNumber(bigIntVal, label) {
  if (bigIntVal < 0n || bigIntVal > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw createGstCalcError(422, 'monetary_overflow', `Calculated ${label} exceeds safe integer range.`)
  }
  return Number(bigIntVal)
}

/**
 * Normalizes a 2-digit GST state code or 2-letter postal state code into a canonical 2-digit GST state code.
 */
export function normalizeGstStateCode(rawCode, label = 'stateCode') {
  const normalized = String(rawCode || '').trim().toUpperCase()
  if (GST_STATE_CODE_MAP[normalized]) return normalized
  if (POSTAL_TO_GST_STATE_CODE[normalized]) return POSTAL_TO_GST_STATE_CODE[normalized]
  throw createGstCalcError(
    422,
    'unsupported_place_of_supply',
    `Unsupported or unrecognized ${label} for GST place-of-supply determination.`,
    { [label]: rawCode || null },
  )
}

/**
 * Deterministic half-up integer rounding in paise for rate in basis points (1% = 100 bps, 100% = 10000 bps).
 */
export function computeGstPaiseHalfUp(taxableValuePaise, gstRateBps) {
  const taxable = BigInt(assertSafeNonNegativeInt(Number(taxableValuePaise), 'taxableValuePaise'))
  const bps = BigInt(assertSafeNonNegativeInt(Number(gstRateBps), 'gstRateBps'))
  if (bps > 10000n) {
    throw createGstCalcError(422, 'invalid_gst_rate', 'GST rate cannot exceed 100% (10000 bps).')
  }
  const gst = (taxable * bps + 5000n) / 10000n
  return toSafeNumber(gst, 'gstPaise')
}

/**
 * Resolves Place of Supply for domestic supply of goods.
 * Rejects unsupported bill-to/ship-to divergence, SEZ, reverse charge, and installation bundles.
 */
export function resolvePlaceOfSupply({
  sellerGstStateCode,
  billingType = 'b2c',
  buyerBillingStateCode = null,
  deliveryStateCode,
  isSez = false,
  reverseCharge = false,
  isInstallationBundle = false,
}) {
  if (isSez) {
    throw createGstCalcError(422, 'unsupported_gst_supply', 'SEZ supplies require manual compliance configuration.')
  }
  if (reverseCharge) {
    throw createGstCalcError(422, 'unsupported_gst_supply', 'Reverse-charge supplies are not supported in standard checkout.')
  }
  if (isInstallationBundle) {
    throw createGstCalcError(422, 'unsupported_gst_supply', 'Composite works/installation bundles are not supported in goods checkout.')
  }

  const supplierState = normalizeGstStateCode(sellerGstStateCode, 'sellerGstStateCode')
  const deliveryGstState = normalizeGstStateCode(deliveryStateCode, 'deliveryStateCode')

  if (billingType === 'b2b' && buyerBillingStateCode) {
    const billingGstState = normalizeGstStateCode(buyerBillingStateCode, 'buyerBillingStateCode')
    if (billingGstState !== deliveryGstState) {
      throw createGstCalcError(
        422,
        'unsupported_bill_to_ship_to',
        'Bill-to and ship-to state mismatch for B2B goods supply is not supported in this phase.',
        { billingGstState, deliveryGstState },
      )
    }
  }

  const placeOfSupplyStateCode = deliveryGstState
  const isIntraState = supplierState === placeOfSupplyStateCode
  const isUtgst = isIntraState && UTGST_STATE_CODES.has(placeOfSupplyStateCode)
  const supplyType = !isIntraState ? 'inter_igst' : isUtgst ? 'intra_utgst' : 'intra_sgst'

  return {
    supplierStateCode: supplierState,
    placeOfSupplyStateCode,
    supplyType,
    calculationMethod: billingType === 'b2b' ? 'domestic_goods_b2b_pos' : 'domestic_goods_b2c_pos',
  }
}

/**
 * Splits total GST paise into CGST/SGST/UTGST/IGST with deterministic residual-paisa allocation.
 * Invariant: cgstPaise + sgstPaise + utgstPaise + igstPaise === totalGstPaise.
 */
export function splitGstComponents(totalGstPaise, supplyType) {
  const total = BigInt(assertSafeNonNegativeInt(Number(totalGstPaise), 'totalGstPaise'))
  if (supplyType === 'inter_igst') {
    return {
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: toSafeNumber(total, 'igstPaise'),
    }
  }
  // Intra-state split: CGST = floor(total / 2), SGST or UTGST = total - CGST
  // (absorbs any 1-paisa odd remainder deterministically).
  const half = total / 2n
  const remainderHalf = total - half
  if (supplyType === 'intra_utgst') {
    return {
      cgstPaise: toSafeNumber(half, 'cgstPaise'),
      sgstPaise: 0,
      utgstPaise: toSafeNumber(remainderHalf, 'utgstPaise'),
      igstPaise: 0,
    }
  }
  return {
    cgstPaise: toSafeNumber(half, 'cgstPaise'),
    sgstPaise: toSafeNumber(remainderHalf, 'sgstPaise'),
    utgstPaise: 0,
    igstPaise: 0,
  }
}

/**
 * Deterministically allocates a total discount in paise across line amounts,
 * distributing any residual paise 1 paisa at a time in item order.
 */
export function allocateDiscountAcrossItems(lineBaseTotalsPaise, totalDiscountPaise) {
  const discount = BigInt(assertSafeNonNegativeInt(Number(totalDiscountPaise), 'totalDiscountPaise'))
  if (!Array.isArray(lineBaseTotalsPaise) || lineBaseTotalsPaise.length === 0) return []
  const baseTotals = lineBaseTotalsPaise.map((v, idx) => BigInt(assertSafeNonNegativeInt(Number(v), `lineBaseTotalsPaise[${idx}]`)))
  const sumBase = baseTotals.reduce((acc, v) => acc + v, 0n)
  if (discount > sumBase) {
    throw createGstCalcError(422, 'invalid_discount', 'Discount cannot exceed total base price.')
  }
  if (discount === 0n || sumBase === 0n) return baseTotals.map(() => 0)

  const allocated = baseTotals.map((b) => (b * discount) / sumBase)
  let remaining = discount - allocated.reduce((acc, v) => acc + v, 0n)
  for (let i = 0; i < allocated.length && remaining > 0n; i += 1) {
    if (allocated[i] < baseTotals[i]) {
      allocated[i] += 1n
      remaining -= 1n
    }
  }
  return allocated.map((v, idx) => toSafeNumber(v, `allocatedDiscount[${idx}]`))
}

/**
 * Calculates GST and customer-inclusive pricing for a single product line from base price excluding GST.
 */
export function calculateGstLine({
  baseUnitPriceExclGstPaise,
  quantity = 1,
  discountPaise = 0,
  gstRateBps,
  taxability = 'taxable',
  supplyType = 'intra_sgst',
  mrpPaise = null,
}) {
  if (!SUPPORTED_TAXABILITIES.has(taxability)) {
    throw createGstCalcError(422, 'unsupported_tax_treatment', `Tax treatment "${taxability}" is not supported for automated GST calculation.`)
  }
  const baseUnit = BigInt(assertSafePositiveInt(Number(baseUnitPriceExclGstPaise), 'baseUnitPriceExclGstPaise'))
  const qty = BigInt(assertSafePositiveInt(Number(quantity), 'quantity'))
  const discount = BigInt(assertSafeNonNegativeInt(Number(discountPaise), 'discountPaise'))
  const rawRate = BigInt(assertSafeNonNegativeInt(Number(gstRateBps), 'gstRateBps'))

  if (rawRate > 10000n) {
    throw createGstCalcError(422, 'invalid_gst_rate', 'GST rate cannot exceed 100%.')
  }
  if (taxability !== 'taxable' && rawRate !== 0n) {
    throw createGstCalcError(422, 'invalid_gst_rate', 'Exempt or nil-rated tax profiles must have a 0% GST rate.')
  }

  const effectiveRateBps = taxability === 'taxable' ? rawRate : 0n
  const baseLineTotal = baseUnit * qty
  if (discount > baseLineTotal) {
    throw createGstCalcError(422, 'invalid_discount', 'Line discount cannot exceed base line total.')
  }

  const taxableValue = baseLineTotal - discount
  const totalGst = BigInt(computeGstPaiseHalfUp(toSafeNumber(taxableValue, 'taxableValuePaise'), Number(effectiveRateBps)))
  const grossLineTotal = taxableValue + totalGst

  // Per-unit inclusive preview price (without discount) for MRP ceiling check & catalog preview
  const unitGst = BigInt(computeGstPaiseHalfUp(toSafeNumber(baseUnit, 'baseUnitPriceExclGstPaise'), Number(effectiveRateBps)))
  const customerUnitPriceInclGst = baseUnit + unitGst

  if (mrpPaise !== null && mrpPaise !== undefined) {
    const mrp = BigInt(assertSafePositiveInt(Number(mrpPaise), 'mrpPaise'))
    if (customerUnitPriceInclGst > mrp) {
      throw createGstCalcError(
        422,
        'mrp_ceiling_exceeded',
        'Computed customer selling price including GST exceeds the product MRP ceiling.',
        {
          customerUnitPriceInclGstPaise: toSafeNumber(customerUnitPriceInclGst, 'customerUnitPriceInclGstPaise'),
          mrpPaise: Number(mrp),
        },
      )
    }
  }

  const split = splitGstComponents(toSafeNumber(totalGst, 'totalGstPaise'), supplyType)

  return {
    baseUnitPriceExclGstPaise: toSafeNumber(baseUnit, 'baseUnitPriceExclGstPaise'),
    quantity: Number(qty),
    baseLineTotalPaise: toSafeNumber(baseLineTotal, 'baseLineTotalPaise'),
    discountPaise: toSafeNumber(discount, 'discountPaise'),
    taxableValuePaise: toSafeNumber(taxableValue, 'taxableValuePaise'),
    gstRateBps: Number(effectiveRateBps),
    unitGstPaise: toSafeNumber(unitGst, 'unitGstPaise'),
    customerUnitPriceInclGstPaise: toSafeNumber(customerUnitPriceInclGst, 'customerUnitPriceInclGstPaise'),
    totalGstPaise: toSafeNumber(totalGst, 'totalGstPaise'),
    grossLineTotalPaise: toSafeNumber(grossLineTotal, 'grossLineTotalPaise'),
    ...split,
    supplyType,
  }
}

/**
 * Computes full order GST breakdown across multiple seller groups, including optional shipping tax treatment.
 */
export function calculateOrderGstBreakdown({
  sellerGroups,
  billingType = 'b2c',
  buyerBillingStateCode = null,
  deliveryStateCode,
}) {
  if (!Array.isArray(sellerGroups) || sellerGroups.length === 0) {
    throw createGstCalcError(422, 'empty_order_groups', 'At least one seller group is required for GST calculation.')
  }

  const computedSellers = []
  let orderTaxableValuePaise = 0
  let orderCgstPaise = 0
  let orderSgstPaise = 0
  let orderUtgstPaise = 0
  let orderIgstPaise = 0
  let orderTotalGstPaise = 0
  let orderShippingTaxablePaise = 0
  let orderShippingGstPaise = 0
  let orderGrandTotalPaise = 0

  for (const grp of sellerGroups) {
    const regType = grp.gstRegistrationType || 'unregistered'
    if (!SUPPORTED_SELLER_REG_TYPES.has(regType)) {
      throw createGstCalcError(
        422,
        'unsupported_seller_gst_registration',
        `Seller GST registration type "${regType}" is not supported for automated GST calculation.`,
        { sellerId: grp.sellerId, gstRegistrationType: regType },
      )
    }
    if (billingType === 'b2b' && regType !== 'regular') {
      throw createGstCalcError(
        422,
        'b2b_unregistered_seller',
        `Seller "${grp.storeName || grp.sellerId}" does not have an active regular GST registration for B2B invoicing.`,
        { sellerId: grp.sellerId },
      )
    }

    const pos = resolvePlaceOfSupply({
      sellerGstStateCode: grp.sellerGstStateCode,
      billingType,
      buyerBillingStateCode,
      deliveryStateCode,
      isSez: Boolean(grp.isSez),
      reverseCharge: Boolean(grp.reverseCharge),
      isInstallationBundle: Boolean(grp.isInstallationBundle),
    })

    const computedItems = []
    let sellerTaxable = 0
    let sellerCgst = 0
    let sellerSgst = 0
    let sellerUtgst = 0
    let sellerIgst = 0
    let sellerTotalGst = 0
    let sellerGrossItems = 0
    let maxItemRateBps = 0

    for (const item of grp.items) {
      // Unregistered seller cannot charge GST (effective 0% rate)
      const effectiveRateBps = regType === 'unregistered' ? 0 : Number(item.gstRateBps)
      const effectiveTaxability = regType === 'unregistered' ? 'exempt' : item.taxability
      if (effectiveRateBps > maxItemRateBps) maxItemRateBps = effectiveRateBps

      const calc = calculateGstLine({
        baseUnitPriceExclGstPaise: item.baseUnitPriceExclGstPaise,
        quantity: item.quantity,
        discountPaise: item.discountPaise || 0,
        gstRateBps: effectiveRateBps,
        taxability: effectiveTaxability,
        supplyType: pos.supplyType,
        mrpPaise: item.mrpPaise ?? null,
      })

      computedItems.push({
        ...item,
        ...calc,
        placeOfSupplyStateCode: pos.placeOfSupplyStateCode,
        supplierStateCode: pos.supplierStateCode,
        calculationMethod: pos.calculationMethod,
      })

      sellerTaxable += calc.taxableValuePaise
      sellerCgst += calc.cgstPaise
      sellerSgst += calc.sgstPaise
      sellerUtgst += calc.utgstPaise
      sellerIgst += calc.igstPaise
      sellerTotalGst += calc.totalGstPaise
      sellerGrossItems += calc.grossLineTotalPaise
    }

    const shippingTaxable = assertSafeNonNegativeInt(Number(grp.shippingTaxablePaise || 0), 'shippingTaxablePaise')
    let shippingGst = 0
    let appliedShippingRateBps = 0
    let shippingSplit = { cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 0 }
    if (shippingTaxable > 0) {
      if (regType !== 'unregistered' && (grp.shippingGstRateBps === null || grp.shippingGstRateBps === undefined)) {
        throw createGstCalcError(
          422,
          'unsupported_shipping_tax_policy',
          'Shipping tax treatment is not configured under an approved GST policy.',
          { sellerId: grp.sellerId },
        )
      }
      appliedShippingRateBps = regType === 'unregistered' ? 0 : Number(grp.shippingGstRateBps)
      shippingGst = computeGstPaiseHalfUp(shippingTaxable, appliedShippingRateBps)
      shippingSplit = splitGstComponents(shippingGst, pos.supplyType)
    }

    const sellerTotalWithShipping = sellerGrossItems + shippingTaxable + shippingGst
    const sellerCombinedCgst = sellerCgst + shippingSplit.cgstPaise
    const sellerCombinedSgst = sellerSgst + shippingSplit.sgstPaise
    const sellerCombinedUtgst = sellerUtgst + shippingSplit.utgstPaise
    const sellerCombinedIgst = sellerIgst + shippingSplit.igstPaise
    const sellerCombinedGst = sellerTotalGst + shippingGst

    computedSellers.push({
      sellerId: grp.sellerId,
      storeName: grp.storeName,
      ...pos,
      taxableValuePaise: sellerTaxable,
      cgstPaise: sellerCombinedCgst,
      sgstPaise: sellerCombinedSgst,
      utgstPaise: sellerCombinedUtgst,
      igstPaise: sellerCombinedIgst,
      itemsTotalGstPaise: sellerTotalGst,
      totalGstPaise: sellerCombinedGst,
      shippingTaxablePaise: shippingTaxable,
      shippingGstRateBps: appliedShippingRateBps,
      shippingCgstPaise: shippingSplit.cgstPaise,
      shippingSgstPaise: shippingSplit.sgstPaise,
      shippingUtgstPaise: shippingSplit.utgstPaise,
      shippingIgstPaise: shippingSplit.igstPaise,
      shippingGstPaise: shippingGst,
      grandTotalPaise: sellerTotalWithShipping,
      roundingPolicyVersion: 'half_up_paise_v1',
      items: computedItems,
    })

    orderTaxableValuePaise += sellerTaxable
    orderCgstPaise += sellerCombinedCgst
    orderSgstPaise += sellerCombinedSgst
    orderUtgstPaise += sellerCombinedUtgst
    orderIgstPaise += sellerCombinedIgst
    orderTotalGstPaise += sellerCombinedGst
    orderShippingTaxablePaise += shippingTaxable
    orderShippingGstPaise += shippingGst
    orderGrandTotalPaise += sellerTotalWithShipping
  }

  return {
    sellerGroups: computedSellers,
    totals: {
      taxableValuePaise: orderTaxableValuePaise,
      cgstPaise: orderCgstPaise,
      sgstPaise: orderSgstPaise,
      utgstPaise: orderUtgstPaise,
      igstPaise: orderIgstPaise,
      totalGstPaise: orderTotalGstPaise,
      shippingTaxablePaise: orderShippingTaxablePaise,
      shippingGstPaise: orderShippingGstPaise,
      grandTotalPaise: orderGrandTotalPaise,
    },
  }
}
