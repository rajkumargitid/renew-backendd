import { z } from 'zod'

export const sellerSlugParamSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, 'Invalid seller slug.')
  .max(160, 'Invalid seller slug.')
  .regex(/^[a-z0-9-]+$/, 'Invalid seller slug.')

export const sellerReviewsPublicQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict()

export const sellerReviewInputSchema = z
  .object({
    rating: z.coerce
      .number()
      .int('Rating must be a whole number.')
      .min(1, 'Rating must be between 1 and 5.')
      .max(5, 'Rating must be between 1 and 5.'),
    comment: z
      .string()
      .trim()
      .max(1000, 'Review comment must be at most 1000 characters.')
      .optional()
      .nullable()
      .refine((val) => val == null || !/<[^>]*>/.test(val), {
        message: 'Plain text only; HTML tags are not allowed.',
      })
      .transform((val) => (val === '' || val === undefined ? null : val)),
  })
  .strict()

export const sellerReviewsListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(10),
    rating: z.preprocess(
      (val) => (val === '' || val === undefined || val === null ? undefined : val),
      z.coerce.number().int().min(1).max(5).optional(),
    ),
    replied: z.enum(['all', 'true', 'false']).default('all'),
    sort: z.enum(['newest', 'oldest', 'rating_desc', 'rating_asc']).default('newest'),
  })
  .strict()

export const sellerResponseInputSchema = z
  .object({
    body: z
      .string()
      .trim()
      .min(1, 'Reply cannot be empty.')
      .max(1000, 'Reply must be at most 1000 characters.')
      .refine((val) => !/<[^>]*>/.test(val), {
        message: 'Plain text only; HTML tags are not allowed.',
      }),
  })
  .strict()

export const sellerReportInputSchema = z
  .object({
    reason: z.enum(['spam', 'abusive', 'off_topic', 'false_claim', 'other'], {
      message: 'Select a valid report reason.',
    }),
    details: z
      .string()
      .trim()
      .max(500, 'Details must be at most 500 characters.')
      .optional()
      .nullable()
      .refine((val) => val == null || !/<[^>]*>/.test(val), {
        message: 'Plain text only; HTML tags are not allowed.',
      })
      .transform((val) => (val === '' || val === undefined ? null : val)),
  })
  .strict()

export const adminSellerReviewsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(10),
    status: z.enum(['all', 'published', 'hidden', 'deleted']).default('all'),
    rating: z.preprocess(
      (val) => (val === '' || val === undefined || val === null ? undefined : val),
      z.coerce.number().int().min(1).max(5).optional(),
    ),
    sellerQuery: z
      .string()
      .trim()
      .max(120)
      .optional()
      .transform((val) => (val === '' ? undefined : val)),
    onlyOpenReports: z.preprocess(
      (val) => (val === 'true' || val === true ? true : val === 'false' || val === false ? false : false),
      z.boolean().default(false),
    ),
    q: z
      .string()
      .trim()
      .max(120)
      .optional()
      .transform((val) => (val === '' ? undefined : val)),
    sort: z.enum(['newest', 'lowest_rating', 'most_reports']).default('newest'),
  })
  .strict()

export const adminModerateSellerReviewSchema = z
  .object({
    status: z.enum(['published', 'hidden', 'deleted']),
    note: z
      .string()
      .trim()
      .max(500, 'Moderation note must be at most 500 characters.')
      .optional()
      .nullable()
      .refine((val) => val == null || !/<[^>]*>/.test(val), {
        message: 'Plain text only; HTML tags are not allowed.',
      })
      .transform((val) => (val === '' || val === undefined ? null : val)),
  })
  .strict()
  .superRefine((data, ctx) => {
    if ((data.status === 'hidden' || data.status === 'deleted') && (!data.note || data.note.length < 3)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['note'],
        message: 'A moderation note of at least 3 characters is required when hiding or deleting a review.',
      })
    }
  })

export const adminModerateSellerResponseSchema = z
  .object({
    status: z.enum(['published', 'hidden']),
    reason: z
      .string()
      .trim()
      .min(3, 'Reason must be at least 3 characters.')
      .max(500, 'Reason must be at most 500 characters.')
      .refine((val) => !/<[^>]*>/.test(val), {
        message: 'Plain text only; HTML tags are not allowed.',
      }),
  })
  .strict()

export const adminSellerReportsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(10),
    status: z.enum(['open', 'reviewed', 'dismissed', 'all']).default('open'),
  })
  .strict()

export const adminResolveSellerReportSchema = z
  .object({
    status: z.enum(['reviewed', 'dismissed']),
    resolutionNote: z
      .string()
      .trim()
      .min(3, 'Resolution note must be at least 3 characters.')
      .max(500, 'Resolution note must be at most 500 characters.')
      .refine((val) => !/<[^>]*>/.test(val), {
        message: 'Plain text only; HTML tags are not allowed.',
      }),
    hideReview: z.boolean().optional().default(false),
  })
  .strict()
