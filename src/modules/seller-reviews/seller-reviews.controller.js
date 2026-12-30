import { parseWithSchema } from '../auth/auth.validators.js'
import { parsePositiveIntId } from '../buyer/buyer.validators.js'
import {
  adminModerateSellerResponseSchema,
  adminModerateSellerReviewSchema,
  adminResolveSellerReportSchema,
  adminSellerReportsQuerySchema,
  adminSellerReviewsQuerySchema,
  sellerReportInputSchema,
  sellerResponseInputSchema,
  sellerReviewInputSchema,
  sellerReviewsListQuerySchema,
  sellerReviewsPublicQuerySchema,
  sellerSlugParamSchema,
} from './seller-reviews.validators.js'

export function createSellerReviewsController(service) {
  return {
    async getPublicSellerProfile(req, res, next) {
      try {
        const slug = parseWithSchema(sellerSlugParamSchema, req.params.slug)
        const data = await service.getPublicSellerProfile(slug)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async listPublicSellerReviews(req, res, next) {
      try {
        const slug = parseWithSchema(sellerSlugParamSchema, req.params.slug)
        const query = parseWithSchema(sellerReviewsPublicQuerySchema, req.query)
        const data = await service.listPublicSellerReviews(slug, query)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getBuyerEligibility(req, res, next) {
      try {
        const sellerOrderId = parsePositiveIntId(req.params.sellerOrderId, 'seller order')
        const data = await service.getBuyerEligibility(req.auth.user.id, sellerOrderId)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async createBuyerReview(req, res, next) {
      try {
        const sellerOrderId = parsePositiveIntId(req.params.sellerOrderId, 'seller order')
        const input = parseWithSchema(sellerReviewInputSchema, req.body)
        const data = await service.createBuyerSellerReview(req.auth.user.id, sellerOrderId, input)
        return res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async updateBuyerReview(req, res, next) {
      try {
        const reviewId = parsePositiveIntId(req.params.id, 'review')
        const input = parseWithSchema(sellerReviewInputSchema, req.body)
        const data = await service.updateBuyerSellerReview(req.auth.user.id, reviewId, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async listSellerReviews(req, res, next) {
      try {
        const query = parseWithSchema(sellerReviewsListQuerySchema, req.query)
        const data = await service.listSellerReviews(req.auth.sellerProfile, req.auth.user.id, query)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async createSellerResponse(req, res, next) {
      try {
        const reviewId = parsePositiveIntId(req.params.id, 'review')
        const input = parseWithSchema(sellerResponseInputSchema, req.body)
        const data = await service.createSellerResponse(req.auth.sellerProfile, req.auth.user.id, reviewId, input)
        return res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async updateSellerResponse(req, res, next) {
      try {
        const reviewId = parsePositiveIntId(req.params.id, 'review')
        const input = parseWithSchema(sellerResponseInputSchema, req.body)
        const data = await service.updateSellerResponse(req.auth.sellerProfile, req.auth.user.id, reviewId, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async reportSellerReview(req, res, next) {
      try {
        const reviewId = parsePositiveIntId(req.params.id, 'review')
        const input = parseWithSchema(sellerReportInputSchema, req.body)
        const data = await service.reportSellerReview(req.auth.sellerProfile, req.auth.user.id, reviewId, input)
        return res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async listAdminSellerReviews(req, res, next) {
      try {
        const query = parseWithSchema(adminSellerReviewsQuerySchema, req.query)
        const data = await service.listAdminSellerReviews(query)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async moderateAdminSellerReview(req, res, next) {
      try {
        const reviewId = parsePositiveIntId(req.params.id, 'review')
        const input = parseWithSchema(adminModerateSellerReviewSchema, req.body || {})
        const data = await service.moderateAdminSellerReview(req.auth.user.id, reviewId, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getAdminSellerReviewHistory(req, res, next) {
      try {
        const reviewId = parsePositiveIntId(req.params.id, 'review')
        const data = await service.getAdminSellerReviewHistory(reviewId)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async moderateAdminSellerResponse(req, res, next) {
      try {
        const responseId = parsePositiveIntId(req.params.id, 'response')
        const input = parseWithSchema(adminModerateSellerResponseSchema, req.body || {})
        const data = await service.moderateAdminSellerResponse(req.auth.user.id, responseId, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async listAdminSellerReports(req, res, next) {
      try {
        const query = parseWithSchema(adminSellerReportsQuerySchema, req.query)
        const data = await service.listAdminSellerReports(query)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async resolveAdminSellerReport(req, res, next) {
      try {
        const reportId = parsePositiveIntId(req.params.id, 'report')
        const input = parseWithSchema(adminResolveSellerReportSchema, req.body || {})
        const data = await service.resolveAdminSellerReport(req.auth.user.id, reportId, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },
  }
}
