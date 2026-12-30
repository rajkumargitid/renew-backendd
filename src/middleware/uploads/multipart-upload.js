import express from 'express'
import {
  MAX_BANNER_MULTI_FILES,
  MAX_BANNER_MULTI_TOTAL_BYTES,
  MAX_BANNER_UPLOAD_BYTES,
} from '../../modules/banners/banners.constants.js'
import { MAX_BLOG_MEDIA_BYTES, MAX_KYC_FILE_BYTES, MAX_PRODUCT_IMAGE_BYTES } from '../../services/storage/private-storage.js'

function createUploadError(status, code, publicMessage) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  return err
}

function parseMultipartBuffer(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '')
  if (!match) {
    throw createUploadError(400, 'invalid_multipart', 'Missing multipart boundary.')
  }
  const boundary = match[1] || match[2]
  const boundaryBuf = Buffer.from(`--${boundary}`)
  const fields = {}
  let file = null

  let pos = buffer.indexOf(boundaryBuf)
  if (pos === -1) throw createUploadError(400, 'invalid_multipart', 'Malformed multipart body.')

  while (pos !== -1) {
    const start = pos + boundaryBuf.length
    if (buffer.subarray(start, start + 2).equals(Buffer.from('--'))) break
    const partStart = buffer.subarray(start, start + 2).equals(Buffer.from('\r\n')) ? start + 2 : start
    const nextPos = buffer.indexOf(boundaryBuf, partStart)
    if (nextPos === -1) break

    let partEnd = nextPos
    if (buffer.subarray(partEnd - 2, partEnd).equals(Buffer.from('\r\n'))) {
      partEnd -= 2
    }

    const part = buffer.subarray(partStart, partEnd)
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'))
    if (headerEnd === -1) {
      pos = nextPos
      continue
    }

    const headerText = part.subarray(0, headerEnd).toString('utf8')
    const body = part.subarray(headerEnd + 4)

    const nameMatch = /name="([^"]+)"/i.exec(headerText)
    const filenameMatch = /filename="([^"]*)"/i.exec(headerText)
    const fieldName = nameMatch?.[1]

    if (fieldName && filenameMatch) {
      if (file) {
        throw createUploadError(400, 'too_many_files', 'Only one document file may be uploaded per request.')
      }
      const mimeMatch = /content-type:\s*([^\r\n;]+)/i.exec(headerText)
      file = {
        fieldName,
        originalFilename: filenameMatch[1] || 'document',
        declaredMimeType: mimeMatch?.[1]?.trim().toLowerCase() || 'application/octet-stream',
        buffer: body,
      }
    } else if (fieldName) {
      fields[fieldName] = body.toString('utf8').trim()
    }

    pos = nextPos
  }

  return { fields, file }
}

function singleFileMultipartUpload({ maxBytes, tooLargeMessage, missingMessage }) {
  const rawParser = express.raw({
    type: (req) => (req.headers['content-type'] || '').toLowerCase().startsWith('multipart/form-data'),
    limit: maxBytes + 64 * 1024,
  })

  return (req, res, next) => {
    rawParser(req, res, (err) => {
      if (err) {
        if (err.type === 'entity.too.large') {
          return next(createUploadError(413, 'file_too_large', tooLargeMessage))
        }
        return next(err)
      }
      if (!Buffer.isBuffer(req.body)) {
        return next(createUploadError(415, 'unsupported_media_type', 'Expected multipart/form-data upload.'))
      }
      try {
        const { fields, file } = parseMultipartBuffer(req.body, req.headers['content-type'])
        if (!file || file.buffer.length === 0) {
          return next(createUploadError(422, 'missing_file', missingMessage))
        }
        if (file.buffer.length > maxBytes) {
          return next(createUploadError(413, 'file_too_large', tooLargeMessage))
        }
        req.uploadedDocument = file
        req.body = fields
        return next()
      } catch (parseErr) {
        return next(parseErr)
      }
    })
  }
}

export function kycMultipartUpload() {
  return singleFileMultipartUpload({
    maxBytes: MAX_KYC_FILE_BYTES,
    tooLargeMessage: 'Document must not exceed 2 MB.',
    missingMessage: 'Please select a document file to upload.',
  })
}

export function productImageMultipartUpload() {
  return singleFileMultipartUpload({
    maxBytes: MAX_PRODUCT_IMAGE_BYTES,
    tooLargeMessage: 'Product image must not exceed 1.5 MB.',
    missingMessage: 'Please select an image file to upload.',
  })
}

