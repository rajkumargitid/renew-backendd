import crypto from 'node:crypto'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { hashPassword } from '../../src/modules/auth/password.js'

const ORIGIN = 'http://127.0.0.1:5173'
const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

function createBlogManagerStaffMockPool() {
  const state = {
    users: [],
    sessions: [],
    auditLogs: [],
    nextUserId: 200,
    nextSessionId: 1,
    nextAuditId: 1,
  }

  async function runQuery(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim()

    if (s.includes('WHERE u.email = ?')) {
      const u = state.users.find((x) => x.email === params[0])
      return [u ? [{ ...u }] : []]
    }

    if (s.includes('FROM seller_profiles WHERE user_id = ?')) return [[]]

    if (s.startsWith('INSERT INTO sessions')) {
      const id = state.nextSessionId++
      state.sessions.push({
        id,
        userId: params[0],
        tokenHash: params[1],
        expiresAt: params[4] || new Date(Date.now() + 3600_000),
        revokedAt: null,
        createdAt: new Date(),
      })
      return [{ insertId: id }]
    }

    if (s.includes('FROM sessions s INNER JOIN users u ON u.id = s.user_id')) {
      const sess = state.sessions.find(
        (x) => x.tokenHash === params[0] && !x.revokedAt && x.expiresAt > new Date(),
      )
      if (!sess) return [[]]
      const u = state.users.find((x) => x.id === sess.userId)
      if (!u) return [[]]
      return [[{
        sessionId: sess.id,
        expiresAt: sess.expiresAt,
        revokedAt: sess.revokedAt,
        userId: u.id,
        email: u.email,
        fullName: u.fullName,
        role: u.role,
        userStatus: u.status,
        mustChangePassword: u.mustChangePassword,
        sellerId: null,
        kycStatus: null,
      }]]
    }

    if (s.startsWith('UPDATE users SET last_login_at = NOW(3) WHERE id = ?')) {
      const u = state.users.find((x) => x.id === Number(params[0]))
      if (u) u.lastLoginAt = new Date()
      return [{ affectedRows: u ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE sessions SET last_seen_at = NOW(3)')) return [{ affectedRows: 1 }]

    if (s.startsWith('UPDATE sessions SET revoked_at = ') && s.includes('WHERE id = ?')) {
      const sess = state.sessions.find((x) => x.id === Number(params[0]))
      if (sess) sess.revokedAt = new Date()
      return [{ affectedRows: sess ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE sessions SET revoked_at = ') && s.includes('WHERE user_id = ?')) {
      let count = 0
      for (const sess of state.sessions) {
        if (sess.userId === Number(params[0]) && !sess.revokedAt) {
          sess.revokedAt = new Date()
          count += 1
        }
      }
      return [{ affectedRows: count }]
    }

    if (s.startsWith('INSERT INTO audit_logs')) {
      const id = state.nextAuditId++
      state.auditLogs.push({ id, actorId: params[0], action: params[1], entityType: params[2], entityId: String(params[3]) })
      return [{ insertId: id }]
    }

    if (s.startsWith('INSERT INTO users (email, full_name, phone, password_hash, role, status, created_by, must_change_password)')) {
      if (state.users.some((u) => u.email === params[0])) {
        const err = new Error('Duplicate entry')
        err.code = 'ER_DUP_ENTRY'
        err.errno = 1062
        throw err
      }
      const id = state.nextUserId++
      state.users.push({
        id,
        email: params[0],
        fullName: params[1],
        phone: params[2],
        passwordHash: params[3],
        role: params[4],
        status: 'active',
        createdBy: params[5],
        mustChangePassword: true,
        lastLoginAt: null,
        passwordChangedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      return [{ insertId: id }]
    }

    if (s.includes('FROM users u LEFT JOIN users creator ON creator.id = u.created_by WHERE u.id = ?')) {
      const u = state.users.find((x) => x.id === Number(params[0]))
      return [u ? [{ ...u, createdByName: 'Super Admin', createdByEmail: 'admin@example.com' }] : []]
    }

    if (s.includes('FROM users u LEFT JOIN users creator ON creator.id = u.created_by WHERE')) {
      const allowed = state.users.filter((u) => ['image_verifier', 'blog_manager'].includes(u.role))
      return [allowed.map((u) => ({ ...u, createdByName: 'Super Admin', createdByEmail: 'admin@example.com' }))]
    }

    if (s.startsWith('SELECT COUNT(*) AS total FROM users u WHERE')) {
      const allowed = state.users.filter((u) => ['image_verifier', 'blog_manager'].includes(u.role))
      return [[{ total: allowed.length }]]
    }

    if (s.includes('FROM users WHERE id = ? LIMIT 1 FOR UPDATE')) {
      const u = state.users.find((x) => x.id === Number(params[0]))
      return [u ? [{ ...u }] : []]
    }

    if (s.startsWith('UPDATE users SET status = ? WHERE id = ?')) {
      const u = state.users.find((x) => x.id === Number(params[1]))
      if (u) u.status = params[0]
      return [{ affectedRows: u ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE users SET password_hash = ?, must_change_password = FALSE')) {
      const u = state.users.find((x) => x.id === Number(params[1]))
      if (u) {
        u.passwordHash = params[0]
        u.mustChangePassword = false
        u.passwordChangedAt = new Date()
      }
      return [{ affectedRows: u ? 1 : 0 }]
    }

    if (s.startsWith('UPDATE users SET password_hash = ?, must_change_password = TRUE')) {
      const u = state.users.find((x) => x.id === Number(params[1]))
      if (u) {
        u.passwordHash = params[0]
        u.mustChangePassword = true
        u.passwordChangedAt = null
      }
      return [{ affectedRows: u ? 1 : 0 }]
    }

    if (s.includes('FROM users WHERE id = ? LIMIT 1')) {
      const u = state.users.find((x) => x.id === Number(params[0]))
      return [u ? [{ ...u }] : []]
    }

    return [[]]
  }

  return {
    state,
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
}

async function seedAdminAndBuyer(pool) {
  const adminPw = await hashPassword('AdminPass#2026!')
  const buyerPw = await hashPassword('BuyerPass#2026!')
  pool.state.users.push(
    { id: 1, email: 'admin@example.com', fullName: 'Super Admin', role: 'admin', status: 'active', passwordHash: adminPw, mustChangePassword: false },
    { id: 2, email: 'buyer@example.com', fullName: 'Buyer One', role: 'buyer', status: 'active', passwordHash: buyerPw, mustChangePassword: false },
  )
}

function addSessionCookie(pool, userId) {
  const rawToken = crypto.randomBytes(32).toString('hex')
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
  pool.state.sessions.push({
    id: pool.state.nextSessionId++,
    userId,
    tokenHash,
    expiresAt: new Date(Date.now() + 3600_000),
    revokedAt: null,
  })
  return `aminoweb_sid=${rawToken}`
}

describe('Phase 6.1 Blog Manager Authentication, Staff Management & Role Isolation', () => {
  afterEach(() => vi.clearAllMocks())

  it('allows Super Admin to create blog_manager and image_verifier, enforces blog_manager portal & password change, and isolates roles', async () => {
    const pool = createBlogManagerStaffMockPool()
    await seedAdminAndBuyer(pool)
    const app = createApp({ pool, logger: quietLogger })
    const adminCookie = addSessionCookie(pool, 1)
    const buyerCookie = addSessionCookie(pool, 2)

    // Buyer cannot create staff
    await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', buyerCookie)
      .send({
        fullName: 'Unauth Staff',
        email: 'unauth@example.com',
        role: 'blog_manager',
        temporaryPassword: 'TempBlog#2026!',
        confirmPassword: 'TempBlog#2026!',
      })
      .expect(403)

    // Super Admin creates blog_manager
    const bmRes = await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'Asha Editor',
        email: 'asha.editor@example.com',
        role: 'blog_manager',
        temporaryPassword: 'TempBlog#2026!',
        confirmPassword: 'TempBlog#2026!',
      })
      .expect(201)
    expect(bmRes.body.data.staff.role).toBe('blog_manager')
    expect(bmRes.body.data.staff.mustChangePassword).toBe(true)

    // Image Verifier still works cleanly
    const ivRes = await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'Riya Verifier',
        email: 'riya@example.com',
        role: 'image_verifier',
        temporaryPassword: 'TempVerifier#2026!',
        confirmPassword: 'TempVerifier#2026!',
      })
      .expect(201)
    expect(ivRes.body.data.staff.role).toBe('image_verifier')

    // Wrong portal rejected
    await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'asha.editor@example.com', password: 'TempBlog#2026!', portal: 'buyer' })
      .expect(403)

    // Correct blog_manager portal login succeeds with mustChangePassword=true
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'asha.editor@example.com', password: 'TempBlog#2026!', portal: 'blog_manager' })
      .expect(200)
    expect(loginRes.body.data.user.mustChangePassword).toBe(true)
    const bmCookie = loginRes.headers['set-cookie'][0].split(';')[0]

    // Blocked from business API until password changed
    await request(app).get('/api/v1/blog-manager/dashboard').set('Cookie', bmCookie).expect(403)

    // Change password unlocks dashboard & rotates session
    const pwRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Origin', ORIGIN)
      .set('Cookie', bmCookie)
      .send({
        currentPassword: 'TempBlog#2026!',
        newPassword: 'NewBlogPass#2026!',
        confirmPassword: 'NewBlogPass#2026!',
      })
      .expect(200)
    const rotatedCookie = pwRes.headers['set-cookie'][0].split(';')[0]

    // Old session revoked
    await request(app).get('/api/v1/auth/me').set('Cookie', bmCookie).expect(401)

    // New session accesses blog-manager dashboard
    const dashRes = await request(app).get('/api/v1/blog-manager/dashboard').set('Cookie', rotatedCookie).expect(200)
    expect(dashRes.body.data.role).toBe('blog_manager')

    // Role isolation: blog_manager blocked from admin, seller, buyer, image-verifier
    await request(app).get('/api/v1/admin/staff').set('Cookie', rotatedCookie).expect(403)
    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', rotatedCookie).expect(403)
    await request(app).get('/api/v1/buyer/dashboard').set('Cookie', rotatedCookie).expect(403)
    await request(app).get('/api/v1/seller/dashboard').set('Cookie', rotatedCookie).expect(403)

    // Buyer/Admin blocked from blog-manager
    await request(app).get('/api/v1/blog-manager/dashboard').set('Cookie', buyerCookie).expect(403)
    await request(app).get('/api/v1/blog-manager/dashboard').set('Cookie', adminCookie).expect(403)

    // Suspending blog_manager revokes session immediately
    await request(app)
      .patch(`/api/v1/admin/staff/${bmRes.body.data.staff.id}/status`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({ status: 'suspended', reason: 'Temporary leave' })
      .expect(200)
    await request(app).get('/api/v1/blog-manager/dashboard').set('Cookie', rotatedCookie).expect(401)
  })
})
