import { z } from 'zod'

export const GST_STATE_CODES = {
  '01': 'Jammu and Kashmir',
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
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
}

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/
const PINCODE_REGEX = /^[1-9][0-9]{5}$/
const PREFIX_REGEX = /^[A-Z0-9][A-Z0-9/-]{0,4}$/
const HSN_SAC_REGEX = /^[0-9]{4,8}$/
const GSTIN_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'

export function isValidGstStateCode(code) {
  return Boolean(code && Object.prototype.hasOwnProperty.call(GST_STATE_CODES, String(code).trim()))
}

export function validateGstinChecksum(rawGstin) {
  const gstin = String(rawGstin || '').trim().toUpperCase()
  if (!GSTIN_REGEX.test(gstin)) return false

  let sum = 0
  for (let i = 0; i < 14; i += 1) {
    const codePoint = GSTIN_CHARSET.indexOf(gstin[i])
    if (codePoint < 0) return false
    const multiplier = i % 2 === 0 ? 1 : 2
    const product = codePoint * multiplier
    sum += Math.floor(product / 36) + (product % 36)
  }
  const checkIndex = (36 - (sum % 36)) % 36
  return GSTIN_CHARSET[checkIndex] === gstin[14]
}

export function validateGstin(rawGstin, expectedStateCode = null) {
  const gstin = String(rawGstin || '').trim().toUpperCase()
  if (!GSTIN_REGEX.test(gstin)) {
    return { valid: false, code: 'invalid_gstin_format', message: 'Enter a valid 15-character GSTIN.' }
  }
  const statePrefix = gstin.slice(0, 2)
  if (!isValidGstStateCode(statePrefix)) {
    return { valid: false, code: 'invalid_gstin_state_prefix', message: 'GSTIN starts with an invalid Indian state code.' }
  }
  if (!validateGstinChecksum(gstin)) {
    return { valid: false, code: 'invalid_gstin_checksum', message: 'GSTIN checksum verification failed.' }
  }
  if (expectedStateCode && String(expectedStateCode).trim() !== statePrefix) {
    return {
      valid: false,
      code: 'gstin_state_mismatch',
      message: 'The selected state does not match your GSTIN.',
    }
  }
  return { valid: true, normalized: gstin, stateCode: statePrefix }
}

export function validatePrefixForInvoiceNumber(prefix) {
  const p = String(prefix || '').trim().toUpperCase()
  if (!PREFIX_REGEX.test(p)) return false
  // Format: <PREFIX>/<YYZZ>/<NNNNN> => prefix(<=5) + 1 + 4 + 1 + 5 = 16 chars max
  const sampleFull = `${p}/2627/00001`
  return sampleFull.length <= 16
}

function safeTrimmedString(min, max, label) {
  return z
    .string()
    .trim()
    .min(min, `${label} is required.`)
    .max(max, `${label} must not exceed ${max} characters.`)
    .refine((v) => !/[<>]/.test(v), `${label} must not contain HTML angle brackets.`)
}

function optionalSafeString(max, label) {
  return z
    .string()
    .trim()
    .max(max, `${label} must not exceed ${max} characters.`)
    .refine((v) => !/[<>]/.test(v), `${label} must not contain HTML angle brackets.`)
    .optional()
    .nullable()
}

