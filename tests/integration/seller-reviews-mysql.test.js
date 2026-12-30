import 'dotenv/config'
import mysql from 'mysql2/promise'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/app.js'
import { buildDbSecurityOptions } from '../../src/config/db-security.js'
import {
  createSellerResponseTx,
  createSellerReviewReportTx,
  createSellerReviewTx,
  listSellerReviewsForPortal,
  moderateSellerResponseTx,
  moderateSellerReviewTx,
  recomputeSellerRatingAggregates,
  resolveSellerReportTx,
  updateSellerResponseTx,
} from '../../src/modules/seller-reviews/seller-reviews.repository.js'

const TEST_DB_NAME = (process.env.TEST_DB_NAME || '').trim()
if (TEST_DB_NAME.toLowerCase() === 'aminoweb') {
  throw new Error('REFUSING TO RUN: TEST_DB_NAME must NOT target aminoweb. Configure aminoweb_test.')
}
const HAS_DEDICATED_TEST_DB = Boolean(TEST_DB_NAME)

describe.skipIf(!HAS_DEDICATED_TEST_DB)('D17.1 MySQL Seller Ratings & Reviews Integration', () => {
  let pool
  let app
  let sellerProfileId
  let buyerUserId
  let orderId1
  let orderId2
  let suborderId1
  let suborderId2

  beforeAll(async () => {
    pool = mysql.createPool({
      host: process.env.TEST_DB_HOST || process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.TEST_DB_PORT || process.env.DB_PORT || 3306),
      database: TEST_DB_NAME,
      user: process.env.TEST_DB_USER || process.env.DB_USER,
      password: process.env.TEST_DB_PASSWORD ?? process.env.DB_PASSWORD ?? '',
      charset: 'UTF8MB4_GENERAL_CI',
      decimalNumbers: true,
      ...buildDbSecurityOptions(process.env, { preferTestEnv: true }),
    })
    app = createApp({ pool, logger: { info: () => {}, warn: () => {}, error: () => {} } })

    const suffix = Date.now()
    const [bRes] = await pool.execute(
      `INSERT INTO users (email, password_hash, full_name, role, status, email_verified_at)
       VALUES (?, 'hash', 'Test Buyer', 'buyer', 'active', UTC_TIMESTAMP(3))`,
      [`sr-buyer-${suffix}@example.com`],
    )
    buyerUserId = bRes.insertId

    const [sUserRes] = await pool.execute(
      `INSERT INTO users (email, password_hash, full_name, role, status, email_verified_at)
       VALUES (?, 'hash', 'Test Seller', 'seller', 'active', UTC_TIMESTAMP(3))`,
      [`sr-seller-${suffix}@example.com`],
    )
    const [spRes] = await pool.execute(
      `INSERT INTO seller_profiles (user_id, store_name, store_slug, business_name, state_code, kyc_status)
       VALUES (?, 'Concurrent Solar', ?, 'Concurrent Solar Pvt Ltd', 'MH', 'approved')`,
      [sUserRes.insertId, `concurrent-solar-${suffix}`],
    )
    sellerProfileId = spRes.insertId

    const [o1] = await pool.execute(
      `INSERT INTO orders (order_no, buyer_id, idempotency_key, address_snapshot, item_subtotal_paise, grand_total_paise, payment_state)
       VALUES (?, ?, ?, '{}', 10000, 10000, 'paid')`,
      [`ORD-SR1-${suffix}`, buyerUserId, `idem-1-${suffix}`],
    )
    orderId1 = o1.insertId
    const [o2] = await pool.execute(
      `INSERT INTO orders (order_no, buyer_id, idempotency_key, address_snapshot, item_subtotal_paise, grand_total_paise, payment_state)
       VALUES (?, ?, ?, '{}', 10000, 10000, 'paid')`,
      [`ORD-SR2-${suffix}`, buyerUserId, `idem-2-${suffix}`],
    )
    orderId2 = o2.insertId

    const [so1] = await pool.execute(
      `INSERT INTO seller_orders (order_id, seller_id, suborder_no, status, item_subtotal_paise, commission_bps, commission_paise, seller_earning_paise)
       VALUES (?, ?, ?, 'delivered', 10000, 0, 0, 10000)`,
      [orderId1, sellerProfileId, `SUB-SR1-${suffix}`],
    )
    suborderId1 = so1.insertId

    const [so2] = await pool.execute(
      `INSERT INTO seller_orders (order_id, seller_id, suborder_no, status, item_subtotal_paise, commission_bps, commission_paise, seller_earning_paise)
       VALUES (?, ?, ?, 'delivered', 10000, 0, 0, 10000)`,
      [orderId2, sellerProfileId, `SUB-SR2-${suffix}`],
    )
    suborderId2 = so2.insertId
  })

  afterAll(async () => {
    if (pool) await pool.end()
  })

  it('recomputes rating_avg and rating_count accurately under concurrent transactions and enforces unique suborder', async () => {
    const [r1, r2] = await Promise.all([
      createSellerReviewTx(pool, {
        sellerId: sellerProfileId,
        buyerId: buyerUserId,
        sellerOrderId: suborderId1,
        orderId: orderId1,
        rating: 5,
        comment: 'First concurrent review',
      }),
      createSellerReviewTx(pool, {
        sellerId: sellerProfileId,
        buyerId: buyerUserId,
        sellerOrderId: suborderId2,
        orderId: orderId2,
        rating: 4,
        comment: 'Second concurrent review',
      }),
    ])
    expect(r1.reviewId).toBeGreaterThan(0)
    expect(r2.reviewId).toBeGreaterThan(0)

    const [[sp]] = await pool.query(`SELECT rating_avg AS ratingAvg, rating_count AS ratingCount FROM seller_profiles WHERE id = ?`, [sellerProfileId])
    expect(Number(sp.ratingCount)).toBe(2)
    expect(Number(sp.ratingAvg)).toBe(4.5)

    // Duplicate suborder rejected by uq_seller_reviews_suborder
    await expect(
      createSellerReviewTx(pool, {
        sellerId: sellerProfileId,
        buyerId: buyerUserId,
        sellerOrderId: suborderId1,
        orderId: orderId1,
        rating: 3,
        comment: 'Dup',
      }),
    ).rejects.toThrow()

    // Recompute helper works standalone inside transaction
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      const agg = await recomputeSellerRatingAggregates(conn, sellerProfileId)
      expect(agg).toEqual({ ratingAvg: 4.5, ratingCount: 2 })
      await conn.commit()
    } finally {
      conn.release()
    }

    // Non-approved seller returns 404
    await pool.execute(`UPDATE seller_profiles SET kyc_status = 'suspended' WHERE id = ?`, [sellerProfileId])
    const [[row]] = await pool.query(`SELECT store_slug AS slug FROM seller_profiles WHERE id = ?`, [sellerProfileId])
    const res = await request(app).get(`/api/v1/catalog/sellers/${row.slug}`)
    expect(res.status).toBe(404)
  })

  it('D17.3 seller response create/edit, report, duplicate constraints, and audit events execute cleanly against MySQL 026 schema', async () => {
    await pool.execute(`UPDATE seller_profiles SET kyc_status = 'approved' WHERE id = ?`, [sellerProfileId])
    const [[sellerRow]] = await pool.query(`SELECT user_id AS userId FROM seller_profiles WHERE id = ?`, [sellerProfileId])
    const sellerUserId = sellerRow.userId

    const initialList = await listSellerReviewsForPortal(pool, {
      sellerId: sellerProfileId,
      userId: sellerUserId,
      page: 1,
      pageSize: 10,
      replied: 'all',
      sort: 'newest',
    })
    expect(initialList.summary.ratingCount).toBe(2)
    expect(initialList.rows.length).toBe(2)
    const targetReviewId = initialList.rows[0].id

    const created = await createSellerResponseTx(pool, {
      reviewId: targetReviewId,
      sellerId: sellerProfileId,
      actorId: sellerUserId,
      body: 'Thank you for your order!',
    })
    expect(created.id).toBeGreaterThan(0)
    expect(created.body).toBe('Thank you for your order!')

    // Duplicate response rejected by uq_srr_review
    await expect(
      createSellerResponseTx(pool, {
        reviewId: targetReviewId,
        sellerId: sellerProfileId,
        actorId: sellerUserId,
        body: 'Duplicate reply',
      }),
    ).rejects.toThrow()

    const updated = await updateSellerResponseTx(pool, {
      responseId: created.id,
      reviewId: targetReviewId,
      sellerId: sellerProfileId,
      actorId: sellerUserId,
      body: 'Updated seller reply',
    })
    expect(updated.body).toBe('Updated seller reply')

    const report = await createSellerReviewReportTx(pool, {
      reviewId: targetReviewId,
      reporterUserId: sellerUserId,
      reason: 'false_claim',
      details: 'Verified delivery timestamp',
    })
    expect(report.status).toBe('open')

    // Duplicate report rejected by uq_sr_reports_review_reporter
    await expect(
      createSellerReviewReportTx(pool, {
        reviewId: targetReviewId,
        reporterUserId: sellerUserId,
        reason: 'spam',
        details: null,
      }),
    ).rejects.toThrow()

    const [events] = await pool.query(
      `SELECT action FROM seller_review_moderation_events WHERE seller_review_id = ? ORDER BY id ASC`,
      [targetReviewId],
    )
    expect(events.map((e) => e.action)).toEqual([
      'created',
      'seller_reply_created',
      'seller_reply_edited',
      'seller_reported',
    ])
  })

  it('D17.4 admin moderation, report resolution with hideReview, reply moderation, and non-restorable delete execute cleanly on MySQL', async () => {
    const [[adminRow]] = await pool.query(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)
    const adminId = adminRow?.id || buyerUserId

    const [repRows] = await pool.query(`SELECT id, seller_review_id AS reviewId FROM seller_review_reports WHERE status = 'open' LIMIT 1`)
    const reportId = repRows[0].id
    const targetReviewId = repRows[0].reviewId

    // Resolve report with hideReview: true in same transaction
    const resolved = await resolveSellerReportTx(pool, {
      adminUserId: adminId,
      reportId,
      status: 'reviewed',
      resolutionNote: 'MySQL verified hide',
      hideReview: true,
    })
    expect(resolved.moderatedReview.status).toBe('hidden')
    expect(resolved.moderatedReview.aggregates.ratingCount).toBe(1)

    // Restore review back to published
    const restored = await moderateSellerReviewTx(pool, {
      adminUserId: adminId,
      reviewId: targetReviewId,
      nextStatus: 'published',
      note: 'MySQL restore',
    })
    expect(restored.aggregates.ratingCount).toBe(2)

    // Hide and restore seller response without changing seller aggregates
    const [[respRow]] = await pool.query(`SELECT id FROM seller_review_responses WHERE seller_review_id = ? LIMIT 1`, [targetReviewId])
    const hiddenResp = await moderateSellerResponseTx(pool, {
      adminUserId: adminId,
      responseId: respRow.id,
      nextStatus: 'hidden',
      reason: 'MySQL hide reply',
    })
    expect(hiddenResp.status).toBe('hidden')

    // Delete review -> cannot be restored
    const deleted = await moderateSellerReviewTx(pool, {
      adminUserId: adminId,
      reviewId: targetReviewId,
      nextStatus: 'deleted',
      note: 'MySQL delete',
    })
    expect(deleted.status).toBe('deleted')
    expect(deleted.aggregates.ratingCount).toBe(1)

    await expect(
      moderateSellerReviewTx(pool, {
        adminUserId: adminId,
        reviewId: targetReviewId,
        nextStatus: 'published',
        note: 'Cannot restore deleted',
      }),
    ).rejects.toThrow()
  })
})
