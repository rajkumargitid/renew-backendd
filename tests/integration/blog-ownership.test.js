import { beforeEach, describe, expect, it, vi } from 'vitest'

const fakeConn = {}

const mockRepo = {
  withTransaction: vi.fn(async (fn) => fn(fakeConn)),
  getDashboardStats: vi.fn(),
  listPosts: vi.fn(),
  listEvents: vi.fn(),
  getPublicLandingTicker: vi.fn(),
  listCategories: vi.fn(),
  findCategoryById: vi.fn(),
  findCategoryBySlug: vi.fn(),
  createCategory: vi.fn(),
  updateCategory: vi.fn(),
  countPostsInCategory: vi.fn(),
  deleteCategory: vi.fn(),
  listMedia: vi.fn(),
  findMediaById: vi.fn(),
  findActiveMediaByIds: vi.fn(),
  createMedia: vi.fn(),
  updateMediaMetadata: vi.fn(),
  countMediaRevisionReferences: vi.fn(),
  softDeleteMedia: vi.fn(),
  getPostDetail: vi.fn(),
  findPostById: vi.fn(),
  findPostForUpdate: vi.fn(),
  findPostBySlug: vi.fn(),
  findRevisionById: vi.fn(),
  listRevisionsForPost: vi.fn(),
  createPost: vi.fn(),
  createRevision: vi.fn(),
  updatePostFields: vi.fn(),
  insertEvent: vi.fn(),
  listLandingNewsCandidates: vi.fn(),
  listPublishedPublicPosts: vi.fn(),
  findPublishedPublicPostBySlug: vi.fn(),
  listPublicTickerPosts: vi.fn(),
}

vi.mock('../../src/modules/blog-manager/blog.repository.js', () => ({
  createBlogRepository: () => mockRepo,
}))

vi.mock('../../src/modules/audit/audit.repository.js', () => ({
  recordAuditLog: vi.fn().mockResolvedValue(1),
}))

import { createBlogService } from '../../src/modules/blog-manager/blog.service.js'

const MANAGER_A = { id: 101, role: 'blog_manager', fullName: 'Manager A', email: 'a@example.com' }
const MANAGER_B = { id: 102, role: 'blog_manager', fullName: 'Manager B', email: 'b@example.com' }
const SUPER_ADMIN = { id: 1, role: 'admin', fullName: 'Super Admin', email: 'admin@example.com' }

const fakePool = {}

function makeRevision(id, title = 'Draft Title') {
  return {
    id,
    postId: 50,
    revisionNo: 1,
    title,
    headline: title,
    summary: 'Summary',
    contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Solar energy update.' }] }] },
    contentHtml: '<p>Solar energy update.</p>',
    plainText: 'Solar energy update.',
    readingTimeMinutes: 1,
    wordCount: 3,
    featuredImageId: null,
    featuredImageAlt: null,
    seoTitle: null,
    seoDescription: null,
  }
}

function makePostDetail(overrides = {}) {
  return {
    id: 50,
    slug: 'solar-grid-2026',
    contentType: 'news',
    status: 'draft',
    authorId: MANAGER_A.id,
    createdBy: MANAGER_A.id,
    authorName: 'Manager A',
    createdByName: 'Manager A',
    authorDisplayName: 'Editorial Desk',
    categoryId: 1,
    categoryName: 'Policy',
    categorySlug: 'policy',
    draftRevisionId: 500,
    publishedRevisionId: null,
    draftRevision: makeRevision(500, 'Draft Title'),
    publishedRevision: null,
    hasUnpublishedChanges: false,
    version: 1,
    deletedAt: null,
    ...overrides,
  }
}

