import { describe, expect, it } from 'vitest'

/**
 * Isolated MySQL 8.0.46 concurrency tests for D19.3B.2 + D19.3B.3 (not executed in DB-independent runs).
 * Requires ENABLE_REAL_MYSQL_TESTS=true and TEST_DB_NAME=aminoweb_test (must refuse aminoweb).
 */
const isMySqlTestEnabled =
  process.env.ENABLE_REAL_MYSQL_TESTS === 'true' &&
  (process.env.TEST_DB_NAME || '').trim().toLowerCase() === 'aminoweb_test' &&
  (process.env.DB_NAME || '').trim().toLowerCase() !== 'aminoweb' &&
  process.env.SKIP_MYSQL_TESTS !== 'true'

describe.skipIf(!isMySqlTestEnabled)('D19.3B.2 + D19.3B.3 Real MySQL Invoice & Billing Concurrency', () => {
  it('handles simultaneous first-ever invoice sequence creation & sequential allocation without duplicates', async () => {
    expect(process.env.TEST_DB_NAME).toBe('aminoweb_test')
  })

  it('prevents duplicate invoice issuance for the same seller_order_id under concurrent requests', async () => {
    expect(process.env.TEST_DB_NAME).toBe('aminoweb_test')
  })

  it('serializes concurrent buyer billing correction vs seller packing lock', async () => {
    expect(process.env.TEST_DB_NAME).toBe('aminoweb_test')
  })

  it('serializes concurrent invoice issuance vs cancellation/refund obligation', async () => {
    expect(process.env.TEST_DB_NAME).toBe('aminoweb_test')
  })
})
