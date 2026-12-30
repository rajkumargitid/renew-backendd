import { createNotification } from '../notifications/notifications.repository.js'
import {
  SELLER_RATING_THRESHOLD,
  SELLER_RESPONSE_EDIT_WINDOW_HOURS,
  SELLER_REVIEW_EDIT_WINDOW_DAYS,
  SELLER_REVIEW_WINDOW_DAYS,
  createSellerResponseTx,
  createSellerReviewReportTx,
  createSellerReviewTx,
  findAdminSellerReviewExists,
  findBuyerSellerReviewById,
  findBuyerSellerReviewBySuborder,
  findPublicSellerBySlug,
  findSellerResponseByReviewId,
  findSellerReviewForSellerById,
  findSuborderEligibilityContext,
  formatReviewerLabel,
  hasSellerReviewsTable,
  listAdminSellerReports,
  listAdminSellerReviews,
  listPublicSellerReviews,
  listSellerReviewHistory,
  listSellerReviewsForPortal,
  moderateSellerResponseTx,
  moderateSellerReviewTx,
  resolveSellerReportTx,
  updateBuyerSellerReviewTx,
  updateSellerResponseTx,
} from './seller-reviews.repository.js'

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

function canEditResponse(response, nowMs = Date.now()) {
  if (!response || response.status !== 'published') return false
  const createdMs = new Date(response.createdAt).getTime()
  return Number.isFinite(createdMs) && nowMs - createdMs <= SELLER_RESPONSE_EDIT_WINDOW_HOURS * HOUR_MS
}
const ELIGIBLE_PAYMENT_STATES = new Set(['paid', 'partially_refunded', 'refunded'])
const ELIGIBLE_SUBORDER_STATUSES = new Set(['delivered', 'completed'])

function createError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

export function evaluateSellerReviewEligibility({ context, buyerId, existingReview, now = new Date() }) {
  if (!context) {
    return { eligible: false, reason: 'not_your_order', message: 'Order not found.' }
  }
  if (Number(context.buyerId) !== Number(buyerId)) {
    return { eligible: false, reason: 'not_your_order', message: 'Order not found.' }
  }
  if (Number(context.sellerUserId) === Number(buyerId)) {
    return { eligible: false, reason: 'own_store', message: 'You cannot review your own store.' }
  }
  if (!ELIGIBLE_PAYMENT_STATES.has(context.paymentState)) {
    return { eligible: false, reason: 'not_paid', message: 'Only paid orders can be reviewed.' }
  }
  if (!ELIGIBLE_SUBORDER_STATUSES.has(context.suborderStatus) || !context.deliveredAt) {
    return { eligible: false, reason: 'not_delivered', message: 'Seller reviews open after delivery.' }
  }
  if (existingReview) {
    return { eligible: false, reason: 'already_reviewed', message: 'You have already reviewed this seller order.' }
  }
  const deliveredMs = new Date(context.deliveredAt).getTime()
  if (!Number.isFinite(deliveredMs) || now.getTime() - deliveredMs > SELLER_REVIEW_WINDOW_DAYS * DAY_MS) {
    return {
      eligible: false,
      reason: 'window_expired',
      message: `The ${SELLER_REVIEW_WINDOW_DAYS}-day review window has expired.`,
    }
  }
  return { eligible: true, reason: null, message: null }
}

