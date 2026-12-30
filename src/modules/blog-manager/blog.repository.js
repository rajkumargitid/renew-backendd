function parseJsonSafe(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function createBlogRepository(pool) {
  return {
    async withTransaction(fn) {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        const result = await fn(conn)
        await conn.commit()
        return result
      } catch (err) {
        await conn.rollback()
        throw err
      } finally {
        conn.release()
      }
    },

    // --- Categories ---
    async listCategories(executor = pool, { activeOnly = false } = {}) {
      const where = activeOnly ? 'WHERE c.is_active = TRUE' : ''
      const [rows] = await executor.query(
        `SELECT c.id, c.name, c.slug, c.description, c.is_active AS isActive, c.sort_order AS sortOrder,
                c.created_by AS createdBy, c.created_at AS createdAt, c.updated_at AS updatedAt,
                (SELECT COUNT(*) FROM blog_post_revisions r
                  INNER JOIN blog_posts p ON p.id = r.post_id
                  WHERE r.category_id = c.id AND p.deleted_at IS NULL
                    AND (r.id = p.draft_revision_id OR r.id = p.published_revision_id)) AS postCount
         FROM blog_categories c
         ${where}
         ORDER BY c.sort_order ASC, c.name ASC`,
      )
      return rows.map((r) => ({ ...r, isActive: Boolean(r.isActive), postCount: Number(r.postCount || 0) }))
    },

    async findCategoryById(executor = pool, id) {
      const [rows] = await executor.query(
        `SELECT id, name, slug, description, is_active AS isActive, sort_order AS sortOrder,
                created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt
         FROM blog_categories WHERE id = ? LIMIT 1`,
        [id],
      )
      return rows[0] ? { ...rows[0], isActive: Boolean(rows[0].isActive) } : null
    },

    async findCategoryBySlug(executor = pool, slug) {
      const [rows] = await executor.query(
        `SELECT id, name, slug, is_active AS isActive FROM blog_categories WHERE slug = ? LIMIT 1`,
        [slug],
      )
      return rows[0] ? { ...rows[0], isActive: Boolean(rows[0].isActive) } : null
    },

    async createCategory(executor, data) {
      const [res] = await executor.query(
        `INSERT INTO blog_categories (name, slug, description, is_active, sort_order, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [data.name, data.slug, data.description ?? null, data.isActive ? 1 : 0, data.sortOrder ?? 0, data.createdBy],
      )
      return res.insertId
    },

    async updateCategory(executor, id, patch) {
      const sets = []
      const params = []
      if (patch.name !== undefined) {
        sets.push('name = ?')
        params.push(patch.name)
      }
      if (patch.slug !== undefined) {
        sets.push('slug = ?')
        params.push(patch.slug)
      }
      if (patch.description !== undefined) {
        sets.push('description = ?')
        params.push(patch.description ?? null)
      }
      if (patch.isActive !== undefined) {
        sets.push('is_active = ?')
        params.push(patch.isActive ? 1 : 0)
      }
      if (patch.sortOrder !== undefined) {
        sets.push('sort_order = ?')
        params.push(patch.sortOrder)
      }
      if (!sets.length) return 0
      params.push(id)
      const [res] = await executor.query(`UPDATE blog_categories SET ${sets.join(', ')} WHERE id = ?`, params)
      return res.affectedRows
    },

    // --- Media ---
    async createMedia(executor, data) {
      const [res] = await executor.query(
        `INSERT INTO blog_media
          (object_key, original_filename, mime_type, size_bytes, width, height, alt_text, caption, image_credit, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.objectKey,
          data.originalFilename,
          data.mimeType,
          data.sizeBytes,
          data.width,
          data.height,
          data.altText,
          data.caption ?? null,
          data.imageCredit ?? null,
          data.uploadedBy,
        ],
      )
      return res.insertId
    },

    async findMediaById(executor = pool, id) {
      const [rows] = await executor.query(
        `SELECT id, object_key AS objectKey, original_filename AS originalFilename, mime_type AS mimeType,
                size_bytes AS sizeBytes, width, height, alt_text AS altText, caption,
                image_credit AS imageCredit, uploaded_by AS uploadedBy,
                created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt
         FROM blog_media WHERE id = ? LIMIT 1`,
        [id],
      )
      return rows[0] || null
    },

    async findActiveMediaByIds(executor = pool, ids) {
      if (!ids.length) return []
      const placeholders = ids.map(() => '?').join(', ')
      const [rows] = await executor.query(
        `SELECT id, alt_text AS altText, caption, image_credit AS imageCredit, mime_type AS mimeType, width, height
         FROM blog_media
         WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
        ids,
      )
      return rows
    },

    async listMedia(executor = pool, { page = 1, pageSize = 24, q = '' } = {}) {
      const conditions = ['m.deleted_at IS NULL']
      const params = []
      if (q) {
        conditions.push('(m.original_filename LIKE ? OR m.alt_text LIKE ? OR m.caption LIKE ?)')
        const like = `%${q}%`
        params.push(like, like, like)
      }
      const where = `WHERE ${conditions.join(' AND ')}`
      const [[countRow]] = await executor.query(`SELECT COUNT(*) AS total FROM blog_media m ${where}`, params)
      const offset = (page - 1) * pageSize
      const [rows] = await executor.query(
        `SELECT m.id, m.original_filename AS originalFilename, m.mime_type AS mimeType,
                m.size_bytes AS sizeBytes, m.width, m.height, m.alt_text AS altText,
                m.caption, m.image_credit AS imageCredit, m.uploaded_by AS uploadedBy,
                u.full_name AS uploadedByName, m.created_at AS createdAt,
                (SELECT COUNT(*) FROM blog_post_revision_media bprm WHERE bprm.media_id = m.id) AS revisionRefCount
         FROM blog_media m
         LEFT JOIN users u ON u.id = m.uploaded_by
         ${where}
         ORDER BY m.created_at DESC, m.id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )
      return {
        items: rows.map((r) => ({ ...r, revisionRefCount: Number(r.revisionRefCount || 0) })),
        total: Number(countRow?.total || 0),
        page,
        pageSize,
      }
    },

    async updateMediaMetadata(executor, id, patch) {
      const sets = []
      const params = []
      if (patch.altText !== undefined) {
        sets.push('alt_text = ?')
        params.push(patch.altText)
      }
      if (patch.caption !== undefined) {
        sets.push('caption = ?')
        params.push(patch.caption ?? null)
      }
      if (patch.imageCredit !== undefined) {
        sets.push('image_credit = ?')
        params.push(patch.imageCredit ?? null)
      }
      if (!sets.length) return 0
      params.push(id)
      const [res] = await executor.query(`UPDATE blog_media SET ${sets.join(', ')} WHERE id = ? AND deleted_at IS NULL`, params)
      return res.affectedRows
    },

    async countMediaRevisionReferences(executor, mediaId) {
      const [[row]] = await executor.query(
        `SELECT
           (SELECT COUNT(*) FROM blog_post_revision_media WHERE media_id = ?) +
           (SELECT COUNT(*) FROM blog_post_revisions WHERE featured_image_id = ?) AS totalRefs`,
        [mediaId, mediaId],
      )
      return Number(row?.totalRefs || 0)
    },

    async softDeleteMedia(executor, mediaId, actorId) {
      const [res] = await executor.query(
        `UPDATE blog_media SET deleted_at = UTC_TIMESTAMP(3), deleted_by = ? WHERE id = ? AND deleted_at IS NULL`,
        [actorId, mediaId],
      )
      return res.affectedRows
    },

    async isMediaPubliclyEligible(executor = pool, mediaId) {
      const [rows] = await executor.query(
        `SELECT m.id, m.object_key AS objectKey, m.mime_type AS mimeType, m.original_filename AS originalFilename
         FROM blog_media m
         WHERE m.id = ? AND m.deleted_at IS NULL
           AND EXISTS (
             SELECT 1
             FROM blog_posts p
             INNER JOIN blog_post_revision_media bprm ON bprm.revision_id = p.published_revision_id
             WHERE bprm.media_id = m.id
               AND p.status = 'published'
               AND p.deleted_at IS NULL
           )
         LIMIT 1`,
        [mediaId],
      )
      return rows[0] || null
    },

    // --- Tags ---
    async syncPostTags(executor, postId, tagNames = []) {
      await executor.query('DELETE FROM blog_post_tags WHERE post_id = ?', [postId])
      const normalized = []
      const seen = new Set()
      for (const raw of tagNames) {
        const name = String(raw || '').trim().slice(0, 60)
        if (!name) continue
        const slug = name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 80)
        if (!slug || seen.has(slug)) continue
        seen.add(slug)
        normalized.push({ name, slug })
      }
      for (const tag of normalized) {
        await executor.query(
          `INSERT INTO blog_tags (name, slug) VALUES (?, ?)
           ON DUPLICATE KEY UPDATE name = VALUES(name)`,
          [tag.name, tag.slug],
        )
        const [[tagRow]] = await executor.query('SELECT id FROM blog_tags WHERE slug = ? LIMIT 1', [tag.slug])
        if (tagRow) {
          await executor.query('INSERT IGNORE INTO blog_post_tags (post_id, tag_id) VALUES (?, ?)', [postId, tagRow.id])
        }
      }
    },

    async getPostTags(executor = pool, postId) {
      const [rows] = await executor.query(
        `SELECT t.id, t.name, t.slug
         FROM blog_tags t
         INNER JOIN blog_post_tags bpt ON bpt.tag_id = t.id
         WHERE bpt.post_id = ?
         ORDER BY t.name ASC`,
        [postId],
      )
      return rows
    },

    // --- Posts & Revisions ---
    async findPostBySlug(executor = pool, slug) {
      const [rows] = await executor.query('SELECT id, slug FROM blog_posts WHERE slug = ? LIMIT 1', [slug])
      return rows[0] || null
    },

    async findPostForUpdate(executor, postId) {
      const [rows] = await executor.query(
        `SELECT id, slug, content_type AS contentType, author_id AS authorId, status,
                draft_revision_id AS draftRevisionId, published_revision_id AS publishedRevisionId,
                show_on_landing AS showOnLanding, is_trending AS isTrending,
                is_featured AS isFeatured, is_pinned AS isPinned, landing_priority AS landingPriority,
                first_published_at AS firstPublishedAt, published_at AS publishedAt,
                created_by AS createdBy, updated_by AS updatedBy, deleted_at AS deletedAt,
                version, created_at AS createdAt, updated_at AS updatedAt
         FROM blog_posts WHERE id = ? FOR UPDATE`,
        [postId],
      )
      return rows[0] || null
    },

    async findRevisionById(executor = pool, revisionId) {
      const [rows] = await executor.query(
        `SELECT r.id, r.post_id AS postId, r.revision_number AS revisionNumber,
                r.is_published_snapshot AS isPublishedSnapshot, r.title,
                r.ticker_headline AS tickerHeadline, r.summary,
                r.structured_content AS structuredContent, r.category_id AS categoryId,
                c.name AS categoryName, c.slug AS categorySlug,
                r.author_display_name AS authorDisplayName, r.featured_image_id AS featuredImageId,
                r.featured_image_snapshot AS featuredImageSnapshot,
                m.alt_text AS featuredImageAlt, m.caption AS featuredImageCaption,
                m.image_credit AS featuredImageCredit, m.width AS featuredImageWidth,
                m.height AS featuredImageHeight,
                r.source_name AS sourceName, r.source_url AS sourceUrl,
                r.meta_title AS metaTitle, r.meta_description AS metaDescription,
                r.tags_json AS tagsJson,
                r.word_count AS wordCount, r.reading_time_minutes AS readingTimeMinutes,
                r.created_by AS createdBy, r.created_at AS createdAt, r.updated_at AS updatedAt
         FROM blog_post_revisions r
         LEFT JOIN blog_categories c ON c.id = r.category_id
         LEFT JOIN blog_media m ON m.id = r.featured_image_id AND m.deleted_at IS NULL
         WHERE r.id = ? LIMIT 1`,
        [revisionId],
      )
      if (!rows[0]) return null
      return {
        ...rows[0],
        isPublishedSnapshot: Boolean(rows[0].isPublishedSnapshot),
        structuredContent: parseJsonSafe(rows[0].structuredContent, { type: 'doc', content: [] }),
        tags: parseJsonSafe(rows[0].tagsJson, []),
        featuredImageSnapshot: parseJsonSafe(rows[0].featuredImageSnapshot, null),
      }
    },

    async getMaxRevisionNumber(executor, postId) {
      const [[row]] = await executor.query(
        'SELECT COALESCE(MAX(revision_number), 0) AS maxRev FROM blog_post_revisions WHERE post_id = ?',
        [postId],
      )
      return Number(row?.maxRev || 0)
    },

    async createPost(executor, data) {
      const [res] = await executor.query(
        `INSERT INTO blog_posts
          (slug, content_type, author_id, status, created_by, updated_by, version)
         VALUES (?, ?, ?, 'draft', ?, ?, 1)`,
        [data.slug, data.contentType, data.authorId, data.createdBy, data.createdBy],
      )
      return res.insertId
    },

    async createRevision(executor, data) {
      const [res] = await executor.query(
        `INSERT INTO blog_post_revisions
          (post_id, revision_number, is_published_snapshot, title, ticker_headline, summary,
           structured_content, category_id, author_display_name, featured_image_id,
           source_name, source_url, meta_title, meta_description, tags_json, word_count, reading_time_minutes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.postId,
          data.revisionNumber,
          data.isPublishedSnapshot ? 1 : 0,
          data.title,
          data.tickerHeadline ?? null,
          data.summary ?? null,
          JSON.stringify(data.structuredContent),
          data.categoryId ?? null,
          data.authorDisplayName,
          data.featuredImageId ?? null,
          data.sourceName ?? null,
          data.sourceUrl ?? null,
          data.metaTitle ?? null,
          data.metaDescription ?? null,
          JSON.stringify(Array.isArray(data.tags) ? data.tags : []),
          data.wordCount ?? 0,
          data.readingTimeMinutes ?? 1,
          data.createdBy,
        ],
      )
      return res.insertId
    },

    async updateDraftRevision(executor, revisionId, data) {
      await executor.query(
        `UPDATE blog_post_revisions
         SET title = ?, ticker_headline = ?, summary = ?, structured_content = ?,
             category_id = ?, author_display_name = ?, featured_image_id = ?,
             source_name = ?, source_url = ?, meta_title = ?, meta_description = ?,
             tags_json = ?, word_count = ?, reading_time_minutes = ?
         WHERE id = ? AND is_published_snapshot = FALSE`,
        [
          data.title,
          data.tickerHeadline ?? null,
          data.summary ?? null,
          JSON.stringify(data.structuredContent),
          data.categoryId ?? null,
          data.authorDisplayName,
          data.featuredImageId ?? null,
          data.sourceName ?? null,
          data.sourceUrl ?? null,
          data.metaTitle ?? null,
          data.metaDescription ?? null,
          JSON.stringify(Array.isArray(data.tags) ? data.tags : []),
          data.wordCount ?? 0,
          data.readingTimeMinutes ?? 1,
          revisionId,
        ],
      )
    },

    async syncRevisionMedia(executor, revisionId, featuredImageId, inlineMediaIds = []) {
      await executor.query('DELETE FROM blog_post_revision_media WHERE revision_id = ?', [revisionId])
      if (featuredImageId) {
        await executor.query(
          'INSERT IGNORE INTO blog_post_revision_media (revision_id, media_id, usage_role) VALUES (?, ?, ?)',
          [revisionId, featuredImageId, 'featured'],
        )
      }
      for (const mediaId of inlineMediaIds) {
        await executor.query(
          'INSERT IGNORE INTO blog_post_revision_media (revision_id, media_id, usage_role) VALUES (?, ?, ?)',
          [revisionId, mediaId, 'inline'],
        )
      }
    },

    async setPostDraftRevision(executor, postId, revisionId, actorId, { bumpVersion = false, slug, contentType } = {}) {
      const sets = ['draft_revision_id = ?', 'updated_by = ?']
      const params = [revisionId, actorId]
      if (slug !== undefined) {
        sets.push('slug = ?')
        params.push(slug)
      }
      if (contentType !== undefined) {
        sets.push('content_type = ?')
        params.push(contentType)
      }
      if (bumpVersion) {
        sets.push('version = version + 1')
      }
      params.push(postId)
      await executor.query(`UPDATE blog_posts SET ${sets.join(', ')} WHERE id = ?`, params)
    },

    async markRevisionPublishedSnapshot(executor, revisionId, featuredImageSnapshot = null) {
      await executor.query(
        `UPDATE blog_post_revisions
         SET is_published_snapshot = TRUE,
             featured_image_snapshot = ?
         WHERE id = ?`,
        [featuredImageSnapshot ? JSON.stringify(featuredImageSnapshot) : null, revisionId],
      )
    },

    async publishPostPointer(executor, postId, revisionId, actorId) {
      await executor.query(
        `UPDATE blog_posts
         SET status = 'published',
             published_revision_id = ?,
             first_published_at = COALESCE(first_published_at, UTC_TIMESTAMP(3)),
             published_at = COALESCE(published_at, UTC_TIMESTAMP(3)),
             updated_by = ?,
             version = version + 1
         WHERE id = ?`,
        [revisionId, actorId, postId],
      )
    },

    async updatePostLifecycleStatus(executor, postId, status, actorId, { isDelete = false, isRestore = false } = {}) {
      if (isDelete) {
        await executor.query(
          `UPDATE blog_posts
           SET status = 'deleted',
               deleted_at = UTC_TIMESTAMP(3),
               deleted_by = ?,
               show_on_landing = FALSE,
               is_trending = FALSE,
               is_featured = FALSE,
               is_pinned = FALSE,
               updated_by = ?,
               version = version + 1
           WHERE id = ?`,
          [actorId, actorId, postId],
        )
        return
      }
      if (isRestore) {
        await executor.query(
          `UPDATE blog_posts
           SET status = 'draft',
               deleted_at = NULL,
               deleted_by = NULL,
               published_revision_id = NULL,
               updated_by = ?,
               version = version + 1
           WHERE id = ?`,
          [actorId, postId],
        )
        return
      }
      await executor.query(
        `UPDATE blog_posts
         SET status = ?, updated_by = ?, version = version + 1
         WHERE id = ?`,
        [status, actorId, postId],
      )
    },

    async updatePostPlacement(executor, postId, patch, actorId) {
      const sets = ['updated_by = ?', 'version = version + 1']
      const params = [actorId]
      if (patch.showOnLanding !== undefined) {
        sets.push('show_on_landing = ?')
        params.push(patch.showOnLanding ? 1 : 0)
      }
      if (patch.isTrending !== undefined) {
        sets.push('is_trending = ?')
        params.push(patch.isTrending ? 1 : 0)
      }
      if (patch.isFeatured !== undefined) {
        sets.push('is_featured = ?')
        params.push(patch.isFeatured ? 1 : 0)
      }
      if (patch.isPinned !== undefined) {
        sets.push('is_pinned = ?')
        params.push(patch.isPinned ? 1 : 0)
      }
      if (patch.landingPriority !== undefined) {
        sets.push('landing_priority = ?')
        params.push(patch.landingPriority)
      }
      params.push(postId)
      await executor.query(`UPDATE blog_posts SET ${sets.join(', ')} WHERE id = ?`, params)
    },

    async recordEvent(executor, { postId, revisionId = null, actorId, actorRole, eventType, previousStatus = null, newStatus = null, metadata = null }) {
      await executor.query(
        `INSERT INTO blog_post_events
          (post_id, revision_id, actor_id, actor_role, event_type, previous_status, new_status, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          postId,
          revisionId,
          actorId,
          actorRole,
          eventType,
          previousStatus,
          newStatus,
          metadata ? JSON.stringify(metadata) : null,
        ],
      )
    },

    async listPosts(executor = pool, filters) {
      const conditions = []
      const params = []

      if (filters.status) {
        conditions.push('p.status = ?')
        params.push(filters.status)
      } else {
        conditions.push("p.status <> 'deleted'")
      }
      if (filters.contentType) {
        conditions.push('p.content_type = ?')
        params.push(filters.contentType)
      }
      if (filters.categoryId) {
        conditions.push('dr.category_id = ?')
        params.push(filters.categoryId)
      }
      if (filters.authorId) {
        conditions.push('p.author_id = ?')
        params.push(filters.authorId)
      }
      if (filters.isTrending !== undefined) {
        conditions.push('p.is_trending = ?')
        params.push(filters.isTrending ? 1 : 0)
      }
      if (filters.showOnLanding !== undefined) {
        conditions.push('p.show_on_landing = ?')
        params.push(filters.showOnLanding ? 1 : 0)
      }
      if (filters.onlyOwnOrPublishedForAuthorId) {
        conditions.push("(p.author_id = ? OR p.status = 'published')")
        params.push(filters.onlyOwnOrPublishedForAuthorId)
      }
      if (filters.q) {
        conditions.push('(dr.title LIKE ? OR dr.summary LIKE ? OR p.slug LIKE ?)')
        const like = `%${filters.q}%`
        params.push(like, like, like)
      }

      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
      const [[countRow]] = await executor.query(
        `SELECT COUNT(*) AS total
         FROM blog_posts p
         LEFT JOIN blog_post_revisions dr ON dr.id = p.draft_revision_id
         ${where}`,
        params,
      )
      const offset = (filters.page - 1) * filters.pageSize
      const [rows] = await executor.query(
        `SELECT p.id, p.slug, p.content_type AS contentType, p.author_id AS authorId, p.created_by AS createdBy,
                p.status, p.version,
                p.show_on_landing AS showOnLanding, p.is_trending AS isTrending,
                p.is_featured AS isFeatured, p.is_pinned AS isPinned,
                p.landing_priority AS landingPriority,
                p.first_published_at AS firstPublishedAt, p.published_at AS publishedAt,
                p.created_at AS createdAt, p.updated_at AS updatedAt, p.deleted_at AS deletedAt,
                p.draft_revision_id AS draftRevisionId, p.published_revision_id AS publishedRevisionId,
                dr.title, dr.ticker_headline AS tickerHeadline, dr.summary,
                dr.category_id AS categoryId, c.name AS categoryName,
                dr.author_display_name AS authorDisplayName,
                dr.featured_image_id AS featuredImageId,
                dr.word_count AS wordCount, dr.reading_time_minutes AS readingTimeMinutes,
                pr.title AS pubTitle, pr.ticker_headline AS pubTickerHeadline, pr.summary AS pubSummary,
                pr.category_id AS pubCategoryId, pc.name AS pubCategoryName,
                pr.author_display_name AS pubAuthorDisplayName,
                pr.featured_image_id AS pubFeaturedImageId,
                pr.word_count AS pubWordCount, pr.reading_time_minutes AS pubReadingTimeMinutes,
                u.full_name AS authorName,
                cu.full_name AS createdByName,
                (p.published_revision_id IS NOT NULL AND p.draft_revision_id <> p.published_revision_id) AS hasUnpublishedChanges
         FROM blog_posts p
         LEFT JOIN blog_post_revisions dr ON dr.id = p.draft_revision_id
         LEFT JOIN blog_categories c ON c.id = dr.category_id
         LEFT JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
         LEFT JOIN blog_categories pc ON pc.id = pr.category_id
         LEFT JOIN users u ON u.id = p.author_id
         LEFT JOIN users cu ON cu.id = p.created_by
         ${where}
         ORDER BY p.updated_at DESC, p.id DESC
         LIMIT ? OFFSET ?`,
        [...params, filters.pageSize, offset],
      )

      return {
        items: rows.map((r) => {
          const viewerId = filters.onlyOwnOrPublishedForAuthorId
          const isOwner = viewerId ? Number(r.authorId) === Number(viewerId) : true
          if (!isOwner) {
            return {
              id: r.id,
              slug: r.slug,
              contentType: r.contentType,
              authorId: r.authorId,
              status: r.status,
              version: r.version,
              showOnLanding: Boolean(r.showOnLanding),
              isTrending: Boolean(r.isTrending),
              isFeatured: Boolean(r.isFeatured),
              isPinned: Boolean(r.isPinned),
              landingPriority: r.landingPriority,
              firstPublishedAt: r.firstPublishedAt,
              publishedAt: r.publishedAt,
              createdAt: r.createdAt,
              updatedAt: r.updatedAt,
              deletedAt: null,
              draftRevisionId: null,
              publishedRevisionId: r.publishedRevisionId,
              title: r.pubTitle,
              tickerHeadline: r.pubTickerHeadline,
              summary: r.pubSummary,
              categoryId: r.pubCategoryId,
              categoryName: r.pubCategoryName,
              authorDisplayName: r.pubAuthorDisplayName,
              featuredImageId: r.pubFeaturedImageId,
              wordCount: r.pubWordCount,
              readingTimeMinutes: r.pubReadingTimeMinutes,
              authorName: null,
              createdByName: null,
              hasUnpublishedChanges: false,
              isOwner: false,
              isReadOnly: true,
            }
          }
          return {
            id: r.id,
            slug: r.slug,
            contentType: r.contentType,
            authorId: r.authorId,
            createdBy: r.createdBy,
            status: r.status,
            version: r.version,
            showOnLanding: Boolean(r.showOnLanding),
            isTrending: Boolean(r.isTrending),
            isFeatured: Boolean(r.isFeatured),
            isPinned: Boolean(r.isPinned),
            landingPriority: r.landingPriority,
            firstPublishedAt: r.firstPublishedAt,
            publishedAt: r.publishedAt,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            deletedAt: r.deletedAt,
            draftRevisionId: r.draftRevisionId,
            publishedRevisionId: r.publishedRevisionId,
            title: r.title,
            tickerHeadline: r.tickerHeadline,
            summary: r.summary,
            categoryId: r.categoryId,
            categoryName: r.categoryName,
            authorDisplayName: r.authorDisplayName,
            featuredImageId: r.featuredImageId,
            wordCount: r.wordCount,
            readingTimeMinutes: r.readingTimeMinutes,
            authorName: r.authorName,
            createdByName: r.createdByName,
            hasUnpublishedChanges: Boolean(r.hasUnpublishedChanges),
            isOwner: true,
            isReadOnly: false,
          }
        }),
        total: Number(countRow?.total || 0),
        page: filters.page,
        pageSize: filters.pageSize,
      }
    },

    async getPostDetail(executor = pool, postId) {
      const [rows] = await executor.query(
        `SELECT p.id, p.slug, p.content_type AS contentType, p.author_id AS authorId,
                u.full_name AS authorName, p.status,
                p.draft_revision_id AS draftRevisionId, p.published_revision_id AS publishedRevisionId,
                p.show_on_landing AS showOnLanding, p.is_trending AS isTrending,
                p.is_featured AS isFeatured, p.is_pinned AS isPinned,
                p.landing_priority AS landingPriority,
                p.first_published_at AS firstPublishedAt, p.published_at AS publishedAt,
                p.created_at AS createdAt, p.updated_at AS updatedAt, p.deleted_at AS deletedAt, p.version
         FROM blog_posts p
         LEFT JOIN users u ON u.id = p.author_id
         WHERE p.id = ? LIMIT 1`,
        [postId],
      )
      if (!rows[0]) return null
      const post = {
        ...rows[0],
        showOnLanding: Boolean(rows[0].showOnLanding),
        isTrending: Boolean(rows[0].isTrending),
        isFeatured: Boolean(rows[0].isFeatured),
        isPinned: Boolean(rows[0].isPinned),
      }
      const draftRevision = post.draftRevisionId ? await this.findRevisionById(executor, post.draftRevisionId) : null
      const publishedRevision = post.publishedRevisionId
        ? post.publishedRevisionId === post.draftRevisionId
          ? draftRevision
          : await this.findRevisionById(executor, post.publishedRevisionId)
        : null
      const tags = await this.getPostTags(executor, post.id)
      return {
        ...post,
        hasUnpublishedChanges: Boolean(
          post.publishedRevisionId && post.draftRevisionId && post.publishedRevisionId !== post.draftRevisionId,
        ),
        draftRevision,
        publishedRevision,
        tags,
      }
    },

    async listPostRevisions(executor = pool, postId) {
      const [rows] = await executor.query(
        `SELECT r.id, r.revision_number AS revisionNumber, r.is_published_snapshot AS isPublishedSnapshot,
                r.title, r.word_count AS wordCount, r.reading_time_minutes AS readingTimeMinutes,
                r.created_by AS createdBy, u.full_name AS createdByName, r.created_at AS createdAt
         FROM blog_post_revisions r
         LEFT JOIN users u ON u.id = r.created_by
         WHERE r.post_id = ?
         ORDER BY r.revision_number DESC`,
        [postId],
      )
      return rows.map((r) => ({ ...r, isPublishedSnapshot: Boolean(r.isPublishedSnapshot) }))
    },

    async listEvents(executor = pool, { postId = null, actorId = null, page = 1, pageSize = 25 } = {}) {
      const conds = []
      const params = []
      if (postId) {
        conds.push('e.post_id = ?')
        params.push(postId)
      }
      if (actorId) {
        conds.push('e.actor_id = ?')
        params.push(actorId)
      }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
      const [[countRow]] = await executor.query(`SELECT COUNT(*) AS total FROM blog_post_events e ${where}`, params)
      const offset = (page - 1) * pageSize
      const [rows] = await executor.query(
        `SELECT e.id, e.post_id AS postId, p.slug AS postSlug,
                e.revision_id AS revisionId, e.actor_id AS actorId,
                u.full_name AS actorName, e.actor_role AS actorRole,
                e.event_type AS eventType, e.previous_status AS previousStatus,
                e.new_status AS newStatus, e.metadata, e.created_at AS createdAt
         FROM blog_post_events e
         LEFT JOIN blog_posts p ON p.id = e.post_id
         LEFT JOIN users u ON u.id = e.actor_id
         ${where}
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )
      return {
        items: rows.map((r) => ({ ...r, metadata: parseJsonSafe(r.metadata, null) })),
        total: Number(countRow?.total || 0),
        page,
        pageSize,
      }
    },

    async getDashboardStats(executor = pool, { authorId = null } = {}) {
      const authorClause = authorId ? ' AND author_id = ?' : ''
      const authorClauseP = authorId ? ' AND p.author_id = ?' : ''
      const params = authorId ? [authorId] : []
      const [[counts]] = await executor.query(
        `
        SELECT
          COUNT(*) AS totalArticles,
          SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END) AS draftArticles,
          SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS publishedArticles,
          SUM(CASE WHEN status = 'unpublished' THEN 1 ELSE 0 END) AS unpublishedArticles,
          SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS archivedArticles,
          SUM(CASE WHEN status = 'published' AND is_trending = TRUE THEN 1 ELSE 0 END) AS trendingArticles,
          SUM(CASE WHEN status = 'published' AND is_featured = TRUE THEN 1 ELSE 0 END) AS featuredArticles,
          SUM(CASE WHEN status = 'published' AND show_on_landing = TRUE THEN 1 ELSE 0 END) AS landingArticles
        FROM blog_posts
        WHERE status <> 'deleted' AND deleted_at IS NULL${authorClause}
      `,
        params,
      )
      const [recentlyUpdated] = await executor.query(
        `
        SELECT p.id, p.slug, p.content_type AS contentType, p.status, p.updated_at AS updatedAt,
               dr.title, c.name AS categoryName
        FROM blog_posts p
        LEFT JOIN blog_post_revisions dr ON dr.id = p.draft_revision_id
        LEFT JOIN blog_categories c ON c.id = dr.category_id
        WHERE p.status <> 'deleted' AND p.deleted_at IS NULL${authorClauseP}
        ORDER BY p.updated_at DESC
        LIMIT 8
      `,
        params,
      )
      return {
        counts: {
          totalArticles: Number(counts?.totalArticles || 0),
          draftArticles: Number(counts?.draftArticles || 0),
          publishedArticles: Number(counts?.publishedArticles || 0),
          unpublishedArticles: Number(counts?.unpublishedArticles || 0),
          archivedArticles: Number(counts?.archivedArticles || 0),
          trendingArticles: Number(counts?.trendingArticles || 0),
          featuredArticles: Number(counts?.featuredArticles || 0),
          landingArticles: Number(counts?.landingArticles || 0),
        },
        recentlyUpdated,
      }
    },

    // --- Landing News & Public Queries ---
    async listLandingNewsCandidates(executor = pool, { authorId = null } = {}) {
      const authorClause = authorId ? ' AND p.author_id = ?' : ''
      const params = authorId ? [authorId] : []
      const [rows] = await executor.query(
        `
        SELECT p.id, p.slug, p.content_type AS contentType, p.author_id AS authorId, p.status, p.version,
               p.show_on_landing AS showOnLanding, p.is_trending AS isTrending,
               p.is_featured AS isFeatured, p.is_pinned AS isPinned,
               p.landing_priority AS landingPriority, p.published_at AS publishedAt,
               pr.title, pr.ticker_headline AS tickerHeadline,
               c.name AS categoryName, c.slug AS categorySlug
        FROM blog_posts p
        INNER JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
        LEFT JOIN blog_categories c ON c.id = pr.category_id
        WHERE p.status = 'published' AND p.deleted_at IS NULL${authorClause}
        ORDER BY p.show_on_landing DESC, p.is_pinned DESC, p.landing_priority DESC, p.published_at DESC
        LIMIT 100
      `,
        params,
      )
      return rows.map((r) => ({
        ...r,
        showOnLanding: Boolean(r.showOnLanding),
        isTrending: Boolean(r.isTrending),
        isFeatured: Boolean(r.isFeatured),
        isPinned: Boolean(r.isPinned),
      }))
    },

    async getPublicLandingTicker(executor = pool, { latestLimit = 10, trendingLimit = 5 } = {}) {
      const [trending] = await executor.query(
        `SELECT p.id, p.slug, p.content_type AS contentType,
                COALESCE(NULLIF(pr.ticker_headline, ''), pr.title) AS headline,
                pr.title, pr.summary, pr.author_display_name AS authorDisplayName,
                pr.reading_time_minutes AS readingTimeMinutes,
                pr.featured_image_id AS featuredImageId,
                c.name AS categoryName, c.slug AS categorySlug,
                p.is_pinned AS isPinned, p.landing_priority AS landingPriority,
                p.published_at AS publishedAt
         FROM blog_posts p
         INNER JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
         LEFT JOIN blog_categories c ON c.id = pr.category_id
         WHERE p.status = 'published'
           AND p.deleted_at IS NULL
           AND p.show_on_landing = TRUE
           AND p.is_trending = TRUE
         ORDER BY p.is_pinned DESC, p.landing_priority DESC, p.published_at DESC
         LIMIT ?`,
        [trendingLimit],
      )

      const [latest] = await executor.query(
        `SELECT p.id, p.slug, p.content_type AS contentType,
                COALESCE(NULLIF(pr.ticker_headline, ''), pr.title) AS headline,
                pr.title, pr.summary, pr.author_display_name AS authorDisplayName,
                pr.reading_time_minutes AS readingTimeMinutes,
                pr.featured_image_id AS featuredImageId,
                c.name AS categoryName, c.slug AS categorySlug,
                p.is_pinned AS isPinned, p.landing_priority AS landingPriority,
                p.published_at AS publishedAt
         FROM blog_posts p
         INNER JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
         LEFT JOIN blog_categories c ON c.id = pr.category_id
         WHERE p.status = 'published'
           AND p.deleted_at IS NULL
           AND p.show_on_landing = TRUE
           AND p.is_trending = FALSE
           AND p.published_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 7 DAY)
         ORDER BY p.is_pinned DESC, p.landing_priority DESC, p.published_at DESC
         LIMIT ?`,
        [latestLimit],
      )

      const mapItem = (r) => ({
        id: r.id,
        slug: r.slug,
        contentType: r.contentType,
        headline: r.headline,
        title: r.title,
        summary: r.summary,
        authorDisplayName: r.authorDisplayName,
        readingTimeMinutes: r.readingTimeMinutes,
        featuredImageUrl: r.featuredImageId ? `/api/v1/content/media/${r.featuredImageId}/content` : null,
        category: r.categorySlug ? { name: r.categoryName, slug: r.categorySlug } : null,
        isPinned: Boolean(r.isPinned),
        publishedAt: r.publishedAt,
      })

      return {
        trending: trending.map(mapItem),
        latest: latest.map(mapItem),
      }
    },

    async listPublicArticles(executor = pool, { contentTypes, featuredOnly = false, trendingOnly = false, page = 1, pageSize = 12, category = '', tag = '', q = '' }) {
      const conditions = ["p.status = 'published'", 'p.deleted_at IS NULL']
      const params = []

      if (contentTypes?.length) {
        conditions.push(`p.content_type IN (${contentTypes.map(() => '?').join(', ')})`)
        params.push(...contentTypes)
      }
      if (featuredOnly) conditions.push('p.is_featured = TRUE')
      if (trendingOnly) conditions.push('p.is_trending = TRUE')
      if (category) {
        conditions.push('c.slug = ?')
        params.push(category)
      }
      if (tag) {
        conditions.push(
          'EXISTS (SELECT 1 FROM blog_post_tags bpt INNER JOIN blog_tags t ON t.id = bpt.tag_id WHERE bpt.post_id = p.id AND t.slug = ?)',
        )
        params.push(tag)
      }
      if (q) {
        conditions.push('(pr.title LIKE ? OR pr.summary LIKE ?)')
        const like = `%${q}%`
        params.push(like, like)
      }

      const where = `WHERE ${conditions.join(' AND ')}`
      const [[countRow]] = await executor.query(
        `SELECT COUNT(*) AS total
         FROM blog_posts p
         INNER JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
         LEFT JOIN blog_categories c ON c.id = pr.category_id
         ${where}`,
        params,
      )
      const offset = (page - 1) * pageSize
      const [rows] = await executor.query(
        `SELECT p.id, p.slug, p.content_type AS contentType, p.is_trending AS isTrending, p.is_featured AS isFeatured,
                p.published_at AS publishedAt, p.updated_at AS updatedAt,
                pr.title, pr.ticker_headline AS tickerHeadline, pr.summary,
                pr.author_display_name AS authorDisplayName, pr.reading_time_minutes AS readingTimeMinutes,
                pr.featured_image_id AS featuredImageId, m.alt_text AS featuredImageAlt,
                c.name AS categoryName, c.slug AS categorySlug
         FROM blog_posts p
         INNER JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
         LEFT JOIN blog_categories c ON c.id = pr.category_id
         LEFT JOIN blog_media m ON m.id = pr.featured_image_id AND m.deleted_at IS NULL
         ${where}
         ORDER BY p.is_pinned DESC, p.published_at DESC, p.id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )

      return {
        items: rows.map((r) => ({
          id: r.id,
          slug: r.slug,
          contentType: r.contentType,
          title: r.title,
          tickerHeadline: r.tickerHeadline,
          summary: r.summary,
          authorDisplayName: r.authorDisplayName,
          readingTimeMinutes: r.readingTimeMinutes,
          isTrending: Boolean(r.isTrending),
          isFeatured: Boolean(r.isFeatured),
          featuredImage: r.featuredImageId
            ? {
                id: r.featuredImageId,
                url: `/api/v1/content/media/${r.featuredImageId}/content`,
                altText: r.featuredImageAlt || r.title,
              }
            : null,
          category: r.categorySlug ? { name: r.categoryName, slug: r.categorySlug } : null,
          publishedAt: r.publishedAt,
          updatedAt: r.updatedAt,
        })),
        total: Number(countRow?.total || 0),
        page,
        pageSize,
      }
    },

    async getPublicArticleBySlug(executor = pool, { slug, contentTypes }) {
      const typeClause = contentTypes?.length
        ? `AND p.content_type IN (${contentTypes.map(() => '?').join(', ')})`
        : ''
      const params = contentTypes?.length ? [slug, ...contentTypes] : [slug]
      const [rows] = await executor.query(
        `SELECT p.id, p.slug, p.content_type AS contentType,
                p.is_trending AS isTrending, p.is_featured AS isFeatured,
                p.first_published_at AS firstPublishedAt, p.published_at AS publishedAt, p.updated_at AS updatedAt,
                pr.id AS revisionId, pr.title, pr.ticker_headline AS tickerHeadline, pr.summary,
                pr.structured_content AS structuredContent,
                pr.author_display_name AS authorDisplayName,
                pr.featured_image_id AS featuredImageId, pr.featured_image_snapshot AS featuredImageSnapshot,
                m.alt_text AS featuredImageAlt, m.caption AS featuredImageCaption, m.image_credit AS featuredImageCredit,
                pr.source_name AS sourceName, pr.source_url AS sourceUrl,
                pr.meta_title AS metaTitle, pr.meta_description AS metaDescription,
                pr.word_count AS wordCount, pr.reading_time_minutes AS readingTimeMinutes,
                pr.category_id AS categoryId, c.name AS categoryName, c.slug AS categorySlug
         FROM blog_posts p
         INNER JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
         LEFT JOIN blog_categories c ON c.id = pr.category_id
         LEFT JOIN blog_media m ON m.id = pr.featured_image_id AND m.deleted_at IS NULL
         WHERE p.slug = ? AND p.status = 'published' AND p.deleted_at IS NULL ${typeClause}
         LIMIT 1`,
        params,
      )
      if (!rows[0]) return null
      const row = rows[0]
      const tags = await this.getPostTags(executor, row.id)

      const [inlineMediaRows] = await executor.query(
        `SELECT m.id, m.alt_text AS altText, m.caption, m.image_credit AS imageCredit, m.width, m.height
         FROM blog_post_revision_media bprm
         INNER JOIN blog_media m ON m.id = bprm.media_id
         WHERE bprm.revision_id = ? AND bprm.usage_role = 'inline' AND m.deleted_at IS NULL`,
        [row.revisionId],
      )

      const [relatedRows] = await executor.query(
        `SELECT p.id, p.slug, p.content_type AS contentType, pr.title, pr.summary,
                pr.author_display_name AS authorDisplayName, pr.reading_time_minutes AS readingTimeMinutes,
                pr.featured_image_id AS featuredImageId, m.alt_text AS featuredImageAlt,
                p.published_at AS publishedAt
         FROM blog_posts p
         INNER JOIN blog_post_revisions pr ON pr.id = p.published_revision_id
         LEFT JOIN blog_media m ON m.id = pr.featured_image_id AND m.deleted_at IS NULL
         WHERE p.status = 'published' AND p.deleted_at IS NULL AND p.id <> ?
           AND (pr.category_id = ? OR ? IS NULL)
         ORDER BY p.published_at DESC
         LIMIT 4`,
        [row.id, row.categoryId ?? null, row.categoryId ?? null],
      )

      return {
        id: row.id,
        slug: row.slug,
        contentType: row.contentType,
        title: row.title,
        tickerHeadline: row.tickerHeadline,
        summary: row.summary,
        content: parseJsonSafe(row.structuredContent, { type: 'doc', content: [] }),
        category: row.categorySlug ? { id: row.categoryId, name: row.categoryName, slug: row.categorySlug } : null,
        authorDisplayName: row.authorDisplayName,
        publishedAt: row.publishedAt,
        firstPublishedAt: row.firstPublishedAt,
        updatedAt: row.updatedAt,
        wordCount: row.wordCount,
        readingTimeMinutes: row.readingTimeMinutes,
        isTrending: Boolean(row.isTrending),
        isFeatured: Boolean(row.isFeatured),
        featuredImage: (() => {
          const snap = parseJsonSafe(row.featuredImageSnapshot, null)
          if (!row.featuredImageId) return null
          return {
            id: row.featuredImageId,
            url: `/api/v1/content/media/${row.featuredImageId}/content`,
            altText: snap?.altText || row.featuredImageAlt || row.title,
            caption: snap ? (snap.caption || null) : (row.featuredImageCaption || null),
            imageCredit: snap ? (snap.imageCredit || null) : (row.featuredImageCredit || null),
          }
        })(),
        inlineImages: inlineMediaRows.map((im) => ({
          id: im.id,
          url: `/api/v1/content/media/${im.id}/content`,
          altText: im.altText,
          caption: im.caption || null,
          imageCredit: im.imageCredit || null,
          width: im.width,
          height: im.height,
        })),
        source: row.sourceName || row.sourceUrl ? { name: row.sourceName || null, url: row.sourceUrl || null } : null,
        tags,
        seo: {
          metaTitle: row.metaTitle || row.title,
          metaDescription: row.metaDescription || row.summary || '',
        },
        relatedArticles: relatedRows.map((rel) => ({
          id: rel.id,
          slug: rel.slug,
          contentType: rel.contentType,
          title: rel.title,
          summary: rel.summary,
          authorDisplayName: rel.authorDisplayName,
          readingTimeMinutes: rel.readingTimeMinutes,
          featuredImageUrl: rel.featuredImageId ? `/api/v1/content/media/${rel.featuredImageId}/content` : null,
          featuredImageAlt: rel.featuredImageAlt || rel.title,
          publishedAt: rel.publishedAt,
        })),
      }
    },
  }
}
