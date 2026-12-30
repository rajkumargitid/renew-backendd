import crypto from 'node:crypto'
import { createMailService } from '../../services/mail.service.js'
import { recordAuditLog } from '../audit/audit.repository.js'
import {
  consumeResetToken,
  createSellerProfile,
  createSession,
  createUser,
  findActiveResetTokenForUpdate,
  findActiveSessionByTokenHash,
  findUserByEmail,
  markUserEmailVerified,
  revokeAllUserSessions,
  revokeSessionByTokenHash,
  touchUserLastLogin,
  updateUserPasswordReset,
} from './auth.repository.js'
import {
  hashResetToken,
  issueOtpForUser,
  OTP_PURPOSE_EMAIL_VERIFY,
  OTP_PURPOSE_PASSWORD_RESET,
  verifyAndConsumeOtp,
} from './otp.js'
import { hashPassword, verifyPassword } from './password.js'
import { generateSessionToken, hashSessionToken, SESSION_TTL_MS } from './session.js'

const DUMMY_PASSWORD_HASH = `scrypt$N=32768,r=8,p=1$00112233445566778899aabbccddeeff$${'0'.repeat(128)}`
const EMAIL_OTP_ROLES = new Set(['buyer', 'seller'])

function createHttpError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

function slugifyStoreName(name) {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
  const suffix = crypto.randomBytes(3).toString('hex')
  return `${base || 'seller'}-${suffix}`
}

function toSafeUser(row) {
  return {
    id: row.id ?? row.userId,
    email: row.email,
    fullName: row.fullName,
    phone: row.phone ?? null,
    role: row.role,
    status: row.status ?? row.userStatus,
    emailVerifiedAt: row.emailVerifiedAt ?? null,
    mustChangePassword: Boolean(row.mustChangePassword),
  }
}

function toSafeSellerProfile(row) {
  if (!row.sellerProfileId) return null
  return {
    id: row.sellerProfileId,
    storeName: row.storeName,
    storeSlug: row.storeSlug,
    businessName: row.businessName,
    kycStatus: row.kycStatus,
    reviewNote: row.reviewNote ?? null,
  }
}

