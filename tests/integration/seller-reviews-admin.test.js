import crypto from 'node:crypto'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { SESSION_COOKIE_NAME } from '../../src/modules/auth/session.js'

const ORIGIN = 'http://127.0.0.1:5173'
const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

const ADMIN_TOKEN = '9'.repeat(64)
const BUYER_TOKEN = '8'.repeat(64)
const SELLER_TOKEN = '7'.repeat(64)

function hashToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex')
}

function makeAdminMockPool({ has026 = true, failNotification = false, failEventInsert = false } = {}) {
  const users = new Map([
    [1, { id: 1, role: 'admin', status: 'active', full_name: 'Super Admin', email: 'admin@secret.in', phone: '9000000001' }],
    [101, { id: 101, role: 'buyer', status: 'active', full_name: 'Asha Bhosle', email: 'asha@secret.in', phone: '9876543210' }],
    [201, { id: 201, role: 'seller', status: 'active', full_name: 'Vikram Seller', email: 'vikram@secret.in', phone: '9999999999' }],
  ])

  const sessions = new Map([
    [hashToken(ADMIN_TOKEN), { id: 1, user_id: 1, session_version: 1 }],
    [hashToken(BUYER_TOKEN), { id: 2, user_id: 101, session_version: 1 }],
    [hashToken(SELLER_TOKEN), { id: 3, user_id: 201, session_version: 1 }],
  ])

  const sellerProfiles = new Map([
    [10, { id: 10, user_id: 201, store_name: 'GreenWatt Store', store_slug: 'greenwatt-store', kyc_status: 'approved', rating_avg: 3.5, rating_count: 2 }],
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
        comment: 'Great solar panel',
        status: 'published',
        moderation_note: null,
        moderated_by: null,
        moderated_at: null,
        deleted_at: null,
        deleted_by: null,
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
        comment: 'Abusive delay claim',
        status: 'published',
        moderation_note: null,
        moderated_by: null,
        moderated_at: null,
        deleted_at: null,
        deleted_by: null,
        edited_at: null,
        created_at: new Date('2026-12-21T10:00:00.000Z'),
      },
    ],
  ])

  const responses = new Map([
    [
      701,
      {
        id: 701,
        seller_review_id: 501,
        seller_id: 10,
        responder_user_id: 201,
        response_text: 'Thank you!',
        status: 'published',
        hidden_reason: null,
        hidden_by: null,
        hidden_at: null,
        created_at: new Date('2026-12-20T12:00:00.000Z'),
        updated_at: new Date('2026-12-20T12:00:00.000Z'),
      },
    ],
  ])

  const reports = new Map([
    [
      801,
      {
        id: 801,
        seller_review_id: 502,
        reporter_user_id: 201,
        reason: 'false_claim',
        details: 'Delivered on schedule',
        status: 'open',
        reviewed_by: null,
        reviewed_at: null,
        resolution_note: null,
        created_at: new Date('2026-12-21T11:00:00.000Z'),
      },
    ],
  ])

  const moderationEvents = []
  const auditLogs = []
  const notifications = []
  const lockSequence = []

  async function handleQuery(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim()

    if (q.startsWith('SELECT s.id AS sessionId')) {
      const s = sessions.get(params[0])
      if (!s) return [[]]
      const u = users.get(s.user_id)
      const sp = [...sellerProfiles.values()].find((p) => p.user_id === u.id)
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

    if (q.startsWith('SELECT COUNT(*) AS total FROM seller_reviews sr')) {
      let list = [...reviews.values()]
      if (q.includes('sr.status = ?')) list = list.filter((r) => r.status === params[0])
      if (q.includes('EXISTS (SELECT 1 FROM seller_review_reports')) {
        list = list.filter((r) => [...reports.values()].some((rep) => rep.seller_review_id === r.id && rep.status === 'open'))
      }
      return [[{ total: list.length }]]
    }

    if (q.includes('COUNT(rep.id) AS reportCount') && q.includes('FROM seller_reviews sr')) {
      let list = [...reviews.values()]
      if (q.includes('sr.status = ?')) list = list.filter((r) => r.status === params[0])
      if (q.includes('EXISTS (SELECT 1 FROM seller_review_reports')) {
        list = list.filter((r) => [...reports.values()].some((rep) => rep.seller_review_id === r.id && rep.status === 'open'))
      }
      return [
        list.map((r) => {
          const sp = sellerProfiles.get(r.seller_id)
          const bu = users.get(r.buyer_id)
          const resp = [...responses.values()].find((x) => x.seller_review_id === r.id)
          const reps = [...reports.values()].filter((x) => x.seller_review_id === r.id)
          return {
            id: r.id,
            sellerId: r.seller_id,
            rating: r.rating,
            comment: r.comment,
            status: r.status,
            moderationNote: r.moderation_note,
            moderatedBy: r.moderated_by,
            moderatedAt: r.moderated_at,
            deletedAt: r.deleted_at,
            editedAt: r.edited_at,
            createdAt: r.created_at,
            storeName: sp.store_name,
            storeSlug: sp.store_slug,
            buyerFullName: bu.full_name,
            responseId: resp?.id || null,
            responseBody: resp?.response_text || null,
            responseStatus: resp?.status || null,
            responseHiddenReason: resp?.hidden_reason || null,
            responseCreatedAt: resp?.created_at || null,
            reportCount: reps.length,
            openReportCount: reps.filter((x) => x.status === 'open').length,
          }
        }),
      ]
    }

    if (q === 'SELECT seller_id AS sellerId FROM seller_reviews WHERE id = ? LIMIT 1') {
      const r = reviews.get(Number(params[0]))
      return [r ? [{ sellerId: r.seller_id }] : []]
    }

    if (q.includes('FROM seller_profiles WHERE id = ? FOR UPDATE')) {
      lockSequence.push('seller_profiles')
      const sp = sellerProfiles.get(Number(params[0]))
      return [sp ? [{ id: sp.id, sellerUserId: sp.user_id, storeName: sp.store_name }] : []]
    }

    if (q.includes('FROM seller_reviews WHERE id = ? FOR UPDATE')) {
      lockSequence.push('seller_reviews')
      const r = reviews.get(Number(params[0]))
      return [r ? [{ id: r.id, sellerId: r.seller_id, buyerId: r.buyer_id, status: r.status, deletedAt: r.deleted_at }] : []]
    }

    if (q.startsWith("UPDATE seller_reviews SET status = 'deleted'")) {
      const [deletedBy, note, modBy, id] = params
      const r = reviews.get(Number(id))
      if (r && r.status !== 'deleted' && !r.deleted_at) {
        r.status = 'deleted'
        r.deleted_at = new Date()
        r.deleted_by = deletedBy
        r.moderation_note = note
        r.moderated_by = modBy
        r.moderated_at = new Date()
      }
      return [{ affectedRows: r ? 1 : 0 }]
    }

    if (q.startsWith('UPDATE seller_reviews SET status = ?')) {
      const [status, note, modBy, id] = params
      const r = reviews.get(Number(id))
      if (r && r.status !== 'deleted' && !r.deleted_at) {
        r.status = status
        r.moderation_note = note
        r.moderated_by = modBy
        r.moderated_at = new Date()
      }
      return [{ affectedRows: r ? 1 : 0 }]
    }

    if (q.includes('COALESCE(ROUND(AVG(rating), 2), 0.00) AS ratingAvg FROM seller_reviews')) {
      const sellerId = Number(params[0])
      const pub = [...reviews.values()].filter((r) => r.seller_id === sellerId && r.status === 'published' && !r.deleted_at)
      const count = pub.length
      const avg = count ? Number((pub.reduce((a, b) => a + b.rating, 0) / count).toFixed(2)) : 0
      return [[{ ratingCount: count, ratingAvg: avg }]]
    }

    if (q.startsWith('UPDATE seller_profiles SET rating_avg = ?, rating_count = ?')) {
      const [avg, count, sellerId] = params
      const sp = sellerProfiles.get(Number(sellerId))
      if (sp) {
        sp.rating_avg = avg
        sp.rating_count = count
      }
      return [{ affectedRows: sp ? 1 : 0 }]
    }

    if (q.includes('FROM seller_review_responses srr') && q.includes('FOR UPDATE')) {
      const resp = responses.get(Number(params[0]))
      if (!resp) return [[]]
      const sp = sellerProfiles.get(resp.seller_id)
      return [[{
        id: resp.id,
        sellerReviewId: resp.seller_review_id,
        sellerId: resp.seller_id,
        status: resp.status,
        sellerUserId: sp.user_id,
        storeName: sp.store_name,
      }]]
    }

    if (q.startsWith("UPDATE seller_review_responses SET status = 'hidden'")) {
      const [reason, hiddenBy, id] = params
      const resp = responses.get(Number(id))
      if (resp) {
        resp.status = 'hidden'
        resp.hidden_reason = reason
        resp.hidden_by = hiddenBy
        resp.hidden_at = new Date()
      }
      return [{ affectedRows: resp ? 1 : 0 }]
    }

    if (q.startsWith("UPDATE seller_review_responses SET status = 'published'")) {
      const resp = responses.get(Number(params[0]))
      if (resp) {
        resp.status = 'published'
        resp.hidden_reason = null
        resp.hidden_by = null
        resp.hidden_at = null
      }
      return [{ affectedRows: resp ? 1 : 0 }]
    }

    if (q.startsWith('SELECT COUNT(*) AS total FROM seller_review_reports rep')) {
      let list = [...reports.values()]
      if (q.includes('rep.status = ?')) list = list.filter((x) => x.status === params[0])
      return [[{ total: list.length }]]
    }

    if (q.includes('FROM seller_review_reports rep') && q.includes('ORDER BY')) {
      let list = [...reports.values()]
      if (q.includes('rep.status = ?')) list = list.filter((x) => x.status === params[0])
      return [
        list.map((rep) => {
          const sr = reviews.get(rep.seller_review_id)
          const sp = sellerProfiles.get(sr.seller_id)
          const bu = users.get(sr.buyer_id)
          return {
            id: rep.id,
            sellerReviewId: rep.seller_review_id,
            reporterUserId: rep.reporter_user_id,
            reason: rep.reason,
            details: rep.details,
            status: rep.status,
            resolutionNote: rep.resolution_note,
            reviewedAt: rep.reviewed_at,
            createdAt: rep.created_at,
            rating: sr.rating,
            comment: sr.comment,
            reviewStatus: sr.status,
            buyerFullName: bu.full_name,
            sellerId: sp.id,
            storeName: sp.store_name,
            storeSlug: sp.store_slug,
          }
        }),
      ]
    }

    if (q.includes('FROM seller_review_reports rep') && q.includes('FOR UPDATE')) {
      const rep = reports.get(Number(params[0]))
      if (!rep) return [[]]
      const sr = reviews.get(rep.seller_review_id)
      const sp = sellerProfiles.get(sr.seller_id)
      return [[{
        id: rep.id,
        sellerReviewId: rep.seller_review_id,
        reporterUserId: rep.reporter_user_id,
        status: rep.status,
        reviewStatus: sr.status,
        storeName: sp.store_name,
      }]]
    }

    if (q.startsWith('UPDATE seller_review_reports')) {
      const [status, reviewedBy, note, id] = params
      const rep = reports.get(Number(id))
      if (rep) {
        rep.status = status
        rep.reviewed_by = reviewedBy
        rep.reviewed_at = new Date()
        rep.resolution_note = note
      }
      return [{ affectedRows: rep ? 1 : 0 }]
    }

    if (q.startsWith('SELECT id FROM seller_reviews WHERE id = ? LIMIT 1')) {
      return [reviews.has(Number(params[0])) ? [{ id: Number(params[0]) }] : []]
    }

    if (q.includes('FROM seller_review_moderation_events WHERE seller_review_id = ?')) {
      const reviewId = Number(params[0])
      return [moderationEvents.filter((e) => Number(e.sellerReviewId) === reviewId).reverse()]
    }

    if (q.startsWith('INSERT INTO seller_review_moderation_events')) {
      if (failEventInsert) throw new Error('Simulated moderation event failure')
      moderationEvents.push({
        id: moderationEvents.length + 1,
        sellerReviewId: params[0],
        actorId: params[1],
        actorRole: 'admin',
        action: params[2],
        fromStatus: params[3],
        toStatus: params[4],
        note: params[5],
        createdAt: new Date(),
      })
      return [{ insertId: moderationEvents.length }]
    }

    if (q.startsWith('INSERT INTO audit_logs')) {
      auditLogs.push({ actorId: params[0], action: params[1], entityType: params[2], entityId: params[3] })
      return [{ insertId: auditLogs.length }]
    }

    if (q.startsWith('INSERT INTO notifications')) {
      if (failNotification) throw new Error('Simulated notification failure')
      notifications.push({ userId: params[0], type: params[1], title: params[2], body: params[3] })
      return [{ insertId: notifications.length }]
    }

    return [[]]
  }

  return {
    _state: { reviews, responses, reports, sellerProfiles, moderationEvents, auditLogs, notifications, lockSequence },
    query: (sql, params) => handleQuery(sql, params),
    execute: (sql, params) => handleQuery(sql, params),
    getConnection: async () => {
      let revSnap = null
      let respSnap = null
      let repSnap = null
      let spSnap = null
      let modLen = 0
      let auditLen = 0
      return {
        beginTransaction: async () => {
          revSnap = new Map([...reviews.entries()].map(([k, v]) => [k, { ...v }]))
          respSnap = new Map([...responses.entries()].map(([k, v]) => [k, { ...v }]))
          repSnap = new Map([...reports.entries()].map(([k, v]) => [k, { ...v }]))
          spSnap = new Map([...sellerProfiles.entries()].map(([k, v]) => [k, { ...v }]))
          modLen = moderationEvents.length
          auditLen = auditLogs.length
        },
        commit: async () => {},
        rollback: async () => {
          if (revSnap) { reviews.clear(); for (const [k, v] of revSnap) reviews.set(k, v) }
          if (respSnap) { responses.clear(); for (const [k, v] of respSnap) responses.set(k, v) }
          if (repSnap) { reports.clear(); for (const [k, v] of repSnap) reports.set(k, v) }
          if (spSnap) { sellerProfiles.clear(); for (const [k, v] of spSnap) sellerProfiles.set(k, v) }
          moderationEvents.length = modLen
          auditLogs.length = auditLen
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

describe('Phase D17.4 Admin Seller-Review Moderation API (Part A)', () => {
  it('enforces admin-only permissions (401 unauth, 403 buyer/seller) on all 6 admin endpoints', async () => {
    const app = buildApp(makeAdminMockPool())

    for (const [method, url] of [
      ['get', '/api/v1/admin/seller-reviews'],
      ['patch', '/api/v1/admin/seller-reviews/501/moderate'],
      ['get', '/api/v1/admin/seller-reviews/501/history'],
      ['patch', '/api/v1/admin/seller-review-responses/701/moderate'],
      ['get', '/api/v1/admin/seller-review-reports'],
      ['patch', '/api/v1/admin/seller-review-reports/801'],
    ]) {
      const unauth = await request(app)[method](url).set('Origin', ORIGIN)
      expect(unauth.status).toBe(401)

      const buyer = await request(app)[method](url).set('Origin', ORIGIN).set('Cookie', `${SESSION_COOKIE_NAME}=${BUYER_TOKEN}`)
      expect(buyer.status).toBe(403)

      const seller = await request(app)[method](url).set('Origin', ORIGIN).set('Cookie', `${SESSION_COOKIE_NAME}=${SELLER_TOKEN}`)
      expect(seller.status).toBe(403)
    }
  })

  it('lists seller reviews for admin with buyerFullName and zero email/phone', async () => {
    const app = buildApp(makeAdminMockPool())
    const res = await request(app)
      .get('/api/v1/admin/seller-reviews?onlyOpenReports=true')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)

    expect(res.status).toBe(200)
    expect(res.body.data.items).toHaveLength(1)
    expect(res.body.data.items[0].buyerFullName).toBe('Asha Bhosle')
    expect(res.body.data.items[0].openReportCount).toBe(1)

    const raw = JSON.stringify(res.body)
    expect(raw).not.toContain('asha@secret.in')
    expect(raw).not.toContain('9876543210')
  })

  it('moderates review (hide -> idempotent 409 -> restore -> delete -> non-restorable 409), enforces lock order, recomputes aggregates, and survives notification failure', async () => {
    const pool = makeAdminMockPool({ failNotification: true })
    const app = buildApp(pool)

    // Note required (>=3 chars) for hide
    const shortNote = await request(app)
      .patch('/api/v1/admin/seller-reviews/502/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'hidden', note: 'ab' })
    expect(shortNote.status).toBe(422)

    // Hide 502 -> recomputes aggregates to 1 review (rating 5.0)
    const hidden = await request(app)
      .patch('/api/v1/admin/seller-reviews/502/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'hidden', note: 'Disputed abusive claim' })
    expect(hidden.status).toBe(200)
    expect(hidden.body.data.aggregates).toEqual({ ratingAvg: 5, ratingCount: 1 })
    expect(pool._state.lockSequence.slice(0, 2)).toEqual(['seller_profiles', 'seller_reviews'])

    // Idempotent 409 with no duplicate event
    const eventsBefore = pool._state.moderationEvents.length
    const dupHide = await request(app)
      .patch('/api/v1/admin/seller-reviews/502/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'hidden', note: 'Duplicate hide' })
    expect(dupHide.status).toBe(409)
    expect(pool._state.moderationEvents.length).toBe(eventsBefore)

    // Restore 502 -> recomputes back to 2 reviews (avg 3.5)
    const restored = await request(app)
      .patch('/api/v1/admin/seller-reviews/502/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'published', note: 'Verified valid' })
    expect(restored.status).toBe(200)
    expect(restored.body.data.aggregates).toEqual({ ratingAvg: 3.5, ratingCount: 2 })

    // Delete 502 -> permanent, cannot be restored
    const deleted = await request(app)
      .patch('/api/v1/admin/seller-reviews/502/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'deleted', note: 'Confirmed spam' })
    expect(deleted.status).toBe(200)
    expect(deleted.body.data.aggregates).toEqual({ ratingAvg: 5, ratingCount: 1 })

    const restoreDeleted = await request(app)
      .patch('/api/v1/admin/seller-reviews/502/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'published', note: 'Try restore' })
    expect(restoreDeleted.status).toBe(409)
    expect(restoreDeleted.body.error.code).toBe('review_deleted')

    // History endpoint returns moderation events
    const history = await request(app)
      .get('/api/v1/admin/seller-reviews/502/history')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
    expect(history.status).toBe(200)
    expect(history.body.data.items.map((e) => e.action)).toEqual(['admin_deleted', 'admin_restored', 'admin_hidden'])
  })

  it('hides/restores seller response without changing rating aggregates, resolves report with hideReview in same tx, and rolls back on event failure', async () => {
    const pool = makeAdminMockPool()
    const app = buildApp(pool)

    const hideReply = await request(app)
      .patch('/api/v1/admin/seller-review-responses/701/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'hidden', reason: 'Unprofessional tone' })
    expect(hideReply.status).toBe(200)
    expect(pool._state.sellerProfiles.get(10).rating_count).toBe(2)

    const restoreReply = await request(app)
      .patch('/api/v1/admin/seller-review-responses/701/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'published', reason: 'Reviewed and cleared' })
    expect(restoreReply.status).toBe(200)

    // Resolve report 801 with hideReview: true in same transaction
    const reportsRes = await request(app)
      .get('/api/v1/admin/seller-review-reports?status=open')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
    expect(reportsRes.status).toBe(200)
    expect(reportsRes.body.data.items).toHaveLength(1)

    const resolveRes = await request(app)
      .patch('/api/v1/admin/seller-review-reports/801')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'reviewed', resolutionNote: 'Confirmed false claim', hideReview: true })
    expect(resolveRes.status).toBe(200)
    expect(resolveRes.body.data.moderatedReview.status).toBe('hidden')
    expect(resolveRes.body.data.moderatedReview.aggregates).toEqual({ ratingAvg: 5, ratingCount: 1 })
    expect(pool._state.notifications.some((n) => n.userId === 201 && n.type === 'seller_review_report_resolved')).toBe(true)

    // Transaction rollback when event insert fails
    const failPool = makeAdminMockPool({ failEventInsert: true })
    const failApp = buildApp(failPool)
    const failRes = await request(failApp)
      .patch('/api/v1/admin/seller-reviews/501/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'hidden', note: 'Should roll back' })
    expect(failRes.status).toBe(500)
    expect(failPool._state.reviews.get(501).status).toBe('published')
    expect(failPool._state.auditLogs).toHaveLength(0)
    expect(failPool._state.notifications).toHaveLength(0)

    // Graceful missing 026 handling
    const missingApp = buildApp(makeAdminMockPool({ has026: false }))
    const missingList = await request(missingApp)
      .get('/api/v1/admin/seller-reviews')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
    expect(missingList.status).toBe(200)
    expect(missingList.body.data.tableAvailable).toBe(false)

    const missingMod = await request(missingApp)
      .patch('/api/v1/admin/seller-reviews/501/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'hidden', note: 'Missing table' })
    expect(missingMod.status).toBe(503)
  })

  it('D17.6 rating accuracy: 5/4/3 -> avg 4.00 (count 3) -> hide 3 -> count 2, internal 4.50, public null -> restore -> 4.00 -> edit 3 to 5 -> 4.67', async () => {
    const pool = makeAdminMockPool()
    // Configure 3 published reviews for seller 10: Buyer A (5), Buyer B (4), Buyer C (3)
    pool._state.reviews.clear()
    pool._state.reviews.set(601, {
      id: 601,
      seller_id: 10,
      buyer_id: 101,
      seller_order_id: 401,
      order_id: 951,
      rating: 5,
      comment: 'Buyer A review',
      status: 'published',
      moderation_note: null,
      moderated_by: null,
      moderated_at: null,
      deleted_at: null,
      deleted_by: null,
      edited_at: null,
      created_at: new Date('2026-12-20T10:00:00.000Z'),
    })
    pool._state.reviews.set(602, {
      id: 602,
      seller_id: 10,
      buyer_id: 101,
      seller_order_id: 402,
      order_id: 952,
      rating: 4,
      comment: 'Buyer B review',
      status: 'published',
      moderation_note: null,
      moderated_by: null,
      moderated_at: null,
      deleted_at: null,
      deleted_by: null,
      edited_at: null,
      created_at: new Date('2026-12-20T11:00:00.000Z'),
    })
    pool._state.reviews.set(603, {
      id: 603,
      seller_id: 10,
      buyer_id: 101,
      seller_order_id: 403,
      order_id: 953,
      rating: 3,
      comment: 'Buyer C review',
      status: 'published',
      moderation_note: null,
      moderated_by: null,
      moderated_at: null,
      deleted_at: null,
      deleted_by: null,
      edited_at: null,
      created_at: new Date('2026-12-20T12:00:00.000Z'),
    })
    pool._state.sellerProfiles.get(10).rating_count = 3
    pool._state.sellerProfiles.get(10).rating_avg = 4.0

    const app = buildApp(pool)

    // 1. 3 published reviews (5, 4, 3): count = 3, avg = 4.00
    expect(pool._state.sellerProfiles.get(10).rating_count).toBe(3)
    expect(pool._state.sellerProfiles.get(10).rating_avg).toBe(4)

    // 2. Hide Buyer C (603) -> count = 2, internal avg = 4.50, public avg = null
    const hideC = await request(app)
      .patch('/api/v1/admin/seller-reviews/603/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'hidden', note: 'Temporary hold' })
    expect(hideC.status).toBe(200)
    expect(hideC.body.data.aggregates).toEqual({ ratingAvg: 4.5, ratingCount: 2 })

    // 3. Restore Buyer C (603) -> count = 3, avg = 4.00
    const restoreC = await request(app)
      .patch('/api/v1/admin/seller-reviews/603/moderate')
      .set('Origin', ORIGIN)
      .set('Cookie', `${SESSION_COOKIE_NAME}=${ADMIN_TOKEN}`)
      .send({ status: 'published', note: 'Cleared' })
    expect(restoreC.status).toBe(200)
    expect(restoreC.body.data.aggregates).toEqual({ ratingAvg: 4, ratingCount: 3 })

    // 4. Edit Buyer C from 3 to 5 -> count = 3, avg = 4.67 (via recomputeSellerRatingAggregates)
    pool._state.reviews.get(603).rating = 5
    const { recomputeSellerRatingAggregates } = await import('../../src/modules/seller-reviews/seller-reviews.repository.js')
    const conn = await pool.getConnection()
    const editedAgg = await recomputeSellerRatingAggregates(conn, 10)
    expect(editedAgg).toEqual({ ratingAvg: 4.67, ratingCount: 3 })
  })
})
