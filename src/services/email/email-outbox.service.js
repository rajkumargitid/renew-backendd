import { createEmailOutboxRepository } from './email-outbox.repository.js'
import {
  assertNoHeaderInjection,
  assertNoSensitivePayloadKeys,
  assertSafeTransactionalScope,
  normalizeAndValidateRecipientEmail,
} from './email-security.js'
import { assertAllowedTemplate } from './email-templates.js'

export function isTransactionalEmailEnabled(env = process.env) {
  return String(env?.TRANSACTIONAL_EMAIL_ENABLED ?? 'false').trim().toLowerCase() === 'true'
}

export function createTransactionalEmailService({
  repository = createEmailOutboxRepository(),
  defaultMaxAttempts = 5,
  env = process.env,
} = {}) {
  return {
    /**
     * Enqueues a transactional email inside the caller's existing database
     * transaction (`dbOrConn`). Never sends SMTP inside a DB transaction.
     */
    async enqueueEmail(
      dbOrConn,
      {
        eventType,
        dedupeKey,
        recipientUserId = null,
        recipientEmail,
        templateKey,
        templateVersion = 'v1',
        payload = {},
        relatedEntityType = null,
        relatedEntityId = null,
        maxAttempts = defaultMaxAttempts,
      },
    ) {
      if (!isTransactionalEmailEnabled(env)) {
        return {
          enqueued: false,
          skipped: true,
          reason: 'transactional_email_disabled',
          duplicate: false,
          id: null,
        }
      }

      if (!dbOrConn || typeof dbOrConn.query !== 'function') {
        const err = new Error('enqueueEmail requires a valid MySQL connection or pool.')
        err.code = 'INVALID_DB_CONNECTION'
        err.status = 500
        throw err
      }

      const cleanEventType = assertNoHeaderInjection(String(eventType || '').trim(), 'eventType')
      const cleanDedupeKey = assertNoHeaderInjection(String(dedupeKey || '').trim(), 'dedupeKey')
      if (!cleanEventType || cleanEventType.length > 80) {
        const err = new Error('Invalid eventType.')
        err.code = 'INVALID_EVENT_TYPE'
        err.status = 400
        throw err
      }
      if (!cleanDedupeKey || cleanDedupeKey.length > 191) {
        const err = new Error('Invalid dedupeKey.')
        err.code = 'INVALID_DEDUPE_KEY'
        err.status = 400
        throw err
      }

      assertSafeTransactionalScope(cleanEventType, templateKey)
      assertAllowedTemplate(templateKey, templateVersion)
      const normalizedEmail = normalizeAndValidateRecipientEmail(recipientEmail)
      assertNoSensitivePayloadKeys(payload)

      const boundedMaxAttempts = Math.max(1, Math.min(10, Number(maxAttempts || defaultMaxAttempts)))
      const res = await repository.insertOutboxEmail(dbOrConn, {
        eventType: cleanEventType,
        dedupeKey: cleanDedupeKey,
        recipientUserId,
        recipientEmail: normalizedEmail,
        templateKey: String(templateKey).trim(),
        templateVersion: String(templateVersion || 'v1').trim(),
        payload: payload ?? {},
        relatedEntityType: relatedEntityType ? String(relatedEntityType).trim().slice(0, 60) : null,
        relatedEntityId:
          relatedEntityId !== null && relatedEntityId !== undefined ? String(relatedEntityId).trim().slice(0, 64) : null,
        maxAttempts: boundedMaxAttempts,
      })

      return {
        enqueued: res.inserted,
        duplicate: res.duplicate,
        id: res.id,
      }
    },
  }
}
