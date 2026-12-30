import { Router } from 'express'
import { requireAuth } from '../../middleware/auth/require-auth.js'
import { requireRole } from '../../middleware/roles/require-role.js'
import {
  bannerMultiMultipartUpload,
  bannerSingleMultipartUpload,
} from '../../middleware/uploads/multipart-upload.js'
import { createPrivateStorage } from '../../services/storage/private-storage.js'
import { createBannersController } from './banners.controller.js'
import { createBannersService } from './banners.service.js'

export function createBannersRouter(pool, { storage = createPrivateStorage() } = {}) {
  const router = Router()
  const service = createBannersService(pool, { storage })
  const controller = createBannersController(service)

  // Public landing banners & active image serving
  router.get('/banners/landing', controller.listPublicLanding)
  router.get('/banners/:id/image', controller.servePublicImage)

  // Super Admin banner management (static /reorder registered BEFORE /:id)
  router.use('/admin/banners', requireAuth(pool), requireRole('admin'))
  router.get('/admin/banners', controller.listAdmin)
  router.post('/admin/banners', bannerMultiMultipartUpload(), controller.createAdmin)
  router.patch('/admin/banners/reorder', controller.reorderAdmin)
  router.get('/admin/banners/:id', controller.getAdmin)
  router.patch('/admin/banners/:id', controller.updateAdmin)
  router.post('/admin/banners/:id/image', bannerSingleMultipartUpload(), controller.replaceImageAdmin)
  router.post('/admin/banners/:id/activate', controller.activateAdmin)
  router.post('/admin/banners/:id/deactivate', controller.deactivateAdmin)
  router.get('/admin/banners/:id/preview', controller.previewAdmin)
  router.delete('/admin/banners/:id', controller.deleteAdmin)

  return router
}
