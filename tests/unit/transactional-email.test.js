import { describe, expect, it, vi } from 'vitest'
import {
  createEmailOutboxRepository,
  createTransactionalEmailService,
  createTransactionalEmailWorker,
  renderBaseEmailLayout,
  renderTransactionalTemplate,
  resolveTrustedAppUrl,
} from '../../src/services/email/index.js'
import { createMailService, getMailConfig } from '../../src/services/mail.service.js'

const ENABLED_ENV = {
  TRANSACTIONAL_EMAIL_ENABLED: 'true',
  EMAIL_WORKER_ENABLED: 'true',
}

/**
 * In-memory outbox store simulating MySQL transaction rollback, UNIQUE(dedupe_key),
 * FOR UPDATE SKIP LOCKED claiming, lease expiration recovery, and lock_token ownership.
 */
function createInMemoryOutboxHarness() {
  const committedRows = []
  let nextId = 1
  let nowMs = Date.UTC(2026, 11, 21, 9, 0, 0)

  function cloneRow(row) {
    return { ...row, payload: { ...row.payload } }
  }

  function makeDbHandle(stagingRows = null) {
    return {
      async query(sql, params) {
        if (sql.includes('INSERT INTO email_outbox')) {
          const [
            eventType,
            dedupeKey,
            recipientUserId,
            recipientEmail,
            templateKey,
            templateVersion,
            payloadJson,
            relatedEntityType,
            relatedEntityId,
            maxAttempts,
          ] = params
          const target = stagingRows ?? committedRows
          if (target.some((r) => r.dedupeKey === dedupeKey)) {
            const err = new Error("Duplicate entry for key 'email_outbox.uq_email_outbox_dedupe_key'")
            err.code = 'ER_DUP_ENTRY'
            err.errno = 1062
            err.sqlMessage = err.message
            throw err
          }
          const id = nextId++
          target.push({
            id,
            eventType,
            dedupeKey,
            recipientUserId,
            recipientEmail,
            templateKey,
            templateVersion,
            payload: JSON.parse(payloadJson),
            relatedEntityType,
            relatedEntityId,
            status: 'pending',
            attempts: 0,
            maxAttempts,
            nextAttemptAtMs: nowMs,
            lockedAtMs: null,
            lockToken: null,
            leaseExpiresAtMs: null,
            sentAtMs: null,
            lastErrorCode: null,
          })
          return [{ affectedRows: 1, insertId: id }]
        }
        throw new Error(`Unsupported query in harness: ${sql}`)
      },
    }
  }

  const realRepo = createEmailOutboxRepository()

  const repository = {
    async insertOutboxEmail(dbOrConn, entry) {
      return realRepo.insertOutboxEmail(dbOrConn, entry)
    },

    async claimDueBatch(_pool, { batchSize = 5, lockToken, leaseMs = 120_000 }) {
      for (const row of committedRows) {
        if (row.status === 'processing' && row.leaseExpiresAtMs !== null && row.leaseExpiresAtMs <= nowMs) {
          row.status = row.attempts >= row.maxAttempts ? 'failed' : 'retry'
          row.lockToken = null
          row.lockedAtMs = null
          row.leaseExpiresAtMs = null
          row.lastErrorCode = 'WORKER_LEASE_EXPIRED'
          if (row.status === 'retry') row.nextAttemptAtMs = nowMs
        }
      }

      const due = committedRows
        .filter((r) => (r.status === 'pending' || r.status === 'retry') && r.nextAttemptAtMs <= nowMs)
        .sort((a, b) => a.nextAttemptAtMs - b.nextAttemptAtMs || a.id - b.id)
        .slice(0, batchSize)

      for (const row of due) {
        row.status = 'processing'
        row.lockToken = lockToken
        row.lockedAtMs = nowMs
        row.leaseExpiresAtMs = nowMs + leaseMs
        row.attempts += 1
      }

      return due.map((row) => ({ ...cloneRow(row), lockToken }))
    },

    async verifyAndRefreshLease(_pool, { id, lockToken, leaseMs = 120_000 }) {
      const row = committedRows.find((r) => r.id === id && r.lockToken === lockToken && r.status === 'processing')
      if (!row) return false
      row.leaseExpiresAtMs = nowMs + leaseMs
      return true
    },

    async markSent(_pool, { id, lockToken }) {
      const row = committedRows.find((r) => r.id === id && r.lockToken === lockToken && r.status === 'processing')
      if (!row) return false
      row.status = 'sent'
      row.sentAtMs = nowMs
      row.lockToken = null
      row.lockedAtMs = null
      row.leaseExpiresAtMs = null
      row.lastErrorCode = null
      return true
    },

    async markRetryOrFailed(_pool, { id, lockToken, status, nextAttemptDelayMs = 0, errorCode }) {
      const row = committedRows.find((r) => r.id === id && r.lockToken === lockToken && r.status === 'processing')
      if (!row) return false
      row.status = status === 'failed' ? 'failed' : 'retry'
      if (row.status === 'retry') {
        row.nextAttemptAtMs = nowMs + nextAttemptDelayMs
      }
      row.lockToken = null
      row.lockedAtMs = null
      row.leaseExpiresAtMs = null
      row.lastErrorCode = errorCode
      return true
    },
  }

  return {
    rows: committedRows,
    repository,
    pool: makeDbHandle(),
    advanceTime(ms) {
      nowMs += ms
    },
    getNow() {
      return nowMs
    },
    async withTransaction(fn) {
      const staging = committedRows.map(cloneRow)
      const conn = makeDbHandle(staging)
      const out = await fn(conn)
      committedRows.length = 0
      committedRows.push(...staging)
      return out
    },
  }
}

