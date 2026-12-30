import { z } from 'zod'

export const rejectSuborderSchema = z
  .object({
    reason: z.string().trim().min(5, 'Rejection reason must be at least 5 characters.').max(500),
  })
  .strict()

const optionalTrackingUrlSchema = z
  .union([
    z.literal(''),
    z
      .string()
      .trim()
      .max(500, 'Tracking URL must not exceed 500 characters.')
      .refine((val) => {
        try {
          const parsed = new URL(val)
          return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        } catch {
          return false
        }
      }, 'Tracking URL must be a valid http:// or https:// URL.'),
  ])
  .optional()
  .nullable()

const optionalEstimatedDeliverySchema = z
  .union([
    z.literal(''),
    z
      .string()
      .trim()
      .refine((val) => {
        const ts = Date.parse(val)
        return Number.isFinite(ts)
      }, 'Estimated delivery date must be a valid date.'),
  ])
  .optional()
  .nullable()

export const shipSuborderSchema = z
  .object({
    courier: z.string().trim().min(2, 'Courier name is required.').max(120),
    trackingNumber: z.string().trim().min(3, 'Tracking number is required.').max(120),
    trackingUrl: optionalTrackingUrlSchema,
    estimatedDeliveryAt: optionalEstimatedDeliverySchema,
  })
  .strict()

export const optionalNoteSchema = z
  .object({
    note: z.string().trim().max(500).optional(),
  })
  .strict()

export const adminOverrideSchema = z
  .object({
    toStatus: z.enum(['cancelled', 'delivered', 'completed']),
    reason: z.string().trim().min(5, 'Admin override reason must be at least 5 characters.').max(500),
  })
  .strict()
