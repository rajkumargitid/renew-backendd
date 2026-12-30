import crypto from 'node:crypto'
import { createEmailOutboxRepository } from './email-outbox.repository.js'
import { classifySmtpError, getRetryDelayMs } from './email-retry-policy.js'
import { normalizeAndValidateRecipientEmail } from './email-security.js'
import { renderTransactionalTemplate } from './email-templates.js'

export function resolveUpdatedCancellationRefundPayload(payload, snapshot) {
  const obligations = Array.isArray(snapshot?.obligations) ? snapshot.obligations : []
  const processedRefunds = Array.isArray(snapshot?.processedRefunds) ? snapshot.processedRefunds : []
  const paymentState = snapshot?.paymentState || null

  if (obligations.length === 0 && !payload?.hasRefundObligation) {
    return { ...payload, refundDisplayMode: 'none', hasRefundObligation: false, refundAmountPaise: 0 }
  }

  if (paymentState === 'refunded') {
    const confirmedTotal =
      obligations.reduce((sum, ob) => sum + Number(ob.amountPaise || 0), 0) ||
      Number(payload?.refundAmountPaise || 0)
    return {
      ...payload,
      refundDisplayMode: 'confirmed',
      hasRefundObligation: false,
      refundAmountPaise: 0,
      confirmedRefundPaise: confirmedTotal,
    }
  }

  if (obligations.length === 0) {
    const hasAnyProcessed = processedRefunds.length > 0
    return hasAnyProcessed
      ? { ...payload, refundDisplayMode: 'neutral', hasRefundObligation: false, refundAmountPaise: 0 }
      : payload
  }

  const affectedObIds = new Set(obligations.map((o) => Number(o.id)))
  const affectedSoIds = new Set(obligations.map((o) => Number(o.sellerOrderId)))

  let unattributedProcessedPaise = 0
  for (const r of processedRefunds) {
    const matchesOb = r.obligationId && affectedObIds.has(Number(r.obligationId))
    const matchesSo = r.sellerOrderId && affectedSoIds.has(Number(r.sellerOrderId))
    if (!matchesOb && !matchesSo && !r.obligationId && !r.sellerOrderId) {
      unattributedProcessedPaise += Number(r.amountPaise || 0)
    }
  }

  let totalConfirmedForAffected = 0
  let totalRemainingPending = 0
  for (const ob of obligations) {
    const confirmedForOb = processedRefunds
      .filter(
        (r) =>
          (r.obligationId && Number(r.obligationId) === Number(ob.id)) ||
          (!r.obligationId && r.sellerOrderId && Number(r.sellerOrderId) === Number(ob.sellerOrderId)),
      )
      .reduce((sum, r) => sum + Number(r.amountPaise || 0), 0)

    const cappedConfirmed = Math.min(Number(ob.amountPaise || 0), confirmedForOb)
    if (ob.status === 'refunded') {
      totalConfirmedForAffected += Math.max(cappedConfirmed, Number(ob.amountPaise || 0))
    } else {
      totalConfirmedForAffected += cappedConfirmed
      totalRemainingPending += Math.max(0, Number(ob.amountPaise || 0) - cappedConfirmed)
    }
  }

  if (unattributedProcessedPaise > 0 && totalRemainingPending > 0) {
    return {
      ...payload,
      refundDisplayMode: 'neutral',
      hasRefundObligation: false,
      refundAmountPaise: 0,
    }
  }

  if (totalRemainingPending === 0 && totalConfirmedForAffected > 0) {
    return {
      ...payload,
      refundDisplayMode: 'confirmed',
      hasRefundObligation: false,
      refundAmountPaise: 0,
      confirmedRefundPaise: totalConfirmedForAffected,
    }
  }

  if (totalConfirmedForAffected > 0 && totalRemainingPending > 0) {
    return {
      ...payload,
      refundDisplayMode: 'partial_pending',
      hasRefundObligation: true,
      refundAmountPaise: totalRemainingPending,
      confirmedRefundPaise: totalConfirmedForAffected,
    }
  }

  return {
    ...payload,
    refundDisplayMode: 'pending',
    hasRefundObligation: totalRemainingPending > 0,
    refundAmountPaise: totalRemainingPending,
  }
}

function parseBooleanFlag(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue
  return String(value).trim().toLowerCase() === 'true'
}