export const sellerInvoiceSettingsSchema = z
  .object({
    legalBusinessName: safeTrimmedString(2, 200, 'Legal business name'),
    storeName: safeTrimmedString(2, 160, 'Store name'),
    gstRegistrationType: z.enum(['regular', 'composition', 'unregistered', 'uin', 'sez', 'other']),
    gstin: optionalSafeString(15, 'GSTIN'),
    gstStateCode: z
      .string()
      .trim()
      .optional()
      .nullable(),
    registeredAddressLine1: safeTrimmedString(5, 255, 'Registered address line 1'),
    registeredAddressLine2: optionalSafeString(255, 'Registered address line 2'),
    registeredCity: safeTrimmedString(2, 120, 'Registered city'),
    registeredDistrict: optionalSafeString(120, 'Registered district'),
    registeredState: safeTrimmedString(2, 120, 'Registered state'),
    registeredPincode: z
      .string()
      .trim()
      .regex(PINCODE_REGEX, 'Enter a valid 6-digit Indian PIN code.'),
    hasSeparateDispatchAddress: z.boolean().default(false),
    dispatchAddressLine1: optionalSafeString(255, 'Dispatch address line 1'),
    dispatchAddressLine2: optionalSafeString(255, 'Dispatch address line 2'),
    dispatchCity: optionalSafeString(120, 'Dispatch city'),
    dispatchDistrict: optionalSafeString(120, 'Dispatch district'),
    dispatchState: optionalSafeString(120, 'Dispatch state'),
    dispatchStateCode: z.string().trim().optional().nullable(),
    dispatchPincode: z.string().trim().optional().nullable(),
    invoicePrefix: z
      .string()
      .trim()
      .toUpperCase()
      .refine(validatePrefixForInvoiceNumber, 'Invoice prefix must be 1–5 characters (A-Z, 0-9, /, -) so full invoice numbers stay within 16 characters.'),
    creditNotePrefix: z
      .string()
      .trim()
      .toUpperCase()
      .refine(validatePrefixForInvoiceNumber, 'Credit note prefix must be 1–5 characters (A-Z, 0-9, /, -).'),
    authorizedSignatoryName: safeTrimmedString(2, 160, 'Authorized signatory name'),
    platformInvoiceAuthorized: z.boolean(),
    externalAccountingMode: z.enum(['none', 'manual_export', 'tally_sync', 'zoho_books', 'erp_api']).default('none'),
    precedingFyTurnoverBand: z.enum(['unknown', 'up_to_5cr', 'above_5cr']).default('unknown'),
    crossed5crSince201718: z.enum(['unknown', 'yes', 'no']).default('unknown'),
    eInvoiceApplicability: z.enum(['unknown', 'not_applicable', 'applicable', 'exempt']).default('unknown'),
  })
  .strict()
  .superRefine((data, ctx) => {
    const requiresGstin = data.gstRegistrationType !== 'unregistered'
    const cleanGstin = data.gstin ? data.gstin.trim().toUpperCase() : ''
    const cleanStateCode = data.gstStateCode ? data.gstStateCode.trim() : ''

    if (requiresGstin) {
      if (!cleanGstin) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['gstin'], message: 'GSTIN is required for registered sellers.' })
      } else {
        const res = validateGstin(cleanGstin, cleanStateCode || null)
        if (!res.valid) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['gstin'], message: res.message })
        }
      }
      if (!cleanStateCode || !isValidGstStateCode(cleanStateCode)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['gstStateCode'], message: 'Select a valid 2-digit GST state code.' })
      }
    } else if (cleanGstin) {
      const res = validateGstin(cleanGstin, cleanStateCode || null)
      if (!res.valid) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['gstin'], message: res.message })
      }
    }

    if (data.hasSeparateDispatchAddress) {
      if (!data.dispatchAddressLine1 || data.dispatchAddressLine1.length < 5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dispatchAddressLine1'], message: 'Dispatch address line 1 is required.' })
      }
      if (!data.dispatchCity || data.dispatchCity.length < 2) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dispatchCity'], message: 'Dispatch city is required.' })
      }
      if (!data.dispatchState || data.dispatchState.length < 2) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dispatchState'], message: 'Dispatch state is required.' })
      }
      if (!data.dispatchStateCode || !isValidGstStateCode(data.dispatchStateCode)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dispatchStateCode'], message: 'Select a valid dispatch GST state code.' })
      }
      if (!data.dispatchPincode || !PINCODE_REGEX.test(data.dispatchPincode)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dispatchPincode'], message: 'Enter a valid 6-digit dispatch PIN code.' })
      }
    }
  })

export const adminReviewSellerGstSchema = z
  .object({
    decision: z.enum(['approve', 'reject']),
    rejectionReason: optionalSafeString(1000, 'Rejection reason'),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.decision === 'reject' && (!data.rejectionReason || data.rejectionReason.trim().length < 5)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rejectionReason'],
        message: 'A clear rejection reason (at least 5 characters) is required.',
      })
    }
  })

