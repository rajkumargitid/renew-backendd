import crypto from 'node:crypto'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import express from 'express'
import cookieParser from 'cookie-parser'
import { createApp } from '../../src/app.js'
import { errorHandler, notFound } from '../../src/middleware/error-handler.js'
import { SESSION_COOKIE_NAME } from '../../src/modules/auth/session.js'
import { createSellerReviewsRouter } from '../../src/modules/seller-reviews/seller-reviews.routes.js'

const ORIGIN = 'http://127.0.0.1:5173'
const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

const BUYER_TOKEN = '1'.repeat(64)
const SELLER1_TOKEN = '2'.repeat(64)
const SELLER2_TOKEN = '3'.repeat(64)
const PENDING_SELLER_TOKEN = '4'.repeat(64)

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

function makeSellerMockPool({ has026 = true, failNotification = false, failAuditInsert = false } = {}) {
  const users = new Map([
    [101, { id: 101, role: 'buyer', status: 'active', full_name: 'Asha Bhosle', email: 'asha@secret.in', phone: '9876543210' }],
    [201, { id: 201, role: 'seller', status: 'active', full_name: 'Vikram Seller', email: 'vikram@secret.in', phone: '9999999999' }],
    [202, { id: 202, role: 'seller', status: 'active', full_name: 'Other Seller', email: 'other@secret.in', phone: '8888888888' }],
    [203, { id: 203, role: 'seller', status: 'active', full_name: 'Pending Seller', email: 'pending@secret.in', phone: '7777777777' }],
  ])

  const sessions = new Map([
    [hashToken(BUYER_TOKEN), { id: 1, user_id: 101, session_version: 1, role: 'buyer', status: 'active' }],
    [hashToken(SELLER1_TOKEN), { id: 2, user_id: 201, session_version: 1, role: 'seller', status: 'active' }],
    [hashToken(SELLER2_TOKEN), { id: 3, user_id: 202, session_version: 1, role: 'seller', status: 'active' }],
    [hashToken(PENDING_SELLER_TOKEN), { id: 4, user_id: 203, session_version: 1, role: 'seller', status: 'active' }],
  ])

  const sellerProfiles = new Map([
    [201, { id: 10, user_id: 201, store_name: 'GreenWatt Store', store_slug: 'greenwatt-store', kyc_status: 'approved' }],
    [202, { id: 11, user_id: 202, store_name: 'SunGrid Store', store_slug: 'sungrid-store', kyc_status: 'approved' }],
    [203, { id: 12, user_id: 203, store_name: 'Pending Store', store_slug: 'pending-store', kyc_status: 'submitted' }],
  ])

  const reviews = new Map([
    [
      501,
      {
        id: 501,
        seller_id: 10,
        buyer_id: 101,
        seller_order_id: 301,
        order_id: 901,
        rating: 5,
        comment: 'Fast delivery and clean packaging',
        status: 'published',
        deleted_at: null,
        edited_at: null,
        created_at: new Date('2026-12-20T10:00:00.000Z'),
      },
    ],
    [
      502,
      {
        id: 502,
        seller_id: 10,
        buyer_id: 101,
        seller_order_id: 302,
        order_id: 902,
        rating: 2,
        comment: 'Delayed dispatch',
        status: 'published',
        deleted_at: null,
        edited_at: null,
        created_at: new Date('2026-12-21T10:00:00.000Z'),
      },
    ],
    [
      503,
      {
        id: 503,
        seller_id: 11,
        buyer_id: 101,
        seller_order_id: 303,
        order_id: 903,
        rating: 4,
        comment: 'Other seller review',
        status: 'published',
        deleted_at: null,
        edited_at: null,
        created_at: new Date('2026-12-21T12:00:00.000Z'),
      },
    ],
    [
      504,
      {
        id: 504,
        seller_id: 10,
        buyer_id: 101,
        seller_order_id: 304,
        order_id: 904,
        rating: 1,
        comment: 'Hidden review',
        status: 'hidden',
        deleted_at: null,
        edited_at: null,
        created_at: new Date('2026-12-21T13:00:00.000Z'),
      },
    ],
    [
      505,
      {
        id: 505,
        seller_id: 10,
        buyer_id: 101,
        seller_order_id: 305,
        order_id: 905,
        rating: 1,
        comment: 'Deleted review',
        status: 'published',
        deleted_at: new Date('2026-12-21T14:00:00.000Z'),
        edited_at: null,
        created_at: new Date('2026-12-21T13:30:00.000Z'),
      },
    ],
  ])

  const responses = new Map()
  const reports = new Map()
  const moderationEvents = []
  const notifications = []
  let nextResponseId = 1
  let nextReportId = 1

  async function handleQuery(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim()

    if (q.startsWith('SELECT s.id AS sessionId')) {
      const s = sessions.get(params[0])
      if (!s) return [[]]
      const u = users.get(s.user_id)
      const sp = sellerProfiles.get(s.user_id)
      return [[{
        sessionId: s.id,
        userId: u.id,
        sessionVersion: s.session_version,
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
        role: u.role,
        userStatus: u.status,
        fullName: u.full_name,
        email: u.email,
        emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
        mustChangePassword: 0,
        session_version: 1,
        sellerProfileId: sp?.id || null,
        kycStatus: sp?.kyc_status || null,
        storeName: sp?.store_name || null,
      }]]
    }

    if (q.includes('FROM information_schema.TABLES') && q.includes('seller_reviews')) {
      if (!has026) return [[]]
      return [[
        { tableName: 'seller_reviews' },
        { tableName: 'seller_review_responses' },
        { tableName: 'seller_review_moderation_events' },
      ]]
    }

    if (q.includes('FROM information_schema.COLUMNS') && q.includes('rating_avg')) {
      if (!has026) return [[]]
      return [[{ col: 'rating_avg' }, { col: 'rating_count' }]]
    }

    if (q.includes('SUM(CASE WHEN sr.rating = 5')) {
      const sellerId = Number(params[0])
      const list = [...reviews.values()].filter((r) => r.seller_id === sellerId && r.status === 'published' && !r.deleted_at)
      const totalCount = list.length
      const ratingAvg = totalCount ? Number((list.reduce((a, b) => a + b.rating, 0) / totalCount).toFixed(2)) : 0
      const unrepliedCount = list.filter((r) => ![...responses.values()].some((resp) => resp.seller_review_id === r.id)).length
      return [[{
        totalCount,
        ratingAvg,
        r5: list.filter((r) => r.rating === 5).length,
        r4: list.filter((r) => r.rating === 4).length,
        r3: list.filter((r) => r.rating === 3).length,
        r2: list.filter((r) => r.rating === 2).length,
        r1: list.filter((r) => r.rating === 1).length,
        unrepliedCount,
      }]]
    }

    if (q.startsWith('SELECT COUNT(*) AS total FROM seller_reviews sr')) {
      const sellerId = Number(params[0])
      let list = [...reviews.values()].filter((r) => r.seller_id === sellerId && r.status === 'published' && !r.deleted_at)
      if (q.includes('sr.rating = ?') && params[1] != null) list = list.filter((r) => r.rating === Number(params[1]))
      if (q.includes('srr.id IS NOT NULL')) list = list.filter((r) => [...responses.values()].some((resp) => resp.seller_review_id === r.id))
      if (q.includes('srr.id IS NULL')) list = list.filter((r) => ![...responses.values()].some((resp) => resp.seller_review_id === r.id))
      return [[{ total: list.length }]]
    }

    if (q.includes('u.full_name AS buyerFullName') && q.includes('FROM seller_reviews sr')) {
      const userId = Number(params[0])
      const sellerId = Number(params[1])
      let list = [...reviews.values()].filter((r) => r.seller_id === sellerId && r.status === 'published' && !r.deleted_at)
      if (q.includes('sr.rating = ?') && params[2] != null) list = list.filter((r) => r.rating === Number(params[2]))
      if (q.includes('srr.id IS NOT NULL')) list = list.filter((r) => [...responses.values()].some((resp) => resp.seller_review_id === r.id))
      if (q.includes('srr.id IS NULL')) list = list.filter((r) => ![...responses.values()].some((resp) => resp.seller_review_id === r.id))
      return [
        list.map((r) => {
          const u = users.get(r.buyer_id)
          const resp = [...responses.values()].find((x) => x.seller_review_id === r.id)
          const rep = [...reports.values()].find((x) => x.seller_review_id === r.id && x.reporter_user_id === userId)
          return {
            id: r.id,
            rating: r.rating,
            comment: r.comment,
            status: r.status,
            editedAt: r.edited_at,
            createdAt: r.created_at,
            buyerFullName: u?.full_name || '',
            responseId: resp?.id || null,
            responseBody: resp?.response_text || null,
            responseStatus: resp?.status || null,
            responseEditedAt: resp && resp.updated_at > resp.created_at ? resp.updated_at : null,
            responseCreatedAt: resp?.created_at || null,
            reportId: rep?.id || null,
            reportReason: rep?.reason || null,
            reportStatus: rep?.status || null,
            reportCreatedAt: rep?.created_at || null,
          }
        }),
      ]
    }

    if (q.includes('FROM seller_reviews sr INNER JOIN seller_profiles sp ON sp.id = sr.seller_id WHERE sr.id = ? AND sr.seller_id = ?')) {
      const reviewId = Number(params[0])
      const sellerId = Number(params[1])
      const r = reviews.get(reviewId)
      if (!r || r.seller_id !== sellerId || r.status !== 'published' || r.deleted_at) return [[]]
      const sp = [...sellerProfiles.values()].find((p) => p.id === sellerId)
      return [[{ id: r.id, sellerId: r.seller_id, buyerId: r.buyer_id, rating: r.rating, status: r.status, deletedAt: r.deleted_at, storeName: sp?.store_name }]]
    }

    if (q.includes('SUM(CASE WHEN rating = 5')) {
      const sellerId = Number(params[0])
      const list = [...reviews.values()].filter((r) => r.seller_id === sellerId && r.status === 'published' && !r.deleted_at)
      const ratingCount = list.length
      const ratingAvg = ratingCount ? Number((list.reduce((a, b) => a + b.rating, 0) / ratingCount).toFixed(2)) : 0
      return [[{
        ratingCount,
        ratingAvg,
        rating5: list.filter((r) => r.rating === 5).length,
        rating4: list.filter((r) => r.rating === 4).length,
        rating3: list.filter((r) => r.rating === 3).length,
        rating2: list.filter((r) => r.rating === 2).length,
        rating1: list.filter((r) => r.rating === 1).length,
      }]]
    }

    if (q.includes('FROM seller_profiles sp') && q.includes('WHERE sp.store_slug = ?')) {
      const slug = params[0]
      const sp = [...sellerProfiles.values()].find((p) => p.store_slug === slug && p.kyc_status === 'approved')
      if (!sp) return [[]]
      const list = [...reviews.values()].filter((r) => r.seller_id === sp.id && r.status === 'published' && !r.deleted_at)
      const count = list.length
      const avg = count ? Number((list.reduce((a, b) => a + b.rating, 0) / count).toFixed(2)) : 0
      return [[{
        id: sp.id,
        storeName: sp.store_name,
        storeSlug: sp.store_slug,
        stateCode: 'MH',
        serviceRegion: 'West India',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        ratingAvg: avg,
        ratingCount: count,
      }]]
    }

    if (q.includes('FROM seller_review_responses WHERE seller_review_id = ?')) {
      const reviewId = Number(params[0])
      const resp = [...responses.values()].find((x) => x.seller_review_id === reviewId)
      if (!resp) return [[]]
      return [[{
        id: resp.id,
        sellerReviewId: resp.seller_review_id,
        sellerId: resp.seller_id,
        responderUserId: resp.responder_user_id,
        body: resp.response_text,
        status: resp.status,
        editedAt: resp.updated_at > resp.created_at ? resp.updated_at : null,
        createdAt: resp.created_at,
      }]]
    }

    if (q.startsWith('INSERT INTO seller_review_responses')) {
      const [reviewId, sellerId, responderUserId, responseText] = params
      const dup = [...responses.values()].find((x) => x.seller_review_id === Number(reviewId))
      if (dup) {
        const err = new Error('Duplicate entry')
        err.code = 'ER_DUP_ENTRY'
        throw err
      }
      const id = nextResponseId++
      const now = new Date()
      responses.set(id, {
        id,
        seller_review_id: Number(reviewId),
        seller_id: Number(sellerId),
        responder_user_id: Number(responderUserId),
        response_text: responseText,
        status: 'published',
        created_at: now,
        updated_at: now,
      })
      return [{ insertId: id }]
    }

    if (q.startsWith('UPDATE seller_review_responses SET response_text = ?')) {
      const [responseText, responseId, sellerId] = params
      const resp = responses.get(Number(responseId))
      if (resp && resp.seller_id === Number(sellerId) && resp.status === 'published') {
        resp.response_text = responseText
        resp.updated_at = new Date(Date.now() + 10)
      }
      return [{ affectedRows: resp ? 1 : 0 }]
    }

    if (q.includes('FROM seller_review_responses WHERE id = ?')) {
      const resp = responses.get(Number(params[0]))
      if (!resp) return [[]]
      return [[{
        id: resp.id,
        body: resp.response_text,
        status: resp.status,
        editedAt: resp.updated_at > resp.created_at ? resp.updated_at : null,
        createdAt: resp.created_at,
      }]]
    }

    if (q.startsWith('INSERT INTO seller_review_reports')) {
      const [reviewId, reporterUserId, reason, details] = params
      const dup = [...reports.values()].find(
        (x) => x.seller_review_id === Number(reviewId) && x.reporter_user_id === Number(reporterUserId),
      )
      if (dup) {
        const err = new Error('Duplicate entry')
        err.code = 'ER_DUP_ENTRY'
        throw err
      }
      const id = nextReportId++
      reports.set(id, {
        id,
        seller_review_id: Number(reviewId),
        reporter_user_id: Number(reporterUserId),
        reason,
        details,
        status: 'open',
        created_at: new Date(),
      })
      return [{ insertId: id }]
    }

    if (q.includes('FROM seller_review_reports WHERE id = ?')) {
      const rep = reports.get(Number(params[0]))
      if (!rep) return [[]]
      return [[{ id: rep.id, reason: rep.reason, status: rep.status, createdAt: rep.created_at }]]
    }

    if (q.startsWith('INSERT INTO seller_review_moderation_events')) {
      if (failAuditInsert) {
        throw new Error('Simulated audit insert failure')
      }
      const actionMatch = q.match(/'(seller_reply_created|seller_reply_edited|seller_reported)'/)
      moderationEvents.push({
        reviewId: params[0],
        actorId: params[1],
        action: actionMatch?.[1] || 'unknown',
        note: params[2] ?? null,
      })
      return [{ insertId: moderationEvents.length }]
    }

    if (q.startsWith('INSERT INTO notifications')) {
      if (failNotification) throw new Error('Simulated notification failure')
      notifications.push({ userId: params[0], type: params[1], title: params[2], body: params[3] })
      return [{ insertId: notifications.length }]
    }

    return [[]]
  }

  return {
    _state: { responses, reports, moderationEvents, notifications },
    query: (sql, params) => handleQuery(sql, params),
    execute: (sql, params) => handleQuery(sql, params),
    getConnection: async () => {
      let respSnapshot = null
      let repSnapshot = null
      let modLen = 0
      return {
        beginTransaction: async () => {
          respSnapshot = new Map([...responses.entries()].map(([k, v]) => [k, { ...v }]))
          repSnapshot = new Map([...reports.entries()].map(([k, v]) => [k, { ...v }]))
          modLen = moderationEvents.length
        },
        commit: async () => {},
        rollback: async () => {
          if (respSnapshot) {
            responses.clear()
            for (const [k, v] of respSnapshot) responses.set(k, v)
          }
          if (repSnapshot) {
            reports.clear()
            for (const [k, v] of repSnapshot) reports.set(k, v)
          }
          moderationEvents.length = modLen
        },
        release: () => {},
        query: (sql, params) => handleQuery(sql, params),
        execute: (sql, params) => handleQuery(sql, params),
      }
    },
  }
}