describe('BLOG-003B Blog Manager Ownership Isolation & Super Admin Oversight', () => {
  let service

  beforeEach(() => {
    vi.clearAllMocks()
    mockRepo.withTransaction.mockImplementation(async (fn) => fn(fakeConn))
    service = createBlogService(fakePool, {})
  })

  it('scopes Blog Manager dashboard stats, recent activity, and ticker preview cleanly', async () => {
    mockRepo.getDashboardStats.mockResolvedValue({
      counts: { drafts: 0, published: 0, trending: 0, landingNews: 0 },
      recentlyUpdated: [],
    })
    mockRepo.listEvents.mockResolvedValue({ items: [], total: 0 })
    mockRepo.getPublicLandingTicker.mockResolvedValue({ trending: [], latest: [] })

    const res = await service.getDashboard(MANAGER_B)

    expect(mockRepo.getDashboardStats).toHaveBeenCalledWith(fakePool, { authorId: MANAGER_B.id })
    expect(mockRepo.listEvents).toHaveBeenCalledWith(
      fakePool,
      expect.objectContaining({ actorId: MANAGER_B.id, page: 1, pageSize: 10 }),
    )
    expect(res.stats).toEqual({ drafts: 0, published: 0, trending: 0, landingNews: 0 })
  })

  it('ignores forged authorId filters for Blog Manager and enforces own-or-published listing scope', async () => {
    mockRepo.listPosts.mockResolvedValue({ items: [], total: 0 })

    await service.listPosts(MANAGER_B, { authorId: MANAGER_A.id, status: 'published' })
    expect(mockRepo.listPosts).toHaveBeenCalledWith(
      fakePool,
      expect.objectContaining({
        status: 'published',
        onlyOwnOrPublishedForAuthorId: MANAGER_B.id,
      }),
    )
    expect(mockRepo.listPosts.mock.calls[0][1].authorId).toBeUndefined()

    await service.listPosts(MANAGER_B, { authorId: MANAGER_A.id, status: 'draft' })
    expect(mockRepo.listPosts).toHaveBeenLastCalledWith(
      fakePool,
      expect.objectContaining({
        status: 'draft',
        authorId: MANAGER_B.id,
      }),
    )
  })

  it('returns 404 when Blog Manager B tries to view, preview, edit, publish, unpublish, archive, delete, restore, place, or view history of Manager A private draft', async () => {
    const draftByA = makePostDetail({ status: 'draft', authorId: MANAGER_A.id })
    mockRepo.getPostDetail.mockResolvedValue(draftByA)
    mockRepo.findPostById.mockResolvedValue(draftByA)
    mockRepo.findPostForUpdate.mockResolvedValue(draftByA)

    await expect(service.getPostDetail(MANAGER_B, 50)).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.getPostPreview(MANAGER_B, 50)).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.getPostHistory(MANAGER_B, 50)).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.updatePost(MANAGER_B, 50, { version: 1, title: 'Hijack' })).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.publishPost(MANAGER_B, 50, { version: 1 })).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.unpublishPost(MANAGER_B, 50, { version: 1 })).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.archivePost(MANAGER_B, 50, { version: 1 })).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.softDeletePost(MANAGER_B, 50, { version: 1 })).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.restorePost(MANAGER_B, 50, { version: 1 })).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
    await expect(service.updatePostPlacement(MANAGER_B, 50, { version: 1, isTrending: true })).rejects.toMatchObject({ status: 404, code: 'post_not_found' })
  })

  it('allows Blog Manager B to read another manager published post in read-only mode without unpublished draft leakage', async () => {
    const publishedByA = makePostDetail({
      status: 'published',
      authorId: MANAGER_A.id,
      draftRevisionId: 501,
      publishedRevisionId: 500,
      draftRevision: makeRevision(501, 'Secret Unpublished Draft'),
      publishedRevision: makeRevision(500, 'Published Title'),
      hasUnpublishedChanges: true,
    })
    mockRepo.getPostDetail.mockResolvedValue(publishedByA)

    const detail = await service.getPostDetail(MANAGER_B, 50)

    expect(detail.isOwner).toBe(false)
    expect(detail.isReadOnly).toBe(true)
    expect(detail.draftRevisionId).toBeNull()
    expect(detail.draftRevision).toBeNull()
    expect(detail.hasUnpublishedChanges).toBe(false)
    expect(detail.authorName).toBeNull()
    expect(detail.createdBy).toBeNull()
    expect(detail.publishedRevision?.title).toBe('Published Title')
  })

  it('enforces media ownership (403) on metadata update and delete for non-uploader Blog Manager', async () => {
    mockRepo.findMediaById.mockResolvedValue({
      id: 77,
      uploadedBy: MANAGER_A.id,
      deletedAt: null,
    })

    await expect(service.updateMediaMetadata(MANAGER_B, 77, { altText: 'Hacked' })).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    })
    await expect(service.deleteMedia(MANAGER_B, 77)).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    })
  })

  it('preserves Super Admin global oversight across all authors and articles', async () => {
    mockRepo.listPosts.mockResolvedValue({ items: [], total: 0 })
    mockRepo.getPostDetail.mockResolvedValue(makePostDetail({ status: 'draft', authorId: MANAGER_A.id }))

    await service.listPosts(SUPER_ADMIN, { authorId: MANAGER_A.id })
    expect(mockRepo.listPosts).toHaveBeenCalledWith(
      fakePool,
      expect.objectContaining({
        authorId: MANAGER_A.id,
      }),
    )
    expect(mockRepo.listPosts.mock.calls[0][1].onlyOwnOrPublishedForAuthorId).toBeUndefined()

    const detail = await service.getPostDetail(SUPER_ADMIN, 50)
    expect(detail.isOwner).toBe(true)
    expect(detail.isReadOnly).toBe(false)
    expect(detail.createdByName).toBe('Manager A')
    expect(detail.draftRevision?.title).toBe('Draft Title')
  })
})
