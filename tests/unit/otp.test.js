import { describe, expect, it } from 'vitest'
import {
  assertOtpPepperConfigured,
  generateOtpCode,
  hashOtpCode,
  issueOtpForUser,
  OTP_PURPOSE_EMAIL_VERIFY,
  verifyAndConsumeOtp,
  verifyOtpHash,
} from '../../src/modules/auth/otp.js'

function createInMemoryOtpConn() {
  let nextId = 1
  const rows = []

  return {
    rows,
    async query(sql, params) {
      if (sql.includes('FROM auth_otps') && sql.includes('created_at >=')) {
        const [userId, purpose, since] = params
        const filtered = rows
          .filter((r) => r.userId === userId && r.purpose === purpose && r.createdAt >= since)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
        return [filtered.map((r) => ({ id: r.id, createdAt: r.createdAt }))]
      }
      if (sql.includes('FROM auth_otps') && sql.includes('consumed_at IS NULL')) {
        const [userId, purpose] = params
        const active = rows
          .filter((r) => r.userId === userId && r.purpose === purpose && r.consumedAt === null)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)
          .slice(0, 1)
          .map((r) => ({ ...r }))
        return [active]
      }
      throw new Error(`Unexpected query: ${sql}`)
    },
    async execute(sql, params) {
      if (sql.includes('UPDATE auth_otps') && sql.includes('SET consumed_at = ?') && sql.includes('WHERE user_id = ?')) {
        const [consumedAt, userId, purpose] = params
        for (const r of rows) {
          if (r.userId === userId && r.purpose === purpose && r.consumedAt === null) {
            r.consumedAt = consumedAt
          }
        }
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('INSERT INTO auth_otps')) {
        const [userId, purpose, codeHash, expiresAt, maxAttempts, ipAddress, createdAt] = params
        const id = nextId++
        rows.push({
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
      if (sql.includes('UPDATE auth_otps') && sql.includes('SET attempts = ?')) {
        const row = rows.find((r) => r.id === params[params.length - 1])
        row.attempts = params[0]
        if (params.length === 3) {
          row.consumedAt = params[1]
        }
        return [{ affectedRows: 1 }]
      }
      if (sql.includes('UPDATE auth_otps') && sql.includes('SET consumed_at = ?') && sql.includes('WHERE id = ?')) {
        const row = rows.find((r) => r.id === params[params.length - 1])
        row.consumedAt = params[0]
        if (params.length === 4) {
          row.resetTokenHash = params[1]
          row.resetTokenExpiresAt = params[2]
        }
        return [{ affectedRows: 1 }]
      }
      throw new Error(`Unexpected execute: ${sql}`)
    },
  }
}

describe('otp.js', () => {
  const env = { NODE_ENV: 'test', OTP_PEPPER: 'unit-test-pepper-secret' }

  it('requires OTP_PEPPER in production', () => {
    expect(() => assertOtpPepperConfigured({ NODE_ENV: 'production', OTP_PEPPER: '' })).toThrow(/OTP_PEPPER/)
    expect(assertOtpPepperConfigured({ NODE_ENV: 'production', OTP_PEPPER: 'prod-secret' })).toBe('prod-secret')
  })

  it('generates 6-digit numeric codes and verifies HMAC-SHA256 hashes', () => {
    const code = generateOtpCode()
    expect(code).toMatch(/^\d{6}$/)
    const hash = hashOtpCode(code, { userId: 42, purpose: OTP_PURPOSE_EMAIL_VERIFY, env })
    expect(hash).toHaveLength(64)
    expect(verifyOtpHash(code, hash, { userId: 42, purpose: OTP_PURPOSE_EMAIL_VERIFY, env })).toBe(true)
    expect(verifyOtpHash('000000', hash, { userId: 99, purpose: OTP_PURPOSE_EMAIL_VERIFY, env })).toBe(false)
  })

  it('issues, verifies, and consumes OTP; rejects reuse', async () => {
    const conn = createInMemoryOtpConn()
    const t0 = new Date('2026-12-18T10:00:00.000Z')
    const issued = await issueOtpForUser(conn, {
      userId: 7,
      purpose: OTP_PURPOSE_EMAIL_VERIFY,
      now: t0,
      env,
    })
    expect(issued.issued).toBe(true)
    expect(issued.code).toMatch(/^\d{6}$/)

    const res = await verifyAndConsumeOtp(conn, {
      userId: 7,
      purpose: OTP_PURPOSE_EMAIL_VERIFY,
      code: issued.code,
      now: new Date(t0.getTime() + 60_000),
      env,
    })
    expect(res).toEqual({ verified: true })

    await expect(
      verifyAndConsumeOtp(conn, {
        userId: 7,
        purpose: OTP_PURPOSE_EMAIL_VERIFY,
        code: issued.code,
        now: new Date(t0.getTime() + 65_000),
        env,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_or_expired_otp' })
  })

  it('rejects expired OTP after 10 minutes', async () => {
    const conn = createInMemoryOtpConn()
    const t0 = new Date('2026-12-18T10:00:00.000Z')
    const issued = await issueOtpForUser(conn, {
      userId: 7,
      purpose: OTP_PURPOSE_EMAIL_VERIFY,
      now: t0,
      env,
    })

    await expect(
      verifyAndConsumeOtp(conn, {
        userId: 7,
        purpose: OTP_PURPOSE_EMAIL_VERIFY,
        code: issued.code,
        now: new Date(t0.getTime() + 10 * 60_000 + 1),
        env,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_or_expired_otp' })
  })

  it('kills OTP after 5 wrong attempts', async () => {
    const conn = createInMemoryOtpConn()
    const t0 = new Date('2026-12-18T10:00:00.000Z')
    const issued = await issueOtpForUser(conn, {
      userId: 7,
      purpose: OTP_PURPOSE_EMAIL_VERIFY,
      now: t0,
      env,
    })
    const wrongCode = issued.code === '000000' ? '111111' : '000000'

    for (let i = 0; i < 5; i += 1) {
      await expect(
        verifyAndConsumeOtp(conn, {
          userId: 7,
          purpose: OTP_PURPOSE_EMAIL_VERIFY,
          code: wrongCode,
          now: new Date(t0.getTime() + 10_000 + i),
          env,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_or_expired_otp' })
    }

    // Even the real code now fails because max_attempts (5) consumed the OTP
    await expect(
      verifyAndConsumeOtp(conn, {
        userId: 7,
        purpose: OTP_PURPOSE_EMAIL_VERIFY,
        code: issued.code,
        now: new Date(t0.getTime() + 20_000),
        env,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_or_expired_otp' })
  })

  it('enforces 60s resend cooldown and consumes older OTP when issuing a new one', async () => {
    const conn = createInMemoryOtpConn()
    const t0 = new Date('2026-12-18T10:00:00.000Z')
    const first = await issueOtpForUser(conn, {
      userId: 7,
      purpose: OTP_PURPOSE_EMAIL_VERIFY,
      now: t0,
      env,
    })

    await expect(
      issueOtpForUser(conn, {
        userId: 7,
        purpose: OTP_PURPOSE_EMAIL_VERIFY,
        now: new Date(t0.getTime() + 30_000),
        env,
      }),
    ).rejects.toMatchObject({ status: 429, code: 'otp_cooldown' })

    const second = await issueOtpForUser(conn, {
      userId: 7,
      purpose: OTP_PURPOSE_EMAIL_VERIFY,
      now: new Date(t0.getTime() + 61_000),
      env,
    })
    expect(second.issued).toBe(true)
    expect(conn.rows[0].consumedAt).not.toBeNull()
    expect(conn.rows[1].consumedAt).toBeNull()

    await expect(
      verifyAndConsumeOtp(conn, {
        userId: 7,
        purpose: OTP_PURPOSE_EMAIL_VERIFY,
        code: second.code,
        now: new Date(t0.getTime() + 62_000),
        env,
      }),
    ).resolves.toEqual({ verified: true })
    expect(first.otpId).not.toBe(second.otpId)
  })
})
