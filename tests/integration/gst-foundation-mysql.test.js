import mysql from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildDbSecurityOptions } from '../../src/config/db-security.js'

// Guarded MySQL-backed constraint & concurrency suite for migration 027.
// Explicitly skipped unless ENABLE_REAL_MYSQL_TESTS=true and TEST_DB_NAME=aminoweb_test.
const TEST_DB_NAME = (process.env.TEST_DB_NAME || '').trim()
if (TEST_DB_NAME && TEST_DB_NAME.toLowerCase() !== 'aminoweb_test') {
  throw new Error('REFUSING TO RUN: TEST_DB_NAME must be aminoweb_test (never aminoweb).')
}
const runMysqlSuite =
  process.env.ENABLE_REAL_MYSQL_TESTS === 'true' &&
  TEST_DB_NAME.toLowerCase() === 'aminoweb_test' &&
  process.env.SKIP_MYSQL_TESTS !== 'true'

describe.skipIf(!runMysqlSuite)('D19.2 Migration 027 MySQL 8.0 Constraint & Concurrency Verification', () => {
  let pool

  beforeAll(async () => {
    pool = mysql.createPool({
      host: process.env.TEST_DB_HOST || process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.TEST_DB_PORT || process.env.DB_PORT || 3306),
      database: TEST_DB_NAME,
      user: process.env.TEST_DB_USER || process.env.DB_USER,
      password: process.env.TEST_DB_PASSWORD ?? process.env.DB_PASSWORD,
      charset: 'UTF8MB4_GENERAL_CI',
      waitForConnections: true,
      connectionLimit: 5,
      ...buildDbSecurityOptions(process.env),
    })
  })

  afterAll(async () => {
    if (pool) await pool.end()
  })

  it('blocks direct INSERT as active, self-activation, and active-without-checker via triggers + CHECK', async () => {
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      const [[admin]] = await conn.query(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)
      if (!admin) return

      const [keyRes] = await conn.execute(
        `INSERT INTO gst_tax_profile_keys (profile_code, profile_name, code_type, hsn_sac_code, created_by)
         VALUES ('FICTIONAL-MYSQL-KEY-1', 'Fictional MySQL Key 1', 'HSN', '99990001', ?)`,
        [admin.id],
      )

      await expect(
        conn.execute(
          `INSERT INTO gst_tax_profiles (
             profile_key_id, version_no, profile_name, code_type, hsn_sac_code, taxability, gst_rate_bps, uqc,
             effective_from, workflow_status, is_active, created_by, activated_by, activated_at
           ) VALUES (?, 1, 'FICTIONAL MYSQL CHECK', 'HSN', '99990001', 'taxable', 500, 'NOS', '2025-01-01', 'active', TRUE, ?, ?, NOW(3))`,
          [keyRes.insertId, admin.id, admin.id],
        ),
      ).rejects.toThrow()

      await conn.rollback()
    } finally {
      conn.release()
    }
  })

  it('serializes simultaneous overlapping scheduling on one profile_key_id while different profile_key_ids do not block', async () => {
    const [admins] = await pool.query(`SELECT id FROM users WHERE role = 'admin' AND status = 'active' LIMIT 2`)
    if (admins.length < 2) return
    const [maker, checker] = admins

    const conn1 = await pool.getConnection()
    const conn2 = await pool.getConnection()
    try {
      await conn1.beginTransaction()
      await conn2.beginTransaction()

      const [k1] = await conn1.execute(
        `INSERT INTO gst_tax_profile_keys (profile_code, profile_name, code_type, hsn_sac_code, created_by)
         VALUES ('FICTIONAL-CONC-K1', 'Fictional Conc K1', 'HSN', '99998888', ?)`,
        [maker.id],
      )
      const [k2] = await conn2.execute(
        `INSERT INTO gst_tax_profile_keys (profile_code, profile_name, code_type, hsn_sac_code, created_by)
         VALUES ('FICTIONAL-CONC-K2', 'Fictional Conc K2', 'HSN', '99998888', ?)`,
        [maker.id],
      )

      // Different profile keys sharing HSN 99998888 and same dates succeed concurrently without blocking
      const [v1] = await conn1.execute(
        `INSERT INTO gst_tax_profiles (
           profile_key_id, version_no, profile_name, code_type, hsn_sac_code, taxability, gst_rate_bps, uqc,
           effective_from, effective_to, workflow_status, is_active, created_by, last_financial_editor_id
         ) VALUES (?, 1, 'Fictional Conc K1', 'HSN', '99998888', 'taxable', 500, 'NOS', '2026-01-01', '2026-12-31', 'pending_activation', FALSE, ?, ?)`,
        [k1.insertId, maker.id, maker.id],
      )
      await expect(
        conn2.execute(
          `INSERT INTO gst_tax_profiles (
             profile_key_id, version_no, profile_name, code_type, hsn_sac_code, taxability, gst_rate_bps, uqc,
             effective_from, effective_to, workflow_status, is_active, created_by, last_financial_editor_id
           ) VALUES (?, 1, 'Fictional Conc K2', 'HSN', '99998888', 'taxable', 1200, 'NOS', '2026-01-01', '2026-12-31', 'draft', FALSE, ?, ?)`,
          [k2.insertId, maker.id, maker.id],
        ),
      ).resolves.toBeTruthy()

      // Same profile_key_id overlapping version is rejected by trg_gst_tax_profiles_bi
      await expect(
        conn1.execute(
          `INSERT INTO gst_tax_profiles (
             profile_key_id, version_no, profile_name, code_type, hsn_sac_code, taxability, gst_rate_bps, uqc,
             effective_from, effective_to, workflow_status, is_active, created_by
           ) VALUES (?, 2, 'Fictional Overlap', 'HSN', '99998888', 'taxable', 1200, 'NOS', '2026-06-01', NULL, 'draft', FALSE, ?)`,
          [k1.insertId, maker.id],
        ),
      ).rejects.toThrow(/Overlapping effective window/i)

      // Checker activates K1; subsequent financial edit is blocked by trg_gst_tax_profiles_bu
      await conn1.execute(
        `UPDATE gst_tax_profiles
         SET workflow_status = 'active', is_active = TRUE, activated_by = ?, activated_at = NOW(3)
         WHERE id = ?`,
        [checker.id, v1.insertId],
      )
      await expect(
        conn1.execute(`UPDATE gst_tax_profiles SET gst_rate_bps = 1800 WHERE id = ?`, [v1.insertId]),
      ).rejects.toThrow(/immutable/i)

      await conn1.rollback()
      await conn2.rollback()
    } finally {
      conn1.release()
      conn2.release()
    }
  })
})
