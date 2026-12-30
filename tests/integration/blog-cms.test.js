import { describe, expect, it } from 'vitest'
import { RESERVED_BLOG_SLUGS } from '../../src/modules/blog-manager/blog.validators.js'
import { validateAndDecodeBlogMedia } from '../../src/modules/blog-manager/blog-media.policy.js'

describe('Phase 6.2 Blog CMS validators and media policy', () => {
  it('reserves route-conflicting slugs', () => {
    expect(RESERVED_BLOG_SLUGS.has('ticker')).toBe(true)
    expect(RESERVED_BLOG_SLUGS.has('trending')).toBe(true)
    expect(RESERVED_BLOG_SLUGS.has('featured')).toBe(true)
  })

  it('rejects non-image payloads in validateAndDecodeBlogMedia', async () => {
    await expect(validateAndDecodeBlogMedia(Buffer.from('not-an-image'))).rejects.toMatchObject({
      status: 422,
      code: 'unsupported_image_format',
    })
  })
})
