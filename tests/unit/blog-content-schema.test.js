import { describe, expect, it } from 'vitest'
import { validateAndAnalyzeStructuredContent } from '../../src/modules/blog-manager/blog-content.schema.js'

describe('blog-content.schema', () => {
  it('sanitizes valid structured content, extracts inline mediaIds, and computes word count', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Solar Policy Update' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Read more at ', marks: [{ type: 'bold' }] },
            {
              type: 'text',
              text: 'MNRE',
              marks: [{ type: 'link', attrs: { href: 'https://mnre.gov.in' } }],
            },
          ],
        },
        { type: 'image', attrs: { mediaId: 42, alt: 'Rooftop solar array', caption: '10kW install' } },
      ],
    }

    const result = validateAndAnalyzeStructuredContent(doc)
    expect(result.wordCount).toBe(7)
    expect(result.readingTimeMinutes).toBe(1)
    expect(result.inlineMediaIds).toEqual([42])
    expect(result.doc.content[1].content[1].marks[0].attrs.rel).toBe('noopener noreferrer nofollow')
  })

  it('rejects unsafe javascript: links and unsupported node types', () => {
    expect(() =>
      validateAndAnalyzeStructuredContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Click', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }],
          },
        ],
      }),
    ).toThrow(/http:\/\/, https:\/\//i)

    expect(() =>
      validateAndAnalyzeStructuredContent({
        type: 'doc',
        content: [{ type: 'script', content: [] }],
      }),
    ).toThrow(/unsupported content block type/i)
  })
})
