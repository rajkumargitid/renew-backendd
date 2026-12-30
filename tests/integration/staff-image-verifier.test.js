import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../../src/app.js'
import { hashPassword } from '../../src/modules/auth/password.js'
import { generateSessionToken, hashSessionToken, SESSION_COOKIE_NAME } from '../../src/modules/auth/session.js'

const ORIGIN = 'http://127.0.0.1:5173'
const quietLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

function createStatefulMockPool() {
  const state = {
    users: [],
    sessions: [],
    auditLogs: [],
    nextUserId: 100,
    nextSessionId: 1,
    nextAuditId: 1,
  }

  async function runQuery(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ').trim()

    if (s.includes('FROM sessions s INNER JOIN users u ON u.id = s.user_id')) {
      const tokenHash = params[0]
      const sess = state.sessions.find(
        (x) => x.tokenHash === tokenHash && !x.revokedAt && x.expiresAt > new Date(),
      )
      if (!sess) return [[]]
      const u = state.users.find((x) => x.id === sess.userId)
      if (!u) return [[]]
      return [[{
        sessionId: sess.id,
        userId: u.id,
        expiresAt: sess.expiresAt,
        revokedAt: sess.revokedAt,
        email: u.email,
        fullName: u.fullName,
        phone: u.phone,
        role: u.role,
        userStatus: u.status,
        emailVerifiedAt: u.emailVerifiedAt,
        mustChangePassword: u.mustChangePassword,
        sellerProfileId: null,
        storeName: null,
        storeSlug: null,
        businessName: null,
        kycStatus: null,
        reviewNote: null,
      }]]
    }

    if (s.startsWith('UPDATE sessions SET last_seen_at')) {
      return [{ affectedRows: 1 }]
    }

    if (s.includes('FROM users u LEFT JOIN seller_profiles sp') && s.includes('WHERE u.email = ?')) {
      const u = state.users.find((x) => x.email === params[0])
      if (!u) return [[]]
      return [[{
        ...u,
        sellerProfileId: null,
        storeName: null,
        storeSlug: null,
        businessName: null,
        kycStatus: null,
        reviewNote: null,
      }]]
    }

    if (s.startsWith('UPDATE users SET last_login_at')) {
      const u = state.users.find((x) => x.id === params[0])
      if (u) u.lastLoginAt = new Date()
      return [{ affectedRows: u ? 1 : 0 }]
    }

    if (s.startsWith('INSERT INTO sessions')) {
      const id = state.nextSessionId++
      state.sessions.push({
        id,
        userId: params[0],
        tokenHash: params[1],
        ipAddress: params[2],
        userAgent: params[3],
        expiresAt: params[4],
        revokedAt: null,
      }, 15000)
      return [{ insertId: id }]
    }

    if (s.startsWith('UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE user_id = ?')) {
      let count = 0
      for (const sess of state.sessions) {
        if (sess.userId === Number(params[0]) && !sess.revokedAt) {
          sess.revokedAt = new Date()
          count += 1
        }
      }
      return [{ affectedRows: count }]
    }

    if (s.startsWith('UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE token_hash = ?')) {
      const sess = state.sessions.find((x) => x.tokenHash === params[0] && !x.revokedAt)
      if (sess) {
        sess.revokedAt = new Date()
        return [{ affectedRows: 1 }]
      }
      return [{ affectedRows: 0 }]
    }

    if (s.startsWith('INSERT INTO audit_logs')) {
      const id = state.nextAuditId++
      state.auditLogs.push({
        id,
        actorId: params[0],
        action: params[1],
        entityType: params[2],
        entityId: String(params[3]),
        metadata: params[4] ? JSON.parse(params[4]) : null,
        createdAt: new Date(),
      })
      return [{ insertId: id }]
    }

    if (s.startsWith('SELECT COUNT(*) AS total FROM users u WHERE')) {
      const staff = state.users.filter((u) => u.role === 'image_verifier')
      return [[{ total: staff.length }]]
    }

    if (s.includes('FROM users u LEFT JOIN users creator ON creator.id = u.created_by WHERE u.id = ?')) {
      const u = state.users.find((x) => x.id === Number(params[0]))
      return [u ? [{ ...u, createdByName: 'Super Admin', createdByEmail: 'admin@example.com' }] : []]
    }

    if (s.includes('FROM users u LEFT JOIN users creator ON creator.id = u.created_by WHERE')) {
      const staff = state.users.filter((u) => u.role === 'image_verifier')
      return [staff.map((u) => ({
        ...u,
        createdByName: state.users.find((c) => c.id === u.createdBy)?.fullName ?? null,
        createdByEmail: state.users.find((c) => c.id === u.createdBy)?.email ?? null,
      }))]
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
        emailVerifiedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      return [{ insertId: id }]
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

    if (s.includes('FROM audit_logs WHERE actor_id = ?')) {
      const uid = Number(params[0])
      const matches = state.auditLogs.filter((l) => l.actorId === uid || (l.entityType === 'user' && l.entityId === String(uid)))
      return [[{ total: matches.length }]]
    }

    if (s.includes('FROM audit_logs a LEFT JOIN users actor')) {
      const uid = Number(params[0])
      const matches = state.auditLogs
        .filter((l) => l.actorId === uid || (l.entityType === 'user' && l.entityId === String(uid)))
        .map((l) => ({
          ...l,
          actorName: state.users.find((u) => u.id === l.actorId)?.fullName ?? null,
          actorEmail: state.users.find((u) => u.id === l.actorId)?.email ?? null,
        }))
      return [matches]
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
  const adminHash = await hashPassword('AdminStrong#2026')
  const buyerHash = await hashPassword('BuyerStrong#2026')
  pool.state.users.push(
    {
      id: 1,
      email: 'admin@example.com',
      fullName: 'Super Admin',
      phone: null,
      passwordHash: adminHash,
      role: 'admin',
      status: 'active',
      mustChangePassword: false,
      createdBy: null,
      emailVerifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      id: 2,
      email: 'buyer@example.com',
      fullName: 'Buyer Account',
      phone: null,
      passwordHash: buyerHash,
      role: 'buyer',
      status: 'active',
      mustChangePassword: false,
      createdBy: null,
      emailVerifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  )
  const adminToken = generateSessionToken()
  const buyerToken = generateSessionToken()
  pool.state.sessions.push(
    { id: 1, userId: 1, tokenHash: hashSessionToken(adminToken), expiresAt: new Date(Date.now() + 3600_000), revokedAt: null },
    { id: 2, userId: 2, tokenHash: hashSessionToken(buyerToken), expiresAt: new Date(Date.now() + 3600_000), revokedAt: null },
  )
  return { adminCookie: `${SESSION_COOKIE_NAME}=${adminToken}`, buyerCookie: `${SESSION_COOKIE_NAME}=${buyerToken}` }
}

describe('Phase 2 Staff Management and Image Verifier Authentication', () => {
  afterEach(() => vi.clearAllMocks())

  it('enforces admin-only staff creation, rejects duplicates/escalation/non-staff, and logs audit history', async () => {
    const pool = createStatefulMockPool()
    const { adminCookie, buyerCookie } = await seedAdminAndBuyer(pool)
    const app = createApp({ pool, logger: quietLogger, serveFrontend: false, appOrigin: ORIGIN })

    // Unauthenticated & non-admin rejected
    await request(app).get('/api/v1/admin/staff').expect(401)
    await request(app).post('/api/v1/admin/staff').set('Origin', ORIGIN).set('Cookie', buyerCookie).send({}).expect(403)

    // Privilege escalation (cannot create admin)
    await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'Fake Admin',
        email: 'fakeadmin@example.com',
        role: 'admin',
        temporaryPassword: 'TempStaff#2026!',
        confirmPassword: 'TempStaff#2026!',
      }, 15000)
      .expect(422)

    // Valid Image Verifier creation
    const createRes = await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'Riya Verifier',
        email: 'riya.verifier@example.com',
        role: 'image_verifier',
        temporaryPassword: 'TempStaff#2026!',
        confirmPassword: 'TempStaff#2026!',
      }, 15000)
      .expect(201)

    expect(createRes.body.data.staff.role).toBe('image_verifier')
    expect(createRes.body.data.staff.mustChangePassword).toBe(true)
    expect(createRes.body.data.staff.passwordHash).toBeUndefined()
    expect(createRes.body.data.staff.temporaryPassword).toBeUndefined()

    // Duplicate email rejected
    await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'Duplicate Verifier',
        email: 'riya.verifier@example.com',
        role: 'image_verifier',
        temporaryPassword: 'TempStaff#2026!',
        confirmPassword: 'TempStaff#2026!',
      }, 15000)
      .expect(409)

    // Non-staff modification rejected (buyer id=2)
    await request(app)
      .patch('/api/v1/admin/staff/2/status')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({ status: 'suspended', reason: 'Attempt non-staff' })
      .expect(403)
  }, 15000)

  it('enforces image_verifier portal, mandatory password change, session rotation, suspension, and password reset', async () => {
    const pool = createStatefulMockPool()
    const { adminCookie } = await seedAdminAndBuyer(pool)
    const app = createApp({ pool, logger: quietLogger, serveFrontend: false, appOrigin: ORIGIN })

    const created = await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'Kiran Verifier',
        email: 'kiran.verifier@example.com',
        role: 'image_verifier',
        temporaryPassword: 'TempStaff#2026!',
        confirmPassword: 'TempStaff#2026!',
      }, 15000)
      .expect(201)

    const staffId = created.body.data.staff.id

    // Wrong portal rejected
    await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'kiran.verifier@example.com', password: 'TempStaff#2026!', portal: 'admin' })
      .expect(403)

    // Correct portal login with temporary password
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'kiran.verifier@example.com', password: 'TempStaff#2026!', portal: 'image_verifier' })
      .expect(200)

    expect(loginRes.body.data.user.mustChangePassword).toBe(true)
    const tempCookie = loginRes.headers['set-cookie'][0].split(';')[0]

    // /auth/me works, but business endpoints are blocked until password change
    await request(app).get('/api/v1/auth/me').set('Cookie', tempCookie).expect(200)
    const blockedRes = await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', tempCookie).expect(403)
    expect(blockedRes.body.error.code).toBe('password_change_required')

    // Change password rotates session and unlocks dashboard
    const changeRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Origin', ORIGIN)
      .set('Cookie', tempCookie)
      .send({
        currentPassword: 'TempStaff#2026!',
        newPassword: 'NewVerifier#2026!',
        confirmPassword: 'NewVerifier#2026!',
      }, 15000)
      .expect(200)

    expect(changeRes.body.data.user.mustChangePassword).toBe(false)
    const rotatedCookie = changeRes.headers['set-cookie'][0].split(';')[0]
    expect(rotatedCookie).not.toBe(tempCookie)

    // Old session revoked
    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', tempCookie).expect(401)
    // New session accesses image_verifier dashboard, but not admin/seller/buyer
    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', rotatedCookie).expect(200)
    await request(app).get('/api/v1/admin/staff').set('Cookie', rotatedCookie).expect(403)

    // Admin suspends staff -> active session immediately rejected & login blocked
    const suspendRes = await request(app)
      .patch(`/api/v1/admin/staff/${staffId}/status`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({ status: 'suspended', reason: 'Policy check' })
      .expect(200)
    expect(suspendRes.body.data.sessionsRevoked).toBeGreaterThanOrEqual(1)

    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', rotatedCookie).expect(401)
    await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: 'kiran.verifier@example.com', password: 'NewVerifier#2026!', portal: 'image_verifier' })
      .expect(403)

    // Admin reactivates and resets password -> forces password change again
    await request(app)
      .patch(`/api/v1/admin/staff/${staffId}/status`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({ status: 'active', reason: 'Reinstated' })
      .expect(200)

    await request(app)
      .post(`/api/v1/admin/staff/${staffId}/reset-password`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        temporaryPassword: 'ResetTemp#2026!',
        confirmPassword: 'ResetTemp#2026!',
        reason: 'Forgot password',
      })
      .expect(200)

    const activityRes = await request(app)
      .get(`/api/v1/admin/staff/${staffId}/activity`)
      .set('Cookie', adminCookie)
      .expect(200)
    const actions = activityRes.body.data.items.map((i) => i.action)
    expect(actions).toContain('admin.staff_created')
    expect(actions).toContain('admin.staff_suspended')
    expect(actions).toContain('admin.staff_password_reset')
  }, 15000)
})
