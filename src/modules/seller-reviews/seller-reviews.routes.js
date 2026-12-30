import { Router } from 'express'
import { requireAuth } from '../../middleware/auth/require-auth.js'
import { createReviewWriteRateLimiter } from '../../middleware/rate-limit/rate-limit.js'
import { requireApprovedSeller, requireRole } from '../../middleware/roles/require-role.js'
import { createSellerReviewsController } from './seller-reviews.controller.js'
import { createSellerReviewsService } from './seller-reviews.service.js'

export function createSellerReviewsRouter(pool, { logger = console, reviewWriteLimiterOptions = {} } = {}) {
  const router = Router()
  const service = createSellerReviewsService(pool, { logger })
  const controller = createSellerReviewsController(service)
  const writeLimiter = createReviewWriteRateLimiter(reviewWriteLimiterOptions)

  // Public seller store profile & reviews (approved sellers only)
  router.get('/catalog/sellers/:slug', controller.getPublicSellerProfile)
  router.get('/catalog/sellers/:slug/reviews', controller.listPublicSellerReviews)

  // Buyer delivered sub-order seller reviews
  router.get(
    '/buyer/suborders/:sellerOrderId/seller-review-eligibility',
    requireAuth(pool),
    requireRole('buyer'),
    controller.getBuyerEligibility,
  )
  router.post(
    '/buyer/suborders/:sellerOrderId/seller-reviews',
    requireAuth(pool),
    requireRole('buyer'),
    writeLimiter,
    controller.createBuyerReview,
  )
  router.patch(
    '/buyer/seller-reviews/:id',
    requireAuth(pool),
    requireRole('buyer'),
    writeLimiter,
    controller.updateBuyerReview,
  )

  // Seller portal reviews, replies & reports (approved sellers only)
  router.get(
    '/seller/reviews',
    requireAuth(pool),
    requireRole('seller'),
    requireApprovedSeller,
    controller.listSellerReviews,
  )
  router.post(
    '/seller/reviews/:id/response',
    requireAuth(pool),
    requireRole('seller'),
    requireApprovedSeller,
    writeLimiter,
    controller.createSellerResponse,
  )
  router.patch(
    '/seller/reviews/:id/response',
    requireAuth(pool),
    requireRole('seller'),
    requireApprovedSeller,
    writeLimiter,
    controller.updateSellerResponse,
  )
  router.post(
    '/seller/reviews/:id/report',
    requireAuth(pool),
    requireRole('seller'),
    requireApprovedSeller,
    writeLimiter,
    controller.reportSellerReview,
  )

  // Super Admin seller-review moderation & report resolution
  router.get(
    '/admin/seller-reviews',
    requireAuth(pool),
    requireRole('admin'),
    controller.listAdminSellerReviews,
  )
  router.patch(
    '/admin/seller-reviews/:id/moderate',
    requireAuth(pool),
    requireRole('admin'),
    controller.moderateAdminSellerReview,
  )
  router.get(
    '/admin/seller-reviews/:id/history',
    requireAuth(pool),
    requireRole('admin'),
    controller.getAdminSellerReviewHistory,
  )
  router.patch(
    '/admin/seller-review-responses/:id/moderate',
    requireAuth(pool),
    requireRole('admin'),
    controller.moderateAdminSellerResponse,
  )
  router.get(
    '/admin/seller-review-reports',
    requireAuth(pool),
    requireRole('admin'),
    controller.listAdminSellerReports,
  )
  router.patch(
    '/admin/seller-review-reports/:id',
    requireAuth(pool),
    requireRole('admin'),
    controller.resolveAdminSellerReport,
  )

  return router
}
