import { createTransactionalEmailService, isTransactionalEmailEnabled } from '../../services/email/index.js'
import { withSingleRunLease } from '../../utils/job-lease.js'
import { recordAuditLog } from '../audit/audit.repository.js'
import { hasGstFoundationTables } from '../gst/gst.repository.js'
import { createInvoiceService } from '../gst/invoice.service.js'
import { createNotification } from '../notifications/notifications.repository.js'
import { assertAllowedTransition, deriveParentFulfilmentStatus } from './fulfilment-state-machine.js'
import {
  findSellerOrderForLocking,
  insertRefundObligationIdempotent,
  insertSellerOrderEvent,
  listSellerOrderEvents,
  listSuborderItemsSorted,
  lockOrderAndSellerOrder,
  markShipmentDelivered,
  upsertShipmentTracking,
} from './fulfilment.repository.js'

function createError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

async function withDeadlockRetry(pool, work, maxRetries = 2) {
  let attempt = 0
  while (true) {
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      const result = await work(conn)
      await conn.commit()
      return result
    } catch (err) {
      await conn.rollback().catch(() => {})
      if (err?.code === 'ER_LOCK_DEADLOCK' && attempt < maxRetries) {
        attempt += 1
        continue
      }
      throw err
    } finally {
      conn.release()
    }
  }
}

async function notifyAdmins(conn, { type, title, body, entityType, entityId }) {
  const [admins] = await conn.query(`SELECT id FROM users WHERE role = 'admin' AND status = 'active'`)
  for (const admin of admins) {
    await createNotification(conn, { userId: admin.id, type, title, body, entityType, entityId })
  }
}

async function restoreSuborderStockOnce(conn, { order, sellerOrder, reason }) {
  // Never restore stock if already restored; never release already-consumed reservations
  if (sellerOrder.stockRestoredAt) {
    return { restoredUnits: 0, alreadyRestored: true }
  }

  const items = await listSuborderItemsSorted(conn, sellerOrder.id)
  const productIds = [...new Set(items.map((i) => Number(i.productId)))].sort((a, b) => a - b)
  if (productIds.length > 0) {
    const ph = productIds.map(() => '?').join(', ')
    await conn.query(`SELECT id FROM products WHERE id IN (${ph}) ORDER BY id ASC FOR UPDATE`, productIds)
  }

  const [markRes] = await conn.execute(
    `UPDATE seller_orders
     SET stock_restored_at = NOW(3), rejection_reason = ?
     WHERE id = ? AND stock_restored_at IS NULL`,
    [reason, sellerOrder.id],
  )
  if (markRes.affectedRows !== 1) {
    return { restoredUnits: 0, alreadyRestored: true }
  }

  let restoredUnits = 0
  for (const item of items) {
    await conn.execute(
      `UPDATE products SET stock_on_hand = stock_on_hand + ? WHERE id = ?`,
      [item.quantity, item.productId],
    )
    restoredUnits += Number(item.quantity)
  }

  const refundAmountPaise = Number(sellerOrder.itemSubtotalPaise) + Number(sellerOrder.shippingTotalPaise)
  await insertRefundObligationIdempotent(conn, {
    sellerOrderId: sellerOrder.id,
    orderId: order.id,
    amountPaise: refundAmountPaise,
    reason,
  })

  return { restoredUnits, refundAmountPaise, alreadyRestored: false }
}

