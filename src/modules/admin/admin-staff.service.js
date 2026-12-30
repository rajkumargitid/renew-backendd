import { recordAuditLog } from '../audit/audit.repository.js'
import { revokeAllUserSessions } from '../auth/auth.repository.js'
import { hashPassword } from '../auth/password.js'

export const STAFF_ALLOWED_ROLES = Object.freeze(['image_verifier', 'blog_manager'])

function createHttpError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, '\\$&')
}

function toSafeStaffRow(row) {
  return {
    id: Number(row.id),
    email: row.email,
    fullName: row.fullName,
    phone: row.phone ?? null,
    role: row.role,
    status: row.status,
    mustChangePassword: Boolean(row.mustChangePassword),
    lastLoginAt: row.lastLoginAt ?? null,
    passwordChangedAt: row.passwordChangedAt ?? null,
    createdBy: row.createdBy ? Number(row.createdBy) : null,
    createdByName: row.createdByName ?? null,
    createdByEmail: row.createdByEmail ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function createAdminStaffService(pool) {
  return {
    async listStaff({ page = 1, pageSize = 10, q = '', status = 'all', role = 'all' } = {}) {
      const safeRoles = role !== 'all' && STAFF_ALLOWED_ROLES.includes(role) ? [role] : [...STAFF_ALLOWED_ROLES]
      const conditions = [`u.role IN (${safeRoles.map(() => '?').join(', ')})`]
      const params = [...safeRoles]

      if (status !== 'all') {
        conditions.push('u.status = ?')
        params.push(status)
      }
      if (q) {
        const like = `%${escapeLike(q)}%`
        conditions.push(`(u.full_name LIKE ? ESCAPE '\\\\' OR u.email LIKE ? ESCAPE '\\\\')`)
        params.push(like, like)
      }

      const whereSql = conditions.join(' AND ')
      const [[countRow]] = await pool.query(`SELECT COUNT(*) AS total FROM users u WHERE ${whereSql}`, params)
      const total = Number(countRow?.total || 0)
      const offset = (page - 1) * pageSize

      const [rows] = await pool.query(
        `SELECT u.id, u.email, u.full_name AS fullName, u.phone, u.role, u.status,
                u.must_change_password AS mustChangePassword,
                u.last_login_at AS lastLoginAt,
                u.password_changed_at AS passwordChangedAt,
                u.created_by AS createdBy,
                creator.full_name AS createdByName,
                creator.email AS createdByEmail,
                u.created_at AS createdAt,
                u.updated_at AS updatedAt
         FROM users u
         LEFT JOIN users creator ON creator.id = u.created_by
         WHERE ${whereSql}
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )

      return {
        items: rows.map(toSafeStaffRow),
        pagination: {
          page,
          pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        },
      }
    },

    async createStaff(adminUserId, { fullName, email, phone = null, role, temporaryPassword }, requestMeta = {}) {
      if (!STAFF_ALLOWED_ROLES.includes(role)) {
        throw createHttpError(403, 'forbidden_staff_role', 'Only approved staff roles may be created here.')
      }

      const passwordHash = await hashPassword(temporaryPassword)
      const conn = await pool.getConnection()
      let staffUserId
      try {
        await conn.beginTransaction()
        const [result] = await conn.execute(
          `INSERT INTO users (email, full_name, phone, password_hash, role, status, email_verified_at, created_by, must_change_password)
           VALUES (?, ?, ?, ?, ?, 'active', UTC_TIMESTAMP(3), ?, TRUE)`,
          [email, fullName, phone ?? null, passwordHash, role, adminUserId],
        )
        staffUserId = result.insertId

        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'admin.staff_created',
          entityType: 'user',
          entityId: String(staffUserId),
          metadata: { role, email, mustChangePassword: true },
          ipAddress: requestMeta.ipAddress ?? null,
          userAgent: requestMeta.userAgent ?? null,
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

      const [rows] = await pool.query(
        `SELECT u.id, u.email, u.full_name AS fullName, u.phone, u.role, u.status,
                u.must_change_password AS mustChangePassword,
                u.last_login_at AS lastLoginAt,
                u.password_changed_at AS passwordChangedAt,
                u.created_by AS createdBy,
                creator.full_name AS createdByName,
                creator.email AS createdByEmail,
                u.created_at AS createdAt,
                u.updated_at AS updatedAt
         FROM users u
         LEFT JOIN users creator ON creator.id = u.created_by
         WHERE u.id = ?
         LIMIT 1`,
        [staffUserId],
      )
      return { staff: toSafeStaffRow(rows[0]) }
    },

    async updateStaffStatus(adminUserId, staffUserId, { status, reason }, requestMeta = {}) {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const [rows] = await conn.query(
          `SELECT id, email, full_name AS fullName, role, status
           FROM users
           WHERE id = ?
           LIMIT 1 FOR UPDATE`,
          [staffUserId],
        )
        const target = rows[0]
        if (!target) {
          throw createHttpError(404, 'user_not_found', 'Staff account not found.')
        }
        if (!STAFF_ALLOWED_ROLES.includes(target.role)) {
          throw createHttpError(403, 'non_staff_account', 'Only staff accounts can be managed from Staff Management.')
        }

        await conn.execute('UPDATE users SET status = ? WHERE id = ?', [status, staffUserId])

        let sessionsRevoked = 0
        if (status === 'suspended') {
          sessionsRevoked = await revokeAllUserSessions(conn, staffUserId)
        }

        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: status === 'suspended' ? 'admin.staff_suspended' : 'admin.staff_activated',
          entityType: 'user',
          entityId: String(staffUserId),
          metadata: { role: target.role, previousStatus: target.status, status, reason, sessionsRevoked },
          ipAddress: requestMeta.ipAddress ?? null,
          userAgent: requestMeta.userAgent ?? null,
        })

        await conn.commit()
        return { userId: Number(staffUserId), status, sessionsRevoked }
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    },

    async resetStaffPassword(adminUserId, staffUserId, { temporaryPassword, reason = null }, requestMeta = {}) {
      const passwordHash = await hashPassword(temporaryPassword)
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const [rows] = await conn.query(
          `SELECT id, email, full_name AS fullName, role, status
           FROM users
           WHERE id = ?
           LIMIT 1 FOR UPDATE`,
          [staffUserId],
        )
        const target = rows[0]
        if (!target) {
          throw createHttpError(404, 'user_not_found', 'Staff account not found.')
        }
        if (!STAFF_ALLOWED_ROLES.includes(target.role)) {
          throw createHttpError(403, 'non_staff_account', 'Only staff accounts can be reset from Staff Management.')
        }

        await conn.execute(
          `UPDATE users
           SET password_hash = ?, must_change_password = TRUE, password_changed_at = NULL
           WHERE id = ?`,
          [passwordHash, staffUserId],
        )

        const sessionsRevoked = await revokeAllUserSessions(conn, staffUserId)

        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'admin.staff_password_reset',
          entityType: 'user',
          entityId: String(staffUserId),
          metadata: { role: target.role, reason: reason || null, sessionsRevoked, mustChangePassword: true },
          ipAddress: requestMeta.ipAddress ?? null,
          userAgent: requestMeta.userAgent ?? null,
        })

        await conn.commit()
        return { userId: Number(staffUserId), mustChangePassword: true, sessionsRevoked }
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    },

    async getStaffActivity(staffUserId, { page = 1, pageSize = 20 } = {}) {
      const [userRows] = await pool.query(
        `SELECT id, email, full_name AS fullName, role, status, must_change_password AS mustChangePassword,
                last_login_at AS lastLoginAt, password_changed_at AS passwordChangedAt, created_at AS createdAt
         FROM users
         WHERE id = ?
         LIMIT 1`,
        [staffUserId],
      )
      const target = userRows[0]
      if (!target) {
        throw createHttpError(404, 'user_not_found', 'Staff account not found.')
      }
      if (!STAFF_ALLOWED_ROLES.includes(target.role)) {
        throw createHttpError(403, 'non_staff_account', 'Only staff accounts can be inspected from Staff Management.')
      }

      const [[countRow]] = await pool.query(
        `SELECT COUNT(*) AS total
         FROM audit_logs
         WHERE actor_id = ? OR (entity_type = 'user' AND entity_id = ?)`,
        [staffUserId, String(staffUserId)],
      )
      const total = Number(countRow?.total || 0)
      const offset = (page - 1) * pageSize

      const [logs] = await pool.query(
        `SELECT a.id, a.actor_id AS actorId, actor.full_name AS actorName, actor.email AS actorEmail,
                a.action, a.entity_type AS entityType, a.entity_id AS entityId,
                a.redacted_metadata AS metadata, a.created_at AS createdAt
         FROM audit_logs a
         LEFT JOIN users actor ON actor.id = a.actor_id
         WHERE a.actor_id = ? OR (a.entity_type = 'user' AND a.entity_id = ?)
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ? OFFSET ?`,
        [staffUserId, String(staffUserId), pageSize, offset],
      )

      return {
        staff: toSafeStaffRow(target),
        items: logs,
        pagination: {
          page,
          pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        },
      }
    },
  }
}
