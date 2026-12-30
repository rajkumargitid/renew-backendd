export async function findUserByEmail(executor, normalizedEmail) {
  try {
    const [rows] = await executor.query(
      `SELECT u.id, u.email, u.full_name AS fullName, u.phone, u.password_hash AS passwordHash,
              u.role, u.status, u.email_verified_at AS emailVerifiedAt,
              u.must_change_password AS mustChangePassword,
              sp.id AS sellerProfileId, sp.store_name AS storeName, sp.store_slug AS storeSlug,
              sp.business_name AS businessName, sp.kyc_status AS kycStatus, sp.review_note AS reviewNote
       FROM users u
       LEFT JOIN seller_profiles sp ON sp.user_id = u.id
       WHERE u.email = ?
       LIMIT 1`,
      [normalizedEmail],
    )
    return rows[0] ?? null
  } catch (err) {
    if (err?.code === 'ER_BAD_FIELD_ERROR' || err?.errno === 1054) {
      const [rows] = await executor.query(
        `SELECT u.id, u.email, u.full_name AS fullName, u.phone, u.password_hash AS passwordHash,
                u.role, u.status, u.email_verified_at AS emailVerifiedAt,
                sp.id AS sellerProfileId, sp.store_name AS storeName, sp.store_slug AS storeSlug,
                sp.business_name AS businessName, sp.kyc_status AS kycStatus, sp.review_note AS reviewNote
         FROM users u
         LEFT JOIN seller_profiles sp ON sp.user_id = u.id
         WHERE u.email = ?
         LIMIT 1`,
        [normalizedEmail],
      )
      return rows[0] ?? null
    }
    throw err
  }
}