export function createFulfilmentService(pool, { env = process.env, emailService = null } = {}) {
  const slaHours = Math.max(1, Number(env.SELLER_ACCEPT_SLA_HOURS || 48))
  const autoCompleteDays = Math.max(1, Number(env.SELLER_AUTO_COMPLETE_DAYS || 7))
  const activeEmailService = emailService || createTransactionalEmailService({ env })
  const invoiceService = createInvoiceService(pool)

  async function executeTransition({
    actorId,
    actorRole,
    sellerOrderId,
    toStatus,
    note = null,
    reason = null,
    courier = null,
    trackingNumber = null,
    trackingUrl = null,
    estimatedDeliveryAt = null,
    expectedSellerProfileId = null,
    expectedBuyerId = null,
    requestMeta = {},
  }) {
    let resolvedSellerProfileId = expectedSellerProfileId
    if (actorRole === 'seller' && resolvedSellerProfileId == null) {
      const [spRows] = await pool.query(`SELECT id FROM seller_profiles WHERE user_id = ? LIMIT 1`, [actorId])
      if (!spRows[0]) {
        throw createError(403, 'seller_profile_required', 'Seller profile not found.')
      }
      resolvedSellerProfileId = Number(spRows[0].id)
    }

    const meta = await findSellerOrderForLocking(pool, sellerOrderId)
    if (!meta) {
      throw createError(404, 'order_not_found', 'Seller order not found.')
    }
    if (resolvedSellerProfileId !== null && Number(meta.sellerId) !== Number(resolvedSellerProfileId)) {
      throw createError(404, 'order_not_found', 'Seller order not found.')
    }
    if (expectedBuyerId !== null && Number(meta.buyerId) !== Number(expectedBuyerId)) {
      throw createError(404, 'order_not_found', 'Order not found.')
    }

    return withDeadlockRetry(pool, async (conn) => {
      // Single documented lock order: orders -> payments -> seller_orders -> products by id
      const { order, sellerOrder } = await lockOrderAndSellerOrder(conn, {
        orderId: meta.orderId,
        sellerOrderId: meta.id,
      })
      if (!order || !sellerOrder) {
        throw createError(404, 'order_not_found', 'Seller order not found.')
      }

      if (!['paid', 'partially_refunded'].includes(order.paymentState)) {
        throw createError(409, 'payment_not_verified', 'Fulfilment actions require verified paid order status.')
      }

      const fromStatus = sellerOrder.status
      assertAllowedTransition(actorRole, fromStatus, toStatus)

      let restoration = null
      if (toStatus === 'cancelled') {
        restoration = await restoreSuborderStockOnce(conn, {
          order,
          sellerOrder,
          reason: reason || note || 'Cancelled by authorised actor',
        })
      }

      if (toStatus === 'shipped') {
        const gstTablesReady = await hasGstFoundationTables(conn).catch(() => false)
        if (gstTablesReady) {
          const dispatchCheck = await invoiceService.evaluateDispatchEligibility(sellerOrder.id, {
            sellerId: sellerOrder.sellerId,
            isAdminOverride: actorRole === 'admin',
            executor: conn,
          })
          if (dispatchCheck.dispatchEnforcementEnabled && !dispatchCheck.isLegacyOrder && !dispatchCheck.eligible) {
            const firstCode = dispatchCheck.reasons[0]?.code || 'dispatch_ineligible'
            const msg = dispatchCheck.reasons.map((r) => r.message).join(' ') || 'Order is not eligible for dispatch.'
            const err = createError(409, firstCode, msg)
            err.details = { reasons: dispatchCheck.reasons, complianceReviewRequired: dispatchCheck.complianceReviewRequired }
            throw err
          }
        }
        await upsertShipmentTracking(conn, {
          sellerOrderId: sellerOrder.id,
          courier,
          trackingNumber,
          trackingUrl,
          estimatedDeliveryAt,
        })
      } else if (toStatus === 'delivered') {
        await markShipmentDelivered(conn, sellerOrder.id)
      }

      if (toStatus === 'cancelled') {
        await conn.execute(
          `UPDATE seller_orders
           SET status = 'cancelled', cancelled_by = ?, cancelled_role = ?, cancelled_at = NOW(3)
           WHERE id = ?`,
          [actorId, actorRole, sellerOrder.id],
        )
      } else {
        await conn.execute(`UPDATE seller_orders SET status = ? WHERE id = ?`, [toStatus, sellerOrder.id])
      }

      await insertSellerOrderEvent(conn, {
        sellerOrderId: sellerOrder.id,
        actorId,
        actorRole,
        fromStatus,
        toStatus,
        note: reason || note || null,
      })

      await createNotification(conn, {
        userId: order.buyerId,
        type: `suborder_${toStatus}`,
        title: `Order ${sellerOrder.suborderNo}: ${toStatus}`,
        body:
          toStatus === 'cancelled'
            ? `Item(s) from ${meta.storeName} (${sellerOrder.suborderNo}) were cancelled; refund obligation recorded.`
            : `Your shipment ${sellerOrder.suborderNo} from ${meta.storeName} is now ${toStatus}.`,
        entityType: 'order',
        entityId: order.id,
      })

      if (toStatus === 'cancelled' && actorRole === 'seller') {
        await notifyAdmins(conn, {
          type: 'seller_suborder_rejected',
          title: `Seller rejected paid suborder ${sellerOrder.suborderNo}`,
          body: `${meta.storeName} rejected ${sellerOrder.suborderNo}. Refund obligation: ${restoration?.refundAmountPaise ?? 0} paise.`,
          entityType: 'seller_order',
          entityId: sellerOrder.id,
        })
      }
      if (toStatus === 'cancelled' && actorRole === 'buyer') {
        await createNotification(conn, {
          userId: meta.sellerUserId,
          type: 'buyer_suborder_cancelled',
          title: `Buyer cancelled ${sellerOrder.suborderNo}`,
          body: `Order ${sellerOrder.suborderNo} was cancelled by the buyer (${reason || note || 'No reason provided'}). Stock was restored.`,
          entityType: 'seller_order',
          entityId: sellerOrder.id,
        })
        await notifyAdmins(conn, {
          type: 'buyer_suborder_cancelled',
          title: `Buyer cancelled paid suborder ${sellerOrder.suborderNo}`,
          body: `Buyer cancelled ${sellerOrder.suborderNo}. Refund obligation: ${restoration?.refundAmountPaise ?? 0} paise.`,
          entityType: 'seller_order',
          entityId: sellerOrder.id,
        })
      }

      await recordAuditLog(conn, {
        actorId,
        action: `${actorRole}.suborder_${toStatus}`,
        entityType: 'seller_order',
        entityId: String(sellerOrder.id),
        metadata: {
          orderId: order.id,
          suborderNo: sellerOrder.suborderNo,
          fromStatus,
          toStatus,
          reason: reason || note || null,
          restoredUnits: restoration?.restoredUnits ?? 0,
        },
        ipAddress: requestMeta.ipAddress,
        userAgent: requestMeta.userAgent,
      })

      const [siblingRows] = await conn.query(`SELECT status FROM seller_orders WHERE order_id = ?`, [order.id])
      const parentFulfilmentStatus = deriveParentFulfilmentStatus(siblingRows.map((r) => r.status))
      const events = await listSellerOrderEvents(conn, sellerOrder.id)

      if (
        isTransactionalEmailEnabled(env) &&
        (toStatus === 'accepted' || toStatus === 'shipped' || toStatus === 'delivered' || toStatus === 'cancelled')
      ) {
        const [[buyerRow]] = await conn.query(
          `SELECT email, full_name AS fullName FROM users WHERE id = ? LIMIT 1`,
          [order.buyerId],
        )
        if (buyerRow?.email) {
          const [itemRows] = await conn.query(
            `SELECT title_snapshot AS title, quantity
             FROM order_items
             WHERE seller_order_id = ?
             ORDER BY id ASC`,
            [sellerOrder.id],
          )
          const items = (itemRows || []).map((r) => ({ title: r.title, quantity: Number(r.quantity) }))
          const buyerName = buyerRow.fullName || 'Customer'

          if (toStatus === 'accepted') {
            await activeEmailService.enqueueEmail(conn, {
              eventType: 'buyer_order_accepted',
              dedupeKey: `seller_order:${sellerOrder.id}:accepted`,
              recipientUserId: order.buyerId,
              recipientEmail: buyerRow.email,
              templateKey: 'buyer_order_accepted',
              templateVersion: 'v1',
              relatedEntityType: 'seller_order',
              relatedEntityId: sellerOrder.id,
              payload: {
                orderId: order.id,
                orderNo: order.orderNo,
                suborderNo: sellerOrder.suborderNo,
                buyerName,
                storeName: meta.storeName,
                items,
              },
            })
          } else if (toStatus === 'shipped') {
            const [[shipRow]] = await conn.query(
              `SELECT id, courier, tracking_number AS trackingNumber, shipped_at AS shippedAt
               FROM shipments
               WHERE seller_order_id = ?
               LIMIT 1`,
              [sellerOrder.id],
            )
            const shipmentId = shipRow?.id ? Number(shipRow.id) : null
            await activeEmailService.enqueueEmail(conn, {
              eventType: 'buyer_order_shipped',
              dedupeKey: `shipment:${shipmentId || sellerOrder.id}:shipped`,
              recipientUserId: order.buyerId,
              recipientEmail: buyerRow.email,
              templateKey: 'buyer_order_shipped',
              templateVersion: 'v1',
              relatedEntityType: shipmentId ? 'shipment' : 'seller_order',
              relatedEntityId: shipmentId || sellerOrder.id,
              payload: {
                orderId: order.id,
                orderNo: order.orderNo,
                suborderNo: sellerOrder.suborderNo,
                buyerName,
                storeName: meta.storeName,
                courier: shipRow?.courier || courier,
                trackingNumber: shipRow?.trackingNumber || trackingNumber,
                trackingUrl: trackingUrl || null,
                shippedAt: shipRow?.shippedAt ? new Date(shipRow.shippedAt).toISOString() : new Date().toISOString(),
                estimatedDeliveryAt: estimatedDeliveryAt || null,
                items,
              },
            })
          } else if (toStatus === 'delivered') {
            await activeEmailService.enqueueEmail(conn, {
              eventType: 'buyer_order_delivered',
              dedupeKey: `seller_order:${sellerOrder.id}:delivered`,
              recipientUserId: order.buyerId,
              recipientEmail: buyerRow.email,
              templateKey: 'buyer_order_delivered',
              templateVersion: 'v1',
              relatedEntityType: 'seller_order',
              relatedEntityId: sellerOrder.id,
              payload: {
                orderId: order.id,
                orderNo: order.orderNo,
                suborderNo: sellerOrder.suborderNo,
                buyerName,
                storeName: meta.storeName,
                deliveredAt: new Date().toISOString(),
                canReview: true,
                items,
              },
            })
          } else if (toStatus === 'cancelled') {
            const isSellerRejection = actorRole === 'seller'
            const customerSafeReason =
              actorRole === 'admin'
                ? 'Cancelled by marketplace support.'
                : reason || note || (isSellerRejection ? 'Cancelled by seller.' : 'Cancelled by buyer.')
            const refundAmountPaise = Number(restoration?.refundAmountPaise || 0)

            await activeEmailService.enqueueEmail(conn, {
              eventType: isSellerRejection ? 'buyer_order_rejected' : 'buyer_order_cancelled',
              dedupeKey: `seller_order:${sellerOrder.id}:${isSellerRejection ? 'rejected' : 'cancelled'}`,
              recipientUserId: order.buyerId,
              recipientEmail: buyerRow.email,
              templateKey: isSellerRejection ? 'buyer_order_rejected' : 'buyer_order_cancelled',
              templateVersion: 'v1',
              relatedEntityType: 'seller_order',
              relatedEntityId: sellerOrder.id,
              payload: {
                orderId: order.id,
                orderNo: order.orderNo,
                buyerName,
                cancelledAt: new Date().toISOString(),
                isFullOrderCancellation: parentFulfilmentStatus === 'cancelled',
                customerSafeReason,
                hasRefundObligation: refundAmountPaise > 0,
                refundAmountPaise,
                sellerGroups: [
                  {
                    sellerOrderId: sellerOrder.id,
                    suborderNo: sellerOrder.suborderNo,
                    storeName: meta.storeName,
                    items,
                  },
                ],
              },
            })

            if (!isSellerRejection && (actorRole === 'buyer' || actorRole === 'admin')) {
              const [[sellerOwner]] = await conn.query(
                `SELECT email FROM users WHERE id = ? LIMIT 1`,
                [meta.sellerUserId],
              )
              if (sellerOwner?.email) {
                const sellerTemplate = actorRole === 'admin' ? 'seller_order_cancelled_by_admin' : 'seller_order_cancelled_by_buyer'
                await activeEmailService.enqueueEmail(conn, {
                  eventType: sellerTemplate,
                  dedupeKey: `seller_order:${sellerOrder.id}:${actorRole === 'admin' ? 'admin_cancelled' : 'buyer_cancelled'}`,
                  recipientUserId: meta.sellerUserId,
                  recipientEmail: sellerOwner.email,
                  templateKey: sellerTemplate,
                  templateVersion: 'v1',
                  relatedEntityType: 'seller_order',
                  relatedEntityId: sellerOrder.id,
                  payload: {
                    suborderNo: sellerOrder.suborderNo,
                    storeName: meta.storeName,
                    cancelledAt: new Date().toISOString(),
                    customerSafeReason,
                    items,
                  },
                })
              }
            }
          }
        }
      }

      return {
        sellerOrderId: sellerOrder.id,
        orderId: order.id,
        suborderNo: sellerOrder.suborderNo,
        status: toStatus,
        parentFulfilmentStatus,
        restoration,
        events,
      }
    })
  }

  return {
    acceptBySeller(sellerProfileId, sellerUserId, sellerOrderId, { note } = {}, requestMeta) {
      return executeTransition({
        actorId: sellerUserId,
        actorRole: 'seller',
        sellerOrderId,
        toStatus: 'accepted',
        note,
        expectedSellerProfileId: sellerProfileId,
        requestMeta,
      })
    },

    rejectBySeller(sellerProfileId, sellerUserId, sellerOrderId, { reason }, requestMeta) {
      return executeTransition({
        actorId: sellerUserId,
        actorRole: 'seller',
        sellerOrderId,
        toStatus: 'cancelled',
        reason,
        expectedSellerProfileId: sellerProfileId,
        requestMeta,
      })
    },

    packBySeller(sellerProfileId, sellerUserId, sellerOrderId, { note } = {}, requestMeta) {
      return executeTransition({
        actorId: sellerUserId,
        actorRole: 'seller',
        sellerOrderId,
        toStatus: 'packed',
        note,
        expectedSellerProfileId: sellerProfileId,
        requestMeta,
      })
    },

    shipBySeller(
      sellerProfileId,
      sellerUserId,
      sellerOrderId,
      { courier, trackingNumber, trackingUrl = null, estimatedDeliveryAt = null },
      requestMeta,
    ) {
      return executeTransition({
        actorId: sellerUserId,
        actorRole: 'seller',
        sellerOrderId,
        toStatus: 'shipped',
        courier,
        trackingNumber,
        trackingUrl,
        estimatedDeliveryAt,
        note: `Shipped via ${courier} (${trackingNumber})`,
        expectedSellerProfileId: sellerProfileId,
        requestMeta,
      })
    },

    deliverBySeller(sellerProfileId, sellerUserId, sellerOrderId, { note } = {}, requestMeta) {
      return executeTransition({
        actorId: sellerUserId,
        actorRole: 'seller',
        sellerOrderId,
        toStatus: 'delivered',
        note,
        expectedSellerProfileId: sellerProfileId,
        requestMeta,
      })
    },

    confirmDeliveryByBuyer(buyerUserId, sellerOrderId, { note } = {}, requestMeta) {
      return executeTransition({
        actorId: buyerUserId,
        actorRole: 'buyer',
        sellerOrderId,
        toStatus: 'completed',
        note: note || 'Buyer confirmed delivery.',
        expectedBuyerId: buyerUserId,
        requestMeta,
      })
    },

    cancelSuborderByBuyer(buyerUserId, sellerOrderId, { reason = 'Cancelled by buyer' } = {}, requestMeta = {}) {
      return executeTransition({
        actorId: buyerUserId,
        actorRole: 'buyer',
        sellerOrderId,
        toStatus: 'cancelled',
        reason,
        expectedBuyerId: buyerUserId,
        requestMeta,
      })
    },

    async cancelPaidOrderByBuyer(buyerUserId, orderId, { reason = 'Cancelled by buyer' } = {}, requestMeta = {}) {
      return withDeadlockRetry(pool, async (conn) => {
        const [[order]] = await conn.query(
          `SELECT id, order_no AS orderNo, buyer_id AS buyerId, payment_state AS paymentState
           FROM orders
           WHERE id = ?
           LIMIT 1
           FOR UPDATE`,
          [orderId],
        )
        if (!order || Number(order.buyerId) !== Number(buyerUserId)) {
          throw createError(404, 'order_not_found', 'Order not found.')
        }
        if (!['paid', 'partially_refunded'].includes(order.paymentState)) {
          throw createError(409, 'invalid_state', 'Only paid orders can use paid order cancellation.')
        }

        await conn.query(`SELECT id, status FROM payments WHERE order_id = ? ORDER BY id ASC FOR UPDATE`, [order.id])

        const [suborders] = await conn.query(
          `SELECT so.id, so.order_id AS orderId, so.seller_id AS sellerId, so.suborder_no AS suborderNo,
                  so.status, so.item_subtotal_paise AS itemSubtotalPaise, so.shipping_total_paise AS shippingTotalPaise,
                  so.stock_restored_at AS stockRestoredAt, sp.user_id AS sellerUserId, sp.store_name AS storeName
           FROM seller_orders so
           INNER JOIN seller_profiles sp ON sp.id = so.seller_id
           WHERE so.order_id = ?
           ORDER BY so.id ASC
           FOR UPDATE`,
          [order.id],
        )

        const active = suborders.filter((s) => s.status !== 'cancelled')
        if (active.length === 0) {
          throw createError(409, 'already_cancelled', 'All seller orders in this order are already cancelled.')
        }
        const ineligible = active.find((s) => !['placed', 'accepted'].includes(s.status))
        if (ineligible) {
          throw createError(
            409,
            'invalid_fulfilment_transition',
            `Cannot cancel entire order because ${ineligible.suborderNo} is already '${ineligible.status}'.`,
          )
        }

        let totalRestoredUnits = 0
        let totalObligationPaise = 0
        for (const so of active) {
          const fromStatus = so.status
          const restoration = await restoreSuborderStockOnce(conn, { order, sellerOrder: so, reason })
          totalRestoredUnits += Number(restoration.restoredUnits || 0)
          totalObligationPaise += Number(restoration.refundAmountPaise || 0)

          await conn.execute(
            `UPDATE seller_orders
             SET status = 'cancelled', cancelled_by = ?, cancelled_role = 'buyer', cancelled_at = NOW(3)
             WHERE id = ?`,
            [buyerUserId, so.id],
          )
          await insertSellerOrderEvent(conn, {
            sellerOrderId: so.id,
            actorId: buyerUserId,
            actorRole: 'buyer',
            fromStatus,
            toStatus: 'cancelled',
            note: reason,
          })
          await createNotification(conn, {
            userId: so.sellerUserId,
            type: 'buyer_suborder_cancelled',
            title: `Buyer cancelled ${so.suborderNo}`,
            body: `Order ${so.suborderNo} was cancelled by the buyer (${reason}). Stock was restored.`,
            entityType: 'seller_order',
            entityId: so.id,
          })
          await recordAuditLog(conn, {
            actorId: buyerUserId,
            action: 'buyer.suborder_cancelled',
            entityType: 'seller_order',
            entityId: String(so.id),
            metadata: {
              orderId: order.id,
              suborderNo: so.suborderNo,
              fromStatus,
              reason,
              restoredUnits: restoration.restoredUnits || 0,
            },
            ipAddress: requestMeta.ipAddress,
            userAgent: requestMeta.userAgent,
          })
        }

        await notifyAdmins(conn, {
          type: 'buyer_order_cancelled',
          title: `Buyer cancelled paid order ${order.orderNo}`,
          body: `Buyer cancelled ${active.length} suborder(s) in ${order.orderNo}. Total refund obligation: ${totalObligationPaise} paise.`,
          entityType: 'order',
          entityId: order.id,
        })

        if (isTransactionalEmailEnabled(env)) {
          const activeIds = active.map((s) => Number(s.id))
          const ph = activeIds.map(() => '?').join(', ')
          const [itemRows] = await conn.query(
            `SELECT seller_order_id AS sellerOrderId, title_snapshot AS title, quantity
             FROM order_items
             WHERE seller_order_id IN (${ph})
             ORDER BY id ASC`,
            activeIds,
          )
          const itemsBySo = new Map()
          for (const row of itemRows || []) {
            const sid = Number(row.sellerOrderId)
            if (!itemsBySo.has(sid)) itemsBySo.set(sid, [])
            itemsBySo.get(sid).push({ title: row.title, quantity: Number(row.quantity) })
          }

          const [[buyerRow]] = await conn.query(
            `SELECT email, full_name AS fullName FROM users WHERE id = ? LIMIT 1`,
            [order.buyerId],
          )
          if (buyerRow?.email) {
            await activeEmailService.enqueueEmail(conn, {
              eventType: 'buyer_order_cancelled',
              dedupeKey: `order:${order.id}:paid_cancelled:${activeIds.join('-')}`,
              recipientUserId: order.buyerId,
              recipientEmail: buyerRow.email,
              templateKey: 'buyer_order_cancelled',
              templateVersion: 'v1',
              relatedEntityType: 'order',
              relatedEntityId: order.id,
              payload: {
                orderId: order.id,
                orderNo: order.orderNo,
                buyerName: buyerRow.fullName || 'Customer',
                cancelledAt: new Date().toISOString(),
                isFullOrderCancellation: true,
                customerSafeReason: reason,
                hasRefundObligation: totalObligationPaise > 0,
                refundAmountPaise: totalObligationPaise,
                sellerGroups: active.map((so) => ({
                  sellerOrderId: Number(so.id),
                  suborderNo: so.suborderNo,
                  storeName: so.storeName,
                  items: itemsBySo.get(Number(so.id)) || [],
                })),
              },
            })
          }

          for (const so of active) {
            const [[sellerOwner]] = await conn.query(
              `SELECT email FROM users WHERE id = ? LIMIT 1`,
              [so.sellerUserId],
            )
            if (!sellerOwner?.email) continue
            await activeEmailService.enqueueEmail(conn, {
              eventType: 'seller_order_cancelled_by_buyer',
              dedupeKey: `seller_order:${so.id}:buyer_cancelled`,
              recipientUserId: so.sellerUserId,
              recipientEmail: sellerOwner.email,
              templateKey: 'seller_order_cancelled_by_buyer',
              templateVersion: 'v1',
              relatedEntityType: 'seller_order',
              relatedEntityId: so.id,
              payload: {
                suborderNo: so.suborderNo,
                storeName: so.storeName,
                cancelledAt: new Date().toISOString(),
                customerSafeReason: reason,
                items: itemsBySo.get(Number(so.id)) || [],
              },
            })
          }
        }

        return {
          orderId: order.id,
          orderNo: order.orderNo,
          cancelledSuborders: active.length,
          totalRestoredUnits,
          totalObligationPaise,
          parentFulfilmentStatus: 'cancelled',
        }
      })
    },

    adminOverride(adminUserId, sellerOrderId, { toStatus, reason }, requestMeta) {
      return executeTransition({
        actorId: adminUserId,
        actorRole: 'admin',
        sellerOrderId,
        toStatus,
        reason,
        requestMeta,
      })
    },

    flagOverdueUnacceptedSuborders({ hours = slaHours } = {}) {
      return withSingleRunLease(pool, 'aminoweb_job_sla_flag', async () => {
        const [candidates] = await pool.query(
          `SELECT so.id, so.order_id AS orderId, so.suborder_no AS suborderNo, sp.store_name AS storeName
           FROM seller_orders so
           INNER JOIN orders o ON o.id = so.order_id
           INNER JOIN seller_profiles sp ON sp.id = so.seller_id
           WHERE so.status = 'placed'
             AND o.payment_state = 'paid'
             AND so.sla_flagged_at IS NULL
             AND so.updated_at <= DATE_SUB(NOW(3), INTERVAL ? HOUR)
           ORDER BY so.id ASC`,
          [hours],
        )

        let flagged = 0
        for (const c of candidates) {
          await withDeadlockRetry(pool, async (conn) => {
            const { sellerOrder } = await lockOrderAndSellerOrder(conn, { orderId: c.orderId, sellerOrderId: c.id })
            if (!sellerOrder || sellerOrder.status !== 'placed') return
            const [upd] = await conn.execute(
              `UPDATE seller_orders SET sla_flagged_at = NOW(3) WHERE id = ? AND status = 'placed' AND sla_flagged_at IS NULL`,
              [sellerOrder.id],
            )
            if (upd.affectedRows !== 1) return
            await notifyAdmins(conn, {
              type: 'suborder_sla_overdue',
              title: `SLA alert: ${c.suborderNo} unaccepted > ${hours}h`,
              body: `${c.storeName} has not accepted paid suborder ${c.suborderNo}.`,
              entityType: 'seller_order',
              entityId: c.id,
            })
            await recordAuditLog(conn, {
              actorId: null,
              action: 'system.suborder_sla_flagged',
              entityType: 'seller_order',
              entityId: String(c.id),
              metadata: { suborderNo: c.suborderNo, slaHours: hours },
            })
            flagged += 1
          })
        }
        return { checked: candidates.length, flagged }
      })
    },

    autoCompleteDeliveredSuborders({ days = autoCompleteDays } = {}) {
      return withSingleRunLease(pool, 'aminoweb_job_auto_complete', async () => {
        const [candidates] = await pool.query(
          `SELECT so.id, so.order_id AS orderId, so.suborder_no AS suborderNo
           FROM seller_orders so
           INNER JOIN orders o ON o.id = so.order_id
           LEFT JOIN shipments sh ON sh.seller_order_id = so.id
           WHERE so.status = 'delivered'
             AND o.payment_state = 'paid'
             AND NOT EXISTS (
               SELECT 1 FROM payment_exceptions pe
               WHERE pe.order_id = o.id AND pe.status = 'open'
             )
             AND COALESCE(
               sh.delivered_at,
               (SELECT MAX(soe.created_at) FROM seller_order_events soe WHERE soe.seller_order_id = so.id AND soe.to_status = 'delivered'),
               so.updated_at
             ) <= DATE_SUB(NOW(3), INTERVAL ? DAY)
           ORDER BY so.id ASC`,
          [days],
        )

        let completed = 0
        for (const c of candidates) {
          await withDeadlockRetry(pool, async (conn) => {
            const { order, sellerOrder } = await lockOrderAndSellerOrder(conn, { orderId: c.orderId, sellerOrderId: c.id })
            if (!order || !sellerOrder || order.paymentState !== 'paid' || sellerOrder.status !== 'delivered') return
            const [[openDispute]] = await conn.query(
              `SELECT id FROM payment_exceptions WHERE order_id = ? AND status = 'open' LIMIT 1`,
              [order.id],
            )
            if (openDispute) return

            await conn.execute(
              `UPDATE seller_orders SET status = 'completed' WHERE id = ? AND status = 'delivered'`,
              [sellerOrder.id],
            )
            await insertSellerOrderEvent(conn, {
              sellerOrderId: sellerOrder.id,
              actorId: null,
              actorRole: 'system',
              fromStatus: 'delivered',
              toStatus: 'completed',
              note: `Auto-completed after ${days}-day delivery window.`,
            })
            await createNotification(conn, {
              userId: order.buyerId,
              type: 'suborder_completed',
              title: `Order ${c.suborderNo} completed`,
              body: `Suborder ${c.suborderNo} was automatically marked completed after delivery.`,
              entityType: 'order',
              entityId: order.id,
            })
            await recordAuditLog(conn, {
              actorId: null,
              action: 'system.suborder_auto_completed',
              entityType: 'seller_order',
              entityId: String(sellerOrder.id),
              metadata: { suborderNo: c.suborderNo, days },
            })
            completed += 1
          })
        }
        return { checked: candidates.length, completed }
      })
    },
  }
}
