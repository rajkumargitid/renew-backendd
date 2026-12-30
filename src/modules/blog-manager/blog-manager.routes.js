import { Router } from 'express'
import { requireAuth } from '../../middleware/auth/require-auth.js'
import { requirePasswordChanged } from '../../middleware/auth/require-password-changed.js'
import { requireRole } from '../../middleware/roles/require-role.js'
import { blogMediaMultipartUpload } from '../../middleware/uploads/multipart-upload.js'
import { createPrivateStorage } from '../../services/storage/private-storage.js'
import { createBlogController } from './blog.controller.js'
import { createBlogService } from './blog.service.js'

export function createBlogManagerRouter(pool, { storage = createPrivateStorage() } = {}) {
  const router = Router()
  const service = createBlogService(pool, { storage })
  const controller = createBlogController(service)

  router.use('/blog-manager', requireAuth(pool), requireRole('blog_manager'), requirePasswordChanged)

  router.get('/blog-manager/dashboard', controller.dashboard)

  router.get('/blog-manager/posts', controller.listPosts)
  router.post('/blog-manager/posts', controller.createPost)
  router.get('/blog-manager/posts/:id', controller.getPost)
  router.patch('/blog-manager/posts/:id', controller.updatePost)
  router.get('/blog-manager/posts/:id/preview', controller.getPostPreview)
  router.post('/blog-manager/posts/:id/publish', controller.publishPost)
  router.post('/blog-manager/posts/:id/unpublish', controller.unpublishPost)
  router.post('/blog-manager/posts/:id/archive', controller.archivePost)
  router.delete('/blog-manager/posts/:id', controller.deletePost)
  router.post('/blog-manager/posts/:id/restore', controller.restorePost)
  router.get('/blog-manager/posts/:id/history', controller.getPostHistory)
  router.patch('/blog-manager/posts/:id/placement', controller.updatePlacement)

  router.get('/blog-manager/categories', controller.listCategories)
  router.post('/blog-manager/categories', controller.createCategory)
  router.patch('/blog-manager/categories/:id', controller.updateCategory)

  router.get('/blog-manager/media', controller.listMedia)
  router.post('/blog-manager/media', blogMediaMultipartUpload(), controller.uploadMedia)
  router.get('/blog-manager/media/:id/content', controller.getProtectedMediaContent)
  router.patch('/blog-manager/media/:id', controller.updateMedia)
  router.delete('/blog-manager/media/:id', controller.deleteMedia)

  router.get('/blog-manager/landing-news', controller.getLandingNews)
  router.get('/blog-manager/activity', controller.listActivity)

  return router
}