function buildApp(pool) {
  return createApp({
    pool,
    logger: quietLogger,
    env: { CORS_ORIGIN: ORIGIN, NODE_ENV: 'test' },
  })
}

describe('Phase D17.3 Seller Reviews Portal API (Part B)', () => {
  it('enforces auth, seller role, and approved KYC status on seller review endpoints', async () => {
    const pool = makeSellerMockPool()
    const app = buildApp(pool)

    const unauth = await request(app).get('/api/v1/seller/reviews')
    expect(unauth.status).toBe(401)

    const buyer = await request(app)
      .get('/api/v1/seller/reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER_TOKEN}`)
    expect(buyer.status).toBe(403)

    const pendingSeller = await request(app)
      .get('/api/v1/seller/reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${PENDING_SELLER_TOKEN}`)
    expect(pendingSeller.status).toBe(403)
  })

  it('lists seller reviews with summary, distribution, filters, and zero buyer PII', async () => {
    const pool = makeSellerMockPool()
    const app = buildApp(pool)

    const res = await request(app)
      .get('/api/v1/seller/reviews?rating=5')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)

    expect(res.status).toBe(200)
    expect(res.body.data.summary.ratingCount).toBe(2)
    expect(res.body.data.summary.ratingAvg).toBe(3.5)
    expect(res.body.data.summary.unrepliedCount).toBe(2)
    expect(res.body.data.items).toHaveLength(1)
    expect(res.body.data.items[0].reviewerLabel).toBe('Verified buyer - Asha B.')

    const raw = JSON.stringify(res.body)
    expect(raw).not.toContain('asha@secret.in')
    expect(raw).not.toContain('9876543210')
    expect(raw).not.toContain('sellerOrderId')
    expect(raw).not.toContain('buyerId')
    expect(raw).not.toContain('buyerFullName')
    expect(raw).not.toContain('Asha Bhosle')
    expect(raw).not.toContain('Bhosle')
  })

  it('creates, edits (within 24h), and prevents duplicate replies while notifying buyer non-fatally', async () => {
    const pool = makeSellerMockPool({ failNotification: true })
    const app = buildApp(pool)

    const created = await request(app)
      .post('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Thank you for choosing GreenWatt!' })

    expect(created.status).toBe(201)
    expect(created.body.data.response.body).toBe('Thank you for choosing GreenWatt!')
    expect(created.body.data.response.canEdit).toBe(true)

    const dup = await request(app)
      .post('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Second reply' })
    expect(dup.status).toBe(409)

    const edited = await request(app)
      .patch('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Updated thank-you note.' })
    expect(edited.status).toBe(200)
    expect(edited.body.data.response.body).toBe('Updated thank-you note.')

    // Expire the 24h window and verify 403
    const stored = pool._state.responses.get(1)
    stored.created_at = new Date(Date.now() - 25 * 60 * 60 * 1000)
    const expired = await request(app)
      .patch('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Too late edit' })
    expect(expired.status).toBe(403)
    expect(expired.body.error.code).toBe('edit_window_expired')
    expect(pool._state.moderationEvents.map((e) => e.action)).toEqual([
      'seller_reply_created',
      'seller_reply_edited',
    ])
  })

  it('blocks replies on hidden/deleted reviews, blocks editing hidden replies, blocks seller review edit/delete routes, and keeps aggregates intact on report', async () => {
    const pool = makeSellerMockPool()
    const app = buildApp(pool)

    // Hidden review (504) -> 404
    const hiddenRes = await request(app)
      .post('/api/v1/seller/reviews/504/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Cannot reply to hidden' })
    expect(hiddenRes.status).toBe(404)

    // Deleted review (505) -> 404
    const deletedRes = await request(app)
      .post('/api/v1/seller/reviews/505/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Cannot reply to deleted' })
    expect(deletedRes.status).toBe(404)

    // Seller cannot edit, hide, or delete buyer reviews (no such routes)
    const editReview = await request(app)
      .patch('/api/v1/seller/reviews/501')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ rating: 5 })
    expect(editReview.status).toBe(404)

    const deleteReview = await request(app)
      .delete('/api/v1/seller/reviews/501')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
    expect(deleteReview.status).toBe(404)

    // Hidden reply cannot be edited (403) or republished (422 strict schema)
    await request(app)
      .post('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Initial reply' })
      .expect(201)
    pool._state.responses.get(1).status = 'hidden'
    const editHidden = await request(app)
      .patch('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Trying to edit hidden reply' })
    expect(editHidden.status).toBe(403)
    expect(editHidden.body.error.code).toBe('response_not_editable')

    const republishAttempt = await request(app)
      .patch('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Trying to republish', status: 'published' })
    expect(republishAttempt.status).toBe(422)

    // Reporting a review does not hide it or change rating summary
    await request(app)
      .post('/api/v1/seller/reviews/502/report')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ reason: 'false_claim' })
      .expect(201)

    const afterReport = await request(app)
      .get('/api/v1/seller/reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
    expect(afterReport.status).toBe(200)
    expect(afterReport.body.data.summary.ratingCount).toBe(2)
    expect(afterReport.body.data.summary.ratingAvg).toBe(3.5)
    expect(afterReport.body.data.items.find((i) => i.id === 502)?.status).toBe('published')
    expect(pool._state.moderationEvents.some((e) => e.action === 'seller_reported')).toBe(true)
  })

  it('shows true summary below 3 reviews while public DTO hides average below threshold, and handles missing 026 tables gracefully', async () => {
    const pool = makeSellerMockPool()
    const app = buildApp(pool)

    const sellerSummaryRes = await request(app)
      .get('/api/v1/seller/reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
    expect(sellerSummaryRes.status).toBe(200)
    expect(sellerSummaryRes.body.data.summary.ratingCount).toBe(2)
    expect(sellerSummaryRes.body.data.summary.ratingAvg).toBe(3.5)

    const publicRes = await request(app).get('/api/v1/catalog/sellers/greenwatt-store')
    expect(publicRes.status).toBe(200)
    expect(publicRes.body.data.ratingCount).toBe(2)
    expect(publicRes.body.data.ratingAvg).toBeNull()

    const missingPool = makeSellerMockPool({ has026: false })
    const missingApp = buildApp(missingPool)
    const missingList = await request(missingApp)
      .get('/api/v1/seller/reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
    expect(missingList.status).toBe(200)
    expect(missingList.body.data.tableAvailable).toBe(false)
    expect(missingList.body.data.items).toEqual([])
    expect(missingList.body.data.summary.ratingCount).toBe(0)

    const missingWrite = await request(missingApp)
      .post('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Should return 503' })
    expect(missingWrite.status).toBe(503)
  })

  it('rolls back reply and skips buyer notification when audit insert fails, and enforces per-user rate limit on write routes', async () => {
    const failTxPool = makeSellerMockPool({ failAuditInsert: true })
    const failTxApp = buildApp(failTxPool)

    const failedRes = await request(failTxApp)
      .post('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Rollback me' })
    expect(failedRes.status).toBe(500)
    expect(failTxPool._state.responses.size).toBe(0)
    expect(failTxPool._state.moderationEvents).toHaveLength(0)
    expect(failTxPool._state.notifications).toHaveLength(0)

    // Per-user rate limiter keyed by authenticated userId
    const rlPool = makeSellerMockPool()
    const rlApp = express()
    rlApp.use(cookieParser())
    rlApp.use(express.json())
    rlApp.use('/api/v1', createSellerReviewsRouter(rlPool, { logger: quietLogger, reviewWriteLimiterOptions: { maxRequests: 1, windowMs: 60_000, skipInTest: false } }))
    rlApp.use(notFound)
    rlApp.use(errorHandler)

    const first = await request(rlApp)
      .post('/api/v1/seller/reviews/501/response')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'First write' })
    expect(first.status).toBe(201)

    const second = await request(rlApp)
      .post('/api/v1/seller/reviews/502/report')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ reason: 'spam' })
    expect(second.status).toBe(429)

    // Different seller user is NOT blocked by Seller 1's rate limit
    const otherSeller = await request(rlApp)
      .post('/api/v1/seller/reviews/503/response')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER2_TOKEN}`)
      .send({ body: 'Seller 2 unaffected' })
    expect(otherSeller.status).toBe(201)
  })

  it('prevents IDOR across sellers with 404, rejects HTML, and handles report + duplicate 409', async () => {
    const pool = makeSellerMockPool()
    const app = buildApp(pool)

    // Seller 1 trying to reply to Seller 2's review (503) -> 404
    const idorReply = await request(app)
      .post('/api/v1/seller/reviews/503/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: 'Not mine' })
    expect(idorReply.status).toBe(404)

    // HTML rejected -> 422
    const htmlReply = await request(app)
      .post('/api/v1/seller/reviews/501/response')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ body: '<script>alert(1)</script>' })
    expect(htmlReply.status).toBe(422)

    // Report review 502 -> 201, duplicate -> 409
    const report = await request(app)
      .post('/api/v1/seller/reviews/502/report')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ reason: 'false_claim', details: 'Courier delivered on time.' })
    expect(report.status).toBe(201)
    expect(report.body.data.report.status).toBe('open')

    const dupReport = await request(app)
      .post('/api/v1/seller/reviews/502/report')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER1_TOKEN}`)
      .send({ reason: 'spam' })
    expect(dupReport.status).toBe(409)
  })
})
