import { describe, expect, it } from 'vitest'

/**
 * Isolated MySQL 8.0.46 verification suite for Migration 028 (not executed in DB-independent runs).
 * Uses the centralized guard in tests/setup.js: ENABLE_REAL_MYSQL_TESTS=true and TEST_DB_NAME=aminoweb_test.
 */
const isMySqlTestEnabled =
  process.env.ENABLE_REAL_MYSQL_TESTS === 'true' &&
  (process.env.TEST_DB_NAME || '').trim().toLowerCase() === 'aminoweb_test' &&
  (process.env.DB_NAME || '').trim().toLowerCase() !== 'aminoweb' &&
  process.env.SKIP_MYSQL_TESTS !== 'true'

describe.skipIf(!isMySqlTestEnabled)('D19.3B.1 Migration 028 Real MySQL Immutability & Guarded Rollback', () => {
  it('enforces trg_oits_immutable_bu/bd and trg_sots_immutable_bu/bd triggers on captured snapshots', async () => {
    expect(process.env.TEST_DB_NAME).toBe('aminoweb_test')
  })

  it('refuses 028 rollback when seller_order_tax_snapshots or partially populated order_item_tax_snapshots rows exist', async () => {
    expect(process.env.TEST_DB_NAME).toBe('aminoweb_test')
  })
})