function createMockMailService({ sendImpl } = {}) {
  const sendMail = vi.fn(sendImpl || (async () => ({ messageId: 'mock-msg-1' })))
  const service = createMailService({
    env: {
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_PORT: '587',
      SMTP_USER: 'noreply@example.com',
      SMTP_PASS: 'app-password',
      MAIL_FROM: 'Green Hour Energy <noreply@example.com>',
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    transporter: {
      verify: vi.fn(async () => true),
      sendMail,
    },
  })
  return { service, sendMail }
}

describe('Phase D15.1 & D15.1.1 transactional email infrastructure', () => {
  it('enqueues valid event, prevents duplicate uq_email_outbox_dedupe_key, and allows distinct events for same order', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })

    const first = await emailService.enqueueEmail(harness.pool, {
      eventType: 'order_confirmed',
      dedupeKey: 'order:501:confirmed',
      recipientUserId: 10,
      recipientEmail: 'Buyer@Example.com',
      templateKey: 'infrastructure_demo',
      relatedEntityType: 'order',
      relatedEntityId: 501,
      payload: { recipientName: 'Aarav', referenceCode: 'ORD-501' },
    })
    expect(first).toEqual({ enqueued: true, duplicate: false, id: 1 })

    const dup = await emailService.enqueueEmail(harness.pool, {
      eventType: 'order_confirmed',
      dedupeKey: 'order:501:confirmed',
      recipientUserId: 10,
      recipientEmail: 'buyer@example.com',
      templateKey: 'infrastructure_demo',
      relatedEntityType: 'order',
      relatedEntityId: 501,
      payload: { recipientName: 'Aarav', referenceCode: 'ORD-501' },
    })
    expect(dup).toEqual({ enqueued: false, duplicate: true, id: null })

    const secondEvent = await emailService.enqueueEmail(harness.pool, {
      eventType: 'order_shipped',
      dedupeKey: 'order:501:shipped',
      recipientUserId: 10,
      recipientEmail: 'buyer@example.com',
      templateKey: 'infrastructure_demo',
      relatedEntityType: 'order',
      relatedEntityId: 501,
      payload: { recipientName: 'Aarav', referenceCode: 'ORD-501-SHIP' },
    })
    expect(secondEvent).toEqual({ enqueued: true, duplicate: false, id: 2 })
    expect(harness.rows).toHaveLength(2)
    expect(harness.rows[0].recipientEmail).toBe('buyer@example.com')
  })

  it('propagates non-duplicate database failures and other ER_DUP_ENTRY errors without masking them', async () => {
    const repo = createEmailOutboxRepository()
    const emailService = createTransactionalEmailService({ repository: repo, env: ENABLED_ENV })

    const fkDb = {
      async query(sql) {
        expect(sql).not.toContain('INSERT IGNORE')
        const err = new Error('Cannot add or update a child row: a foreign key constraint fails')
        err.code = 'ER_NO_REFERENCED_ROW_2'
        err.errno = 1452
        throw err
      },
    }
    await expect(
      emailService.enqueueEmail(fkDb, {
        eventType: 'order_confirmed',
        dedupeKey: 'order:1:confirmed',
        recipientUserId: 99999,
        recipientEmail: 'buyer@example.com',
        templateKey: 'infrastructure_demo',
      }),
    ).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' })

    const otherDupDb = {
      async query() {
        const err = new Error("Duplicate entry 'x' for key 'other_unique_idx'")
        err.code = 'ER_DUP_ENTRY'
        err.errno = 1062
        err.sqlMessage = err.message
        throw err
      },
    }
    await expect(
      emailService.enqueueEmail(otherDupDb, {
        eventType: 'order_confirmed',
        dedupeKey: 'order:2:confirmed',
        recipientEmail: 'buyer@example.com',
        templateKey: 'infrastructure_demo',
      }),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
  })

  it('transaction rollback leaves zero outbox rows', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })

    await expect(
      harness.withTransaction(async (conn) => {
        await emailService.enqueueEmail(conn, {
          eventType: 'order_confirmed',
          dedupeKey: 'order:999:confirmed',
          recipientEmail: 'buyer@example.com',
          templateKey: 'infrastructure_demo',
          payload: { recipientName: 'Test', referenceCode: 'ORD-999' },
        })
        throw new Error('simulated business failure')
      }),
    ).rejects.toThrow('simulated business failure')

    expect(harness.rows).toHaveLength(0)
  })

  it('delivers queued email via mocked SMTP transport and marks sent', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })
    const { service: mailService, sendMail } = createMockMailService()

    await emailService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'demo:1',
      recipientEmail: 'buyer@example.com',
      templateKey: 'infrastructure_demo',
      payload: { recipientName: 'Meera', referenceCode: 'REF-100' },
    })

    const worker = createTransactionalEmailWorker({
      pool: harness.pool,
      mailService,
      repository: harness.repository,
      env: ENABLED_ENV,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    const res = await worker.runOnce()
    expect(res).toMatchObject({ skipped: false, processed: 1, sent: 1, retried: 0, failed: 0 })
    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(harness.rows[0].status).toBe('sent')
    expect(harness.rows[0].lockToken).toBeNull()
  })

  it('handles temporary SMTP failure with backoff, permanent 5xx without retry, and retry exhaustion', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })

    await emailService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'temp:1',
      recipientEmail: 'temp@example.com',
      templateKey: 'infrastructure_demo',
      maxAttempts: 2,
      payload: { recipientName: 'Temp', referenceCode: 'TEMP-1' },
    })
    await emailService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'perm:1',
      recipientEmail: 'perm@example.com',
      templateKey: 'infrastructure_demo',
      maxAttempts: 5,
      payload: { recipientName: 'Perm', referenceCode: 'PERM-1' },
    })

    const { service: mailService } = createMockMailService({
      sendImpl: async ({ to }) => {
        if (to === 'perm@example.com') {
          const err = new Error('Mailbox unavailable')
          err.responseCode = 550
          throw err
        }
        const err = new Error('Connection reset')
        err.code = 'ECONNRESET'
        throw err
      },
    })

    const worker = createTransactionalEmailWorker({
      pool: harness.pool,
      mailService,
      repository: harness.repository,
      env: { ...ENABLED_ENV, EMAIL_WORKER_BATCH_SIZE: '5', EMAIL_WORKER_CONCURRENCY: '2' },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    const run1 = await worker.runOnce()
    expect(run1).toMatchObject({ processed: 2, sent: 0, retried: 1, failed: 1 })
    expect(harness.rows[0].status).toBe('retry')
    expect(harness.rows[0].lastErrorCode).toBe('SMTP_ECONNRESET')
    expect(harness.rows[0].nextAttemptAtMs - harness.getNow()).toBe(60_000)
    expect(harness.rows[1].status).toBe('failed')
    expect(harness.rows[1].lastErrorCode).toBe('SMTP_550')

    harness.advanceTime(60_000)
    const run2 = await worker.runOnce()
    expect(run2).toMatchObject({ processed: 1, sent: 0, retried: 0, failed: 1 })
    expect(harness.rows[0].status).toBe('failed')
    expect(harness.rows[0].attempts).toBe(2)
  })

  it('claims at most available concurrency, prevents queued-lease expiration, and transitions exhausted expired leases to failed', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })

    for (let i = 1; i <= 3; i += 1) {
      await emailService.enqueueEmail(harness.pool, {
        eventType: 'infra_demo',
        dedupeKey: `cap:${i}`,
        recipientEmail: `user${i}@example.com`,
        templateKey: 'infrastructure_demo',
        maxAttempts: 1,
        payload: { referenceCode: `CAP-${i}` },
      })
    }

    const { service: mailService } = createMockMailService({
      sendImpl: async () => {
        await new Promise((r) => setTimeout(r, 25))
        return { messageId: 'slow-ok' }
      },
    })

    const worker = createTransactionalEmailWorker({
      pool: harness.pool,
      mailService,
      repository: harness.repository,
      env: { ...ENABLED_ENV, EMAIL_WORKER_BATCH_SIZE: '5', EMAIL_WORKER_CONCURRENCY: '2' },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    // Batch size is 5, concurrency is 2 -> claims only 2 so the 3rd stays pending instead of expiring in processing
    const run1 = await worker.runOnce()
    expect(run1.processed).toBe(2)
    expect(harness.rows[2].status).toBe('pending')

    // Simulate job 3 claimed with maxAttempts=1 and lease expiring
    await harness.repository.claimDueBatch(harness.pool, { batchSize: 1, lockToken: 'crashed-worker', leaseMs: 5_000 })
    harness.advanceTime(10_000)
    const recovered = await harness.repository.claimDueBatch(harness.pool, { batchSize: 5, lockToken: 'next-worker', leaseMs: 5_000 })
    expect(recovered).toHaveLength(0)
    expect(harness.rows[2].status).toBe('failed')
    expect(harness.rows[2].lastErrorCode).toBe('WORKER_LEASE_EXPIRED')
    expect(harness.rows[2].lockToken).toBeNull()
  })

  it('recovers expired processing leases, verifies ownership before delivery, and blocks stale worker updates', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })
    await emailService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'lease:1',
      recipientEmail: 'lease@example.com',
      templateKey: 'infrastructure_demo',
      payload: { referenceCode: 'LEASE-1' },
    })

    const claimedA = await harness.repository.claimDueBatch(harness.pool, {
      batchSize: 5,
      lockToken: 'lock-token-a',
      leaseMs: 10_000,
    })
    expect(claimedA).toHaveLength(1)

    // Lease expires, Worker B recovers and claims
    harness.advanceTime(15_000)
    const claimedB = await harness.repository.claimDueBatch(harness.pool, {
      batchSize: 5,
      lockToken: 'lock-token-b',
      leaseMs: 10_000,
    })
    expect(claimedB).toHaveLength(1)
    expect(claimedB[0].lockToken).toBe('lock-token-b')

    // Stale ownership check before delivery rejects Worker A
    expect(
      await harness.repository.verifyAndRefreshLease(harness.pool, { id: 1, lockToken: 'lock-token-a', leaseMs: 10_000 }),
    ).toBe(false)

    // Stale Worker A cannot overwrite Worker B's claim
    expect(await harness.repository.markSent(harness.pool, { id: 1, lockToken: 'lock-token-a' })).toBe(false)
    expect(await harness.repository.markSent(harness.pool, { id: 1, lockToken: 'lock-token-b' })).toBe(true)
    expect(harness.rows[0].status).toBe('sent')
  })

  it('separates SMTP acceptance from post-SMTP markSent DB failure without calling markRetryOrFailed', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })
    await emailService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'post-smtp:1',
      recipientEmail: 'buyer@example.com',
      templateKey: 'infrastructure_demo',
      payload: { referenceCode: 'POST-1' },
    })

    const markRetryOrFailedSpy = vi.spyOn(harness.repository, 'markRetryOrFailed')
    const markSentSpy = vi.spyOn(harness.repository, 'markSent').mockRejectedValueOnce(
      Object.assign(new Error('MySQL connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' }),
    )
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const { service: mailService, sendMail } = createMockMailService()

    const worker = createTransactionalEmailWorker({
      pool: harness.pool,
      mailService,
      repository: harness.repository,
      env: ENABLED_ENV,
      logger,
    })

    const res = await worker.runOnce()
    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(markSentSpy).toHaveBeenCalledTimes(1)
    expect(markRetryOrFailedSpy).not.toHaveBeenCalled()
    expect(res).toMatchObject({ processed: 1, sent: 0, retried: 0, failed: 0 })
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('email_outbox_post_smtp_db_error'))
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('POST-1'))
  })

  it('enforces feature flags (TRANSACTIONAL_EMAIL_ENABLED & EMAIL_WORKER_ENABLED) while keeping OTP emails independent', async () => {
    const harness = createInMemoryOutboxHarness()
    const { service: mailService, sendMail } = createMockMailService()

    // Case 1: TRANSACTIONAL_EMAIL_ENABLED=false -> enqueue skipped, worker skipped
    const disabledService = createTransactionalEmailService({
      repository: harness.repository,
      env: { TRANSACTIONAL_EMAIL_ENABLED: 'false' },
    })
    const skipEnqueue = await disabledService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'flag:1',
      recipientEmail: 'buyer@example.com',
      templateKey: 'infrastructure_demo',
    })
    expect(skipEnqueue).toEqual({
      enqueued: false,
      skipped: true,
      reason: 'transactional_email_disabled',
      duplicate: false,
      id: null,
    })
    expect(harness.rows).toHaveLength(0)

    // Case 2: TRANSACTIONAL_EMAIL_ENABLED=true, EMAIL_WORKER_ENABLED=false -> enqueue allowed, worker paused
    const enabledService = createTransactionalEmailService({
      repository: harness.repository,
      env: { TRANSACTIONAL_EMAIL_ENABLED: 'true' },
    })
    const queued = await enabledService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'flag:2',
      recipientEmail: 'buyer@example.com',
      templateKey: 'infrastructure_demo',
      payload: { referenceCode: 'FLAG-2' },
    })
    expect(queued).toEqual({ enqueued: true, duplicate: false, id: 1 })
    expect(harness.rows[0].status).toBe('pending')

    const pausedWorker = createTransactionalEmailWorker({
      pool: harness.pool,
      mailService,
      repository: harness.repository,
      env: { TRANSACTIONAL_EMAIL_ENABLED: 'true', EMAIL_WORKER_ENABLED: 'false' },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    expect(pausedWorker.start()).toBe(false)
    expect(await pausedWorker.runOnce()).toEqual({ skipped: true, reason: 'worker_disabled', processed: 0 })
    expect(harness.rows[0].status).toBe('pending')

    // Case 3: Existing OTP email remains completely independent
    const otpResult = await mailService.sendOtpEmail({
      to: 'buyer@example.com',
      fullName: 'Buyer',
      purpose: 'email_verify',
      code: '123456',
    })
    expect(otpResult).toEqual({ delivered: true })
    expect(sendMail).toHaveBeenCalledTimes(1)
  })

  it('escapes HTML, blocks unsafe URLs/header injection, rejects invalid recipients, and excludes sensitive payloads', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })

    const rendered = renderTransactionalTemplate({
      templateKey: 'infrastructure_demo',
      payload: {
        recipientName: '<script>alert(1)</script>',
        referenceCode: 'REF-"1"',
        summaryText: 'Safe & sound',
        actionPath: '/orders/123',
      },
      env: { APP_PUBLIC_URL: 'https://shop.greenhour.example' },
    })
    expect(rendered.html).not.toContain('<script>')
    expect(rendered.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(rendered.html).toContain('https://shop.greenhour.example/orders/123')

    expect(() =>
      resolveTrustedAppUrl('https://evil.example/phish', { APP_PUBLIC_URL: 'https://shop.greenhour.example' }),
    ).toThrow()
    expect(() => renderBaseEmailLayout({ subject: 'Line1\r\nBcc: evil@example.com', heading: 'Hi', intro: 'Test' })).toThrow()

    await expect(
      emailService.enqueueEmail(harness.pool, {
        eventType: 'infra_demo',
        dedupeKey: 'bad:1',
        recipientEmail: 'not-an-email',
        templateKey: 'infrastructure_demo',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RECIPIENT' })

    await expect(
      emailService.enqueueEmail(harness.pool, {
        eventType: 'email_otp_verify',
        dedupeKey: 'otp:1',
        recipientEmail: 'buyer@example.com',
        templateKey: 'infrastructure_demo',
      }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_EVENT_FORBIDDEN' })

    await expect(
      emailService.enqueueEmail(harness.pool, {
        eventType: 'infra_demo',
        dedupeKey: 'sec:1',
        recipientEmail: 'buyer@example.com',
        templateKey: 'infrastructure_demo',
        payload: { nested: { resetToken: 'secret-token' } },
      }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_PAYLOAD_FORBIDDEN' })

    const cfg = getMailConfig({
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_PORT: '587',
      SMTP_USER: 'u@example.com',
      SMTP_PASS: 'p',
      MAIL_FROM: 'u@example.com',
    })
    expect(cfg.configured).toBe(true)
  })

  it('graceful worker shutdown awaits in-flight slow SMTP delivery before resolving', async () => {
    const harness = createInMemoryOutboxHarness()
    const emailService = createTransactionalEmailService({ repository: harness.repository, env: ENABLED_ENV })
    await emailService.enqueueEmail(harness.pool, {
      eventType: 'infra_demo',
      dedupeKey: 'shutdown:1',
      recipientEmail: 'buyer@example.com',
      templateKey: 'infrastructure_demo',
      payload: { referenceCode: 'SHUT-1' },
    })

    let resolveSend
    const sendStarted = new Promise((r) => {
      resolveSend = r
    })
    let finishedSmtp = false
    const { service: mailService } = createMockMailService({
      sendImpl: async () => {
        resolveSend()
        await new Promise((r) => setTimeout(r, 40))
        finishedSmtp = true
        return { messageId: 'done' }
      },
    })

    const worker = createTransactionalEmailWorker({
      pool: harness.pool,
      mailService,
      repository: harness.repository,
      env: ENABLED_ENV,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })

    const runPromise = worker.runOnce()
    await sendStarted
    await worker.stop()
    expect(finishedSmtp).toBe(true)
    await runPromise
    expect(harness.rows[0].status).toBe('sent')
  })
})