function parsePositiveInt(value, fallback, { min = 1, max = 3_600_000 } = {}) {
  const num = Number(value)
  if (!Number.isFinite(num) || !Number.isInteger(num)) return fallback
  return Math.max(min, Math.min(max, num))
}

export function getEmailWorkerConfig(env = process.env) {
  const transactionalEmailEnabled = parseBooleanFlag(env.TRANSACTIONAL_EMAIL_ENABLED, false)
  const workerEnabled = parseBooleanFlag(env.EMAIL_WORKER_ENABLED, false)
  return {
    enabled: transactionalEmailEnabled && workerEnabled,
    transactionalEmailEnabled,
    workerEnabled,
    intervalMs: parsePositiveInt(env.EMAIL_WORKER_INTERVAL_MS, 10_000, { min: 250, max: 300_000 }),
    batchSize: parsePositiveInt(env.EMAIL_WORKER_BATCH_SIZE, 5, { min: 1, max: 50 }),
    concurrency: parsePositiveInt(env.EMAIL_WORKER_CONCURRENCY, 2, { min: 1, max: 10 }),
    maxAttempts: parsePositiveInt(env.EMAIL_WORKER_MAX_ATTEMPTS, 5, { min: 1, max: 10 }),
    leaseMs: parsePositiveInt(env.EMAIL_WORKER_LEASE_MS, 120_000, { min: 5_000, max: 900_000 }),
  }
}

/**
 * Lightweight MySQL-backed outbox worker.
 *
 * Delivery guarantee: at-least-once SMTP delivery (not exactly-once).
 * If a worker crashes after SMTP acceptance (`250 OK`) but before committing
 * `status = 'sent'`, the processing lease will expire and another worker may
 * redeliver the email.
 */
