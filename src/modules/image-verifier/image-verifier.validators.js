import { z } from 'zod'
import { IMAGE_REJECTION_REASONS } from '../products/product-image-policy.js'

const optionalPositiveInt = z.preprocess(
  (v) => (v === '' || v === undefined || v === null ? undefined : Number(v)),
  z.number().int().positive().optional(),
)

const optionalDateString = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional(),
)

export const listVerifierImagesQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'all']).default('pending'),
  q: z.string().trim().max(120).optional().default(''),
  sellerId: optionalPositiveInt,
  categoryId: optionalPositiveInt,
  dateFrom: optionalDateString,
  dateTo: optionalDateString,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
})

export const listVerifierHistoryQuerySchema = z.object({
  decision: z.enum(['approved', 'rejected', 'admin_override', 'all']).default('all'),
  q: z.string().trim().max(120).optional().default(''),
  dateFrom: optionalDateString,
  dateTo: optionalDateString,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
})

export const approveImageSchema = z.object({
  expectedVersion: z.coerce.number().int().positive().optional(),
  note: z.string().trim().max(500).optional(),
})

export const rejectImageSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
    reason: z.enum(IMAGE_REJECTION_REASONS, {
      error: 'Select a valid rejection reason.',
    }),
    comments: z.string().trim().max(500).optional().default(''),
  })
  .superRefine((data, ctx) => {
    if (data.reason === 'Other' && data.comments.trim().length < 5) {
      ctx.addIssue({
        code: 'custom',
        path: ['comments'],
        message: 'Additional comments (at least 5 characters) are required when selecting Other.',
      })
    }
  })

export const listAdminImageHistoryQuerySchema = z.object({
  sellerId: optionalPositiveInt,
  productId: optionalPositiveInt,
  categoryId: optionalPositiveInt,
  verifierId: optionalPositiveInt,
  decision: z.enum(['approved', 'rejected', 'admin_override', 'all']).default('all'),
  dateFrom: optionalDateString,
  dateTo: optionalDateString,
  q: z.string().trim().max(120).optional().default(''),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
})