export function createAuthService(pool, { mailService = createMailService() } = {}) {
  async function issueOtpTransaction(userId, purpose, ipAddress = null) {
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      const otpResult = await issueOtpForUser(conn, {
        userId,
        purpose,
        ipAddress,
        silentOnLimit: true,
      })
      await conn.commit()
      return otpResult
    } catch (err) {
      await conn.rollback().catch(() => {})
      throw err
    } finally {
      conn.release()
    }
  }

  return {
    async registerBuyer(input, { ipAddress = null } = {}) {
      const passwordHash = await hashPassword(input.password)
      const conn = await pool.getConnection()
      let userId
      let otpResult
      try {
        await conn.beginTransaction()
        userId = await createUser(conn, {
          email: input.email,
          fullName: input.fullName,
          phone: input.phone,
          passwordHash,
          role: 'buyer',
        })
        otpResult = await issueOtpForUser(conn, {
          userId,
          purpose: OTP_PURPOSE_EMAIL_VERIFY,
          ipAddress,
          silentOnLimit: true,
        })
        await recordAuditLog(conn, {
          actorId: userId,
          action: 'auth.buyer_registered',
          entityType: 'user',
          entityId: userId,
          metadata: { role: 'buyer' },
        })
        await conn.commit()
      } catch (err) {
        await conn.rollback().catch(() => {})
        if (err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062) {
          throw createHttpError(409, 'email_already_registered', 'An account with this email already exists.')
        }
        throw err
      } finally {
        conn.release()
      }

      if (otpResult?.issued) {
        await mailService.sendOtpEmail({
          to: input.email,
          fullName: input.fullName,
          purpose: OTP_PURPOSE_EMAIL_VERIFY,
          code: otpResult.code,
        })
      }

      return {
        user: {
          id: userId,
          email: input.email,
          fullName: input.fullName,
          phone: input.phone ?? null,
          role: 'buyer',
          status: 'active',
          emailVerifiedAt: null,
        },
      }
    },

    async registerSeller(input, { ipAddress = null } = {}) {
      const passwordHash = await hashPassword(input.password)
      const storeSlug = slugifyStoreName(input.storeName)
      const conn = await pool.getConnection()
      let userId
      let sellerProfileId
      let otpResult
      try {
        await conn.beginTransaction()
        userId = await createUser(conn, {
          email: input.email,
          fullName: input.fullName,
          phone: input.phone,
          passwordHash,
          role: 'seller',
        })
        sellerProfileId = await createSellerProfile(conn, {
          userId,
          storeName: input.storeName,
          storeSlug,
          businessName: input.businessName,
          businessType: input.businessType,
          gstin: input.gstin,
          stateCode: input.stateCode,
          serviceRegion: input.serviceRegion,
          supportEmail: input.supportEmail,
          supportPhone: input.supportPhone,
        })
        otpResult = await issueOtpForUser(conn, {
          userId,
          purpose: OTP_PURPOSE_EMAIL_VERIFY,
          ipAddress,
          silentOnLimit: true,
        })
        await recordAuditLog(conn, {
          actorId: userId,
          action: 'auth.seller_registered',
          entityType: 'seller_profile',
          entityId: sellerProfileId,
          metadata: { role: 'seller', kycStatus: 'draft' },
        })
        await conn.commit()
      } catch (err) {
        await conn.rollback().catch(() => {})
        if (err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062) {
          throw createHttpError(409, 'email_already_registered', 'An account with this email already exists.')
        }
        throw err
      } finally {
        conn.release()
      }

      if (otpResult?.issued) {
        await mailService.sendOtpEmail({
          to: input.email,
          fullName: input.fullName,
          purpose: OTP_PURPOSE_EMAIL_VERIFY,
          code: otpResult.code,
        })
      }

      return {
        user: {
          id: userId,
          email: input.email,
          fullName: input.fullName,
          phone: input.phone ?? null,
          role: 'seller',
          status: 'active',
          emailVerifiedAt: null,
        },
        sellerProfile: {
          id: sellerProfileId,
          storeName: input.storeName,
          storeSlug,
          businessName: input.businessName,
          kycStatus: 'draft',
          reviewNote: null,
        },
      }
    },

    async login({ email, password, portal, ipAddress = null, userAgent = null }) {
      const user = await findUserByEmail(pool, email)
      if (!user) {
        await verifyPassword(password, DUMMY_PASSWORD_HASH)
        throw createHttpError(401, 'invalid_credentials', 'Invalid email or password.')
      }

      const validPassword = await verifyPassword(password, user.passwordHash)
      if (!validPassword) {
        throw createHttpError(401, 'invalid_credentials', 'Invalid email or password.')
      }

      if (user.status === 'suspended') {
        throw createHttpError(403, 'account_suspended', 'This account has been suspended.')
      }

      if (user.role !== portal) {
        throw createHttpError(403, 'portal_role_mismatch', 'Use the sign-in portal assigned to your account role.')
      }

      if (EMAIL_OTP_ROLES.has(user.role) && !user.emailVerifiedAt) {
        const otpResult = await issueOtpTransaction(user.id, OTP_PURPOSE_EMAIL_VERIFY, ipAddress)
        if (otpResult?.issued) {
          await mailService.sendOtpEmail({
            to: user.email,
            fullName: user.fullName,
            purpose: OTP_PURPOSE_EMAIL_VERIFY,
            code: otpResult.code,
          })
        }
        throw createHttpError(403, 'email_not_verified', 'Verify your email address before signing in.')
      }

      const rawToken = generateSessionToken()
      const tokenHash = hashSessionToken(rawToken)
      const expiresAt = new Date(Date.now() + SESSION_TTL_MS)

      await createSession(pool, {
        userId: user.id,
        tokenHash,
        ipAddress,
        userAgent,
        expiresAt,
      })

      if (user.mustChangePassword !== undefined) {
        await touchUserLastLogin(pool, user.id)
      }

      await recordAuditLog(pool, {
        actorId: user.id,
        action: 'auth.login',
        entityType: 'user',
        entityId: user.id,
        metadata: { portal, role: user.role },
      })

      return {
        rawToken,
        expiresAt,
        user: toSafeUser(user),
        sellerProfile: toSafeSellerProfile(user),
      }
    },

    async changePassword({ userId, currentPassword, newPassword, ipAddress = null, userAgent = null }) {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const [rows] = await conn.query(
          `SELECT id, email, full_name AS fullName, phone, password_hash AS passwordHash,
                  role, status, email_verified_at AS emailVerifiedAt,
                  must_change_password AS mustChangePassword
           FROM users
           WHERE id = ?
           LIMIT 1 FOR UPDATE`,
          [userId],
        )
        const user = rows[0]
        if (!user) {
          throw createHttpError(404, 'user_not_found', 'Account not found.')
        }
        if (user.status === 'suspended') {
          throw createHttpError(403, 'account_suspended', 'This account has been suspended.')
        }

        const validCurrent = await verifyPassword(currentPassword, user.passwordHash)
        if (!validCurrent) {
          throw createHttpError(401, 'invalid_current_password', 'Current password is incorrect.')
        }
        if (currentPassword === newPassword) {
          throw createHttpError(422, 'same_password', 'New password must differ from your current password.')
        }

        const nextHash = await hashPassword(newPassword)
        await conn.execute(
          `UPDATE users
           SET password_hash = ?, must_change_password = FALSE, password_changed_at = UTC_TIMESTAMP(3)
           WHERE id = ?`,
          [nextHash, userId],
        )

        const revokedSessions = await revokeAllUserSessions(conn, userId)
        const rawToken = generateSessionToken()
        const tokenHash = hashSessionToken(rawToken)
        const expiresAt = new Date(Date.now() + SESSION_TTL_MS)

        await createSession(conn, {
          userId,
          tokenHash,
          ipAddress,
          userAgent,
          expiresAt,
        })

        await recordAuditLog(conn, {
          actorId: userId,
          action: 'auth.password_changed',
          entityType: 'user',
          entityId: userId,
          metadata: { role: user.role, wasForced: Boolean(user.mustChangePassword), revokedSessions },
          ipAddress,
          userAgent,
        })

        await conn.commit()
        return {
          rawToken,
          expiresAt,
          user: { ...toSafeUser(user), mustChangePassword: false },
        }
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    },

    async logout(rawToken) {
      const tokenHash = hashSessionToken(rawToken)
      if (!tokenHash) return { revoked: false }

      const session = await findActiveSessionByTokenHash(pool, tokenHash)
      const revoked = await revokeSessionByTokenHash(pool, tokenHash)
      if (revoked && session) {
        await recordAuditLog(pool, {
          actorId: session.userId,
          action: 'auth.logout',
          entityType: 'user',
          entityId: session.userId,
          metadata: { role: session.role },
        })
      }
      return { revoked }
    },

    async requestEmailVerification({ email, ipAddress = null }) {
      const user = await findUserByEmail(pool, email)
      if (user && user.status === 'active' && EMAIL_OTP_ROLES.has(user.role) && !user.emailVerifiedAt) {
        const otpResult = await issueOtpTransaction(user.id, OTP_PURPOSE_EMAIL_VERIFY, ipAddress)
        if (otpResult?.issued) {
          await mailService.sendOtpEmail({
            to: user.email,
            fullName: user.fullName,
            purpose: OTP_PURPOSE_EMAIL_VERIFY,
            code: otpResult.code,
          })
        }
      }
      return { sent: true }
    },

    async confirmEmailVerification({ email, otp, ipAddress = null, userAgent = null }) {
      const user = await findUserByEmail(pool, email)
      if (!user || user.status === 'suspended' || !EMAIL_OTP_ROLES.has(user.role)) {
        throw createHttpError(400, 'invalid_or_expired_otp', 'The verification code is invalid or has expired.')
      }

      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        await verifyAndConsumeOtp(conn, {
          userId: user.id,
          purpose: OTP_PURPOSE_EMAIL_VERIFY,
          code: otp,
        })
        await markUserEmailVerified(conn, user.id)
        await recordAuditLog(conn, {
          actorId: user.id,
          action: 'auth.email_verified',
          entityType: 'user',
          entityId: user.id,
          metadata: { role: user.role },
          ipAddress,
          userAgent,
        })
        await conn.commit()
        return { verified: true }
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    },

    async requestPasswordReset({ email, ipAddress = null }) {
      const user = await findUserByEmail(pool, email)
      if (user && user.status === 'active' && EMAIL_OTP_ROLES.has(user.role)) {
        const otpResult = await issueOtpTransaction(user.id, OTP_PURPOSE_PASSWORD_RESET, ipAddress)
        if (otpResult?.issued) {
          await mailService.sendOtpEmail({
            to: user.email,
            fullName: user.fullName,
            purpose: OTP_PURPOSE_PASSWORD_RESET,
            code: otpResult.code,
          })
        }
      }
      return { sent: true }
    },

    async verifyPasswordResetOtp({ email, otp }) {
      const user = await findUserByEmail(pool, email)
      if (!user || user.status !== 'active' || !EMAIL_OTP_ROLES.has(user.role)) {
        throw createHttpError(400, 'invalid_or_expired_otp', 'The verification code is invalid or has expired.')
      }

      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const result = await verifyAndConsumeOtp(conn, {
          userId: user.id,
          purpose: OTP_PURPOSE_PASSWORD_RESET,
          code: otp,
          issueResetToken: true,
        })
        await conn.commit()
        return { resetToken: result.resetToken }
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    },

    async resetPassword({ resetToken, newPassword, ipAddress = null, userAgent = null }) {
      const tokenHash = hashResetToken(resetToken)
      if (!tokenHash) {
        throw createHttpError(400, 'invalid_or_expired_reset_token', 'The password reset token is invalid or has expired.')
      }

      const passwordHash = await hashPassword(newPassword)
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const resetRow = await findActiveResetTokenForUpdate(conn, tokenHash)
        if (!resetRow || new Date(resetRow.resetTokenExpiresAt).getTime() <= Date.now()) {
          throw createHttpError(400, 'invalid_or_expired_reset_token', 'The password reset token is invalid or has expired.')
        }

        await updateUserPasswordReset(conn, {
          userId: resetRow.userId,
          passwordHash,
        })
        const revokedSessions = await revokeAllUserSessions(conn, resetRow.userId)
        await consumeResetToken(conn, resetRow.id)
        await recordAuditLog(conn, {
          actorId: resetRow.userId,
          action: 'auth.password_reset',
          entityType: 'user',
          entityId: resetRow.userId,
          metadata: { revokedSessions },
          ipAddress,
          userAgent,
        })
        await conn.commit()
        return { reset: true }
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    },
  }
}
