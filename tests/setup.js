import { vi } from 'vitest'

const testDbName = (process.env.TEST_DB_NAME || '').trim().toLowerCase()
const dbName = (process.env.DB_NAME || '').trim().toLowerCase()

if (process.env.ENABLE_REAL_MYSQL_TESTS === 'true') {
  if (testDbName === 'aminoweb' || dbName === 'aminoweb') {
    throw new Error('REFUSING TO RUN: Real MySQL tests must NEVER target aminoweb. Only aminoweb_test is permitted.')
  }
  if (testDbName !== 'aminoweb_test') {
    throw new Error('REFUSING TO RUN: TEST_DB_NAME must be set to aminoweb_test when ENABLE_REAL_MYSQL_TESTS=true.')
  }
}

const allowRealMysql =
  process.env.ENABLE_REAL_MYSQL_TESTS === 'true' &&
  testDbName === 'aminoweb_test' &&
  process.env.SKIP_MYSQL_TESTS !== 'true'

if (!allowRealMysql) {
  process.env.DB_HOST = '127.0.0.1'
  process.env.DB_PORT = '1'
  process.env.DB_USER = 'blocked'
  process.env.DB_PASSWORD = 'blocked'
  process.env.DB_NAME = 'blocked'
}

vi.mock('mysql2/promise', async (importOriginal) => {
  const activeTestDb = (process.env.TEST_DB_NAME || '').trim().toLowerCase()
  const activeDb = (process.env.DB_NAME || '').trim().toLowerCase()
  if (
    process.env.ENABLE_REAL_MYSQL_TESTS === 'true' &&
    activeTestDb === 'aminoweb_test' &&
    activeDb !== 'aminoweb' &&
    process.env.SKIP_MYSQL_TESTS !== 'true'
  ) {
    return importOriginal()
  }

  const blockFn = () => {
    throw new Error(
      'DB_ACCESS_BLOCKED_IN_NON_MYSQL_TESTS: mysql2 createPool/createConnection is disabled unless ENABLE_REAL_MYSQL_TESTS=true and TEST_DB_NAME=aminoweb_test.',
    )
  }

  return {
    default: {
      createPool: blockFn,
      createConnection: blockFn,
    },
    createPool: blockFn,
    createConnection: blockFn,
  }
})
