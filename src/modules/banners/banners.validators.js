import { z } from 'zod'

function isSafeRedirectTarget(val) {
  if (!val) return true
  const trimmed = val.trim()
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//') && !/[\r\n]/.test(trimmed)
  }
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

const optionalTargetUrlSchema = z
  .union([
    z.literal(''),
    z
      .string()
      .trim()
      .max(500, 'Redirect URL must not exceed 500 characters.')
      .refine(isSafeRedirectTarget, 'Redirect URL must be a safe internal path (/...) or http(s) URL.'),
  ])
  .optional()
  .nullable()
  .transform((val) => (val && String(val).trim() ? String(val).trim() : null))

export const listAdminBannersQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(20),
    status: z.enum(['all', 'active', 'inactive']).default('all'),
  })
  .strict()

export const createBannerFieldsSchema = z
  .object({
    title: z.string().trim().min(1).max(160).optional(),
    altText: z.string().trim().max(255).optional().default(''),
    targetUrl: optionalTargetUrlSchema,
    isActive: z
      .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
      .optional()
      .transform((val) => val === true || val === 'true' || val === '1'),
  })
  .strict()

export const updateBannerSchema = z
  .object({
    title: z.string().trim().min(1, 'Banner title cannot be empty.').max(160).optional(),
    altText: z.string().trim().max(255).optional(),
    targetUrl: optionalTargetUrlSchema,
    sortOrder: z.coerce.number().int().min(0).max(100000).optional(),
  })
  .strict()
  .refine((obj) => Object.keys(obj).length > 0, { message: 'Provide at least one field to update.' })

export const reorderBannersSchema = z
  .object({
    bannerIds: z
      .array(z.coerce.number().int().positive())
      .min(1, 'Provide at least one banner ID.')
      .max(200, 'Cannot reorder more than 200 banners at once.')
      .refine((ids) => new Set(ids).size === ids.length, 'Duplicate banner IDs are not allowed.'),
  })
  .strict()