export const taxProfileSchema = z
  .object({
    profileKeyId: z.coerce.number().int().positive().optional(),
    profileCode: optionalSafeString(80, 'Profile code'),
    profileName: safeTrimmedString(2, 160, 'Profile name'),
    codeType: z.enum(['HSN', 'SAC']),
    hsnSacCode: z
      .string()
      .trim()
      .regex(HSN_SAC_REGEX, 'HSN/SAC code must be 4 to 8 digits.'),
    taxability: z.enum(['taxable', 'exempt', 'nil_rated', 'non_gst']),
    gstRateBps: z.coerce.number().int().min(0).max(10000),
    uqc: safeTrimmedString(2, 20, 'Unit quantity code'),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Effective-from date must be YYYY-MM-DD.'),
    effectiveTo: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Effective-to date must be YYYY-MM-DD.')
      .optional()
      .nullable(),
    officialReference: optionalSafeString(255, 'Official reference'),
    internalNotes: optionalSafeString(2000, 'Internal notes'),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.effectiveTo && data.effectiveTo < data.effectiveFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effectiveTo'],
        message: 'Effective-to date cannot be earlier than effective-from date.',
      })
    }
    if (data.taxability !== 'taxable' && data.gstRateBps !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gstRateBps'],
        message: 'Exempt, nil-rated, or non-GST profiles must have a 0% GST rate.',
      })
    }
  })

export const categoryTaxDefaultSchema = z
  .object({
    categoryId: z.coerce.number().int().positive(),
    taxProfileId: z.coerce.number().int().positive(),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Effective-from date must be YYYY-MM-DD.'),
    effectiveTo: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Effective-to date must be YYYY-MM-DD.')
      .optional()
      .nullable(),
    notes: optionalSafeString(255, 'Notes'),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.effectiveTo && data.effectiveTo < data.effectiveFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effectiveTo'],
        message: 'Effective-to date cannot be earlier than effective-from date.',
      })
    }
  })

export const productTaxAssignmentSchema = z
  .object({
    taxProfileId: z.coerce.number().int().positive(),
    basePriceExclGstPaise: z.coerce.number().int().positive().optional().nullable(),
    sellerDeclarationAccepted: z.boolean().refine((v) => v === true, {
      message: 'You must declare that the chosen tax classification is accurate.',
    }),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Effective-from date must be YYYY-MM-DD.').optional(),
    effectiveTo: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Effective-to date must be YYYY-MM-DD.')
      .optional()
      .nullable(),
  })
  .strict()

export const buyerBusinessBillingSchema = z
  .object({
    isBusinessPurchase: z.boolean().default(false),
    businessLegalName: optionalSafeString(200, 'Business legal name'),
    buyerGstin: optionalSafeString(15, 'Buyer GSTIN'),
    sameAsDelivery: z.boolean().default(true),
    billingAddressLine1: optionalSafeString(255, 'Billing address line 1'),
    billingAddressLine2: optionalSafeString(255, 'Billing address line 2'),
    billingCity: optionalSafeString(120, 'Billing city'),
    billingStateCode: z.string().trim().optional().nullable(),
    billingPincode: z.string().trim().optional().nullable(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.isBusinessPurchase) return
    if (!data.businessLegalName || data.businessLegalName.trim().length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['businessLegalName'],
        message: 'Business legal name is required for B2B billing.',
      })
    }
    const cleanGstin = data.buyerGstin ? data.buyerGstin.trim().toUpperCase() : ''
    if (!cleanGstin) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['buyerGstin'],
        message: 'Buyer GSTIN is required for B2B billing.',
      })
    } else {
      const res = validateGstin(cleanGstin)
      if (!res.valid) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['buyerGstin'], message: res.message })
      }
    }
    if (!data.sameAsDelivery) {
      if (!data.billingAddressLine1 || data.billingAddressLine1.length < 5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['billingAddressLine1'], message: 'Billing address line 1 is required.' })
      }
      if (!data.billingCity || data.billingCity.length < 2) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['billingCity'], message: 'Billing city is required.' })
      }
      if (!data.billingStateCode || !isValidGstStateCode(data.billingStateCode)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['billingStateCode'], message: 'Select a valid billing GST state code.' })
      }
      if (!data.billingPincode || !PINCODE_REGEX.test(data.billingPincode)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['billingPincode'], message: 'Enter a valid 6-digit billing PIN code.' })
      }
    }
  })

export const sellerPricePreviewSchema = z
  .object({
    basePriceExclGstPaise: z.coerce.number().int().min(100, 'Base selling price must be at least ₹1.00.').max(1000000000, 'Base selling price exceeds maximum allowed limit.'),
    taxProfileId: z.coerce.number().int().positive('Select an active tax profile.'),
    categoryId: z.coerce.number().int().positive().optional().nullable(),
    productId: z.coerce.number().int().positive().optional().nullable(),
    mrpPaise: z.coerce.number().int().positive().optional().nullable(),
    quantity: z.coerce.number().int().min(1).max(1000).optional().default(1),
  })
  .strict()
