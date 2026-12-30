import { parseWithSchema } from '../auth/auth.validators.js'
import {
  approveImageSchema,
  listVerifierHistoryQuerySchema,
  listVerifierImagesQuerySchema,
  rejectImageSchema,
} from './image-verifier.validators.js'

function parsePositiveIntId(raw, label = 'id') {
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    const err = new Error(`Invalid ${label}.`)
    err.status = 400
    err.code = 'invalid_id'
    err.publicMessage = `Invalid ${label}.`
    throw err
  }
  return value
}

function getRequestMeta(req) {
  return {
    ipAddress: req.ip || null,
    userAgent: req.get('user-agent')?.slice(0, 255) || null,
  }
}

export function createImageVerifierController(service) {
  return {
    async dashboard(req, res) {
      const data = await service.getDashboard(req.auth)
      res.status(200).json({ success: true, data })
    },

    async listImages(req, res) {
      const filters = parseWithSchema(listVerifierImagesQuerySchema, req.query)
      const data = await service.listImages(filters)
      res.status(200).json({ success: true, data })
    },

    async getImageDetail(req, res) {
      const imageId = parsePositiveIntId(req.params.imageId, 'image')
      const data = await service.getImageDetail(imageId)
      res.status(200).json({ success: true, data })
    },

    async getImageContent(req, res) {
      const imageId = parsePositiveIntId(req.params.imageId, 'image')
      const file = await service.getImageContent(imageId)
      res.setHeader('Content-Type', file.mimeType)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.status(200).send(file.buffer)
    },

    async approveImage(req, res) {
      const imageId = parsePositiveIntId(req.params.imageId, 'image')
      const input = parseWithSchema(approveImageSchema, req.body || {})
      const data = await service.approveImage(req.auth, imageId, input, getRequestMeta(req))
      res.status(200).json({ success: true, data })
    },

    async rejectImage(req, res) {
      const imageId = parsePositiveIntId(req.params.imageId, 'image')
      const input = parseWithSchema(rejectImageSchema, req.body || {})
      const data = await service.rejectImage(req.auth, imageId, input, getRequestMeta(req))
      res.status(200).json({ success: true, data })
    },

    async listHistory(req, res) {
      const filters = parseWithSchema(listVerifierHistoryQuerySchema, req.query)
      const data = await service.listOwnHistory(req.auth, filters)
      res.status(200).json({ success: true, data })
    },
  }
}
