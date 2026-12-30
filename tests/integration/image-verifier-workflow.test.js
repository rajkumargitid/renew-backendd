import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import request from 'supertest'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { createPrivateStorage } from '../../src/services/storage/private-storage.js'

const ORIGIN = 'http://127.0.0.1:5173'
const COOKIE_VERIFIER = `aminoweb_sid=${'1'.repeat(64)}`
const COOKIE_SELLER = `aminoweb_sid=${'2'.repeat(64)}`
const COOKIE_ADMIN = `aminoweb_sid=${'3'.repeat(64)}`
const COOKIE_BUYER = `aminoweb_sid=${'4'.repeat(64)}`
const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

const VALID_PNG = await sharp({
  create: { width: 1000, height: 1000, channels: 3, background: { r: 235, g: 242, b: 238 } },
})
  .png()
  .toBuffer()

function buildImageModerationMockEnv(storage) {
  const state = {
    users: {
      1: { id: 1, email: 'verifier@example.com', fullName: 'Verifier One', role: 'image_verifier', status: 'active', mustChangePassword: false },
      2: { id: 2, email: 'seller@example.com', fullName: 'Seller One', role: 'seller', status: 'active', mustChangePassword: false },
      3: { id: 3, email: 'admin@example.com', fullName: 'Super Admin', role: 'admin', status: 'active', mustChangePassword: false },
      4: { id: 4, email: 'buyer@example.com', fullName: 'Buyer One', role: 'buyer', status: 'active', mustChangePassword: false },
    },
    sellers: {
      10: { id: 10, userId: 2, storeName: 'SunVolt Store', businessName: 'SunVolt Energy Pvt Ltd', kycStatus: 'approved', stateCode: 'MH' },
    },
    categories: {
      1: { id: 1, name: 'Solar Panels', slug: 'solar-panels', active: true },
    },
    products: {
      101: {
        id: 101,
        sellerId: 10,
        categoryId: 1,
        brandId: null,
        sku: 'SV-550',
        slug: 'sunvolt-550w',
        title: 'SunVolt 550W Mono Panel',
        shortSummary: 'High efficiency mono panel',
        description: 'Detailed description of SunVolt 550W Mono PERC panel for rooftops.',
        pricePaise: 1500000,
        stockOnHand: 20,
        reservedQty: 0,
        warrantyMonths: 120,
        capacityValue: 550,
        capacityUnit: 'W',
        status: 'pending_review',
        legacyImageExempt: false,
        reviewNote: null,
        reviewedBy: null,
        reviewedAt: null,
        publishedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      102: {
        id: 102,
        sellerId: 10,
        categoryId: 1,
        brandId: null,
        sku: 'SV-DRAFT',
        slug: 'sunvolt-draft',
        title: 'Draft Only Product',
        shortSummary: 'Draft',
        description: 'Draft product not submitted yet.',
        pricePaise: 1000000,
        stockOnHand: 5,
        reservedQty: 0,
        warrantyMonths: 12,
        capacityValue: 300,
        capacityUnit: 'W',
        status: 'draft',
        legacyImageExempt: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
    productImages: [],
    productSpecs: [{ id: 1, productId: 101, specKey: 'Wattage', specValue: '550', unit: 'W', sortOrder: 0 }],
    moderationEvents: [],
    auditLogs: [],
    notifications: [],
    nextEventId: 1,
  }

  return { state, storage }
}

describe('Phase 4 Image Verifier Workflow & Super Admin History', () => {
  let tempRoot = ''

  afterEach(() => vi.clearAllMocks())

  afterAll(async () => {
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true })
  })

  it('enforces image_verifier RBAC, pending queue eligibility, approve/reject with immutable events, stale version 409, and admin history', async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aminoweb-phase4-iv-'))
    const storage = createPrivateStorage({ rootDir: tempRoot })
    const { state } = buildImageModerationMockEnv(storage)

    const key1 = await storage.saveProductImage({ productId: 101, buffer: VALID_PNG, ext: 'png' })
    const key2 = await storage.saveProductImage({ productId: 101, buffer: VALID_PNG, ext: 'png' })
    const keyDraft = await storage.saveProductImage({ productId: 102, buffer: VALID_PNG, ext: 'png' })

    state.productImages.push(
      {
        id: 501,
        productId: 101,
        objectKey: key1,
        altText: 'Front view',
        sortOrder: 0,
        status: 'pending',
        isPrimary: true,
        version: 1,
        mimeType: 'image/png',
        sizeBytes: VALID_PNG.length,
        width: 1000,
        height: 1000,
        sizeWarning: true,
        rejectionReason: null,
        reviewNote: null,
        reviewedBy: null,
        reviewedAt: null,
        deletedAt: null,
        createdAt: new Date(),
      },
      {
        id: 502,
        productId: 101,
        objectKey: key2,
        altText: 'Side view',
        sortOrder: 1,
        status: 'pending',
        isPrimary: false,
        version: 1,
        mimeType: 'image/png',
        sizeBytes: VALID_PNG.length,
        width: 1000,
        height: 1000,
        sizeWarning: true,
        rejectionReason: null,
        reviewNote: null,
        reviewedBy: null,
        reviewedAt: null,
        deletedAt: null,
        createdAt: new Date(),
      },
      {
        id: 503,
        productId: 102,
        objectKey: keyDraft,
        altText: 'Draft img',
        sortOrder: 0,
        status: 'pending',
        isPrimary: true,
        version: 1,
        mimeType: 'image/png',
        sizeBytes: VALID_PNG.length,
        width: 1000,
        height: 1000,
        sizeWarning: true,
        rejectionReason: null,
        reviewNote: null,
        reviewedBy: null,
        reviewedAt: null,
        deletedAt: null,
        createdAt: new Date(),
      },
    )

    const crypto = await import('node:crypto')
    const hashToUser = new Map([
      [crypto.createHash('sha256').update('1'.repeat(64)).digest('hex'), state.users[1]],
      [crypto.createHash('sha256').update('2'.repeat(64)).digest('hex'), state.users[2]],
      [crypto.createHash('sha256').update('3'.repeat(64)).digest('hex'), state.users[3]],
      [crypto.createHash('sha256').update('4'.repeat(64)).digest('hex'), state.users[4]],
    ])

    async function runQuery(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim()

      if (s.includes('FROM sessions s INNER JOIN users u ON u.id = s.user_id')) {
        const u = hashToUser.get(params[0])
        if (!u) return [[]]
        return [[{
          sessionId: 1,
          expiresAt: new Date(Date.now() + 3600_000),
          revokedAt: null,
          userId: u.id,
          email: u.email,
          fullName: u.fullName,
          role: u.role,
          userStatus: u.status,
          mustChangePassword: u.mustChangePassword,
          sellerId: u.role === 'seller' ? 10 : null,
          kycStatus: u.role === 'seller' ? 'approved' : null,
        }]]
      }

      if (s.includes('FROM categories WHERE active = TRUE')) return [[state.categories[1]]]
      if (s.includes('FROM seller_profiles sp INNER JOIN users u ON u.id = sp.user_id')) return [[state.sellers[10]]]
      if (s.includes("WHERE role IN ('image_verifier', 'admin')")) return [[state.users[1], state.users[3]]]

      if (s.includes('SUM(CASE WHEN pi.status = \'pending\' AND p.status = \'pending_review\'')) {
        const active = state.productImages.filter((i) => !i.deletedAt)
        return [[{
          pendingImagesCount: active.filter((i) => i.status === 'pending' && state.products[i.productId]?.status === 'pending_review').length,
          approvedImagesCount: active.filter((i) => i.status === 'approved').length,
          rejectedImagesCount: active.filter((i) => i.status === 'rejected').length,
        }]]
      }

      if (s.includes('FROM product_image_moderation_events WHERE verifier_id = ?')) {
        const mine = state.moderationEvents.filter((e) => e.verifierId === Number(params[0]))
        return [[{ reviewedTodayCount: mine.length, totalPersonalReviews: mine.length }]]
      }

      if (s.includes('SELECT COUNT(*) AS total FROM product_images pi')) {
        const pending = state.productImages.filter((i) => !i.deletedAt && i.status === 'pending' && state.products[i.productId]?.status === 'pending_review')
        return [[{ total: pending.length }]]
      }

      if (s.includes('FROM product_images pi') && s.includes('WHERE pi.id = ?')) {
        const img = state.productImages.find((i) => i.id === Number(params[0]))
        if (!img) return [[]]
        const p = state.products[img.productId]
        const sel = state.sellers[p.sellerId]
        return [[{
          ...img,
          productTitle: p.title,
          productSku: p.sku,
          productStatus: p.status,
          sellerId: p.sellerId,
          categoryId: p.categoryId,
          categoryName: state.categories[p.categoryId].name,
          brandName: null,
          sellerUserId: sel.userId,
          sellerStoreName: sel.storeName,
          sellerBusinessName: sel.businessName,
          sellerName: state.users[sel.userId].fullName,
          reviewedByName: img.reviewedBy ? state.users[img.reviewedBy]?.fullName : null,
          imageCount: state.productImages.filter((x) => x.productId === p.id && !x.deletedAt).length,
        }]]
      }

      if (s.includes('FROM product_images pi INNER JOIN products p ON p.id = pi.product_id INNER JOIN categories c')) {
        const pending = state.productImages
          .filter((i) => !i.deletedAt && i.status === 'pending' && state.products[i.productId]?.status === 'pending_review')
          .map((i) => {
            const p = state.products[i.productId]
            const sel = state.sellers[p.sellerId]
            return {
              ...i,
              productTitle: p.title,
              productSku: p.sku,
              productStatus: p.status,
              sellerId: p.sellerId,
              categoryId: p.categoryId,
              categoryName: state.categories[p.categoryId].name,
              brandName: null,
              sellerStoreName: sel.storeName,
              sellerBusinessName: sel.businessName,
              sellerName: state.users[sel.userId].fullName,
              reviewedByName: i.reviewedBy ? state.users[i.reviewedBy]?.fullName : null,
              imageCount: state.productImages.filter((x) => x.productId === p.id && !x.deletedAt).length,
            }
          })
        return [pending]
      }

      if (s.includes('FROM products p INNER JOIN categories c ON c.id = p.category_id')) {
        const p = state.products[Number(params[0])]
        if (!p) return [[]]
        const sel = state.sellers[p.sellerId]
        return [[{
          ...p,
          categoryName: state.categories[p.categoryId].name,
          categoryActive: true,
          brandName: null,
          brandActive: true,
          sellerUserId: sel.userId,
          storeName: sel.storeName,
          businessName: sel.businessName,
          sellerKycStatus: sel.kycStatus,
          sellerStateCode: sel.stateCode,
          sellerUserStatus: 'active',
          sellerEmail: 'seller@example.com',
          sellerOwnerName: 'Seller One',
          sellerCategoryApproved: true,
        }]]
      }

      if (s.includes('FROM seller_categories')) {
        return [[{ id: 1, status: 'approved' }]]
      }

      if (s.includes('FROM product_images WHERE product_id = ? AND deleted_at IS NULL')) {
        return [state.productImages.filter((i) => i.productId === Number(params[0]) && !i.deletedAt)]
      }

      if (s.includes('FROM product_specifications WHERE product_id = ?')) {
        return [state.productSpecs.filter((sp) => sp.productId === Number(params[0]))]
      }

      if (s.includes('FROM product_subsidies ps')) return [[]]

      if (s.startsWith("UPDATE product_images SET status = 'approved'")) {
        const [note, verifierId, id, version] = params
        const img = state.productImages.find((i) => i.id === Number(id) && i.version === Number(version) && i.status === 'pending' && !i.deletedAt)
        if (!img) return [{ affectedRows: 0 }]
        img.status = 'approved'
        img.rejectionReason = null
        img.reviewNote = note
        img.reviewedBy = verifierId
        img.reviewedAt = new Date()
        return [{ affectedRows: 1 }]
      }

      if (s.startsWith("UPDATE product_images SET status = 'rejected'")) {
        const [reason, comments, verifierId, id, version] = params
        const img = state.productImages.find((i) => i.id === Number(id) && i.version === Number(version) && i.status === 'pending' && !i.deletedAt)
        if (!img) return [{ affectedRows: 0 }]
        img.status = 'rejected'
        img.rejectionReason = reason
        img.reviewNote = comments
        img.reviewedBy = verifierId
        img.reviewedAt = new Date()
        return [{ affectedRows: 1 }]
      }

      if (s.startsWith('INSERT INTO product_image_moderation_events')) {
        const id = state.nextEventId++
        state.moderationEvents.push({
          id,
          productImageId: params[0],
          imageVersion: params[1],
          objectKey: params[2],
          productId: params[3],
          productTitleSnapshot: params[4],
          sellerId: params[5],
          sellerBusinessNameSnapshot: params[6],
          categoryId: params[7],
          categoryNameSnapshot: params[8],
          verifierId: params[9],
          verifierNameSnapshot: params[10],
          verifierRole: params[11],
          previousStatus: params[12],
          newStatus: params[13],
          decision: params[14],
          rejectionReason: params[15],
          comments: params[16],
          imageMetadataSnapshot: params[17],
          reviewedAt: new Date(),
        })
        return [{ insertId: id }]
      }

      if (s.startsWith('UPDATE products SET status = \'approved\'')) {
        const [note, adminId, id] = params
        const p = state.products[Number(id)]
        p.status = 'approved'
        p.reviewNote = note
        p.reviewedBy = adminId
        p.reviewedAt = new Date()
        p.publishedAt = null
        return [{ affectedRows: 1 }]
      }

      if (s.startsWith('INSERT INTO audit_logs')) {
        state.auditLogs.push({ action: params[1], entityId: params[3] })
        return [{ insertId: state.auditLogs.length }]
      }

      if (s.startsWith('INSERT INTO notifications')) {
        state.notifications.push({ userId: params[0], type: params[1] })
        return [{ insertId: state.notifications.length }]
      }

      if (s.includes('SELECT COUNT(*) AS total FROM product_image_moderation_events e')) {
        return [[{ total: state.moderationEvents.length }]]
      }

      if (s.includes('FROM product_image_moderation_events e')) {
        return [state.moderationEvents.map((e) => ({
          ...e,
          currentProductStatus: state.products[e.productId]?.status || null,
          imageDeletedAt: state.productImages.find((i) => i.id === e.productImageId)?.deletedAt || null,
        }))]
      }

      return [[]]
    }

    const pool = {
      query: (sql, params) => runQuery(sql, params),
      execute: (sql, params) => runQuery(sql, params),
      async getConnection() {
        return {
          beginTransaction: async () => {},
          commit: async () => {},
          rollback: async () => {},
          release: () => {},
          query: (sql, params) => runQuery(sql, params),
          execute: (sql, params) => runQuery(sql, params),
        }
      },
    }

    const app = createApp({ pool, logger: quietLogger, storage })

    // 1. Authorization checks
    await request(app).get('/api/v1/image-verifier/dashboard').expect(401)
    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', COOKIE_SELLER).expect(403)
    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', COOKIE_BUYER).expect(403)
    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', COOKIE_ADMIN).expect(403)

    // 2. Pending queue excludes draft product (#102 / img #503)
    const queueRes = await request(app).get('/api/v1/image-verifier/images?status=pending').set('Cookie', COOKIE_VERIFIER).expect(200)
    expect(queueRes.body.data.items.map((i) => i.id)).toEqual([501, 502])

    // 3. Reject requires valid reason; 'Other' requires >=5 char comments
    await request(app)
      .post('/api/v1/image-verifier/images/502/reject')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_VERIFIER)
      .send({ expectedVersion: 1, reason: 'Other', comments: 'bad' })
      .expect(422)

    const rejRes = await request(app)
      .post('/api/v1/image-verifier/images/502/reject')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_VERIFIER)
      .send({ expectedVersion: 1, reason: 'Blurry or pixelated image', comments: 'Needs sharper photo' })
      .expect(200)
    expect(rejRes.body.data.image.status).toBe('rejected')
    expect(state.productImages.find((i) => i.id === 502).deletedAt).toBeNull()

    // 4. Stale version or already-rejected image returns 409
    await request(app)
      .post('/api/v1/image-verifier/images/502/approve')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_VERIFIER)
      .send({ expectedVersion: 1 })
      .expect(409)

    await request(app)
      .post('/api/v1/image-verifier/images/501/approve')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_VERIFIER)
      .send({ expectedVersion: 99 })
      .expect(409)

    // 5. Approve image 501; product still cannot be approved while 502 is rejected
    const appImg1 = await request(app)
      .post('/api/v1/image-verifier/images/501/approve')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_VERIFIER)
      .send({ expectedVersion: 1, note: 'Clean white background' })
      .expect(200)
    expect(appImg1.body.data.image.status).toBe('approved')
    expect(state.products[101].status).toBe('pending_review')

    const blockedAdminApprove = await request(app)
      .post('/api/v1/admin/products/101/approve')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({})
      .expect(422)
    expect(blockedAdminApprove.body.error.code).toBe('images_not_verified')

    // 6. Simulate seller replacing 502 -> v2 pending, verifier approves 502 v2, then admin approves (still unpublished)
    const img502 = state.productImages.find((i) => i.id === 502)
    img502.status = 'pending'
    img502.version = 2
    img502.rejectionReason = null
    await request(app)
      .post('/api/v1/image-verifier/images/502/approve')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_VERIFIER)
      .send({ expectedVersion: 2 })
      .expect(200)

    const adminApprove = await request(app)
      .post('/api/v1/admin/products/101/approve')
      .set('Origin', ORIGIN)
      .set('Cookie', COOKIE_ADMIN)
      .send({ note: 'All images verified' })
      .expect(200)
    expect(adminApprove.body.data.status).toBe('approved')
    expect(adminApprove.body.data.isPublished).toBe(false)

    // 7. Super Admin Image Verification History shows append-only events
    const historyRes = await request(app).get('/api/v1/admin/image-history').set('Cookie', COOKIE_ADMIN).expect(200)
    expect(historyRes.body.data.items).toHaveLength(3)
    expect(historyRes.body.data.items.map((e) => e.decision)).toEqual(['rejected', 'approved', 'approved'])
  })
})
