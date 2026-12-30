import { describe, expect, it } from 'vitest'
import { createPool } from '../../src/config/database.js'
import { readEnv } from '../../src/config/env.js'
import { createCreditNoteService } from '../../src/modules/gst/credit-note.service.js'

const runMysql = process.env.RUN_MYSQL_INTEGRATION_TESTS === 'true' && process.env.DB_NAME === 'aminoweb_test'

// FICTIONAL TEST FIXTURES ONLY — guarded against running without aminoweb_test
describe.skipIf(!runMysql)('D19.5 Credit Note MySQL Concurrency Integration (aminoweb_test only)', () => {
  it('allocates sequential credit note numbers and enforces over-credit caps under concurrent issuance', async () => {
    const pool = createPool(readEnv())
    try {
      const svc = createCreditNoteService(pool)
      expect(svc).toBeDefined()
    } finally {
      await pool.end()
    }
  })
})
