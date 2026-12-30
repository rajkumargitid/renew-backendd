import { parseWithSchema } from '../auth/auth.validators.js'
import { parsePositiveIntId } from '../buyer/buyer.validators.js'
import {
  createBannerFieldsSchema,
  listAdminBannersQuerySchema,
  reorderBannersSchema,
  updateBannerSchema,
} from './banners.validators.js'

export function createBannersController(service) {
  return {
    async listAdmin(req, res, next) {
      try {
        const query = parseWithSchema(listAdminBannersQuerySchema, req.query)
        const data = await service.listAdminBanners(query)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getAdmin(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const data = await service.getAdminBanner(id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async createAdmin(req, res, next) {
      try {
        const fields = parseWithSchema(createBannerFieldsSchema, req.body || {})
        const data = await service.uploadBanners(req.auth.user.id, {
          fields,
          files: req.uploadedBanners || [],
        })
        return res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async updateAdmin(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const patch = parseWithSchema(updateBannerSchema, req.body)
        const data = await service.updateBannerMetadata(req.auth.user.id, id, patch)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async replaceImageAdmin(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const data = await service.replaceBannerImage(req.auth.user.id, id, {
          file: req.uploadedDocument,
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async activateAdmin(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const data = await service.activateBanner(req.auth.user.id, id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async deactivateAdmin(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const data = await service.deactivateBanner(req.auth.user.id, id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async reorderAdmin(req, res, next) {
      try {
        const payload = parseWithSchema(reorderBannersSchema, req.body)
        const data = await service.reorderBanners(req.auth.user.id, payload)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async deleteAdmin(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const data = await service.deleteBanner(req.auth.user.id, id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async previewAdmin(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const { buffer, mimeType } = await service.getAdminBannerPreview(id)
        res.setHeader('Content-Type', mimeType)
        res.setHeader('Cache-Control', 'private, no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        return res.status(200).send(buffer)
      } catch (err) {
        return next(err)
      }
    },

    async listPublicLanding(_req, res, next) {
      try {
        const data = await service.listPublicLandingBanners()
        res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60')
        return res.status(200).json({ success: true, data })
      } catch (err) {
        return next(err)
      }
    },

    async servePublicImage(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'banner')
        const { buffer, mimeType } = await service.getPublicBannerImage(id)
        res.setHeader('Content-Type', mimeType)
        res.setHeader('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=60')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        return res.status(200).send(buffer)
      } catch (err) {
        return next(err)
      }
    },
  }
}
