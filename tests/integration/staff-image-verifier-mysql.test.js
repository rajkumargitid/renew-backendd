import 'dotenv/config'
import mysql from 'mysql2/promise'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/app.js'
import { buildDbSecurityOptions } from '../../src/config/db-security.js'
import { hashPassword } from '../../src/modules/auth/password.js'

const TEST_DB_NAME = (process.env.TEST_DB_NAME || '').trim()
if (TEST_DB_NAME.toLowerCase() === 'aminoweb') {
  throw new Error('REFUSING TO RUN: TEST_DB_NAME must NOT target aminoweb. Configure aminoweb_test.')
}
const HAS_DEDICATED_TEST_DB = Boolean(TEST_DB_NAME)

const ORIGIN = 'http://127.0.0.1:5174'
const quietLogger = { info: () => {}, warn: () => {}, error: () => {} }

describe.skipIf(!HAS_DEDICATED_TEST_DB)('Phase 2 MySQL Staff Management & Image Verifier Integration', () => {
  let pool
  let app
  let adminUserId
  let adminCookie
  const ts = Date.now()
  const adminEmail = `staff-mysql-admin-${ts}@example.com`
  const staffEmail = `staff-mysql-verifier-${ts}@example.com`

  beforeAll(async () => {
    pool = await mysql.createPool({
      host: process.env.TEST_DB_HOST || process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.TEST_DB_PORT || process.env.DB_PORT || 3306),
      user: process.env.TEST_DB_USER || process.env.DB_USER,
      password: process.env.TEST_DB_PASSWORD || process.env.DB_PASSWORD,
      database: TEST_DB_NAME,
      ...buildDbSecurityOptions(process.env, { preferTestEnv: true }),
    })
    app = createApp({ pool, logger: quietLogger, serveFrontend: false, appOrigin: ORIGIN })

    const adminHash = await hashPassword('AdminMySql#2026!')
    const [res] = await pool.execute(
      `INSERT INTO users (email, full_name, password_hash, role, status, email_verified_at)
       VALUES (?, 'MySQL Test Admin', ?, 'admin', 'active', NOW(3))`,
      [adminEmail, adminHash],
    )
    adminUserId = res.insertId

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: adminEmail, password: 'AdminMySql#2026!', portal: 'admin' })
      .expect(200)
    adminCookie = loginRes.headers['set-cookie'][0].split(';')[0]
  })

  afterAll(async () => {
    if (pool) {
      await pool.execute('DELETE FROM users WHERE email IN (?, ?)', [adminEmail, staffEmail]).catch(() => {})
      await pool.end()
    }
  })

  it('creates Image Verifier in MySQL, enforces duplicate/FK/password-change/revocation, and persists audit logs', async () => {
    const created = await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'MySQL Verifier',
        email: staffEmail,
        role: 'image_verifier',
        temporaryPassword: 'TempMySql#2026!',
        confirmPassword: 'TempMySql#2026!',
      })
      .expect(201)

    const staffId = created.body.data.staff.id
    expect(created.body.data.staff.createdBy).toBe(adminUserId)
    expect(created.body.data.staff.mustChangePassword).toBe(true)

    await request(app)
      .post('/api/v1/admin/staff')
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({
        fullName: 'Dup Verifier',
        email: staffEmail,
        role: 'image_verifier',
        temporaryPassword: 'TempMySql#2026!',
        confirmPassword: 'TempMySql#2026!',
      })
      .expect(409)

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ORIGIN)
      .send({ email: staffEmail, password: 'TempMySql#2026!', portal: 'image_verifier' })
      .expect(200)
    const tempCookie = loginRes.headers['set-cookie'][0].split(';')[0]

    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', tempCookie).expect(403)

    const changeRes = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Origin', ORIGIN)
      .set('Cookie', tempCookie)
      .send({
        currentPassword: 'TempMySql#2026!',
        newPassword: 'UpdatedMySql#2026!',
        confirmPassword: 'UpdatedMySql#2026!',
      })
      .expect(200)
    const rotatedCookie = changeRes.headers['set-cookie'][0].split(';')[0]

    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', tempCookie).expect(401)
    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', rotatedCookie).expect(200)

    await request(app)
      .patch(`/api/v1/admin/staff/${staffId}/status`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminCookie)
      .send({ status: 'suspended', reason: 'MySQL suspension test' })
      .expect(200)

    await request(app).get('/api/v1/image-verifier/dashboard').set('Cookie', rotatedCookie).expect(401)

    const activityRes = await request(app)
      .get(`/api/v1/admin/staff/${staffId}/activity`)
      .set('Cookie', adminCookie)
      .expect(200)
    expect(activityRes.body.data.items.map((x) => x.action)).toContain('admin.staff_created')
    expect(activityRes.body.data.items.map((x) => x.action)).toContain('admin.staff_suspended')
  })
})
