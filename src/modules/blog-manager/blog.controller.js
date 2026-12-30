import { parseWithSchema } from '../auth/auth.validators.js'
import { parsePositiveIntId } from '../buyer/buyer.validators.js'
import {
  blogActivityQuerySchema,
  blogMediaQuerySchema,
  blogMediaUploadFieldsSchema,
  blogPostsQuerySchema,
  blogSlugSchema,
  createBlogCategorySchema,
  createBlogPostSchema,
  postVersionActionSchema,
  publicContentListQuerySchema,
  publicTickerQuerySchema,
  updateBlogCategorySchema,
  updateBlogMediaSchema,
  updateBlogPostSchema,
  updatePostPlacementSchema,
} from './blog.validators.js'

export function createBlogController(blogService) {
  return {
    // --- Dashboard ---
    async dashboard(req, res, next) {
      try {
        const data = await blogService.getDashboard(req.auth.user)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    // --- Posts ---
    async listPosts(req, res, next) {
      try {
        const filters = parseWithSchema(blogPostsQuerySchema, req.query)
        const data = await blogService.listPosts(req.auth.user, filters)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async createPost(req, res, next) {
      try {
        const input = parseWithSchema(createBlogPostSchema, req.body)
        const data = await blogService.createPost(req.auth.user, input)
        return res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getPost(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const data = await blogService.getPostDetail(req.auth.user, id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async updatePost(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const input = parseWithSchema(updateBlogPostSchema, req.body)
        const data = await blogService.updatePost(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getPostPreview(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const data = await blogService.getPostPreview(req.auth.user, id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publishPost(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const input = parseWithSchema(postVersionActionSchema, req.body || {})
        const data = await blogService.publishPost(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async unpublishPost(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const input = parseWithSchema(postVersionActionSchema, req.body || {})
        const data = await blogService.unpublishPost(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async archivePost(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const input = parseWithSchema(postVersionActionSchema, req.body || {})
        const data = await blogService.archivePost(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async deletePost(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const input = parseWithSchema(postVersionActionSchema, req.body || {})
        const data = await blogService.softDeletePost(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async restorePost(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const input = parseWithSchema(postVersionActionSchema, req.body || {})
        const data = await blogService.restorePost(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getPostHistory(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const data = await blogService.getPostHistory(req.auth.user, id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    // --- Categories ---
    async listCategories(req, res, next) {
      try {
        const data = await blogService.listCategories({ activeOnly: false })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async createCategory(req, res, next) {
      try {
        const input = parseWithSchema(createBlogCategorySchema, req.body)
        const data = await blogService.createCategory(req.auth.user, input)
        return res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async updateCategory(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'category')
        const input = parseWithSchema(updateBlogCategorySchema, req.body)
        const data = await blogService.updateCategory(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    // --- Media ---
    async listMedia(req, res, next) {
      try {
        const query = parseWithSchema(blogMediaQuerySchema, req.query)
        const data = await blogService.listMedia(query)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async uploadMedia(req, res, next) {
      try {
        const fields = parseWithSchema(blogMediaUploadFieldsSchema, req.body || {})
        const data = await blogService.uploadMedia(req.auth.user, req.uploadedDocument, fields)
        return res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async updateMedia(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'media')
        const input = parseWithSchema(updateBlogMediaSchema, req.body)
        const data = await blogService.updateMediaMetadata(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async deleteMedia(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'media')
        const data = await blogService.deleteMedia(req.auth.user, id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getProtectedMediaContent(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'media')
        const file = await blogService.getProtectedMediaContent(id)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Content-Type', file.mimeType)
        return res.status(200).send(file.buffer)
      } catch (err) {
        return next(err)
      }
    },

    // --- Landing News & Activity ---
    async getLandingNews(req, res, next) {
      try {
        const data = await blogService.getLandingNewsManagement(req.auth.user)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async updatePlacement(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'post')
        const input = parseWithSchema(updatePostPlacementSchema, req.body)
        const data = await blogService.updatePostPlacement(req.auth.user, id, input)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async listActivity(req, res, next) {
      try {
        const query = parseWithSchema(blogActivityQuerySchema, req.query)
        const data = await blogService.listActivity(req.auth.user, query)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    // --- Public Endpoints ---
    async publicTicker(req, res, next) {
      try {
        const query = parseWithSchema(publicTickerQuerySchema, req.query)
        const data = await blogService.getPublicNewsTicker(query)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicListNews(req, res, next) {
      try {
        const query = parseWithSchema(publicContentListQuerySchema, req.query)
        const data = await blogService.listPublicNews(query)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicTrendingNews(req, res, next) {
      try {
        const query = parseWithSchema(publicContentListQuerySchema, req.query)
        const data = await blogService.listPublicTrendingNews(query)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicFeaturedNews(req, res, next) {
      try {
        const query = parseWithSchema(publicContentListQuerySchema, req.query)
        const data = await blogService.listPublicFeaturedNews(query)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicNewsBySlug(req, res, next) {
      try {
        const slug = parseWithSchema(blogSlugSchema, req.params.slug)
        const data = await blogService.getPublicNewsBySlug(slug)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicListBlog(req, res, next) {
      try {
        const query = parseWithSchema(publicContentListQuerySchema, req.query)
        const data = await blogService.listPublicBlog(query)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicBlogBySlug(req, res, next) {
      try {
        const slug = parseWithSchema(blogSlugSchema, req.params.slug)
        const data = await blogService.getPublicBlogBySlug(slug)
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicCategories(req, res, next) {
      try {
        const data = await blogService.listPublicCategories()
        res.setHeader('Cache-Control', 'no-store')
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async publicMediaContent(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'media')
        const file = await blogService.getPublicMediaContent(id)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('Content-Type', file.mimeType)
        return res.status(200).send(file.buffer)
      } catch (err) {
        return next(err)
      }
    },
  }
}
