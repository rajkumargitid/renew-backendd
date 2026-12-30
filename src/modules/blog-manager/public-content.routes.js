import { Router } from 'express'
import { createPrivateStorage } from '../../services/storage/private-storage.js'
import { createBlogController } from './blog.controller.js'
import { createBlogService } from './blog.service.js'

export function createPublicContentRouter(pool, { storage = createPrivateStorage() } = {}) {
  const router = Router()
  const service = createBlogService(pool, { storage })
  const controller = createBlogController(service)

  // Static/specific news routes MUST precede /news/:slug
  router.get('/news/ticker', controller.publicTicker)
  router.get('/news/trending', controller.publicTrendingNews)
  router.get('/news/featured', controller.publicFeaturedNews)
  router.get('/news', controller.publicListNews)
  router.get('/news/:slug', controller.publicNewsBySlug)

  router.get('/blog', controller.publicListBlog)
  router.get('/blog/:slug', controller.publicBlogBySlug)

  router.get('/content/categories', controller.publicCategories)
  router.get('/content/media/:id/content', controller.publicMediaContent)

  return router
}