export function createSellerReviewsService(pool, { logger = console } = {}) {
  return {
    async getPublicSellerProfile(slug) {
      const hasTable = await hasSellerReviewsTable(pool)
      const seller = await findPublicSellerBySlug(pool, slug, { hasSellerReviews: hasTable })
      if (!seller) {
        throw createError(404, 'seller_not_found', 'Seller store not found.')
      }
      const { id: _internalId, ...publicSeller } = seller
      return { ...publicSeller, tableAvailable: hasTable }
    },

    async listPublicSellerReviews(slug, { page, pageSize }) {
      const hasTable = await hasSellerReviewsTable(pool)
      const seller = await findPublicSellerBySlug(pool, slug, { hasSellerReviews: hasTable })
      if (!seller) {
        throw createError(404, 'seller_not_found', 'Seller store not found.')
      }
      if (!hasTable) {
        return {
          seller: {
            storeName: seller.storeName,
            storeSlug: seller.storeSlug,
            ratingCount: 0,
            ratingAvg: null,
            distribution: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
          },
          items: [],
          pagination: { page, pageSize, total: 0, totalPages: 1 },
          tableAvailable: false,
        }
      }
      const data = await listPublicSellerReviews(pool, seller.id, { page, pageSize })
      return {
        seller: {
          storeName: seller.storeName,
          storeSlug: seller.storeSlug,
          ratingCount: seller.ratingCount,
          ratingAvg: seller.ratingAvg,
          distribution: seller.distribution,
        },
        ...data,
        tableAvailable: true,
      }
    },

    async getBuyerEligibility(buyerId, sellerOrderId) {
      const hasTable = await hasSellerReviewsTable(pool)
      const context = await findSuborderEligibilityContext(pool, sellerOrderId)
      if (!context || Number(context.buyerId) !== Number(buyerId)) {
        throw createError(404, 'order_not_found', 'Order not found.')
      }
      const existingReview = hasTable ? await findBuyerSellerReviewBySuborder(pool, sellerOrderId) : null
      const evaluation = evaluateSellerReviewEligibility({ context, buyerId, existingReview })
      const canEdit = Boolean(
        existingReview &&
          existingReview.status === 'published' &&
          !existingReview.deletedAt &&
          Date.now() - new Date(existingReview.createdAt).getTime() <= SELLER_REVIEW_EDIT_WINDOW_DAYS * DAY_MS,
      )

      return {
        eligible: evaluation.eligible,
        reason: evaluation.reason,
        message: evaluation.message,
        deliveredAt: context.deliveredAt,
        storeName: context.storeName,
        storeSlug: context.storeSlug,
        myReview: existingReview
          ? {
              id: existingReview.id,
              rating: Number(existingReview.rating),
              comment: existingReview.comment,
              status: existingReview.status,
              editedAt: existingReview.editedAt,
              createdAt: existingReview.createdAt,
              canEdit,
            }
          : null,
        tableAvailable: hasTable,
      }
    },

    async createBuyerSellerReview(buyerId, sellerOrderId, input) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }

      const context = await findSuborderEligibilityContext(pool, sellerOrderId)
      if (!context || Number(context.buyerId) !== Number(buyerId)) {
        throw createError(404, 'order_not_found', 'Order not found.')
      }

      const existing = await findBuyerSellerReviewBySuborder(pool, sellerOrderId)
      const evaluation = evaluateSellerReviewEligibility({ context, buyerId, existingReview: existing })
      if (!evaluation.eligible) {
        const status = evaluation.reason === 'already_reviewed' ? 409 : 403
        throw createError(status, evaluation.reason, evaluation.message)
      }

      let created
      try {
        created = await createSellerReviewTx(pool, {
          sellerId: context.sellerId,
          buyerId,
          sellerOrderId: context.sellerOrderId,
          orderId: context.orderId,
          rating: input.rating,
          comment: input.comment,
        })
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY') {
          throw createError(409, 'already_reviewed', 'You have already reviewed this seller order.')
        }
        throw err
      }

      // Notify seller after commit; failure must never fail the review submission
      try {
        await createNotification(pool, {
          userId: context.sellerUserId,
          type: 'seller_review_received',
          title: 'New seller review received',
          body: `A verified buyer rated ${context.storeName} ${input.rating}/5.`,
          entityType: 'seller_review',
          entityId: created.reviewId,
        })
      } catch (notifyErr) {
        logger.warn?.('seller_review_notification_failed', {
          reviewId: created.reviewId,
          error: notifyErr?.message || 'unknown',
        })
      }

      const review = await findBuyerSellerReviewById(pool, created.reviewId)
      return {
        review: {
          id: review.id,
          sellerOrderId: review.sellerOrderId,
          storeName: review.storeName,
          storeSlug: review.storeSlug,
          rating: Number(review.rating),
          comment: review.comment,
          status: review.status,
          editedAt: review.editedAt,
          createdAt: review.createdAt,
        },
      }
    },

    async updateBuyerSellerReview(buyerId, reviewId, input) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }

      const existing = await findBuyerSellerReviewById(pool, reviewId)
      if (!existing || Number(existing.buyerId) !== Number(buyerId)) {
        throw createError(404, 'review_not_found', 'Review not found.')
      }
      if (existing.status !== 'published' || existing.deletedAt) {
        throw createError(403, 'review_not_editable', 'Hidden or deleted reviews cannot be edited.')
      }

      const createdMs = new Date(existing.createdAt).getTime()
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > SELLER_REVIEW_EDIT_WINDOW_DAYS * DAY_MS) {
        throw createError(
          403,
          'edit_window_expired',
          `Reviews can only be edited within ${SELLER_REVIEW_EDIT_WINDOW_DAYS} days of creation.`,
        )
      }

      await updateBuyerSellerReviewTx(pool, {
        reviewId,
        buyerId,
        sellerId: existing.sellerId,
        rating: input.rating,
        comment: input.comment,
      })

      const updated = await findBuyerSellerReviewById(pool, reviewId)
      return {
        review: {
          id: updated.id,
          sellerOrderId: updated.sellerOrderId,
          storeName: updated.storeName,
          storeSlug: updated.storeSlug,
          rating: Number(updated.rating),
          comment: updated.comment,
          status: updated.status,
          editedAt: updated.editedAt,
          createdAt: updated.createdAt,
        },
      }
    },

    async listSellerReviews(sellerProfile, userId, query) {
      if (!sellerProfile?.id) {
        throw createError(404, 'seller_profile_not_found', 'Seller profile not found.')
      }
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        return {
          tableAvailable: false,
          summary: {
            ratingAvg: 0,
            ratingCount: 0,
            threshold: SELLER_RATING_THRESHOLD,
            distribution: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
            unrepliedCount: 0,
          },
          items: [],
          pagination: {
            page: query.page,
            pageSize: query.pageSize,
            total: 0,
            totalPages: 1,
          },
        }
      }

      const { summary, rows, total } = await listSellerReviewsForPortal(pool, {
        sellerId: sellerProfile.id,
        userId,
        page: query.page,
        pageSize: query.pageSize,
        rating: query.rating,
        replied: query.replied,
        sort: query.sort,
      })

      const items = rows.map((row) => ({
        id: row.id,
        rating: Number(row.rating),
        comment: row.comment,
        status: row.status,
        editedAt: row.editedAt,
        createdAt: row.createdAt,
        reviewerLabel: formatReviewerLabel(row.buyerFullName),
        response: row.responseId
          ? {
              id: row.responseId,
              body: row.responseBody,
              status: row.responseStatus,
              editedAt: row.responseEditedAt,
              createdAt: row.responseCreatedAt,
              canEdit: canEditResponse({
                status: row.responseStatus,
                createdAt: row.responseCreatedAt,
              }),
            }
          : null,
        report: row.reportId
          ? {
              id: row.reportId,
              reason: row.reportReason,
              status: row.reportStatus,
              createdAt: row.reportCreatedAt,
            }
          : null,
      }))

      return {
        tableAvailable: true,
        summary,
        items,
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
        },
      }
    },

    async createSellerResponse(sellerProfile, userId, reviewId, input) {
      if (!sellerProfile?.id) {
        throw createError(404, 'seller_profile_not_found', 'Seller profile not found.')
      }
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }

      const review = await findSellerReviewForSellerById(pool, {
        reviewId,
        sellerId: sellerProfile.id,
      })
      if (!review) {
        throw createError(404, 'review_not_found', 'Review not found.')
      }

      const existing = await findSellerResponseByReviewId(pool, reviewId)
      if (existing) {
        throw createError(409, 'response_already_exists', 'You have already replied to this review.')
      }

      let response
      try {
        response = await createSellerResponseTx(pool, {
          reviewId,
          sellerId: sellerProfile.id,
          actorId: userId,
          body: input.body,
        })
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY') {
          throw createError(409, 'response_already_exists', 'You have already replied to this review.')
        }
        throw err
      }

      try {
        await createNotification(pool, {
          userId: review.buyerId,
          type: 'seller_review_response',
          title: `${review.storeName || 'Seller'} replied to your review`,
          body: 'The seller posted a public response to your store review.',
          entityType: 'seller_review',
          entityId: review.id,
        })
      } catch (err) {
        logger?.warn?.('seller_reviews.buyer_reply_notification_failed', {
          reviewId: review.id,
          message: err?.message,
        })
      }

      return {
        response: {
          id: response.id,
          body: response.body,
          status: response.status,
          editedAt: response.editedAt,
          createdAt: response.createdAt,
          canEdit: canEditResponse(response),
        },
      }
    },

    async updateSellerResponse(sellerProfile, userId, reviewId, input) {
      if (!sellerProfile?.id) {
        throw createError(404, 'seller_profile_not_found', 'Seller profile not found.')
      }
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }

      const review = await findSellerReviewForSellerById(pool, {
        reviewId,
        sellerId: sellerProfile.id,
      })
      if (!review) {
        throw createError(404, 'review_not_found', 'Review not found.')
      }

      const existing = await findSellerResponseByReviewId(pool, reviewId)
      if (!existing || Number(existing.sellerId) !== Number(sellerProfile.id)) {
        throw createError(404, 'response_not_found', 'Reply not found.')
      }
      if (existing.status !== 'published') {
        throw createError(403, 'response_not_editable', 'Hidden replies cannot be edited or republished.')
      }
      if (!canEditResponse(existing)) {
        throw createError(
          403,
          'edit_window_expired',
          `Replies can only be edited within ${SELLER_RESPONSE_EDIT_WINDOW_HOURS} hours of posting.`,
        )
      }

      const updated = await updateSellerResponseTx(pool, {
        responseId: existing.id,
        reviewId,
        sellerId: sellerProfile.id,
        actorId: userId,
        body: input.body,
      })

      return {
        response: {
          id: updated.id,
          body: updated.body,
          status: updated.status,
          editedAt: updated.editedAt,
          createdAt: updated.createdAt,
          canEdit: canEditResponse(updated),
        },
      }
    },

    async reportSellerReview(sellerProfile, userId, reviewId, input) {
      if (!sellerProfile?.id) {
        throw createError(404, 'seller_profile_not_found', 'Seller profile not found.')
      }
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }

      const review = await findSellerReviewForSellerById(pool, {
        reviewId,
        sellerId: sellerProfile.id,
      })
      if (!review) {
        throw createError(404, 'review_not_found', 'Review not found.')
      }

      let report
      try {
        report = await createSellerReviewReportTx(pool, {
          reviewId,
          reporterUserId: userId,
          reason: input.reason,
          details: input.details ?? null,
        })
      } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY') {
          throw createError(409, 'already_reported', 'You have already reported this review.')
        }
        throw err
      }

      return { report }
    },

    async listAdminSellerReviews(query) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        return {
          tableAvailable: false,
          items: [],
          pagination: { page: query.page, pageSize: query.pageSize, total: 0, totalPages: 1 },
        }
      }
      const { rows, total } = await listAdminSellerReviews(pool, query)
      return {
        tableAvailable: true,
        items: rows.map((row) => ({
          id: row.id,
          sellerId: row.sellerId,
          storeName: row.storeName,
          storeSlug: row.storeSlug,
          rating: Number(row.rating),
          comment: row.comment,
          status: row.status,
          moderationNote: row.moderationNote,
          moderatedBy: row.moderatedBy,
          moderatedAt: row.moderatedAt,
          deletedAt: row.deletedAt,
          editedAt: row.editedAt,
          createdAt: row.createdAt,
          reviewerLabel: formatReviewerLabel(row.buyerFullName),
          buyerFullName: row.buyerFullName,
          response: row.responseId
            ? {
                id: row.responseId,
                body: row.responseBody,
                status: row.responseStatus,
                hiddenReason: row.responseHiddenReason,
                createdAt: row.responseCreatedAt,
              }
            : null,
          reportCount: Number(row.reportCount || 0),
          openReportCount: Number(row.openReportCount || 0),
        })),
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
        },
      }
    },

    async moderateAdminSellerReview(adminUserId, reviewId, input) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }
      const result = await moderateSellerReviewTx(pool, {
        adminUserId,
        reviewId,
        nextStatus: input.status,
        note: input.note ?? null,
      })

      // Notify seller (non-fatal)
      try {
        await createNotification(pool, {
          userId: result.sellerUserId,
          type: 'seller_review_moderated',
          title: 'A store review was updated by moderation',
          body: `A customer review for ${result.storeName} is now ${result.status}.`,
          entityType: 'seller_review',
          entityId: result.reviewId,
        })
      } catch (err) {
        logger?.warn?.('seller_reviews.admin_seller_notify_failed', { reviewId: result.reviewId, message: err?.message })
      }

      // Notify buyer with neutral wording when review is hidden or deleted (non-fatal)
      if (result.status === 'hidden' || result.status === 'deleted') {
        try {
          await createNotification(pool, {
            userId: result.buyerId,
            type: 'seller_review_moderated',
            title: 'Your store review was moderated',
            body:
              result.status === 'deleted'
                ? 'Your store review has been removed by platform moderation.'
                : 'Your store review has been hidden from public view by platform moderation.',
            entityType: 'seller_review',
            entityId: result.reviewId,
          })
        } catch (err) {
          logger?.warn?.('seller_reviews.admin_buyer_notify_failed', { reviewId: result.reviewId, message: err?.message })
        }
      }

      return {
        reviewId: result.reviewId,
        previousStatus: result.previousStatus,
        status: result.status,
        aggregates: result.aggregates,
      }
    },

    async getAdminSellerReviewHistory(reviewId) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        return { tableAvailable: false, items: [] }
      }
      const exists = await findAdminSellerReviewExists(pool, reviewId)
      if (!exists) {
        throw createError(404, 'review_not_found', 'Seller review not found.')
      }
      const items = await listSellerReviewHistory(pool, reviewId)
      return { tableAvailable: true, items }
    },

    async moderateAdminSellerResponse(adminUserId, responseId, input) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }
      const result = await moderateSellerResponseTx(pool, {
        adminUserId,
        responseId,
        nextStatus: input.status,
        reason: input.reason,
      })

      try {
        await createNotification(pool, {
          userId: result.sellerUserId,
          type: 'seller_review_response_moderated',
          title: 'Your review reply was moderated',
          body: `Your public reply on ${result.storeName} is now ${result.status}.`,
          entityType: 'seller_review_response',
          entityId: result.responseId,
        })
      } catch (err) {
        logger?.warn?.('seller_reviews.admin_response_notify_failed', { responseId: result.responseId, message: err?.message })
      }

      return {
        responseId: result.responseId,
        reviewId: result.reviewId,
        previousStatus: result.previousStatus,
        status: result.status,
      }
    },

    async listAdminSellerReports(query) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        return {
          tableAvailable: false,
          items: [],
          pagination: { page: query.page, pageSize: query.pageSize, total: 0, totalPages: 1 },
        }
      }
      const { rows, total } = await listAdminSellerReports(pool, query)
      return {
        tableAvailable: true,
        items: rows.map((row) => ({
          id: row.id,
          sellerReviewId: row.sellerReviewId,
          reason: row.reason,
          details: row.details,
          status: row.status,
          resolutionNote: row.resolutionNote,
          reviewedAt: row.reviewedAt,
          createdAt: row.createdAt,
          seller: {
            id: row.sellerId,
            storeName: row.storeName,
            storeSlug: row.storeSlug,
          },
          review: {
            id: row.sellerReviewId,
            rating: Number(row.rating),
            comment: row.comment,
            status: row.reviewStatus,
            reviewerLabel: formatReviewerLabel(row.buyerFullName),
            buyerFullName: row.buyerFullName,
          },
        })),
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
        },
      }
    },

    async resolveAdminSellerReport(adminUserId, reportId, input) {
      const hasTable = await hasSellerReviewsTable(pool)
      if (!hasTable) {
        throw createError(503, 'seller_reviews_unavailable', 'Seller reviews are temporarily unavailable.')
      }
      const result = await resolveSellerReportTx(pool, {
        adminUserId,
        reportId,
        status: input.status,
        resolutionNote: input.resolutionNote,
        hideReview: Boolean(input.hideReview),
      })

      try {
        await createNotification(pool, {
          userId: result.reporterUserId,
          type: 'seller_review_report_resolved',
          title: 'Your review report was resolved',
          body: `Your report for a review on ${result.storeName} has been marked ${result.status}.`,
          entityType: 'seller_review_report',
          entityId: result.reportId,
        })
      } catch (err) {
        logger?.warn?.('seller_reviews.admin_report_notify_failed', { reportId: result.reportId, message: err?.message })
      }

      return {
        reportId: result.reportId,
        reviewId: result.reviewId,
        status: result.status,
        resolutionNote: result.resolutionNote,
        moderatedReview: result.moderatedReview
          ? {
              reviewId: result.moderatedReview.reviewId,
              status: result.moderatedReview.status,
              aggregates: result.moderatedReview.aggregates,
            }
          : null,
      }
    },
  }
}
