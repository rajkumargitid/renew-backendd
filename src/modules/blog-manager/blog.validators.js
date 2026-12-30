import { z } from 'zod'
import { structuredContentInputSchema } from './blog-content.schema.js'

export const BLOG_CONTENT_TYPES = ['news', 'blog', 'announcement']
export const BLOG_POST_STATUSES = ['draft', 'published', 'unpublished', 'archived', 'deleted']

export const RESERVED_BLOG_SLUGS = new Set([
  'ticker',
  'trending',
  'featured',
  'categories',
  'media',
  'new',
  'edit',
  'preview',
  'search',
  'admin',
  'login',
  'dashboard',
  'security',
])

const slugRegex = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export const blogSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Slug must be at least 3 characters.')
  .max(160, 'Slug must not exceed 160 characters.')
  .regex(slugRegex, 'Slug may contain only lowercase letters, numbers, and hyphens.')
  .refine((v) => !RESERVED_BLOG_SLUGS.has(v), 'This slug is reserved and cannot be used.')

const optionalSafeUrl = z
  .union([
    z.literal(''),
    z
      .string()
      .trim()
      .max(500)
      .refine((v) => {
        try {
          const u = new URL(v)
          return u.protocol === 'http:' || u.protocol === 'https:'
        } catch {
          return false
        }
      }, 'Source URL must be a valid http:// or https:// URL.'),
  ])
  .optional()
  .nullable()

const optionalPositiveId = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? null : Number(v)),
  z.number().int().positive().nullable(),
)

const booleanQueryParam = z.preprocess((v) => {
  if (v === undefined || v === '') return undefined
  if (v === true || v === 'true' || v === '1') return true
  if (v === false || v === 'false' || v === '0') return false
  return v
}, z.boolean().optional())

export const blogPostsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
  q: z.string().trim().max(120).optional().default(''),
  status: z.enum(['', ...BLOG_POST_STATUSES]).optional().default(''),
  contentType: z.enum(['', ...BLOG_CONTENT_TYPES]).optional().default(''),
  categoryId: z.preprocess(
    (v) => (v === undefined || v === '' ? undefined : Number(v)),
    z.number().int().positive().optional(),
  ),
  authorId: z.preprocess(
    (v) => (v === undefined || v === '' ? undefined : Number(v)),
    z.number().int().positive().optional(),
  ),
  isTrending: booleanQueryParam,
  showOnLanding: booleanQueryParam,
})

export const createBlogPostSchema = z.object({
  title: z.string().trim().min(3, 'Title must be at least 3 characters.').max(220),
  slug: blogSlugSchema.optional(),
  contentType: z.enum(BLOG_CONTENT_TYPES).default('news'),
  tickerHeadline: z.string().trim().max(180).optional().nullable(),
  summary: z.string().trim().max(1000).optional().nullable(),
  structuredContent: structuredContentInputSchema.optional(),
  categoryId: optionalPositiveId.optional(),
  authorDisplayName: z.string().trim().min(2).max(150).optional(),
  featuredImageId: optionalPositiveId.optional(),
  sourceName: z.string().trim().max(160).optional().nullable(),
  sourceUrl: optionalSafeUrl,
  metaTitle: z.string().trim().max(180).optional().nullable(),
  metaDescription: z.string().trim().max(320).optional().nullable(),
  tags: z.array(z.string().trim().min(1).max(60)).max(15).optional().default([]),
})

export const updateBlogPostSchema = z.object({
  version: z.coerce.number().int().positive('Version is required for optimistic concurrency.'),
  title: z.string().trim().min(3, 'Title must be at least 3 characters.').max(220).optional(),
  slug: blogSlugSchema.optional(),
  contentType: z.enum(BLOG_CONTENT_TYPES).optional(),
  tickerHeadline: z.string().trim().max(180).optional().nullable(),
  summary: z.string().trim().max(1000).optional().nullable(),
  structuredContent: structuredContentInputSchema.optional(),
  categoryId: optionalPositiveId.optional(),
  authorDisplayName: z.string().trim().min(2).max(150).optional(),
  featuredImageId: optionalPositiveId.optional(),
  sourceName: z.string().trim().max(160).optional().nullable(),
  sourceUrl: optionalSafeUrl,
  metaTitle: z.string().trim().max(180).optional().nullable(),
  metaDescription: z.string().trim().max(320).optional().nullable(),
  tags: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
})

export const postVersionActionSchema = z.object({
  version: z.coerce.number().int().positive().optional(),
  note: z.string().trim().max(300).optional(),
})

export const updatePostPlacementSchema = z.object({
  version: z.coerce.number().int().positive('Version is required for optimistic concurrency.'),
  showOnLanding: z.boolean().optional(),
  isTrending: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  landingPriority: z.coerce.number().int().min(-1000).max(10000).optional(),
})

export const createBlogCategorySchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: blogSlugSchema.optional(),
  description: z.string().trim().max(1000).optional().nullable(),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.coerce.number().int().min(-1000).max(10000).optional().default(0),
})

export const updateBlogCategorySchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  slug: blogSlugSchema.optional(),
  description: z.string().trim().max(1000).optional().nullable(),
  isActive: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(-1000).max(10000).optional(),
})

export const blogMediaQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(24),
  q: z.string().trim().max(120).optional().default(''),
})

export const blogMediaUploadFieldsSchema = z.object({
  altText: z.string().trim().min(2, 'Alt text is required (2-255 characters).').max(255),
  caption: z.string().trim().max(500).optional().default(''),
  imageCredit: z.string().trim().max(200).optional().default(''),
})

export const updateBlogMediaSchema = z.object({
  altText: z.string().trim().min(2).max(255).optional(),
  caption: z.string().trim().max(500).optional().nullable(),
  imageCredit: z.string().trim().max(200).optional().nullable(),
})

export const publicContentListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(30).default(12),
  category: z.string().trim().max(140).optional().default(''),
  tag: z.string().trim().max(80).optional().default(''),
  q: z.string().trim().max(120).optional().default(''),
})

export const publicTickerQuerySchema = z.object({
  latestLimit: z.coerce.number().int().min(1).max(20).default(10),
  trendingLimit: z.coerce.number().int().min(1).max(10).default(5),
})

export const blogActivityQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(25),
  postId: z.preprocess(
    (v) => (v === undefined || v === '' ? undefined : Number(v)),
    z.number().int().positive().optional(),
  ),
})
