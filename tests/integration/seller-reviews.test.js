import crypto from 'node:crypto'
import cookieParser from 'cookie-parser'
import express from 'express'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { errorHandler, notFound } from '../../src/middleware/error-handler.js'
import { SESSION_COOKIE_NAME } from '../../src/modules/auth/session.js'
import { formatReviewerLabel, hasSellerReviewsTable } from '../../src/modules/seller-reviews/seller-reviews.repository.js'
import { createSellerReviewsRouter } from '../../src/modules/seller-reviews/seller-reviews.routes.js'
import { evaluateSellerReviewEligibility } from '../../src/modules/seller-reviews/seller-reviews.service.js'
import { sellerReviewInputSchema, sellerSlugParamSchema } from '../../src/modules/seller-reviews/seller-reviews.validators.js'
import { catalogProductsQuerySchema } from '../../src/modules/catalog/catalog.validators.js'
import { loadHydratedCart } from '../../src/modules/cart/cart.repository.js'

const ORIGIN = 'http://127.0.0.1:5173'
const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

const BUYER1_TOKEN = 'a'.repeat(64)
const BUYER2_TOKEN = 'b'.repeat(64)
const SELLER1_TOKEN = 'c'.repeat(64)

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

function makeMockPool({ failNotification = false, has026 = true } = {}) {
  const users = new Map([
    [101, { id: 101, role: 'buyer', status: 'active', full_name: 'Asha Bhosle', email: 'asha@secret.in', phone: '9876543210' }],
    [102, { id: 102, role: 'buyer', status: 'active', full_name: 'Rohan Mehta', email: 'rohan@secret.in', phone: '9123456789' }],
    [201, { id: 201, role: 'seller', status: 'active', full_name: 'Vikram Seller', email: 'vikram@secret.in', phone: '9999999999' }],
  ])

  const sessions = new Map([
    [hashToken(BUYER1_TOKEN), { id: 1, user_id: 101, session_version: 1, role: 'buyer', status: 'active' }],
    [hashToken(BUYER2_TOKEN), { id: 2, user_id: 102, session_version: 1, role: 'buyer', status: 'active' }],
    [hashToken(SELLER1_TOKEN), { id: 3, user_id: 201, session_version: 1, role: 'seller', status: 'active' }],
  ])

  const sellers = new Map([
    [
      10,
      {
        id: 10,
        user_id: 201,
        store_name: 'GreenWatt Store',
        store_slug: 'greenwatt-store',
        business_name: 'GreenWatt Pvt Ltd',
        gstin: '27ABCDE1234F1Z5',
        state_code: 'MH',
        service_region: 'West India',
        support_email: 'support@greenwatt.in',
        support_phone: '9800000000',
        kyc_status: 'approved',
        rating_avg: 0,
        rating_count: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    [
      11,
      {
        id: 11,
        user_id: 201,
        store_name: 'Suspended Store',
        store_slug: 'suspended-store',
        kyc_status: 'suspended',
        state_code: 'GJ',
        service_region: 'West',
        rating_avg: 4.9,
        rating_count: 10,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
  ])

  const nowIso = new Date().toISOString()
  const oldDeliveredIso = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000).toISOString()
  const suborders = new Map([
    [
      1001,
      {
        sellerOrderId: 1001,
        orderId: 5001,
        sellerId: 10,
        sellerUserId: 201,
        storeName: 'GreenWatt Store',
        storeSlug: 'greenwatt-store',
        buyerId: 101,
        suborderStatus: 'delivered',
        paymentState: 'paid',
        deliveredAt: nowIso,
      },
    ],
    [
      1002,
      {
        sellerOrderId: 1002,
        orderId: 5002,
        sellerId: 10,
        sellerUserId: 201,
        storeName: 'GreenWatt Store',
        storeSlug: 'greenwatt-store',
        buyerId: 101,
        suborderStatus: 'delivered',
        paymentState: 'refunded',
        deliveredAt: oldDeliveredIso,
      },
    ],
    [
      1003,
      {
        sellerOrderId: 1003,
        orderId: 5003,
        sellerId: 10,
        sellerUserId: 201,
        storeName: 'GreenWatt Store',
        storeSlug: 'greenwatt-store',
        buyerId: 101,
        suborderStatus: 'delivered',
        paymentState: 'partially_refunded',
        deliveredAt: nowIso,
      },
    ],
  ])

  const sellerReviews = new Map()
  const responses = new Map()
  const notifications = []
  let nextReviewId = 1

  function recompute(sellerId) {
    const published = [...sellerReviews.values()].filter(
      (r) => r.sellerId === sellerId && r.status === 'published' && !r.deletedAt,
    )
    const count = published.length
    const avg = count > 0 ? Number((published.reduce((s, r) => s + r.rating, 0) / count).toFixed(2)) : 0
    const sp = sellers.get(sellerId)
    if (sp) {
      sp.rating_count = count
      sp.rating_avg = avg
    }
    return { ratingCount: count, ratingAvg: avg }
  }

  async function queryImpl(sql, params = []) {
    const norm = sql.replace(/\s+/g, ' ').trim()

    if (norm.includes('FROM sessions s') && norm.includes('WHERE s.token_hash = ?')) {
      const sess = sessions.get(params[0])
      if (!sess) return [[]]
      const u = users.get(sess.user_id)
      return [[{
        sessionId: sess.id,
        userId: sess.user_id,
        role: sess.role,
        userStatus: sess.status,
        fullName: u.full_name,
        email: u.email,
        phone: u.phone,
        emailVerifiedAt: '2026-01-01T00:00:00.000Z',
        mustChangePassword: 0,
      }]]
    }

    if (norm.includes('FROM information_schema.TABLES') && norm.includes('seller_reviews')) {
      return [
        has026
          ? [{ tableName: 'seller_reviews' }, { tableName: 'seller_review_responses' }, { tableName: 'seller_review_moderation_events' }]
          : [],
      ]
    }
    if (norm.includes('FROM information_schema.COLUMNS') && norm.includes('rating_avg')) {
      return [has026 ? [{ col: 'rating_avg' }, { col: 'rating_count' }] : []]
    }

    if (norm.includes('FROM seller_profiles sp') && norm.includes('WHERE sp.store_slug = ?')) {
      const sp = [...sellers.values()].find((s) => s.store_slug === params[0] && s.kyc_status === 'approved')
      if (!sp) return [[]]
      return [[{
        id: sp.id,
        storeName: sp.store_name,
        storeSlug: sp.store_slug,
        stateCode: sp.state_code,
        serviceRegion: sp.service_region,
        joinedAt: sp.created_at,
        ratingAvg: sp.rating_avg,
        ratingCount: sp.rating_count,
      }]]
    }

    if (norm.includes('SELECT COUNT(*) AS productCount FROM products p')) {
      return [[{ productCount: 4 }]]
    }

    if (norm.includes('SUM(CASE WHEN rating = 5')) {
      const sellerId = params[0]
      const pub = [...sellerReviews.values()].filter((r) => r.sellerId === sellerId && r.status === 'published' && !r.deletedAt)
      const count = pub.length
      const avg = count ? Number((pub.reduce((s, r) => s + r.rating, 0) / count).toFixed(2)) : 0
      return [[{
        ratingCount: count,
        ratingAvg: avg,
        rating5: pub.filter((r) => r.rating === 5).length,
        rating4: pub.filter((r) => r.rating === 4).length,
        rating3: pub.filter((r) => r.rating === 3).length,
        rating2: pub.filter((r) => r.rating === 2).length,
        rating1: pub.filter((r) => r.rating === 1).length,
      }]]
    }

    if (norm.includes('SELECT COUNT(*) AS total FROM seller_reviews')) {
      const sellerId = params[0]
      const pub = [...sellerReviews.values()].filter((r) => r.sellerId === sellerId && r.status === 'published' && !r.deletedAt)
      return [[{ total: pub.length }]]
    }

    if (norm.includes('FROM seller_reviews sr') && norm.includes('LEFT JOIN seller_review_responses srr')) {
      const sellerId = params[0]
      const pub = [...sellerReviews.values()]
        .filter((r) => r.sellerId === sellerId && r.status === 'published' && !r.deletedAt)
        .map((r) => {
          const buyer = users.get(r.buyerId)
          const resp = responses.get(r.id)
          return {
            id: r.id,
            rating: r.rating,
            comment: r.comment,
            createdAt: r.createdAt,
            editedAt: r.editedAt,
            buyerFullName: buyer?.full_name || '',
            responseText: resp?.responseText || null,
            responseStatus: resp?.status || null,
            responseCreatedAt: resp?.createdAt || null,
            responseUpdatedAt: resp?.updatedAt || null,
          }
        })
      return [pub]
    }

    if (norm.includes('FROM seller_orders so') && norm.includes('WHERE so.id = ?')) {
      const ctx = suborders.get(Number(params[0]))
      if (!ctx) return [[]]
      return [[{ ...ctx, shipmentDeliveredAt: ctx.deliveredAt, eventDeliveredAt: null }]]
    }

    if (norm.includes('FROM seller_reviews WHERE seller_order_id = ?')) {
      const found = [...sellerReviews.values()].find((r) => r.sellerOrderId === Number(params[0]))
      return [found ? [found] : []]
    }

    if (norm.includes('FROM seller_reviews sr') && norm.includes('WHERE sr.id = ?')) {
      const found = sellerReviews.get(Number(params[0]))
      if (!found) return [[]]
      const sp = sellers.get(found.sellerId)
      return [[{ ...found, storeName: sp.store_name, storeSlug: sp.store_slug }]]
    }

    if (norm.startsWith('INSERT INTO seller_reviews')) {
      const [sellerId, buyerId, sellerOrderId, orderId, rating, comment] = params
      const dup = [...sellerReviews.values()].find((r) => r.sellerOrderId === sellerOrderId)
      if (dup) {
        const err = new Error('Duplicate')
        err.code = 'ER_DUP_ENTRY'
        throw err
      }
      const id = nextReviewId++
      const now = new Date().toISOString()
      sellerReviews.set(id, {
        id,
        sellerId,
        buyerId,
        sellerOrderId,
        orderId,
        rating,
        comment,
        status: 'published',
        deletedAt: null,
        editedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      return [{ insertId: id }]
    }

    if (norm.startsWith('UPDATE seller_reviews SET rating = ?')) {
      const [rating, comment, reviewId] = params
      const existing = sellerReviews.get(Number(reviewId))
      if (existing) {
        existing.rating = rating
        existing.comment = comment
        existing.editedAt = new Date().toISOString()
      }
      return [{ affectedRows: existing ? 1 : 0 }]
    }

    if (norm.startsWith('INSERT INTO seller_review_moderation_events')) {
      return [{ insertId: 1 }]
    }

    if (norm.includes('FROM seller_profiles WHERE id = ? FOR UPDATE')) {
      const sp = sellers.get(Number(params[0]))
      return [sp ? [{ id: sp.id }] : []]
    }

    if (norm.includes('FROM seller_reviews WHERE seller_id = ? AND status = \'published\'')) {
      const agg = recompute(Number(params[0]))
      return [[agg]]
    }

    if (norm.startsWith('UPDATE seller_profiles SET rating_avg = ?')) {
      return [{ affectedRows: 1 }]
    }

    if (norm.startsWith('INSERT INTO notifications')) {
      if (failNotification) throw new Error('Notification DB failure')
      notifications.push({ userId: params[0], type: params[1], title: params[2], body: params[3] })
      return [{ insertId: notifications.length }]
    }

    return [[]]
  }

  return {
    query: queryImpl,
    execute: queryImpl,
    getConnection: async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      query: queryImpl,
      execute: queryImpl,
    }),
    _sellerReviews: sellerReviews,
    _responses: responses,
    _notifications: notifications,
    _sellers: sellers,
  }
}

describe('D17.1 Seller Ratings & Verified Reviews (Unit + Supertest)', () => {
  it('validates plain-text comments (rejects HTML), rating range, and seller slug', () => {
    expect(sellerSlugParamSchema.safeParse('greenwatt-store').success).toBe(true)
    expect(sellerSlugParamSchema.safeParse('bad slug!').success).toBe(false)

    expect(sellerReviewInputSchema.safeParse({ rating: 5, comment: '  Fast dispatch!  ' })).toMatchObject({
      success: true,
      data: { rating: 5, comment: 'Fast dispatch!' },
    })
    expect(sellerReviewInputSchema.safeParse({ rating: 5, comment: '<script>alert(1)</script>' }).success).toBe(false)
    expect(sellerReviewInputSchema.safeParse({ rating: 6 }).success).toBe(false)
    expect(sellerReviewInputSchema.safeParse({ rating: 4, comment: 'a'.repeat(1001) }).success).toBe(false)
  })

  it('evaluates eligibility rules accurately including 90-day window, refund-after-delivery, and own-store block', () => {
    const baseCtx = {
      buyerId: 101,
      sellerUserId: 201,
      paymentState: 'paid',
      suborderStatus: 'delivered',
      deliveredAt: new Date().toISOString(),
    }
    expect(evaluateSellerReviewEligibility({ context: null, buyerId: 101 }).reason).toBe('not_your_order')
    expect(evaluateSellerReviewEligibility({ context: baseCtx, buyerId: 102 }).reason).toBe('not_your_order')
    expect(evaluateSellerReviewEligibility({ context: { ...baseCtx, sellerUserId: 101 }, buyerId: 101 }).reason).toBe('own_store')
    expect(evaluateSellerReviewEligibility({ context: { ...baseCtx, paymentState: 'simulated' }, buyerId: 101 }).reason).toBe('not_paid')
    expect(evaluateSellerReviewEligibility({ context: { ...baseCtx, suborderStatus: 'shipped', deliveredAt: null }, buyerId: 101 }).reason).toBe('not_delivered')
    expect(evaluateSellerReviewEligibility({ context: baseCtx, buyerId: 101, existingReview: { id: 1 } }).reason).toBe('already_reviewed')
    expect(
      evaluateSellerReviewEligibility({
        context: { ...baseCtx, deliveredAt: new Date(Date.now() - 91 * 86400_000).toISOString() },
        buyerId: 101,
      }).reason,
    ).toBe('window_expired')

    // Refunded or partially_refunded AFTER delivery stays eligible
    expect(evaluateSellerReviewEligibility({ context: { ...baseCtx, paymentState: 'refunded' }, buyerId: 101 }).eligible).toBe(true)
    expect(evaluateSellerReviewEligibility({ context: { ...baseCtx, paymentState: 'partially_refunded' }, buyerId: 101 }).eligible).toBe(true)
  })

  it('enforces auth, IDOR, duplicate 409, window_expired 403, refund-after-delivery eligibility, edit window, and notification resilience', async () => {
    const pool = makeMockPool({ failNotification: true })
    const app = createApp({ pool, logger: quietLogger })

    // Unauthenticated rejected
    const unauth = await request(app).get('/api/v1/buyer/suborders/1001/seller-review-eligibility')
    expect(unauth.status).toBe(401)

    // Non-buyer role rejected
    const sellerRole = await request(app)
      .get('/api/v1/buyer/suborders/1001/seller-review-eligibility')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
    expect(sellerRole.status).toBe(403)

    // IDOR: buyer2 cannot access buyer1's suborder
    const idor = await request(app)
      .get('/api/v1/buyer/suborders/1001/seller-review-eligibility')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER2_TOKEN}`)
    expect(idor.status).toBe(404)

    // Expired 90-day window rejected on submit
    const expired = await request(app)
      .post('/api/v1/buyer/suborders/1002/seller-reviews')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 4, comment: 'Too late' })
    expect(expired.status).toBe(403)
    expect(expired.body.error.code).toBe('window_expired')

    // Valid submit succeeds even when notification fails after commit
    const created = await request(app)
      .post('/api/v1/buyer/suborders/1001/seller-reviews')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 5, comment: 'Prompt delivery and solid packaging.' })
    expect(created.status).toBe(201)
    expect(created.body.data.review.rating).toBe(5)

    // Duplicate submit returns 409
    const dup = await request(app)
      .post('/api/v1/buyer/suborders/1001/seller-reviews')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 4, comment: 'Again' })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code).toBe('already_reviewed')

    // Refunded-after-delivery suborder (1003) is still eligible
    const elig3 = await request(app)
      .get('/api/v1/buyer/suborders/1003/seller-review-eligibility')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
    expect(elig3.status).toBe(200)
    expect(elig3.body.data.eligible).toBe(true)

    // Edit within 7 days succeeds and sets editedAt
    const reviewId = created.body.data.review.id
    const edited = await request(app)
      .patch(`/api/v1/buyer/seller-reviews/${reviewId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 4, comment: 'Updated comment.' })
    expect(edited.status).toBe(200)
    expect(edited.body.data.review.editedAt).toBeTruthy()

    // Edit after 7 days rejected
    pool._sellerReviews.get(reviewId).createdAt = new Date(Date.now() - 8 * 86400_000).toISOString()
    const expiredEdit = await request(app)
      .patch(`/api/v1/buyer/seller-reviews/${reviewId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 3, comment: 'Too late to edit' })
    expect(expiredEdit.status).toBe(403)
    expect(expiredEdit.body.error.code).toBe('edit_window_expired')

    // Hidden review cannot be edited
    pool._sellerReviews.get(reviewId).createdAt = new Date().toISOString()
    pool._sellerReviews.get(reviewId).status = 'hidden'
    const hiddenEdit = await request(app)
      .patch(`/api/v1/buyer/seller-reviews/${reviewId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 3, comment: 'Hidden' })
    expect(hiddenEdit.status).toBe(403)
    expect(hiddenEdit.body.error.code).toBe('review_not_editable')
  })

  it('enforces public seller DTO privacy, 3-review threshold, hidden response exclusion, and 404 on suspended sellers', async () => {
    const pool = makeMockPool()
    const app = createApp({ pool, logger: quietLogger })

    expect(formatReviewerLabel('Asha Bhosle')).toBe('Verified buyer - Asha B.')
    expect(formatReviewerLabel('Single')).toBe('Verified buyer - Single')
    expect(formatReviewerLabel('')).toBe('Verified buyer')
    expect(formatReviewerLabel('   ')).toBe('Verified buyer')
    expect(formatReviewerLabel(null)).toBe('Verified buyer')
    expect(formatReviewerLabel('आशा भोसले')).toBe('Verified buyer - आशा भ.')
    expect(formatReviewerLabel('张 伟')).toBe('Verified buyer - 张 伟.')

    // Suspended/unapproved seller -> 404
    const suspended = await request(app).get('/api/v1/catalog/sellers/suspended-store')
    expect(suspended.status).toBe(404)

    // Seed 2 reviews -> ratingAvg must be null (< 3 reviews)
    pool._sellerReviews.set(1, {
      id: 1,
      sellerId: 10,
      buyerId: 101,
      sellerOrderId: 1001,
      orderId: 5001,
      rating: 5,
      comment: 'Great!',
      status: 'published',
      deletedAt: null,
      editedAt: null,
      createdAt: '2026-12-20T00:00:00.000Z',
    })
    pool._sellerReviews.set(2, {
      id: 2,
      sellerId: 10,
      buyerId: 102,
      sellerOrderId: 1002,
      orderId: 5002,
      rating: 4,
      comment: 'Good',
      status: 'published',
      deletedAt: null,
      editedAt: null,
      createdAt: '2026-12-21T00:00:00.000Z',
    })
    pool._responses.set(1, { responseText: 'Thank you!', status: 'published', createdAt: '2026-12-20T01:00:00.000Z' })
    pool._responses.set(2, { responseText: 'Hidden reply', status: 'hidden', createdAt: '2026-12-21T01:00:00.000Z' })
    pool._sellers.get(10).rating_count = 2
    pool._sellers.get(10).rating_avg = 4.5

    const profileBelow = await request(app).get('/api/v1/catalog/sellers/greenwatt-store')
    expect(profileBelow.status).toBe(200)
    expect(profileBelow.body.data.ratingCount).toBe(2)
    expect(profileBelow.body.data.ratingAvg).toBeNull()

    // Add 3rd review -> ratingAvg becomes visible
    pool._sellerReviews.set(3, {
      id: 3,
      sellerId: 10,
      buyerId: 101,
      sellerOrderId: 1003,
      orderId: 5003,
      rating: 3,
      comment: 'Okay',
      status: 'published',
      deletedAt: null,
      editedAt: null,
      createdAt: '2026-12-22T00:00:00.000Z',
    })
    pool._sellers.get(10).rating_count = 3
    pool._sellers.get(10).rating_avg = 4

    const profileAbove = await request(app).get('/api/v1/catalog/sellers/greenwatt-store')
    expect(profileAbove.status).toBe(200)
    expect(profileAbove.body.data.ratingCount).toBe(3)
    expect(profileAbove.body.data.ratingAvg).toBe(4)

    const reviewsRes = await request(app).get('/api/v1/catalog/sellers/greenwatt-store/reviews?page=1&pageSize=10')
    expect(reviewsRes.status).toBe(200)
    expect(reviewsRes.body.data.items).toHaveLength(3)
    expect(reviewsRes.body.data.items[0].reviewerLabel).toBe('Verified buyer - Asha B.')
    expect(reviewsRes.body.data.items[0].response.responseText).toBe('Thank you!')
    expect(reviewsRes.body.data.items[1].response).toBeNull()

    // Privacy check: zero leakage of email, phone, GSTIN, businessName, or order IDs
    const serialized = JSON.stringify({ profile: profileAbove.body, reviews: reviewsRes.body })
    expect(serialized).not.toContain('asha@secret.in')
    expect(serialized).not.toContain('9876543210')
    expect(serialized).not.toContain('27ABCDE1234F1Z5')
    expect(serialized).not.toContain('GreenWatt Pvt Ltd')
    expect(serialized).not.toContain('sellerOrderId')
    expect(serialized).not.toContain('orderId')
    expect(serialized).not.toContain('buyerFullName')
    expect(serialized).not.toContain('Asha Bhosle')
    expect(serialized).not.toContain('Bhosle')
    expect(serialized).not.toContain('Rohan Mehta')
    expect(serialized).not.toContain('Mehta')
  })

  it('enforces dedicated review write rate limiter keyed by authenticated user id', async () => {
    const pool = makeMockPool()
    const miniApp = express()
    miniApp.use(express.json())
    miniApp.use(cookieParser())
    const router = createSellerReviewsRouter(pool, {
      logger: quietLogger,
      reviewWriteLimiterOptions: { maxRequests: 1, windowMs: 60_000, skipInTest: false },
    })
    miniApp.use('/api/v1', router)
    miniApp.use(notFound)
    miniApp.use(errorHandler)

    const r1 = await request(miniApp)
      .post('/api/v1/buyer/suborders/1001/seller-reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 5, comment: 'First' })
    expect(r1.status).toBe(201)

    const r2 = await request(miniApp)
      .post('/api/v1/buyer/suborders/1003/seller-reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 5, comment: 'Second' })
    expect(r2.status).toBe(429)
    expect(r2.body.error.code).toBe('review_rate_limited')

    // Different authenticated user on the same IP gets their own rate-limit bucket (not blocked by BUYER1)
    pool._sellers.get(10).rating_count = 1
    const rBuyer2 = await request(miniApp)
      .post('/api/v1/buyer/suborders/1001/seller-reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER2_TOKEN}`)
      .send({ rating: 4, comment: 'Buyer 2' })
    expect(rBuyer2.status).toBe(404)
  })

  it('caches hasSellerReviewsTable per pool, refreshes missing-table TTL, never hides DB errors, and returns 200 on catalog/seller endpoints when 026 is absent', async () => {
    const poolTrue = makeMockPool({ has026: true })
    const spyTrue = vi.spyOn(poolTrue, 'query')
    expect(await hasSellerReviewsTable(poolTrue)).toBe(true)
    expect(await hasSellerReviewsTable(poolTrue)).toBe(true)
    // Only the initial check hit information_schema (2 queries: TABLES + COLUMNS); second call used cache
    expect(spyTrue).toHaveBeenCalledTimes(2)

    // Missing 026: returns false and does not permanently cache beyond TTL; genuine DB errors propagate
    vi.useFakeTimers()
    try {
      let available = false
      const dynamicPool = {
        query: vi.fn(async (sql) => {
          if (sql.includes('information_schema.TABLES')) {
            return [available ? [{ tableName: 'seller_reviews' }, { tableName: 'seller_review_responses' }, { tableName: 'seller_review_moderation_events' }] : []]
          }
          return [available ? [{ col: 'rating_avg' }, { col: 'rating_count' }] : []]
        }),
      }
      expect(await hasSellerReviewsTable(dynamicPool)).toBe(false)
      available = true
      vi.advanceTimersByTime(10_500)
      expect(await hasSellerReviewsTable(dynamicPool)).toBe(true)
    } finally {
      vi.useRealTimers()
    }

    const errPool = {
      query: vi.fn(async () => {
        const err = new Error('Connection refused')
        err.code = 'ECONNREFUSED'
        throw err
      }),
    }
    await expect(hasSellerReviewsTable(errPool)).rejects.toThrow('Connection refused')

    // Catalog & public seller endpoints return 200 cleanly when 026 is absent
    const poolNo026 = makeMockPool({ has026: false })
    const origQuery = poolNo026.query
    poolNo026.query = async (sql, params) => {
      const norm = sql.replace(/\s+/g, ' ').trim()
      if (norm.includes('FROM information_schema.TABLES') && norm.includes('product_reviews')) {
        return [[]]
      }
      if (norm.includes('SELECT COUNT(*) AS total FROM products p')) {
        return [[{ total: 1 }]]
      }
      if (norm.includes('FROM products p') && norm.includes('LIMIT ? OFFSET ?')) {
        return [[{
          id: 501,
          slug: 'panel-550w',
          title: 'Panel 550W',
          shortSummary: 'Mono PERC',
          pricePaise: 1500000,
          stockOnHand: 5,
          reservedQty: 0,
          warrantyMonths: 120,
          capacityValue: 550,
          capacityUnit: 'W',
          publishedAt: '2026-12-01T00:00:00.000Z',
          brandId: 1,
          categoryName: 'Solar Panels',
          categorySlug: 'solar-panels',
          brandName: 'Vikram',
          brandSlug: 'vikram',
          storeName: 'GreenWatt Store',
          sellerStoreSlug: 'greenwatt-store',
          sellerStateCode: 'MH',
          sellerRatingAvg: 0,
          sellerRatingCount: 0,
        }]]
      }
      return origQuery(sql, params)
    }

    const appNo026 = createApp({ pool: poolNo026, logger: quietLogger })
    const catRes = await request(appNo026).get('/api/v1/catalog/products')
    expect(catRes.status).toBe(200)
    expect(catRes.body.data.items[0]).toMatchObject({
      slug: 'panel-550w',
      sellerStoreSlug: 'greenwatt-store',
      sellerRatingAvg: null,
      sellerRatingCount: 0,
    })

    const sellerRes = await request(appNo026).get('/api/v1/catalog/sellers/greenwatt-store')
    expect(sellerRes.status).toBe(200)
    expect(sellerRes.body.data).toMatchObject({
      storeSlug: 'greenwatt-store',
      ratingAvg: null,
      ratingCount: 0,
      tableAvailable: false,
    })
  })

  it('updates average without increasing review count on edit', async () => {
    const pool = makeMockPool()
    const app = createApp({ pool, logger: quietLogger })

    const c1 = await request(app)
      .post('/api/v1/buyer/suborders/1001/seller-reviews')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 5, comment: 'Initial' })
    expect(c1.status).toBe(201)
    expect(pool._sellers.get(10).rating_count).toBe(1)
    expect(pool._sellers.get(10).rating_avg).toBe(5)

    const reviewId = c1.body.data.review.id
    const editRes = await request(app)
      .patch(`/api/v1/buyer/seller-reviews/${reviewId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER1_TOKEN}`)
      .send({ rating: 3, comment: 'Revised' })
    expect(editRes.status).toBe(200)
    expect(pool._sellers.get(10).rating_count).toBe(1)
    expect(pool._sellers.get(10).rating_avg).toBe(3)
  })

  it('validates optional sellerSlug on catalog products query and rejects invalid slug characters', async () => {
    expect(catalogProductsQuerySchema.parse({}).sellerSlug).toBe('')
    expect(catalogProductsQuerySchema.parse({ sellerSlug: ' GreenWatt-Store ' }).sellerSlug).toBe('greenwatt-store')
    expect(() => catalogProductsQuerySchema.parse({ sellerSlug: 'bad slug!' })).toThrow()

    const pool = makeMockPool()
    const captured = []
    const origQuery = pool.query.bind(pool)
    pool.query = async (sql, params = []) => {
      captured.push({ sql, params })
      const q = sql.replace(/\s+/g, ' ').trim()
      if (q.includes('SELECT COUNT(*) AS total FROM products')) return [[{ total: 0 }]]
      if (q.includes('FROM products p') && q.includes('sp.store_slug = ?')) return [[]]
      return origQuery(sql, params)
    }
    const app = createApp({ pool, logger: quietLogger })

    const ok = await request(app).get('/api/v1/catalog/products?sellerSlug=greenwatt-store')
    expect(ok.status).toBe(200)
    expect(captured.some((c) => c.sql.includes('sp.store_slug = ?') && c.params.includes('greenwatt-store'))).toBe(true)

    const bad = await request(app).get('/api/v1/catalog/products?sellerSlug=bad_slug!')
    expect(bad.status).toBe(422)
  })

  it('adds sellerStoreSlug, sellerRatingAvg (>=3 threshold), and sellerRatingCount to getCartSnapshot without altering cart totals or 026-absent compatibility', async () => {
    function makeCartPool({ has026 = true } = {}) {
      return {
        async query(sql) {
          const q = sql.replace(/\s+/g, ' ').trim()
          if (q.includes('FROM carts WHERE buyer_id = ?')) return [[{ id: 77 }]]
          if (q.includes('FROM information_schema.TABLES') && q.includes('seller_reviews')) {
            return has026
              ? [[{ tableName: 'seller_reviews' }, { tableName: 'seller_review_responses' }, { tableName: 'seller_review_moderation_events' }]]
              : [[]]
          }
          if (q.includes('FROM information_schema.COLUMNS') && q.includes('rating_avg')) {
            return has026 ? [[{ col: 'rating_avg' }, { col: 'rating_count' }]] : [[]]
          }
          if (q.includes('FROM cart_items ci')) {
            return [[
              {
                itemId: 1,
                productId: 101,
                quantity: 2,
                updatedAt: '2026-12-20T00:00:00.000Z',
                sellerId: 10,
                slug: 'panel-550w',
                title: '550W Panel',
                pricePaise: 100000,
                stockOnHand: 10,
                reservedQty: 0,
                status: 'approved',
                publishedAt: '2026-12-01T00:00:00.000Z',
                brandId: 1,
                categoryName: 'Solar Panels',
                categoryActive: 1,
                brandName: 'SunPeak',
                brandActive: 1,
                storeName: 'GreenWatt Store',
                sellerStoreSlug: 'greenwatt-store',
                sellerStateCode: 'MH',
                sellerRatingAvg: has026 ? 4.6 : null,
                sellerRatingCount: has026 ? 23 : 0,
                sellerKycStatus: 'approved',
                sellerUserStatus: 'active',
                sellerCategoryApproved: 1,
              },
              {
                itemId: 2,
                productId: 102,
                quantity: 1,
                updatedAt: '2026-12-20T00:00:00.000Z',
                sellerId: 11,
                slug: 'inverter-5kw',
                title: '5kW Inverter',
                pricePaise: 500000,
                stockOnHand: 5,
                reservedQty: 0,
                status: 'approved',
                publishedAt: '2026-12-01T00:00:00.000Z',
                brandId: 1,
                categoryName: 'Inverters',
                categoryActive: 1,
                brandName: 'SunPeak',
                brandActive: 1,
                storeName: 'NewSolar Store',
                sellerStoreSlug: 'newsolar-store',
                sellerStateCode: 'KA',
                sellerRatingAvg: has026 ? 4.5 : null,
                sellerRatingCount: has026 ? 2 : 0,
                sellerKycStatus: 'approved',
                sellerUserStatus: 'active',
                sellerCategoryApproved: 1,
              },
            ]]
          }
          if (q.includes('FROM product_images')) return [[]]
          return [[]]
        },
      }
    }

    const with026 = await loadHydratedCart(makeCartPool({ has026: true }), 1)
    expect(with026.summary.subtotalPaise).toBe(700000)
    expect(with026.summary.indicativeTotalPaise).toBe(700000)
    expect(with026.summary.totalLines).toBe(2)
    expect(with026.summary.totalQuantity).toBe(3)
    expect(with026.sellerGroups[0]).toMatchObject({
      sellerId: 10,
      storeName: 'GreenWatt Store',
      sellerStoreSlug: 'greenwatt-store',
      sellerRatingAvg: 4.6,
      sellerRatingCount: 23,
      sellerSubtotalPaise: 200000,
    })
    expect(with026.sellerGroups[1]).toMatchObject({
      sellerId: 11,
      storeName: 'NewSolar Store',
      sellerStoreSlug: 'newsolar-store',
      sellerRatingAvg: null,
      sellerRatingCount: 2,
      sellerSubtotalPaise: 500000,
    })

    const without026 = await loadHydratedCart(makeCartPool({ has026: false }), 1)
    expect(without026.summary.indicativeTotalPaise).toBe(700000)
    expect(without026.sellerGroups[0].sellerRatingAvg).toBeNull()
    expect(without026.sellerGroups[0].sellerRatingCount).toBe(0)
    expect(without026.sellerGroups[0].sellerStoreSlug).toBe('greenwatt-store')
  })
})
