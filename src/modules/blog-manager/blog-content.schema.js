import { z } from 'zod'

export const MAX_CONTENT_JSON_BYTES = 120_000
export const MAX_CONTENT_DEPTH = 12
export const MAX_CONTENT_NODES = 2_000

const ALLOWED_BLOCK_TYPES = new Set([
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'blockquote',
  'image',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
  'horizontalRule',
  'text',
])

const ALLOWED_MARK_TYPES = new Set(['bold', 'italic', 'underline', 'link'])

function createContentError(publicMessage, fieldErrors = null) {
  const err = new Error(publicMessage)
  err.status = 422
  err.code = 'invalid_article_content'
  err.publicMessage = publicMessage
  if (fieldErrors) err.fieldErrors = fieldErrors
  return err
}

export function isSafeHttpOrRelativeUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) return false
  if (value.startsWith('/')) {
    return !value.startsWith('//') && !/[\s<>"'`]/.test(value)
  }
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function sanitizeMarks(marks) {
  if (marks === undefined) return undefined
  if (!Array.isArray(marks) || marks.length > 6) {
    throw createContentError('Invalid text formatting marks.')
  }
  const clean = []
  for (const mark of marks) {
    if (!mark || typeof mark !== 'object' || Array.isArray(mark)) {
      throw createContentError('Invalid formatting mark object.')
    }
    if (!ALLOWED_MARK_TYPES.has(mark.type)) {
      throw createContentError(`Unsupported formatting mark "${String(mark.type)}".`)
    }
    if (mark.type === 'link') {
      const href = mark.attrs?.href
      if (!isSafeHttpOrRelativeUrl(href)) {
        throw createContentError('Links must use http://, https://, or a safe relative path.')
      }
      clean.push({
        type: 'link',
        attrs: {
          href: String(href).trim().slice(0, 500),
          target: '_blank',
          rel: 'noopener noreferrer nofollow',
        },
      })
    } else {
      clean.push({ type: mark.type })
    }
  }
  return clean
}

function sanitizeNode(node, depth, state) {
  if (depth > MAX_CONTENT_DEPTH) {
    throw createContentError(`Article content exceeds maximum nesting depth (${MAX_CONTENT_DEPTH}).`)
  }
  state.nodeCount += 1
  if (state.nodeCount > MAX_CONTENT_NODES) {
    throw createContentError(`Article content exceeds maximum node count (${MAX_CONTENT_NODES}).`)
  }
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw createContentError('Invalid content node.')
  }
  if (!ALLOWED_BLOCK_TYPES.has(node.type)) {
    throw createContentError(`Unsupported content block type "${String(node.type)}".`)
  }

  if (node.type === 'text') {
    if (typeof node.text !== 'string') {
      throw createContentError('Text node must contain a string.')
    }
    const text = node.text
    const words = text.trim() ? text.trim().split(/\s+/).filter(Boolean).length : 0
    state.wordCount += words
    const marks = sanitizeMarks(node.marks)
    return marks?.length ? { type: 'text', text, marks } : { type: 'text', text }
  }

  if (node.type === 'horizontalRule') {
    return { type: 'horizontalRule' }
  }

  if (node.type === 'image') {
    const mediaId = Number(node.attrs?.mediaId)
    if (!Number.isInteger(mediaId) || mediaId <= 0) {
      throw createContentError('Inline image node must reference a valid mediaId.')
    }
    const alt = String(node.attrs?.alt || '').trim()
    if (!alt || alt.length > 255) {
      throw createContentError('Inline image node requires alt text (1-255 chars).')
    }
    const caption = node.attrs?.caption ? String(node.attrs.caption).trim().slice(0, 500) : ''
    state.inlineMediaIds.add(mediaId)
    return {
      type: 'image',
      attrs: {
        mediaId,
        alt,
        ...(caption ? { caption } : {}),
      },
    }
  }

  const out = { type: node.type }
  if (node.type === 'heading') {
    const level = Number(node.attrs?.level || 2)
    if (![1, 2, 3, 4].includes(level)) {
      throw createContentError('Heading level must be between 1 and 4.')
    }
    out.attrs = { level }
  }

  if (node.content !== undefined) {
    if (!Array.isArray(node.content)) {
      throw createContentError(`Node "${node.type}" content must be an array.`)
    }
    out.content = node.content.map((child) => sanitizeNode(child, depth + 1, state))
  } else {
    out.content = []
  }

  return out
}

export const defaultEmptyDoc = Object.freeze({
  type: 'doc',
  content: [{ type: 'paragraph', content: [] }],
})

export function validateAndAnalyzeStructuredContent(rawDoc) {
  if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc) || rawDoc.type !== 'doc') {
    throw createContentError('Article content must be a valid structured document object.')
  }
  const jsonBytes = Buffer.byteLength(JSON.stringify(rawDoc), 'utf8')
  if (jsonBytes > MAX_CONTENT_JSON_BYTES) {
    throw createContentError(`Article content exceeds maximum size (${MAX_CONTENT_JSON_BYTES} bytes).`)
  }
  if (!Array.isArray(rawDoc.content)) {
    throw createContentError('Document root must contain a content array.')
  }

  const state = {
    nodeCount: 0,
    wordCount: 0,
    inlineMediaIds: new Set(),
  }

  const sanitizedContent = rawDoc.content.map((child) => sanitizeNode(child, 1, state))
  const sanitizedDoc = { type: 'doc', content: sanitizedContent }
  const readingTimeMinutes = Math.max(1, Math.ceil(state.wordCount / 200))

  return {
    doc: sanitizedDoc,
    wordCount: state.wordCount,
    readingTimeMinutes,
    inlineMediaIds: [...state.inlineMediaIds],
  }
}

export const structuredContentInputSchema = z.custom((val) => val && typeof val === 'object' && !Array.isArray(val) && val.type === 'doc', {
  message: 'structuredContent must be a valid document object with type "doc".',
})
