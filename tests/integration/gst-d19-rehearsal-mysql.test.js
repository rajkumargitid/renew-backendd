import { describe, expect, it } from 'vitest'
import { createPool } from '../../src/config/database.js'
import { createGstReportsRepository } from '../../src/modules/gst/gst-reports.repository.js'

const shouldRun =
  process.env.RUN_MYSQL_INTEGRATION_TESTS === 'true' &&
  String(process.env.DB_NAME || '').trim().toLowerCase() === 'aminoweb_test'

describe.skipIf(!shouldRun)('D19 MySQL Rehearsal Integration (aminoweb_test only)', () => {
  it('executes reconciliation and operational health queries cleanly against real 029+030 schema', async () => {
    if (String(process.env.DB_NAME || '').trim().toLowerCase() === 'aminoweb') {
      throw new Error('Refusing to run MySQL integration test against primary aminoweb database.')
    }
    const pool = createPool()
    try {
      const repo = createGstReportsRepository()
      const health = await repo.getOperationalHealthCounts(pool, {})
      expect(health).toHaveProperty('pendingDocumentsCount')
      expect(health).toHaveProperty('missingComplianceInfoCount')

      const orders = await repo.listOrdersForReconciliation(pool, {})
      expect(Array.isArray(orders)).toBe(true)
    } finally {
      await pool.end()
    }
  })
})
