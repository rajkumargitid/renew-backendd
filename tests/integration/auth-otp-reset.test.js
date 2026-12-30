import express from 'express'
import cookieParser from 'cookie-parser'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { errorHandler } from '../../src/middleware/error-handler.js'
import { createAuthRouter } from '../../src/modules/auth/auth.routes.js'
import { hashPassword, verifyPassword } from '../../src/modules/auth/password.js'

function createMockResetPool(initialUser) {
  const user = { ...initialUser }
  const otps = []
  const sessions = [
    { id: 1, userId: user.id, revokedAt: null },
    { id: 2, userId: user.id, revokedAt: null },
  ]
  const auditLogs = []
  let nextOtpId = 1

  const runSql = async (sql, params) => {
    if (sql.includes('FROM users u') && sql.includes('WHERE u.email = ?')) {
      if (params[0] !== user.email) return [[]]
      return [[{
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        phone: null,
        passwordHash: user.passwordHash,
        role: user.role,
        status: user.status,
        emailVerifiedAt: user.emailVerifiedAt,
        mustChangePassword: user.mustChangePassword,
        sellerProfileId: null,
      }]]
    }
    if (sql.includes('FROM auth_otps') && sql.includes('created_at >=')) {
      const [userId, purpose, since] = params
      const filtered = otps
        .filter((o) => o.userId === userId && o.purpose === purpose && o.createdAt >= since)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
      return [filtered.map((o) => ({ id: o.id, createdAt: o.createdAt }))]
    }
    if (sql.includes('FROM auth_otps') && sql.includes('consumed_at IS NULL')) {
      const [userId, purpose] = params
      const active = otps
        .filter((o) => o.userId === userId && o.purpose === purpose && o.consumedAt === null)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
        .slice(0, 1)
        .map((o) => ({ ...o }))
      return [active]
    }
    if (sql.includes('FROM auth_otps') && sql.includes('reset_token_hash = ?')) {
      const [tokenHash] = params
      const match = otps.find((o) => o.resetTokenHash === tokenHash && o.purpose === 'password_reset')
      return [match ? [{ id: match.id, userId: match.userId, resetTokenExpiresAt: match.resetTokenExpiresAt }] : []]
    }
    if (sql.includes('UPDATE sessions') && sql.includes('SET revoked_at = UTC_TIMESTAMP(3)')) {
      const [userId] = params
      let count = 0
      for (const s of sessions) {
        if (s.userId === userId && s.revokedAt === null) {
          s.revokedAt = new Date()
          count += 1
        }
      }
      return [{ affectedRows: count }]
    }
    if (sql.includes('UPDATE auth_otps') && sql.includes('WHERE user_id = ?')) {
      const [consumedAt, userId, purpose] = params
      for (const o of otps) {
        if (o.userId === userId && o.purpose === purpose && o.consumedAt === null) {
          o.consumedAt = consumedAt
        }
      }
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('INSERT INTO auth_otps')) {
      const [userId, purpose, codeHash, expiresAt, maxAttempts, ipAddress, createdAt] = params
      const id = nextOtpId++
      otps.push({
        id,
        userId,
        purpose,
        codeHash,
        expiresAt,
        attempts: 0,
        maxAttempts,
        consumedAt: null,
        resetTokenHash: null,
        resetTokenExpiresAt: null,
        ipAddress,
        createdAt,
      })
      return [{ insertId: id }]
    }
    if (sql.includes('UPDATE auth_otps') && sql.includes('SET consumed_at = ?') && sql.includes('WHERE id = ?')) {
      const row = otps.find((o) => o.id === params[params.length - 1])
      row.consumedAt = params[0]
      if (params.length === 4) {
        row.resetTokenHash = params[1]
        row.resetTokenExpiresAt = params[2]
      }
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('UPDATE auth_otps') && sql.includes('SET reset_token_hash = NULL')) {
      const row = otps.find((o) => o.id === params[0])
      row.resetTokenHash = null
      row.resetTokenExpiresAt = null
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('UPDATE users') && sql.includes('SET password_hash = ?')) {
      const [newHash, userId] = params
      if (user.id === userId) {
        user.passwordHash = newHash
        user.mustChangePassword = 0
        if (!user.emailVerifiedAt) user.emailVerifiedAt = new Date()
      }
      return [{ affectedRows: 1 }]
    }
    if (sql.includes('INSERT INTO audit_logs')) {
      auditLogs.push({ actorId: params[0], action: params[1] })
      return [{ insertId: auditLogs.length }]
    }
    throw new Error(`Unexpected SQL: ${sql}`)
  }

  return {
    user,
    sessions,
    auditLogs,
    query: runSql,
    execute: runSql,
    async getConnection() {
      return {
        query: runSql,
        execute: runSql,
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
      }
    },
  }
}

describe('forgot -> verify -> reset password flow', () => {
  it('completes forgot-password -> verify OTP -> reset-password, revokes sessions, and does not auto-login', async () => {
    const oldPassword = 'OldStrong!Password1'
    const newPassword = 'NewStrong!Password2'
    const pool = createMockResetPool({
      id: 101,
      email: 'buyer.reset@example.com',
      fullName: 'Buyer Reset',
      passwordHash: await hashPassword(oldPassword),
      role: 'buyer',
      status: 'active',
      emailVerifiedAt: null,
      mustChangePassword: 1,
    })

    const sentEmails = []
    const mockMailService = {
      sendOtpEmail: vi.fn(async (payload) => {
        sentEmails.push(payload)
        return { delivered: true }
      }),
    }

    const app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.use('/api/v1', createAuthRouter(pool, { mailService: mockMailService }))
    app.use(errorHandler)

    // 1. Request reset OTP
    const forgotRes = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'buyer.reset@example.com' })
      .expect(200)
    expect(forgotRes.body.success).toBe(true)
    expect(forgotRes.body.data).toEqual({ sent: true })
    expect(sentEmails).toHaveLength(1)
    expect(sentEmails[0].purpose).toBe('password_reset')

    // 2. Verify OTP -> receive single-use resetToken
    const verifyRes = await request(app)
      .post('/api/v1/auth/forgot-password/verify')
      .send({ email: 'buyer.reset@example.com', otp: sentEmails[0].code })
      .expect(200)
    const { resetToken } = verifyRes.body.data
    expect(resetToken).toMatch(/^[a-f0-9]{64}$/)

    // 3. Reset password -> updates password, sets email_verified_at, revokes all sessions, no session cookie
    const resetRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({
        resetToken,
        newPassword,
        confirmPassword: newPassword,
      })
      .expect(200)
    expect(resetRes.body.data).toEqual({ reset: true })
    expect(resetRes.headers['set-cookie']).toBeUndefined()

    expect(await verifyPassword(newPassword, pool.user.passwordHash)).toBe(true)
    expect(pool.user.mustChangePassword).toBe(0)
    expect(pool.user.emailVerifiedAt).not.toBeNull()
    expect(pool.sessions.every((s) => s.revokedAt !== null)).toBe(true)
    expect(pool.auditLogs.some((l) => l.action === 'auth.password_reset')).toBe(true)

    // 4. Reusing the same resetToken fails
    const reuseRes = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({
        resetToken,
        newPassword: 'AnotherStrong!Password3',
        confirmPassword: 'AnotherStrong!Password3',
      })
      .expect(400)
    expect(reuseRes.body.error.code).toBe('invalid_or_expired_reset_token')
  })
})
