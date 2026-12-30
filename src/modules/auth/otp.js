import crypto from 'node:crypto'

export const OTP_PURPOSE_EMAIL_VERIFY = 'email_verify'
export const OTP_PURPOSE_PASSWORD_RESET = 'password_reset'
export const OTP_TTL_MS = 10 * 60 * 1000
export const OTP_COOLDOWN_MS = 60 * 1000
export const OTP_MAX_ATTEMPTS = 5
export const OTP_MAX_SENDS_PER_HOUR = 5
export const RESET_TOKEN_TTL_MS = 10 * 60 * 1000

const DEV_FALLBACK_PEPPER = 'aminoweb-dev-only-otp-pepper'

export function getOtpPepper(env = process.env) {
  const configured = String(env.OTP_PEPPER || '').trim()
  if (configured) return configured
  if (env.NODE_ENV === 'production') {
    throw new Error('OTP_PEPPER must be configured in production.')
  }
  return DEV_FALLBACK_PEPPER
}

export function assertOtpPepperConfigured(env = process.env) {
  return getOtpPepper(env)
}

export function generateOtpCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
}

export function hashOtpCode(code, { userId, purpose, env = process.env }) {
  const pepper = getOtpPepper(env)
  return crypto
    .createHmac('sha256', pepper)
    .update(`${userId}:${purpose}:${String(code)}`, 'utf8')
    .digest('hex')
}

export function verifyOtpHash(code, expectedHash, { userId, purpose, env = process.env }) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof expectedHash !== 'string' || expectedHash.length !== 64) {
    return false
  }
  const actualHash = hashOtpCode(code, { userId, purpose, env })
  const actualBuf = Buffer.from(actualHash, 'hex')
  const expectedBuf = Buffer.from(expectedHash, 'hex')
  if (actualBuf.length !== expectedBuf.length || actualBuf.length === 0) {
    return false
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf)
}

export function generateResetToken() {
  return crypto.randomBytes(32).toString('hex')
}

export function hashResetToken(rawToken) {
  if (typeof rawToken !== 'string' || !/^[a-f0-9]{64}$/i.test(rawToken)) {
    return null
  }
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex')
}

function createOtpError(status = 400, code = 'invalid_or_expired_otp', message = 'The verification code is invalid or has expired.') {
  const err = new Error(message)
  err.status = status
  err.code = code
  err.publicMessage = message
  return err
}

/**
 * Issues a new OTP inside an active DB transaction/connection:
 * - Enforces 60s cooldown since last OTP for (userId, purpose)
 * - Enforces max 5 OTPs in the last hour for (userId, purpose)
 * - Consumes any prior unconsumed OTPs for (userId, purpose)
 * - Inserts a new hashed 6-digit OTP valid for 10 minutes
 */
export async function issueOtpForUser(
  conn,
  {
    userId,
    purpose,
    ipAddress = null,
    now = new Date(),
    silentOnLimit = false,
    env = process.env,
  },
) {
  const [recentRows] = await conn.query(
    `SELECT id, created_at AS createdAt
     FROM auth_otps
     WHERE user_id = ? AND purpose = ? AND created_at >= ?
     ORDER BY created_at DESC, id DESC`,
    [userId, purpose, new Date(now.getTime() - 60 * 60 * 1000)],
  )

  if (recentRows.length >= OTP_MAX_SENDS_PER_HOUR) {
    if (silentOnLimit) return { issued: false, reason: 'hourly_limit' }
    throw createOtpError(429, 'otp_rate_limited', 'Too many verification code requests. Try again later.')
  }

  const latest = recentRows[0]
  if (latest) {
    const elapsedMs = now.getTime() - new Date(latest.createdAt).getTime()
    if (elapsedMs < OTP_COOLDOWN_MS) {
      if (silentOnLimit) return { issued: false, reason: 'cooldown' }
      throw createOtpError(429, 'otp_cooldown', 'Please wait 60 seconds before requesting a new verification code.')
    }
  }

  await conn.execute(
    `UPDATE auth_otps
     SET consumed_at = ?
     WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL`,
    [now, userId, purpose],
  )

  const code = generateOtpCode()
  const codeHash = hashOtpCode(code, { userId, purpose, env })
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS)

  const [insertRes] = await conn.execute(
    `INSERT INTO auth_otps (user_id, purpose, code_hash, expires_at, attempts, max_attempts, ip_address, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    [userId, purpose, codeHash, expiresAt, OTP_MAX_ATTEMPTS, ipAddress, now],
  )

  return {
    issued: true,
    otpId: insertRes.insertId,
    code,
    expiresAt,
  }
}

/**
 * Verifies the latest active OTP for (userId, purpose) inside a transaction:
 * - Increments attempts on mismatch and consumes the OTP once attempts >= max_attempts
 * - Throws a single generic error for wrong, expired, or consumed codes
 * - Optionally stores a single-use reset_token_hash on success
 */
export async function verifyAndConsumeOtp(
  conn,
  {
    userId,
    purpose,
    code,
    now = new Date(),
    issueResetToken = false,
    env = process.env,
  },
) {
  const [rows] = await conn.query(
    `SELECT id, code_hash AS codeHash, expires_at AS expiresAt, attempts, max_attempts AS maxAttempts, consumed_at AS consumedAt
     FROM auth_otps
     WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT 1
     FOR UPDATE`,
    [userId, purpose],
  )

  const otp = rows[0]
  if (!otp || otp.consumedAt || new Date(otp.expiresAt).getTime() <= now.getTime() || Number(otp.attempts) >= Number(otp.maxAttempts)) {
    throw createOtpError()
  }

  const valid = verifyOtpHash(code, otp.codeHash, { userId, purpose, env })
  if (!valid) {
    const nextAttempts = Number(otp.attempts) + 1
    const exhausted = nextAttempts >= Number(otp.maxAttempts)
    await conn.execute(
      `UPDATE auth_otps
       SET attempts = ?, consumed_at = ${exhausted ? '?' : 'consumed_at'}
       WHERE id = ?`,
      exhausted ? [nextAttempts, now, otp.id] : [nextAttempts, otp.id],
    )
    throw createOtpError()
  }

  if (issueResetToken) {
    const rawResetToken = generateResetToken()
    const resetTokenHash = hashResetToken(rawResetToken)
    const resetTokenExpiresAt = new Date(now.getTime() + RESET_TOKEN_TTL_MS)
    await conn.execute(
      `UPDATE auth_otps
       SET consumed_at = ?, reset_token_hash = ?, reset_token_expires_at = ?
       WHERE id = ?`,
      [now, resetTokenHash, resetTokenExpiresAt, otp.id],
    )
    return { verified: true, resetToken: rawResetToken, resetTokenExpiresAt }
  }

  await conn.execute('UPDATE auth_otps SET consumed_at = ? WHERE id = ?', [now, otp.id])
  return { verified: true }
}
