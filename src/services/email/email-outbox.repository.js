function parsePayloadJson(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw)
    } catch {
      return {}
    }
  }
  return {}
}

export function createEmailOutboxRepository() {
  return {
    async insertOutboxEmail(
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
        maxAttempts = 5,
      },
    ) {
      const sql = `
        INSERT INTO email_outbox (
          event_type,
          dedupe_key,
          recipient_user_id,
          recipient_email,
          template_key,
          template_version,
          payload_json,
          related_entity_type,
          related_entity_id,
          status,
          attempts,
          max_attempts,
          next_attempt_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, UTC_TIMESTAMP(3))
      `
      const params = [
        eventType,
        dedupeKey,
        recipientUserId ?? null,
        recipientEmail,
        templateKey,
        templateVersion,
        JSON.stringify(payload ?? {}),
        relatedEntityType ?? null,
        relatedEntityId !== null && relatedEntityId !== undefined ? String(relatedEntityId) : null,
        maxAttempts,
      ]
      try {
        const [result] = await dbOrConn.query(sql, params)
        return {
          inserted: true,
          duplicate: false,
          id: Number(result.insertId),
        }
      } catch (err) {
        const isDuplicateEntry = err?.code === 'ER_DUP_ENTRY' || Number(err?.errno) === 1062
        const message = String(err?.sqlMessage || err?.message || '')
        if (isDuplicateEntry && message.includes('uq_email_outbox_dedupe_key')) {
          return {
            inserted: false,
            duplicate: true,
            id: null,
          }
        }
        throw err
      }
    },

    async claimDueBatch(pool, { batchSize = 5, lockToken, leaseMs = 120_000 }) {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()

        await conn.query(
          `
            UPDATE email_outbox
            SET
              status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'retry' END,
              lock_token = NULL,
              locked_at = NULL,
              lease_expires_at = NULL,
              next_attempt_at = CASE WHEN attempts >= max_attempts THEN next_attempt_at ELSE UTC_TIMESTAMP(3) END,
              last_error_code = 'WORKER_LEASE_EXPIRED'
            WHERE status = 'processing'
              AND lease_expires_at IS NOT NULL
              AND lease_expires_at <= UTC_TIMESTAMP(3)
          `,
        )

        const [rows] = await conn.query(
          `
            SELECT
              id,
              event_type AS eventType,
              dedupe_key AS dedupeKey,
              recipient_user_id AS recipientUserId,
              recipient_email AS recipientEmail,
              template_key AS templateKey,
              template_version AS templateVersion,
              payload_json AS payloadJson,
              related_entity_type AS relatedEntityType,
              related_entity_id AS relatedEntityId,
              attempts,
              max_attempts AS maxAttempts
            FROM email_outbox
            WHERE status IN ('pending', 'retry')
              AND next_attempt_at <= UTC_TIMESTAMP(3)
            ORDER BY next_attempt_at ASC, id ASC
            LIMIT ?
            FOR UPDATE SKIP LOCKED
          `,
          [Number(batchSize)],
        )

        if (!rows || rows.length === 0) {
          await conn.commit()
          return []
        }

        const ids = rows.map((row) => row.id)
        const placeholders = ids.map(() => '?').join(', ')
        await conn.query(
          `
            UPDATE email_outbox
            SET
              status = 'processing',
              lock_token = ?,
              locked_at = UTC_TIMESTAMP(3),
              lease_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MILLISECOND),
              attempts = attempts + 1
            WHERE id IN (${placeholders})
          `,
          [lockToken, Number(leaseMs), ...ids],
        )

        await conn.commit()

        return rows.map((row) => ({
          id: Number(row.id),
          eventType: row.eventType,
          dedupeKey: row.dedupeKey,
          recipientUserId: row.recipientUserId ? Number(row.recipientUserId) : null,
          recipientEmail: row.recipientEmail,
          templateKey: row.templateKey,
          templateVersion: row.templateVersion,
          payload: parsePayloadJson(row.payloadJson),
          relatedEntityType: row.relatedEntityType,
          relatedEntityId: row.relatedEntityId,
          attempts: Number(row.attempts) + 1,
          maxAttempts: Number(row.maxAttempts),
          lockToken,
        }))
      } catch (err) {
        await conn.rollback().catch(() => {})
        throw err
      } finally {
        conn.release()
      }
    },

    async getOrderPaymentEligibility(pool, orderId) {
      const [rows] = await pool.query(
        `
          SELECT
            o.payment_state AS paymentState,
            EXISTS(
              SELECT 1
              FROM inventory_reservations ir
              WHERE ir.order_id = o.id
                AND ir.status = 'active'
                AND ir.expires_at > NOW(3)
            ) AS hasActiveReservation,
            EXISTS(
              SELECT 1
              FROM seller_orders so
              WHERE so.order_id = o.id
                AND so.status = 'awaiting_payment'
            ) AS hasAwaitingSellerOrder
          FROM orders o
          WHERE o.id = ?
          LIMIT 1
        `,
        [Number(orderId)],
      )
      return rows?.[0] || null
    },

    async getFulfilmentEmailEligibility(pool, { relatedEntityType, relatedEntityId }) {
      if (relatedEntityType === 'seller_order') {
        const [rows] = await pool.query(
          `SELECT so.status AS suborderStatus, o.payment_state AS paymentState
           FROM seller_orders so
           INNER JOIN orders o ON o.id = so.order_id
           WHERE so.id = ?
           LIMIT 1`,
          [Number(relatedEntityId)],
        )
        return rows?.[0] || null
      }
      if (relatedEntityType === 'shipment') {
        const [rows] = await pool.query(
          `SELECT so.status AS suborderStatus, o.payment_state AS paymentState
           FROM shipments sh
           INNER JOIN seller_orders so ON so.id = sh.seller_order_id
           INNER JOIN orders o ON o.id = so.order_id
           WHERE sh.id = ?
           LIMIT 1`,
          [Number(relatedEntityId)],
        )
        return rows?.[0] || null
      }
      if (relatedEntityType === 'order') {
        const [rows] = await pool.query(
          `SELECT o.payment_state AS paymentState
           FROM orders o
           WHERE o.id = ?
           LIMIT 1`,
          [Number(relatedEntityId)],
        )
        return rows?.[0] || null
      }
      return null
    },

    async getCancellationRefundSnapshot(pool, { orderId, sellerOrderIds = [] }) {
      const [[orderRow]] = await pool.query(
        `SELECT payment_state AS paymentState FROM orders WHERE id = ? LIMIT 1`,
        [Number(orderId)],
      )
      if (!orderRow) return null

      const cleanSoIds = [...new Set(sellerOrderIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
      let obligations = []
      if (cleanSoIds.length > 0) {
        const ph = cleanSoIds.map(() => '?').join(', ')
        const [obRows] = await pool.query(
          `SELECT id, seller_order_id AS sellerOrderId, amount_paise AS amountPaise, status
           FROM seller_order_refund_obligations
           WHERE seller_order_id IN (${ph})`,
          cleanSoIds,
        )
        obligations = obRows || []
      } else {
        const [obRows] = await pool.query(
          `SELECT id, seller_order_id AS sellerOrderId, amount_paise AS amountPaise, status
           FROM seller_order_refund_obligations
           WHERE order_id = ?`,
          [Number(orderId)],
        )
        obligations = obRows || []
      }

      const [processedRefunds] = await pool.query(
        `SELECT id, seller_order_id AS sellerOrderId, obligation_id AS obligationId, amount_paise AS amountPaise
         FROM refunds
         WHERE order_id = ? AND status = 'processed'`,
        [Number(orderId)],
      )

      return {
        paymentState: orderRow.paymentState,
        obligations: obligations.map((o) => ({
          id: Number(o.id),
          sellerOrderId: Number(o.sellerOrderId),
          amountPaise: Number(o.amountPaise || 0),
          status: o.status,
        })),
        processedRefunds: (processedRefunds || []).map((r) => ({
          id: Number(r.id),
          sellerOrderId: r.sellerOrderId ? Number(r.sellerOrderId) : null,
          obligationId: r.obligationId ? Number(r.obligationId) : null,
          amountPaise: Number(r.amountPaise || 0),
        })),
      }
    },

    async getSellerEmailEligibility(pool, { relatedEntityType, relatedEntityId }) {
      if (relatedEntityType === 'seller_profile') {
        const [rows] = await pool.query(
          `SELECT kyc_status AS kycStatus, kyc_submission_version AS kycSubmissionVersion
           FROM seller_profiles
           WHERE id = ?
           LIMIT 1`,
          [Number(relatedEntityId)],
        )
        return rows?.[0] || null
      }
      if (relatedEntityType === 'product') {
        const [rows] = await pool.query(
          `SELECT status, published_at AS publishedAt
           FROM products
           WHERE id = ?
           LIMIT 1`,
          [Number(relatedEntityId)],
        )
        return rows?.[0] || null
      }
      if (relatedEntityType === 'product_image') {
        const [rows] = await pool.query(
          `SELECT status, version, deleted_at AS deletedAt
           FROM product_images
           WHERE id = ?
           LIMIT 1`,
          [Number(relatedEntityId)],
        )
        return rows?.[0] || null
      }
      if (relatedEntityType === 'seller_order') {
        const [rows] = await pool.query(
          `SELECT status AS suborderStatus
           FROM seller_orders
           WHERE id = ?
           LIMIT 1`,
          [Number(relatedEntityId)],
        )
        return rows?.[0] || null
      }
      return null
    },

    async verifyAndRefreshLease(pool, { id, lockToken, leaseMs = 120_000 }) {
      const [result] = await pool.query(
        `
          UPDATE email_outbox
          SET lease_expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MILLISECOND)
          WHERE id = ?
            AND lock_token = ?
            AND status = 'processing'
        `,
        [Number(leaseMs), id, lockToken],
      )
      return Number(result?.affectedRows || 0) === 1
    },

    async markSent(pool, { id, lockToken }) {
      const [result] = await pool.query(
        `
          UPDATE email_outbox
          SET
            status = 'sent',
            sent_at = UTC_TIMESTAMP(3),
            lock_token = NULL,
            locked_at = NULL,
            lease_expires_at = NULL,
            last_error_code = NULL
          WHERE id = ?
            AND lock_token = ?
            AND status = 'processing'
        `,
        [id, lockToken],
      )
      return Number(result?.affectedRows || 0) === 1
    },

    async markRetryOrFailed(pool, { id, lockToken, status, nextAttemptDelayMs = 0, errorCode }) {
      const targetStatus = status === 'failed' ? 'failed' : 'retry'
      const [result] = await pool.query(
        `
          UPDATE email_outbox
          SET
            status = ?,
            next_attempt_at = CASE
              WHEN ? = 'retry' THEN DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MILLISECOND)
              ELSE next_attempt_at
            END,
            lock_token = NULL,
            locked_at = NULL,
            lease_expires_at = NULL,
            last_error_code = ?
          WHERE id = ?
            AND lock_token = ?
            AND status = 'processing'
        `,
        [targetStatus, targetStatus, Number(nextAttemptDelayMs || 0), String(errorCode || 'SMTP_ERROR').slice(0, 80), id, lockToken],
      )
      return Number(result?.affectedRows || 0) === 1
    },
  }
}