export function blogMediaMultipartUpload() {
  return singleFileMultipartUpload({
    maxBytes: MAX_BLOG_MEDIA_BYTES,
    tooLargeMessage: 'Blog media image must not exceed 2 MB.',
    missingMessage: 'Please select an image file to upload.',
  })
}

function parseMultiMultipartBuffer(buffer, contentType, { maxFiles, maxBytesPerFile }) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '')
  if (!match) {
    throw createUploadError(400, 'invalid_multipart', 'Missing multipart boundary.')
  }
  const boundary = match[1] || match[2]
  const boundaryBuf = Buffer.from(`--${boundary}`)
  const fields = {}
  const files = []

  let pos = buffer.indexOf(boundaryBuf)
  if (pos === -1) throw createUploadError(400, 'invalid_multipart', 'Malformed multipart body.')

  while (pos !== -1) {
    const start = pos + boundaryBuf.length
    if (buffer.subarray(start, start + 2).equals(Buffer.from('--'))) break
    const partStart = buffer.subarray(start, start + 2).equals(Buffer.from('\r\n')) ? start + 2 : start
    const nextPos = buffer.indexOf(boundaryBuf, partStart)
    if (nextPos === -1) break

    let partEnd = nextPos
    if (buffer.subarray(partEnd - 2, partEnd).equals(Buffer.from('\r\n'))) {
      partEnd -= 2
    }

    const part = buffer.subarray(partStart, partEnd)
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'))
    if (headerEnd === -1) {
      pos = nextPos
      continue
    }

    const headerText = part.subarray(0, headerEnd).toString('utf8')
    const body = part.subarray(headerEnd + 4)

    const nameMatch = /name="([^"]+)"/i.exec(headerText)
    const filenameMatch = /filename="([^"]*)"/i.exec(headerText)
    const fieldName = nameMatch?.[1]

    if (fieldName && filenameMatch) {
      if (files.length >= maxFiles) {
        throw createUploadError(400, 'too_many_files', `At most ${maxFiles} banner images may be uploaded per request.`)
      }
      if (body.length > maxBytesPerFile) {
        throw createUploadError(413, 'file_too_large', 'Each banner image must not exceed 10 MB.')
      }
      const mimeMatch = /content-type:\s*([^\r\n;]+)/i.exec(headerText)
      files.push({
        fieldName,
        originalFilename: filenameMatch[1] || 'banner',
        declaredMimeType: mimeMatch?.[1]?.trim().toLowerCase() || 'application/octet-stream',
        buffer: body,
      })
    } else if (fieldName) {
      fields[fieldName] = body.toString('utf8').trim()
    }

    pos = nextPos
  }

  return { fields, files }
}

export function sellerLogoMultipartUpload() {
  return singleFileMultipartUpload({
    maxBytes: 512 * 1024,
    tooLargeMessage: 'Seller logo must not exceed 512 KB.',
    missingMessage: 'Please select a PNG or JPEG logo image to upload.',
  })
}

export function bannerSingleMultipartUpload() {
  return singleFileMultipartUpload({
    maxBytes: MAX_BANNER_UPLOAD_BYTES,
    tooLargeMessage: 'Banner image must not exceed 10 MB.',
    missingMessage: 'Please select a banner image file to upload.',
  })
}

export function bannerMultiMultipartUpload() {
  const rawParser = express.raw({
    type: (req) => (req.headers['content-type'] || '').toLowerCase().startsWith('multipart/form-data'),
    limit: MAX_BANNER_MULTI_TOTAL_BYTES,
  })

  return (req, res, next) => {
    rawParser(req, res, (err) => {
      if (err) {
        if (err.type === 'entity.too.large') {
          return next(createUploadError(413, 'file_too_large', 'Total banner upload size must not exceed 32 MB.'))
        }
        return next(err)
      }
      if (!Buffer.isBuffer(req.body)) {
        return next(createUploadError(415, 'unsupported_media_type', 'Expected multipart/form-data upload.'))
      }
      try {
        const { fields, files } = parseMultiMultipartBuffer(req.body, req.headers['content-type'], {
          maxFiles: MAX_BANNER_MULTI_FILES,
          maxBytesPerFile: MAX_BANNER_UPLOAD_BYTES,
        })
        const nonEmpty = files.filter((f) => f.buffer.length > 0)
        if (nonEmpty.length === 0) {
          return next(createUploadError(422, 'missing_file', 'Please select at least one non-empty banner image to upload.'))
        }
        req.uploadedBanners = nonEmpty
        req.body = fields
        return next()
      } catch (parseErr) {
        return next(parseErr)
      }
    })
  }
}