export function createTransactionalEmailWorker({
  pool,
  mailService,
  env = process.env,
  logger = console,
  repository = createEmailOutboxRepository(),
} = {}) {
  const config = getEmailWorkerConfig(env)
  let stopped = false
  let started = false
  let timer = null
  let inFlight = false
  let activeRunPromise = null

  async function processSingleJob(job) {
    let rendered
    let recipientEmail
    try {
      const stillOwned = await repository.verifyAndRefreshLease(pool, {
        id: job.id,
        lockToken: job.lockToken,
        leaseMs: config.leaseMs,
      })
      if (!stillOwned) {
        logger.warn?.(
          JSON.stringify({
            event: 'email_outbox_stale_ownership_before_delivery',
            outboxId: job.id,
            eventType: job.eventType,
          }),
        )
        return { outcome: 'stale_ownership' }
      }

      // Recheck authoritative order eligibility immediately before rendering/SMTP delivery.
      // Note: An unavoidable narrow race remains between this SELECT and SMTP acceptance if a
      // buyer completes/cancels payment in the same millisecond window, as SMTP has no 2PC with MySQL.
      if (
        job.templateKey === 'buyer_order_received' &&
        job.relatedEntityType === 'order' &&
        job.relatedEntityId &&
        typeof repository.getOrderPaymentEligibility === 'function'
      ) {
        const eligibility = await repository.getOrderPaymentEligibility(pool, job.relatedEntityId)
        let suppressionCode = null
        if (!eligibility) {
          suppressionCode = 'SUPPRESSED_ORDER_NOT_FOUND'
        } else if (eligibility.paymentState !== 'created' && eligibility.paymentState !== 'failed') {
          suppressionCode = `SUPPRESSED_ORDER_${String(eligibility.paymentState).toUpperCase()}`.slice(0, 80)
        } else if (!eligibility.hasAwaitingSellerOrder) {
          suppressionCode = 'SUPPRESSED_ORDER_CANCELLED'
        } else if (!eligibility.hasActiveReservation) {
          suppressionCode = 'SUPPRESSED_RESERVATION_EXPIRED'
        }

        if (suppressionCode) {
          await repository.markRetryOrFailed(pool, {
            id: job.id,
            lockToken: job.lockToken,
            status: 'failed',
            nextAttemptDelayMs: 0,
            errorCode: suppressionCode,
          })
          logger.info?.(
            JSON.stringify({
              event: 'email_outbox_suppressed_stale_state',
              outboxId: job.id,
              eventType: job.eventType,
              orderId: job.relatedEntityId,
              paymentState: eligibility?.paymentState || null,
              errorCode: suppressionCode,
            }),
          )
          return { outcome: 'suppressed', errorCode: suppressionCode }
        }
      }

      if (
        (job.templateKey === 'buyer_order_accepted' ||
          job.templateKey === 'buyer_order_shipped' ||
          job.templateKey === 'buyer_order_delivered') &&
        job.relatedEntityType &&
        job.relatedEntityId &&
        typeof repository.getFulfilmentEmailEligibility === 'function'
      ) {
        const stateRow = await repository.getFulfilmentEmailEligibility(pool, {
          relatedEntityType: job.relatedEntityType,
          relatedEntityId: job.relatedEntityId,
        })
        let suppressionCode = null
        if (!stateRow) {
          suppressionCode = 'SUPPRESSED_ENTITY_NOT_FOUND'
        } else if (job.templateKey === 'buyer_order_accepted' && stateRow.suborderStatus !== 'accepted') {
          suppressionCode = `SUPPRESSED_SUBORDER_${String(stateRow.suborderStatus).toUpperCase()}`.slice(0, 80)
        } else if (job.templateKey === 'buyer_order_shipped' && stateRow.suborderStatus !== 'shipped') {
          suppressionCode = `SUPPRESSED_SUBORDER_${String(stateRow.suborderStatus).toUpperCase()}`.slice(0, 80)
        } else if (job.templateKey === 'buyer_order_delivered' && stateRow.suborderStatus === 'cancelled') {
          suppressionCode = 'SUPPRESSED_SUBORDER_CANCELLED'
        }

        if (suppressionCode) {
          await repository.markRetryOrFailed(pool, {
            id: job.id,
            lockToken: job.lockToken,
            status: 'failed',
            nextAttemptDelayMs: 0,
            errorCode: suppressionCode,
          })
          logger.info?.(
            JSON.stringify({
              event: 'email_outbox_suppressed_stale_state',
              outboxId: job.id,
              eventType: job.eventType,
              entityType: job.relatedEntityType,
              entityId: job.relatedEntityId,
              errorCode: suppressionCode,
            }),
          )
          return { outcome: 'suppressed', errorCode: suppressionCode }
        }
      }

      let effectivePayload = job.payload
      if (
        (job.templateKey === 'seller_kyc_submitted' ||
          job.templateKey === 'seller_kyc_rejected' ||
          job.templateKey === 'seller_product_submitted' ||
          job.templateKey === 'seller_product_image_rejected' ||
          job.templateKey === 'seller_product_approved' ||
          job.templateKey === 'seller_product_published' ||
          job.templateKey === 'seller_product_rejected' ||
          job.templateKey === 'seller_new_paid_order') &&
        job.relatedEntityType &&
        job.relatedEntityId &&
        typeof repository.getSellerEmailEligibility === 'function'
      ) {
        const stateRow = await repository.getSellerEmailEligibility(pool, {
          relatedEntityType: job.relatedEntityType,
          relatedEntityId: job.relatedEntityId,
        })
        let suppressionCode = null

        if (!stateRow) {
          suppressionCode = 'SUPPRESSED_ENTITY_NOT_FOUND'
        } else if (job.templateKey === 'seller_kyc_submitted' && stateRow.kycStatus !== 'submitted') {
          suppressionCode = `SUPPRESSED_KYC_${String(stateRow.kycStatus).toUpperCase()}`.slice(0, 80)
        } else if (
          job.templateKey === 'seller_kyc_rejected' &&
          (stateRow.kycStatus === 'submitted' || stateRow.kycStatus === 'approved')
        ) {
          suppressionCode = 'SUPPRESSED_KYC_RESUBMITTED_OR_APPROVED'
        } else if (job.templateKey === 'seller_product_submitted' && stateRow.status !== 'pending_review') {
          suppressionCode = `SUPPRESSED_PRODUCT_${String(stateRow.status).toUpperCase()}`.slice(0, 80)
        } else if (
          job.templateKey === 'seller_product_image_rejected' &&
          (stateRow.deletedAt ||
            stateRow.status !== 'rejected' ||
            (job.payload?.imageVersion !== undefined && Number(stateRow.version) !== Number(job.payload.imageVersion)))
        ) {
          suppressionCode = 'SUPPRESSED_IMAGE_REPLACED_OR_UPDATED'
        } else if (
          job.templateKey === 'seller_product_approved' &&
          (stateRow.status !== 'approved' || Boolean(stateRow.publishedAt))
        ) {
          suppressionCode = stateRow.publishedAt ? 'SUPPRESSED_PRODUCT_ALREADY_PUBLISHED' : `SUPPRESSED_PRODUCT_${String(stateRow.status).toUpperCase()}`.slice(0, 80)
        } else if (
          job.templateKey === 'seller_product_published' &&
          (stateRow.status !== 'approved' || !stateRow.publishedAt)
        ) {
          suppressionCode = 'SUPPRESSED_PRODUCT_UNPUBLISHED'
        } else if (job.templateKey === 'seller_product_rejected' && stateRow.status !== 'rejected') {
          suppressionCode = `SUPPRESSED_PRODUCT_${String(stateRow.status).toUpperCase()}`.slice(0, 80)
        } else if (job.templateKey === 'seller_new_paid_order') {
          if (stateRow.suborderStatus === 'cancelled') {
            suppressionCode = 'SUPPRESSED_SUBORDER_CANCELLED'
          } else if (stateRow.suborderStatus && stateRow.suborderStatus !== 'placed') {
            effectivePayload = { ...effectivePayload, fulfilmentStatus: stateRow.suborderStatus }
          }
        }

        if (suppressionCode) {
          await repository.markRetryOrFailed(pool, {
            id: job.id,
            lockToken: job.lockToken,
            status: 'failed',
            nextAttemptDelayMs: 0,
            errorCode: suppressionCode,
          })
          logger.info?.(
            JSON.stringify({
              event: 'email_outbox_suppressed_stale_state',
              outboxId: job.id,
              eventType: job.eventType,
              entityType: job.relatedEntityType,
              entityId: job.relatedEntityId,
              errorCode: suppressionCode,
            }),
          )
          return { outcome: 'suppressed', errorCode: suppressionCode }
        }
      }

      if (
        (job.templateKey === 'buyer_order_cancelled' || job.templateKey === 'buyer_order_rejected') &&
        job.payload?.orderId &&
        typeof repository.getCancellationRefundSnapshot === 'function'
      ) {
        const sellerOrderIds = [
          ...(Array.isArray(job.payload.sellerGroups)
            ? job.payload.sellerGroups.map((g) => g.sellerOrderId).filter(Boolean)
            : []),
          ...(job.relatedEntityType === 'seller_order' && job.relatedEntityId ? [job.relatedEntityId] : []),
        ]
        const snapshot = await repository.getCancellationRefundSnapshot(pool, {
          orderId: job.payload.orderId,
          sellerOrderIds,
        })
        if (snapshot) {
          effectivePayload = resolveUpdatedCancellationRefundPayload(job.payload, snapshot)
        }
      }

      recipientEmail = normalizeAndValidateRecipientEmail(job.recipientEmail)
      rendered = renderTransactionalTemplate({
        templateKey: job.templateKey,
        templateVersion: job.templateVersion,
        payload: effectivePayload,
        env,
      })

      await mailService.sendRawMail({
        to: recipientEmail,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      })
    } catch (smtpOrRenderErr) {
      const { permanent, errorCode } = classifySmtpError(smtpOrRenderErr)
      const exhausted = job.attempts >= job.maxAttempts
      const nextStatus = permanent || exhausted ? 'failed' : 'retry'
      const delayMs = nextStatus === 'retry' ? getRetryDelayMs(job.attempts) : 0

      try {
        const updated = await repository.markRetryOrFailed(pool, {
          id: job.id,
          lockToken: job.lockToken,
          status: nextStatus,
          nextAttemptDelayMs: delayMs,
          errorCode,
        })

        if (!updated) {
          logger.warn?.(
            JSON.stringify({
              event: 'email_outbox_stale_ownership_on_failure',
              outboxId: job.id,
              eventType: job.eventType,
              errorCode,
            }),
          )
          return { outcome: 'stale_ownership', errorCode }
        }

        logger.warn?.(
          JSON.stringify({
            event: nextStatus === 'failed' ? 'email_outbox_failed' : 'email_outbox_retry_scheduled',
            outboxId: job.id,
            eventType: job.eventType,
            attempts: job.attempts,
            maxAttempts: job.maxAttempts,
            errorCode,
            retryDelayMs: delayMs,
          }),
        )
        return { outcome: nextStatus, errorCode }
      } catch (dbErr) {
        logger.error?.(
          JSON.stringify({
            event: 'email_outbox_failure_record_db_error',
            outboxId: job.id,
            eventType: job.eventType,
            errorCode: String(dbErr?.code || 'DB_ERROR').slice(0, 80),
          }),
        )
        return { outcome: 'db_error', errorCode: String(dbErr?.code || 'DB_ERROR') }
      }
    }

    // SMTP accepted the message. Record completion separately from SMTP error handling.
    try {
      const updated = await repository.markSent(pool, {
        id: job.id,
        lockToken: job.lockToken,
      })
      if (!updated) {
        logger.warn?.(
          JSON.stringify({
            event: 'email_outbox_stale_ownership_on_sent',
            outboxId: job.id,
            eventType: job.eventType,
          }),
        )
        return { outcome: 'stale_ownership' }
      }

      logger.info?.(
        JSON.stringify({
          event: 'email_outbox_sent',
          outboxId: job.id,
          eventType: job.eventType,
          attempts: job.attempts,
        }),
      )
      return { outcome: 'sent' }
    } catch (dbErr) {
      logger.error?.(
        JSON.stringify({
          event: 'email_outbox_post_smtp_db_error',
          outboxId: job.id,
          eventType: job.eventType,
          errorCode: String(dbErr?.code || 'DB_ERROR').slice(0, 80),
        }),
      )
      return { outcome: 'post_smtp_db_error', errorCode: String(dbErr?.code || 'DB_ERROR') }
    }
  }

  async function runOnce() {
    if (!config.transactionalEmailEnabled) {
      return { skipped: true, reason: 'transactional_email_disabled', processed: 0 }
    }
    if (!config.workerEnabled) {
      return { skipped: true, reason: 'worker_disabled', processed: 0 }
    }
    if (stopped) {
      return { skipped: true, reason: 'stopped', processed: 0 }
    }
    if (inFlight) {
      return { skipped: true, reason: 'already_running', processed: 0 }
    }

    inFlight = true
    const runWork = (async () => {
      if (!mailService?.isConfigured?.()) {
        logger.warn?.(JSON.stringify({ event: 'email_worker_smtp_unconfigured' }))
        return { skipped: true, reason: 'smtp_unconfigured', processed: 0 }
      }

      const effectiveBatchSize = Math.min(config.batchSize, config.concurrency)
      const lockToken = crypto.randomUUID()
      const claimed = await repository.claimDueBatch(pool, {
        batchSize: effectiveBatchSize,
        lockToken,
        leaseMs: config.leaseMs,
      })

      if (claimed.length === 0) {
        return { skipped: false, processed: 0, sent: 0, retried: 0, failed: 0 }
      }

      let cursor = 0
      let sent = 0
      let retried = 0
      let failed = 0
      const workerCount = Math.min(config.concurrency, claimed.length)

      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!stopped) {
            const idx = cursor
            cursor += 1
            if (idx >= claimed.length) break
            const res = await processSingleJob(claimed[idx])
            if (res.outcome === 'sent') sent += 1
            else if (res.outcome === 'retry') retried += 1
            else if (res.outcome === 'failed') failed += 1
          }
        }),
      )

      return { skipped: false, processed: claimed.length, sent, retried, failed }
    })()

    activeRunPromise = runWork
    try {
      return await runWork
    } finally {
      inFlight = false
      activeRunPromise = null
    }
  }

  function scheduleNext() {
    if (stopped || !started || !config.enabled) return
    timer = setTimeout(async () => {
      timer = null
      try {
        await runOnce()
      } catch (err) {
        logger.error?.(
          JSON.stringify({
            event: 'email_worker_tick_error',
            error: err?.message || 'worker_tick_error',
          }),
        )
      } finally {
        scheduleNext()
      }
    }, config.intervalMs)
    timer.unref?.()
  }

  return {
    config,

    start() {
      if (!config.enabled) {
        logger.info?.(
          JSON.stringify({
            event: 'email_worker_disabled',
            transactionalEmailEnabled: config.transactionalEmailEnabled,
            workerEnabled: config.workerEnabled,
          }),
        )
        return false
      }
      if (started) return true
      started = true
      stopped = false
      logger.info?.(
        JSON.stringify({
          event: 'email_worker_started',
          intervalMs: config.intervalMs,
          batchSize: config.batchSize,
          concurrency: config.concurrency,
          maxAttempts: config.maxAttempts,
        }),
      )
      scheduleNext()
      return true
    },

    runOnce,

    async stop() {
      stopped = true
      started = false
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (activeRunPromise) {
        await activeRunPromise.catch(() => {})
      }
    },
  }
}
