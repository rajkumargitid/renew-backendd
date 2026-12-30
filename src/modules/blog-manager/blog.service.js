import { recordAuditLog } from '../audit/audit.repository.js'
import { defaultEmptyDoc, validateAndAnalyzeStructuredContent } from './blog-content.schema.js'
import { validateAndDecodeBlogMedia } from './blog-media.policy.js'
import { createBlogRepository } from './blog.repository.js'
import { RESERVED_BLOG_SLUGS } from './blog.validators.js'

function createCmsError(status, code, publicMessage, fieldErrors = null) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  if (fieldErrors) err.fieldErrors = fieldErrors
  return err
}

function slugify(raw, fallbackPrefix = 'item') {
  const base = String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140)
  return base.length >= 3 ? base : `${fallbackPrefix}-${Date.now().toString(36)}`
}

export function createBlogService(pool, { storage } = {}) {
  const repo = createBlogRepository(pool)

  async function resolveUniquePostSlug(executor, requestedSlug, title) {
    let candidate = requestedSlug ? slugify(requestedSlug, 'article') : slugify(title, 'article')
    if (RESERVED_BLOG_SLUGS.has(candidate)) {
      if (requestedSlug) {
        throw createCmsError(422, 'reserved_slug', 'This slug is reserved and cannot be used.', {
          slug: 'Slug is reserved.',
        })
      }
      candidate = `${candidate}-post`
    }
    const existing = await repo.findPostBySlug(executor, candidate)
    if (!existing) return candidate
    if (requestedSlug) {
      throw createCmsError(409, 'duplicate_slug', 'An article with this slug already exists.', {
        slug: 'Slug is already in use.',
      })
    }
    for (let i = 2; i <= 20; i += 1) {
      const next = `${candidate.slice(0, 145)}-${i}`
      if (!(await repo.findPostBySlug(executor, next))) return next
    }
    return `${candidate.slice(0, 130)}-${Date.now().toString(36)}`
  }

  async function validateReferencedMediaIds(executor, featuredImageId, inlineMediaIds) {
    const ids = new Set(inlineMediaIds)
    if (featuredImageId) ids.add(featuredImageId)
    if (ids.size === 0) return new Map()
    const rows = await repo.findActiveMediaByIds(executor, [...ids])
    const foundMap = new Map(rows.map((r) => [r.id, r]))
    for (const id of ids) {
      if (!foundMap.has(id)) {
        throw createCmsError(422, 'invalid_media_reference', `Referenced media #${id} does not exist or was deleted.`)
      }
    }
    return foundMap
  }

  function assertAllowedCmsRole(actor) {
    if (!actor || !['admin', 'blog_manager'].includes(actor.role)) {
      throw createCmsError(403, 'forbidden', 'Editorial access is required.')
    }
  }

  function isBlogManager(actor) {
    return actor?.role === 'blog_manager'
  }

  function assertPostOwnership(actor, post) {
    if (!post) throw createCmsError(404, 'post_not_found', 'Article not found.')
    if (isBlogManager(actor) && Number(post.authorId) !== Number(actor.id)) {
      throw createCmsError(404, 'post_not_found', 'Article not found.')
    }
  }

  return {
    // --- Dashboard ---
    async getDashboard(actor) {
      assertAllowedCmsRole(actor)
      const scope = isBlogManager(actor) ? { authorId: actor.id } : {}
      const eventScope = isBlogManager(actor) ? { actorId: actor.id } : {}
      const stats = await repo.getDashboardStats(pool, scope)
      const recentActivity = await repo.listEvents(pool, { ...eventScope, page: 1, pageSize: 10 })
      const landingPreview = await repo.getPublicLandingTicker(pool, { latestLimit: 6, trendingLimit: 4 })
      return {
        role: actor.role,
        user: {
          id: actor.id,
          fullName: actor.fullName,
          email: actor.email,
        },
        stats: stats.counts,
        recentlyUpdated: stats.recentlyUpdated,
        recentActivity: recentActivity.items,
        landingPreview,
      }
    },

    // --- Categories ---
    async listCategories({ activeOnly = false } = {}) {
      return repo.listCategories(pool, { activeOnly })
    },

    async createCategory(actor, input) {
      const slug = input.slug || slugify(input.name, 'category')
      if (RESERVED_BLOG_SLUGS.has(slug)) {
        throw createCmsError(422, 'reserved_slug', 'Category slug is reserved.')
      }
      const existing = await repo.findCategoryBySlug(pool, slug)
      if (existing) {
        throw createCmsError(409, 'duplicate_category_slug', 'A category with this slug already exists.')
      }
      const id = await repo.withTransaction(async (conn) => {
        const createdId = await repo.createCategory(conn, {
          ...input,
          slug,
          createdBy: actor.id,
        })
        await recordAuditLog(conn, {
          actorId: actor.id,
          action: 'blog_category_created',
          entityType: 'blog_category',
          entityId: createdId,
          metadata: { slug, name: input.name },
        })
        return createdId
      })
      return repo.findCategoryById(pool, id)
    },

    async updateCategory(actor, categoryId, input) {
      const existing = await repo.findCategoryById(pool, categoryId)
      if (!existing) throw createCmsError(404, 'category_not_found', 'Blog category not found.')
      if (input.slug && input.slug !== existing.slug) {
        if (RESERVED_BLOG_SLUGS.has(input.slug)) {
          throw createCmsError(422, 'reserved_slug', 'Category slug is reserved.')
        }
        const conflict = await repo.findCategoryBySlug(pool, input.slug)
        if (conflict && conflict.id !== categoryId) {
          throw createCmsError(409, 'duplicate_category_slug', 'A category with this slug already exists.')
        }
      }
      await repo.withTransaction(async (conn) => {
        await repo.updateCategory(conn, categoryId, input)
        await recordAuditLog(conn, {
          actorId: actor.id,
          action: 'blog_category_updated',
          entityType: 'blog_category',
          entityId: categoryId,
          metadata: { changedFields: Object.keys(input) },
        })
      })
      return repo.findCategoryById(pool, categoryId)
    },

    // --- Media ---
    async listMedia(filters) {
      return repo.listMedia(pool, filters)
    },

    async uploadMedia(actor, file, fields) {
      if (!storage) throw createCmsError(500, 'storage_unavailable', 'Media storage is not configured.')
      const validated = await validateAndDecodeBlogMedia(file.buffer)
      const objectKey = await storage.saveBlogMedia({
        uploaderId: actor.id,
        buffer: file.buffer,
        ext: validated.ext,
      })

      try {
        const mediaId = await repo.withTransaction(async (conn) => {
          const id = await repo.createMedia(conn, {
            objectKey,
            originalFilename: String(file.originalFilename || `image.${validated.ext}`).slice(0, 255),
            mimeType: validated.mimeType,
            sizeBytes: validated.sizeBytes,
            width: validated.width,
            height: validated.height,
            altText: fields.altText,
            caption: fields.caption || null,
            imageCredit: fields.imageCredit || null,
            uploadedBy: actor.id,
          })
          await recordAuditLog(conn, {
            actorId: actor.id,
            action: 'blog_media_uploaded',
            entityType: 'blog_media',
            entityId: id,
            metadata: { mimeType: validated.mimeType, sizeBytes: validated.sizeBytes, width: validated.width, height: validated.height },
          })
          return id
        })
        const created = await repo.findMediaById(pool, mediaId)
        return {
          ...created,
          recommendedAspectRatioMatch: validated.recommendedAspectRatioMatch,
          meetsRecommendedCoverDimensions: validated.meetsRecommendedCoverDimensions,
          previewUrl: `/api/v1/blog-manager/media/${created.id}/content`,
        }
      } catch (err) {
        await storage.deleteDocument(objectKey).catch(() => {})
        throw err
      }
    },

    async updateMediaMetadata(actor, mediaId, input) {
      assertAllowedCmsRole(actor)
      const existing = await repo.findMediaById(pool, mediaId)
      if (!existing || existing.deletedAt) throw createCmsError(404, 'media_not_found', 'Blog media not found.')
      if (isBlogManager(actor) && Number(existing.uploadedBy) !== Number(actor.id)) {
        throw createCmsError(403, 'forbidden', 'You can only edit media that you uploaded.')
      }
      await repo.withTransaction(async (conn) => {
        await repo.updateMediaMetadata(conn, mediaId, input)
        await recordAuditLog(conn, {
          actorId: actor.id,
          action: 'blog_media_updated',
          entityType: 'blog_media',
          entityId: mediaId,
          metadata: { changedFields: Object.keys(input) },
        })
      })
      return repo.findMediaById(pool, mediaId)
    },

    async deleteMedia(actor, mediaId) {
      assertAllowedCmsRole(actor)
      return repo.withTransaction(async (conn) => {
        const existing = await repo.findMediaById(conn, mediaId)
        if (!existing || existing.deletedAt) throw createCmsError(404, 'media_not_found', 'Blog media not found.')
        if (isBlogManager(actor) && Number(existing.uploadedBy) !== Number(actor.id)) {
          throw createCmsError(403, 'forbidden', 'You can only delete media that you uploaded.')
        }
        const refCount = await repo.countMediaRevisionReferences(conn, mediaId)
        if (refCount > 0) {
          throw createCmsError(
            409,
            'media_in_use',
            'This media item is referenced by existing or historical article revisions and cannot be deleted.',
          )
        }
        await repo.softDeleteMedia(conn, mediaId, actor.id)
        await recordAuditLog(conn, {
          actorId: actor.id,
          action: 'blog_media_deleted',
          entityType: 'blog_media',
          entityId: mediaId,
          metadata: { originalFilename: existing.originalFilename },
        })
        return { id: mediaId, deleted: true }
      })
    },

    async getProtectedMediaContent(mediaId) {
      if (!storage) throw createCmsError(500, 'storage_unavailable', 'Media storage is not configured.')
      const media = await repo.findMediaById(pool, mediaId)
      if (!media || media.deletedAt) throw createCmsError(404, 'media_not_found', 'Blog media not found.')
      const buffer = await storage.readDocument(media.objectKey)
      return {
        buffer,
        mimeType: media.mimeType,
        filename: media.originalFilename,
      }
    },

    async getPublicMediaContent(mediaId) {
      if (!storage) throw createCmsError(500, 'storage_unavailable', 'Media storage is not configured.')
      const media = await repo.isMediaPubliclyEligible(pool, mediaId)
      if (!media) throw createCmsError(404, 'media_not_found', 'Public media not found.')
      const buffer = await storage.readDocument(media.objectKey)
      return {
        buffer,
        mimeType: media.mimeType,
        filename: media.originalFilename,
      }
    },

    // --- Posts CRUD ---
    async listPosts(actor, filters) {
      assertAllowedCmsRole(actor)
      if (!isBlogManager(actor)) {
        return repo.listPosts(pool, filters)
      }
      const { authorId: _ignoredAuthorId, ...rest } = filters || {}
      if (rest.status && rest.status !== 'published') {
        return repo.listPosts(pool, { ...rest, authorId: actor.id })
      }
      return repo.listPosts(pool, { ...rest, onlyOwnOrPublishedForAuthorId: actor.id })
    },

    async getPostDetail(actor, postId) {
      assertAllowedCmsRole(actor)
      const detail = await repo.getPostDetail(pool, postId)
      if (!detail) throw createCmsError(404, 'post_not_found', 'Article not found.')
      if (isBlogManager(actor) && Number(detail.authorId) !== Number(actor.id)) {
        if (detail.status !== 'published' || !detail.publishedRevision) {
          throw createCmsError(404, 'post_not_found', 'Article not found.')
        }
        return {
          ...detail,
          authorName: null,
          createdBy: null,
          draftRevisionId: null,
          draftRevision: null,
          hasUnpublishedChanges: false,
          isOwner: false,
          isReadOnly: true,
        }
      }
      return { ...detail, isOwner: true, isReadOnly: false }
    },

    async getPostPreview(actor, postId) {
      assertAllowedCmsRole(actor)
      const detail = await repo.getPostDetail(pool, postId)
      if (!detail || detail.status === 'deleted') {
        throw createCmsError(404, 'post_not_found', 'Article not found.')
      }
      if (isBlogManager(actor) && Number(detail.authorId) !== Number(actor.id)) {
        if (detail.status !== 'published' || !detail.publishedRevision) {
          throw createCmsError(404, 'post_not_found', 'Article not found.')
        }
        return {
          ...detail,
          authorName: null,
          createdBy: null,
          draftRevisionId: null,
          draftRevision: null,
          hasUnpublishedChanges: false,
          isOwner: false,
          isReadOnly: true,
          previewRevision: detail.publishedRevision,
        }
      }
      return {
        ...detail,
        isOwner: true,
        isReadOnly: false,
        previewRevision: detail.draftRevision || detail.publishedRevision,
      }
    },

    async createPost(actor, input) {
      const contentAnalysis = validateAndAnalyzeStructuredContent(input.structuredContent || defaultEmptyDoc)

      const postId = await repo.withTransaction(async (conn) => {
        const slug = await resolveUniquePostSlug(conn, input.slug, input.title)
        if (input.categoryId) {
          const cat = await repo.findCategoryById(conn, input.categoryId)
          if (!cat) throw createCmsError(422, 'invalid_category', 'Selected blog category does not exist.')
        }
        await validateReferencedMediaIds(conn, input.featuredImageId, contentAnalysis.inlineMediaIds)

        const newPostId = await repo.createPost(conn, {
          slug,
          contentType: input.contentType,
          authorId: actor.id,
          createdBy: actor.id,
        })

        const revId = await repo.createRevision(conn, {
          postId: newPostId,
          revisionNumber: 1,
          isPublishedSnapshot: false,
          title: input.title,
          tickerHeadline: input.tickerHeadline || null,
          summary: input.summary || null,
          structuredContent: contentAnalysis.doc,
          categoryId: input.categoryId ?? null,
          authorDisplayName: input.authorDisplayName || actor.fullName || 'Green Hour Energy Editorial',
          featuredImageId: input.featuredImageId ?? null,
          sourceName: input.sourceName || null,
          sourceUrl: input.sourceUrl || null,
          metaTitle: input.metaTitle || null,
          metaDescription: input.metaDescription || null,
          tags: input.tags || [],
          wordCount: contentAnalysis.wordCount,
          readingTimeMinutes: contentAnalysis.readingTimeMinutes,
          createdBy: actor.id,
        })

        await repo.syncRevisionMedia(conn, revId, input.featuredImageId ?? null, contentAnalysis.inlineMediaIds)
        await repo.setPostDraftRevision(conn, newPostId, revId, actor.id)
        await repo.recordEvent(conn, {
          postId: newPostId,
          revisionId: revId,
          actorId: actor.id,
          actorRole: actor.role,
          eventType: 'created',
          previousStatus: null,
          newStatus: 'draft',
          metadata: { slug, contentType: input.contentType },
        })
        return newPostId
      })

      return repo.getPostDetail(pool, postId)
    },

    async updatePost(actor, postId, input) {
      assertAllowedCmsRole(actor)
      await repo.withTransaction(async (conn) => {
        const post = await repo.findPostForUpdate(conn, postId)
        if (!post || post.status === 'deleted') {
          throw createCmsError(404, 'post_not_found', 'Article not found.')
        }
        assertPostOwnership(actor, post)
        if (Number(input.version) !== Number(post.version)) {
          throw createCmsError(
            409,
            'stale_post_version',
            'This article was updated by another session. Reload the latest version before saving.',
          )
        }
        if (input.slug !== undefined && input.slug !== post.slug) {
          if (post.firstPublishedAt) {
            throw createCmsError(
              409,
              'slug_locked_after_publish',
              'Article slug cannot be changed after first publication.',
              { slug: 'Slug is locked once an article has been published.' },
            )
          }
          if (RESERVED_BLOG_SLUGS.has(input.slug)) {
            throw createCmsError(422, 'reserved_slug', 'This slug is reserved.')
          }
          const conflict = await repo.findPostBySlug(conn, input.slug)
          if (conflict && conflict.id !== postId) {
            throw createCmsError(409, 'duplicate_slug', 'An article with this slug already exists.')
          }
        }

        const currentDraft = post.draftRevisionId ? await repo.findRevisionById(conn, post.draftRevisionId) : null
        if (!currentDraft) {
          throw createCmsError(500, 'missing_draft_revision', 'Draft revision record is missing.')
        }

        const nextContentRaw = input.structuredContent ?? currentDraft.structuredContent
        const contentAnalysis = validateAndAnalyzeStructuredContent(nextContentRaw)
        const nextCategoryId = input.categoryId !== undefined ? input.categoryId : currentDraft.categoryId
        if (nextCategoryId) {
          const cat = await repo.findCategoryById(conn, nextCategoryId)
          if (!cat) throw createCmsError(422, 'invalid_category', 'Selected blog category does not exist.')
        }
        const nextFeaturedImageId =
          input.featuredImageId !== undefined ? input.featuredImageId : currentDraft.featuredImageId
        await validateReferencedMediaIds(conn, nextFeaturedImageId, contentAnalysis.inlineMediaIds)

        const mergedRevision = {
          title: input.title ?? currentDraft.title,
          tickerHeadline: input.tickerHeadline !== undefined ? input.tickerHeadline : currentDraft.tickerHeadline,
          summary: input.summary !== undefined ? input.summary : currentDraft.summary,
          structuredContent: contentAnalysis.doc,
          categoryId: nextCategoryId ?? null,
          authorDisplayName: input.authorDisplayName ?? currentDraft.authorDisplayName,
          featuredImageId: nextFeaturedImageId ?? null,
          sourceName: input.sourceName !== undefined ? input.sourceName : currentDraft.sourceName,
          sourceUrl: input.sourceUrl !== undefined ? input.sourceUrl : currentDraft.sourceUrl,
          metaTitle: input.metaTitle !== undefined ? input.metaTitle : currentDraft.metaTitle,
          metaDescription: input.metaDescription !== undefined ? input.metaDescription : currentDraft.metaDescription,
          tags: input.tags !== undefined ? input.tags : (currentDraft.tags || []),
          wordCount: contentAnalysis.wordCount,
          readingTimeMinutes: contentAnalysis.readingTimeMinutes,
        }

        let targetDraftId = currentDraft.id
        if (currentDraft.isPublishedSnapshot || post.draftRevisionId === post.publishedRevisionId) {
          const nextNum = (await repo.getMaxRevisionNumber(conn, postId)) + 1
          targetDraftId = await repo.createRevision(conn, {
            postId,
            revisionNumber: nextNum,
            isPublishedSnapshot: false,
            ...mergedRevision,
            createdBy: actor.id,
          })
        } else {
          await repo.updateDraftRevision(conn, targetDraftId, mergedRevision)
        }

        await repo.syncRevisionMedia(conn, targetDraftId, nextFeaturedImageId ?? null, contentAnalysis.inlineMediaIds)
        await repo.setPostDraftRevision(conn, postId, targetDraftId, actor.id, {
          bumpVersion: true,
          slug: input.slug,
          contentType: input.contentType,
        })

        await repo.recordEvent(conn, {
          postId,
          revisionId: targetDraftId,
          actorId: actor.id,
          actorRole: actor.role,
          eventType: 'draft_updated',
          previousStatus: post.status,
          newStatus: post.status,
          metadata: { changedFields: Object.keys(input).filter((k) => k !== 'version') },
        })
      })

      return repo.getPostDetail(pool, postId)
    },

    // --- Lifecycle Actions ---
    async publishPost(actor, postId, input = {}) {
      assertAllowedCmsRole(actor)
      await repo.withTransaction(async (conn) => {
        const post = await repo.findPostForUpdate(conn, postId)
        if (!post || post.status === 'deleted') {
          throw createCmsError(404, 'post_not_found', 'Article not found.')
        }
        assertPostOwnership(actor, post)
        if (input.version !== undefined && Number(input.version) !== Number(post.version)) {
          throw createCmsError(409, 'stale_post_version', 'Article version is stale. Reload and try again.')
        }
        if (post.status === 'archived') {
          throw createCmsError(409, 'cannot_publish_archived', 'Restore or unarchive the article before publishing.')
        }

        const draft = post.draftRevisionId ? await repo.findRevisionById(conn, post.draftRevisionId) : null
        if (!draft) {
          throw createCmsError(422, 'missing_draft', 'No draft revision found to publish.')
        }

        const fieldErrors = {}
        if (!draft.title || draft.title.trim().length < 3) fieldErrors.title = 'Title is required.'
        if (!draft.summary || !draft.summary.trim()) fieldErrors.summary = 'Summary is required before publishing.'
        if (!draft.categoryId) fieldErrors.categoryId = 'Category is required before publishing.'
        if (!draft.authorDisplayName || !draft.authorDisplayName.trim()) {
          fieldErrors.authorDisplayName = 'Public author display name is required.'
        }
        if (!draft.featuredImageId) {
          fieldErrors.featuredImageId = 'Featured image is required before publishing.'
        }
        const contentAnalysis = validateAndAnalyzeStructuredContent(draft.structuredContent)
        if (contentAnalysis.wordCount < 1) {
          fieldErrors.structuredContent = 'Article body cannot be empty when publishing.'
        }

        if (draft.categoryId) {
          const cat = await repo.findCategoryById(conn, draft.categoryId)
          if (!cat || !cat.isActive) {
            fieldErrors.categoryId = 'Selected category must exist and be active.'
          }
        }

        const mediaMap = await validateReferencedMediaIds(conn, draft.featuredImageId, contentAnalysis.inlineMediaIds)
        if (draft.featuredImageId) {
          const feat = mediaMap.get(draft.featuredImageId)
          if (!feat?.altText || !feat.altText.trim()) {
            fieldErrors.featuredImageId = 'Featured image must have alt text before publishing.'
          }
        }

        if (Object.keys(fieldErrors).length > 0) {
          throw createCmsError(
            422,
            'publish_requirements_unmet',
            'Complete all required fields before publishing.',
            fieldErrors,
          )
        }

        const wasPublished = post.status === 'published'
        const featMedia = draft.featuredImageId ? mediaMap.get(draft.featuredImageId) : null
        const featuredImageSnapshot = featMedia
          ? {
              id: featMedia.id,
              altText: featMedia.altText,
              caption: featMedia.caption || null,
              imageCredit: featMedia.imageCredit || null,
              width: featMedia.width,
              height: featMedia.height,
            }
          : null
        await repo.markRevisionPublishedSnapshot(conn, draft.id, featuredImageSnapshot)
        await repo.syncPostTags(conn, postId, draft.tags || [])
        await repo.publishPostPointer(conn, postId, draft.id, actor.id)

        await repo.recordEvent(conn, {
          postId,
          revisionId: draft.id,
          actorId: actor.id,
          actorRole: actor.role,
          eventType: wasPublished ? 'published_revision_updated' : 'published',
          previousStatus: post.status,
          newStatus: 'published',
          metadata: { revisionNumber: draft.revisionNumber },
        })
      })

      return repo.getPostDetail(pool, postId)
    },

    async unpublishPost(actor, postId, input = {}) {
      assertAllowedCmsRole(actor)
      await repo.withTransaction(async (conn) => {
        const post = await repo.findPostForUpdate(conn, postId)
        if (!post || post.status === 'deleted') throw createCmsError(404, 'post_not_found', 'Article not found.')
        assertPostOwnership(actor, post)
        if (input.version !== undefined && Number(input.version) !== Number(post.version)) {
          throw createCmsError(409, 'stale_post_version', 'Article version is stale.')
        }
        if (post.status !== 'published') {
          throw createCmsError(409, 'invalid_status_transition', 'Only published articles can be unpublished.')
        }
        await repo.updatePostLifecycleStatus(conn, postId, 'unpublished', actor.id)
        await repo.recordEvent(conn, {
          postId,
          revisionId: post.publishedRevisionId,
          actorId: actor.id,
          actorRole: actor.role,
          eventType: 'unpublished',
          previousStatus: post.status,
          newStatus: 'unpublished',
          metadata: input.note ? { note: input.note } : null,
        })
      })
      return repo.getPostDetail(pool, postId)
    },

    async archivePost(actor, postId, input = {}) {
      assertAllowedCmsRole(actor)
      await repo.withTransaction(async (conn) => {
        const post = await repo.findPostForUpdate(conn, postId)
        if (!post || post.status === 'deleted') throw createCmsError(404, 'post_not_found', 'Article not found.')
        assertPostOwnership(actor, post)
        if (input.version !== undefined && Number(input.version) !== Number(post.version)) {
          throw createCmsError(409, 'stale_post_version', 'Article version is stale.')
        }
        if (post.status === 'archived') {
          throw createCmsError(409, 'invalid_status_transition', 'Article is already archived.')
        }
        await repo.updatePostLifecycleStatus(conn, postId, 'archived', actor.id)
        await repo.recordEvent(conn, {
          postId,
          revisionId: post.draftRevisionId,
          actorId: actor.id,
          actorRole: actor.role,
          eventType: 'archived',
          previousStatus: post.status,
          newStatus: 'archived',
          metadata: input.note ? { note: input.note } : null,
        })
      })
      return repo.getPostDetail(pool, postId)
    },

    async softDeletePost(actor, postId, input = {}) {
      assertAllowedCmsRole(actor)
      await repo.withTransaction(async (conn) => {
        const post = await repo.findPostForUpdate(conn, postId)
        if (!post || post.status === 'deleted') throw createCmsError(404, 'post_not_found', 'Article not found.')
        assertPostOwnership(actor, post)
        if (input.version !== undefined && Number(input.version) !== Number(post.version)) {
          throw createCmsError(409, 'stale_post_version', 'Article version is stale.')
        }
        await repo.updatePostLifecycleStatus(conn, postId, 'deleted', actor.id, { isDelete: true })
        await repo.recordEvent(conn, {
          postId,
          revisionId: post.draftRevisionId,
          actorId: actor.id,
          actorRole: actor.role,
          eventType: 'deleted',
          previousStatus: post.status,
          newStatus: 'deleted',
          metadata: input.note ? { note: input.note } : null,
        })
      })
      return { id: postId, status: 'deleted' }
    },

    async restorePost(actor, postId, input = {}) {
      assertAllowedCmsRole(actor)
      await repo.withTransaction(async (conn) => {
        const post = await repo.findPostForUpdate(conn, postId)
        if (!post) throw createCmsError(404, 'post_not_found', 'Article not found.')
        assertPostOwnership(actor, post)
        if (input.version !== undefined && Number(input.version) !== Number(post.version)) {
          throw createCmsError(409, 'stale_post_version', 'Article version is stale.')
        }
        if (post.status !== 'deleted' && post.status !== 'archived') {
          throw createCmsError(409, 'invalid_status_transition', 'Only deleted or archived articles can be restored.')
        }
        // Restored deleted/archived articles always return to draft (never auto-published)
        await repo.updatePostLifecycleStatus(conn, postId, 'draft', actor.id, { isRestore: true })
        await repo.recordEvent(conn, {
          postId,
          revisionId: post.draftRevisionId,
          actorId: actor.id,
          actorRole: actor.role,
          eventType: 'restored',
          previousStatus: post.status,
          newStatus: 'draft',
          metadata: input.note ? { note: input.note } : null,
        })
      })
      return repo.getPostDetail(pool, postId)
    },

    // --- Landing Placement ---
    async getLandingNewsManagement(actor) {
      assertAllowedCmsRole(actor)
      const candidates = await repo.listLandingNewsCandidates(pool, isBlogManager(actor) ? { authorId: actor.id } : {})
      const preview = await repo.getPublicLandingTicker(pool, { latestLimit: 10, trendingLimit: 5 })
      return { candidates, preview }
    },

    async updatePostPlacement(actor, postId, input) {
      assertAllowedCmsRole(actor)
      await repo.withTransaction(async (conn) => {
        const post = await repo.findPostForUpdate(conn, postId)
        if (!post || post.status === 'deleted') {
          throw createCmsError(404, 'post_not_found', 'Article not found.')
        }
        assertPostOwnership(actor, post)
        if (post.status !== 'published') {
          throw createCmsError(
            409,
            'placement_requires_published',
            'Only published articles may be configured for landing placement.',
          )
        }
        if (Number(input.version) !== Number(post.version)) {
          throw createCmsError(409, 'stale_post_version', 'Article version is stale. Reload and try again.')
        }

        await repo.updatePostPlacement(conn, postId, input, actor.id)

        if (input.showOnLanding !== undefined && Boolean(input.showOnLanding) !== Boolean(post.showOnLanding)) {
          await repo.recordEvent(conn, {
            postId,
            revisionId: post.publishedRevisionId,
            actorId: actor.id,
            actorRole: actor.role,
            eventType: 'landing_visibility_changed',
            previousStatus: post.status,
            newStatus: post.status,
            metadata: { showOnLanding: input.showOnLanding },
          })
        }
        if (input.isTrending !== undefined && Boolean(input.isTrending) !== Boolean(post.isTrending)) {
          await repo.recordEvent(conn, {
            postId,
            revisionId: post.publishedRevisionId,
            actorId: actor.id,
            actorRole: actor.role,
            eventType: 'trending_changed',
            previousStatus: post.status,
            newStatus: post.status,
            metadata: { isTrending: input.isTrending },
          })
        }
        if (input.isFeatured !== undefined && Boolean(input.isFeatured) !== Boolean(post.isFeatured)) {
          await repo.recordEvent(conn, {
            postId,
            revisionId: post.publishedRevisionId,
            actorId: actor.id,
            actorRole: actor.role,
            eventType: 'featured_changed',
            previousStatus: post.status,
            newStatus: post.status,
            metadata: { isFeatured: input.isFeatured },
          })
        }
        if (
          (input.landingPriority !== undefined && input.landingPriority !== post.landingPriority) ||
          (input.isPinned !== undefined && Boolean(input.isPinned) !== Boolean(post.isPinned))
        ) {
          await repo.recordEvent(conn, {
            postId,
            revisionId: post.publishedRevisionId,
            actorId: actor.id,
            actorRole: actor.role,
            eventType: 'landing_priority_changed',
            previousStatus: post.status,
            newStatus: post.status,
            metadata: {
              landingPriority: input.landingPriority ?? post.landingPriority,
              isPinned: input.isPinned ?? Boolean(post.isPinned),
            },
          })
        }
      })

      return repo.getPostDetail(pool, postId)
    },

    // --- History & Activity ---
    async getPostHistory(actor, postId) {
      assertAllowedCmsRole(actor)
      const post = await repo.getPostDetail(pool, postId)
      assertPostOwnership(actor, post)
      const revisions = await repo.listPostRevisions(pool, postId)
      const events = await repo.listEvents(pool, { postId, page: 1, pageSize: 50 })
      return {
        postId,
        slug: post.slug,
        status: post.status,
        revisions,
        events: events.items,
      }
    },

    async listActivity(actor, query) {
      assertAllowedCmsRole(actor)
      const scopedQuery = isBlogManager(actor) ? { ...query, actorId: actor.id } : query
      return repo.listEvents(pool, scopedQuery)
    },

    // --- Public Endpoints ---
    async getPublicNewsTicker(query) {
      return repo.getPublicLandingTicker(pool, query)
    },

    async listPublicNews(query) {
      return repo.listPublicArticles(pool, { ...query, contentTypes: ['news', 'announcement'] })
    },

    async listPublicTrendingNews(query) {
      return repo.listPublicArticles(pool, { ...query, contentTypes: ['news', 'announcement'], trendingOnly: true })
    },

    async listPublicFeaturedNews(query) {
      return repo.listPublicArticles(pool, { ...query, contentTypes: ['news', 'blog', 'announcement'], featuredOnly: true })
    },

    async getPublicNewsBySlug(slug) {
      const article = await repo.getPublicArticleBySlug(pool, { slug, contentTypes: ['news', 'announcement'] })
      if (!article) throw createCmsError(404, 'article_not_found', 'Published news article not found.')
      return article
    },

    async listPublicBlog(query) {
      return repo.listPublicArticles(pool, { ...query, contentTypes: ['blog', 'announcement'] })
    },

    async getPublicBlogBySlug(slug) {
      const article = await repo.getPublicArticleBySlug(pool, { slug, contentTypes: ['blog', 'announcement'] })
      if (!article) throw createCmsError(404, 'article_not_found', 'Published blog article not found.')
      return article
    },

    async listPublicCategories() {
      return repo.listCategories(pool, { activeOnly: true })
    },
  }
}
