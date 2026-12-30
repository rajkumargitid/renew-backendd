import { z } from 'zod'
import { isValidIndianStateCode, normalizeIndianStateCode } from '../../constants/indian-states.js'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password.js'

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('Enter a valid email address.')
  .max(255, 'Email address is too long.')

export const strongPasswordSchema = z
  .string()
  .min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`)
  .max(MAX_PASSWORD_LENGTH, `Password must not exceed ${MAX_PASSWORD_LENGTH} characters.`)
  .regex(/[A-Z]/, 'Password must include at least one uppercase letter.')
  .regex(/[a-z]/, 'Password must include at least one lowercase letter.')
  .regex(/[0-9]/, 'Password must include at least one digit.')
  .regex(/[^A-Za-z0-9]/, 'Password must include at least one special character.')

const optionalPhoneSchema = z
  .string()
  .trim()
  .regex(/^[+0-9\-\s]{7,20}$/, 'Enter a valid phone number.')
  .optional()
  .or(z.literal(''))
  .transform((val) => (val === '' ? undefined : val))

export const buyerRegisterSchema = z
  .object({
    email: emailSchema,
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(150),
    phone: optionalPhoneSchema,
    password: strongPasswordSchema,
  })
  .strict()

export const sellerRegisterSchema = z
  .object({
    email: emailSchema,
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(150),
    phone: optionalPhoneSchema,
    password: strongPasswordSchema,
    storeName: z.string().trim().min(2, 'Store name must be at least 2 characters.').max(160),
    businessName: z.string().trim().min(2, 'Business name must be at least 2 characters.').max(200),
    businessType: z
      .enum(['proprietorship', 'partnership', 'llp', 'private_limited', 'public_limited', 'other'])
      .default('proprietorship'),
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[0-9A-Z]{15}$/, 'GSTIN must be 15 alphanumeric characters.')
      .optional()
      .or(z.literal(''))
      .transform((val) => (val === '' ? undefined : val)),
    stateCode: z
      .string()
      .trim()
      .toUpperCase()
      .min(2, 'Please select a state or Union Territory.')
      .max(10)
      .refine((val) => isValidIndianStateCode(val, { allowLegacy: true }), {
        message: 'Please select a valid Indian state or Union Territory.',
      })
      .transform(normalizeIndianStateCode),
    serviceRegion: z.string().trim().max(160).optional(),
    supportEmail: emailSchema.optional().or(z.literal('')).transform((val) => (val === '' ? undefined : val)),
    supportPhone: optionalPhoneSchema,
  })
  .strict()

export const loginSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(1, 'Password is required.').max(MAX_PASSWORD_LENGTH),
    portal: z.enum(['buyer', 'seller', 'admin', 'image_verifier', 'blog_manager']).default('buyer'),
  })
  .strict()

export const authChangePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required.').max(MAX_PASSWORD_LENGTH),
    newPassword: strongPasswordSchema,
    confirmPassword: z.string().min(1, 'Confirm your new password.').max(MAX_PASSWORD_LENGTH),
  })
  .strict()
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  })

export const otpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit verification code.')

export const verifyEmailRequestSchema = z
  .object({
    email: emailSchema,
  })
  .strict()

export const verifyEmailConfirmSchema = z
  .object({
    email: emailSchema,
    otp: otpCodeSchema,
  })
  .strict()

export const forgotPasswordSchema = z
  .object({
    email: emailSchema,
  })
  .strict()

export const forgotPasswordVerifySchema = z
  .object({
    email: emailSchema,
    otp: otpCodeSchema,
  })
  .strict()

export const resetPasswordSchema = z
  .object({
    resetToken: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{64}$/i, 'Invalid or expired reset token.'),
    newPassword: strongPasswordSchema,
    confirmPassword: z.string().min(1, 'Confirm your new password.').max(MAX_PASSWORD_LENGTH),
  })
  .strict()
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  })

export function parseWithSchema(schema, payload) {
  const result = schema.safeParse(payload)
  if (!result.success) {
    const fieldErrors = {}
    for (const issue of result.error.issues) {
      const key = issue.path.length > 0 ? issue.path.join('.') : '_root'
      if (!fieldErrors[key]) fieldErrors[key] = issue.message
    }
    const err = new Error('Validation failed')
    err.status = 422
    err.code = 'validation_error'
    err.publicMessage = 'Please check the highlighted fields.'
    err.fieldErrors = fieldErrors
    throw err
  }
  return result.data
}
