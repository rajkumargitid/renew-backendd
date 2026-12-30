import { Router } from 'express'
import { requireAuth } from '../../middleware/auth/require-auth.js'
import { requirePasswordChanged } from '../../middleware/auth/require-password-changed.js'
import { requireRole } from '../../middleware/roles/require-role.js'
import { createPrivateStorage } from '../../services/storage/private-storage.js'
import { createImageVerifierController } from './image-verifier.controller.js'
import { createImageVerifierService } from './image-verifier.service.js'

export function createImageVerifierRouter(pool, { storage = createPrivateStorage() } = {}) {
  const router = Router()
  const service = createImageVerifierService(pool, { storage })
  const controller = createImageVerifierController(service)

  router.use('/image-verifier', requireAuth(pool), requireRole('image_verifier'), requirePasswordChanged)

  router.get('/image-verifier/dashboard', controller.dashboard)
  router.get('/image-verifier/images', controller.listImages)
  router.get('/image-verifier/images/:imageId', controller.getImageDetail)
  router.get('/image-verifier/images/:imageId/content', controller.getImageContent)
  router.post('/image-verifier/images/:imageId/approve', controller.approveImage)
  router.post('/image-verifier/images/:imageId/reject', controller.rejectImage)
  router.get('/image-verifier/history', controller.listHistory)

  return router
}