export async function createUser(executor, { email, fullName, phone = null, passwordHash, role, emailVerifiedAt = null }) {
  const [result] = await executor.query(
    `INSERT INTO users (email, full_name, phone, password_hash, role, status, email_verified_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
    [email, fullName, phone ?? null, passwordHash, role, emailVerifiedAt],
  )
  return result.insertId
}

export async function createSellerProfile(
  executor,
  {
    userId,
    storeName,
    storeSlug,
    businessName,
    businessType = 'proprietorship',
    gstin = null,
    stateCode,
    serviceRegion = null,
    supportEmail = null,
    supportPhone = null,
  },
) {
  const [result] = await executor.query(
    `INSERT INTO seller_profiles
      (user_id, store_name, store_slug, business_name, business_type, gstin, state_code, service_region, support_email, support_phone, kyc_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft')`,
    [
      userId,
      storeName,
      storeSlug,
      businessName,
      businessType,
      gstin ?? null,
      stateCode,
      serviceRegion ?? null,
      supportEmail ?? null,
      supportPhone ?? null,
    ],
  )
  return result.insertId
}

export async function createSession(executor, { userId, tokenHash, ipAddress = null, userAgent = null, expiresAt }) {
  const [result] = await executor.query(
    `INSERT INTO sessions (user_id, token_hash, ip_address, user_agent, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    [userId, tokenHash, ipAddress ?? null, userAgent ? userAgent.slice(0, 255) : null, expiresAt],
  )
  return result.insertId
}

export async function findActiveSessionByTokenHash(executor, tokenHash) {
  try {
    const [rows] = await executor.query(
      `SELECT s.id AS sessionId, s.user_id AS userId, s.expires_at AS expiresAt, s.revoked_at AS revokedAt,
              u.email, u.full_name AS fullName, u.phone, u.role, u.status AS userStatus,
              u.email_verified_at AS emailVerifiedAt, u.must_change_password AS mustChangePassword,
              sp.id AS sellerProfileId, sp.store_name AS storeName, sp.store_slug AS storeSlug,
              sp.business_name AS businessName, sp.kyc_status AS kycStatus, sp.review_note AS reviewNote
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       LEFT JOIN seller_profiles sp ON sp.user_id = u.id
       WHERE s.token_hash = ?
         AND s.revoked_at IS NULL
         AND s.expires_at > UTC_TIMESTAMP(3)
       LIMIT 1`,
      [tokenHash],
    )
    return rows[0] ?? null
  } catch (err) {
    if (err?.code === 'ER_BAD_FIELD_ERROR' || err?.errno === 1054) {
      const [rows] = await executor.query(
        `SELECT s.id AS sessionId, s.user_id AS userId, s.expires_at AS expiresAt, s.revoked_at AS revokedAt,
                u.email, u.full_name AS fullName, u.phone, u.role, u.status AS userStatus, u.email_verified_at AS emailVerifiedAt,
                sp.id AS sellerProfileId, sp.store_name AS storeName, sp.store_slug AS storeSlug,
                sp.business_name AS businessName, sp.kyc_status AS kycStatus, sp.review_note AS reviewNote
         FROM sessions s
         INNER JOIN users u ON u.id = s.user_id
         LEFT JOIN seller_profiles sp ON sp.user_id = u.id
         WHERE s.token_hash = ?
           AND s.revoked_at IS NULL
           AND s.expires_at > UTC_TIMESTAMP(3)
         LIMIT 1`,
        [tokenHash],
      )
      return rows[0] ?? null
    }
    throw err
  }
}

export async function touchUserLastLogin(executor, userId) {
  try {
    await executor.query('UPDATE users SET last_login_at = UTC_TIMESTAMP(3) WHERE id = ?', [userId])
  } catch (err) {
    if (err?.code !== 'ER_BAD_FIELD_ERROR' && err?.errno !== 1054) throw err
  }
}

export async function revokeAllUserSessions(executor, userId) {
  const [result] = await executor.query(
    `UPDATE sessions
     SET revoked_at = UTC_TIMESTAMP(3)
     WHERE user_id = ? AND revoked_at IS NULL`,
    [userId],
  )
  return Number(result.affectedRows || 0)
}

export async function touchSessionLastSeen(executor, sessionId) {
  await executor.query('UPDATE sessions SET last_seen_at = UTC_TIMESTAMP(3) WHERE id = ?', [sessionId])
}

export async function revokeSessionByTokenHash(executor, tokenHash) {
  const [result] = await executor.query(
    `UPDATE sessions
     SET revoked_at = UTC_TIMESTAMP(3)
     WHERE token_hash = ? AND revoked_at IS NULL`,
    [tokenHash],
  )
  return result.affectedRows > 0
}

export async function markUserEmailVerified(executor, userId, verifiedAt = new Date()) {
  const [result] = await executor.query(
    `UPDATE users
     SET email_verified_at = ?
     WHERE id = ? AND email_verified_at IS NULL`,
    [verifiedAt, userId],
  )
  return result.affectedRows > 0
}

export async function findActiveResetTokenForUpdate(conn, resetTokenHash) {
  const [rows] = await conn.query(
    `SELECT id, user_id AS userId, reset_token_expires_at AS resetTokenExpiresAt
     FROM auth_otps
     WHERE reset_token_hash = ? AND purpose = 'password_reset'
     LIMIT 1
     FOR UPDATE`,
    [resetTokenHash],
  )
  return rows[0] || null
}

export async function consumeResetToken(conn, otpId) {
  await conn.execute(
    `UPDATE auth_otps
     SET reset_token_hash = NULL, reset_token_expires_at = NULL
     WHERE id = ?`,
    [otpId],
  )
}

export async function updateUserPasswordReset(conn, { userId, passwordHash }) {
  await conn.execute(
    `UPDATE users
     SET password_hash = ?,
         must_change_password = FALSE,
         password_changed_at = UTC_TIMESTAMP(3),
         email_verified_at = COALESCE(email_verified_at, UTC_TIMESTAMP(3))
     WHERE id = ?`,
    [passwordHash, userId],
  )
}
