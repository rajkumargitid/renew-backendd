const SINGLE_EMAIL_REGEX = /^[^\s@<>()[\]\\,;:"']+@[^\s@<>()[\]\\,;:"']+\.[^\s@<>()[\]\\,;:"']{2,}$/

function hasControlCharacters(value) {
  const str = String(value ?? '')
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

const FORBIDDEN_EVENT_OR_TEMPLATE_PATTERNS = [
  /otp/i,
  /password[_-]?reset/i,
  /verification[_-]?code/i,
]

const SENSITIVE_PAYLOAD_KEY_PATTERNS = [
  /^otp$/i,
  /otp[_-]?code/i,
  /reset[_-]?token/i,
  /password/i,
  /session[_-]?token/i,
  /access[_-]?token/i,
  /refresh[_-]?token/i,
  /private[_-]?key/i,
  /secret/i,
  /kyc[_-]?doc/i,
  /card[_-]?number/i,
  /^cvv$/i,
  /bank[_-]?account/i,
]

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function hasHeaderInjection(value) {
  return /[\r\n\0]/.test(String(value ?? ''))
}

export function assertNoHeaderInjection(value, fieldName = 'value') {
  if (hasHeaderInjection(value)) {
    const err = new Error(`Invalid ${fieldName}: control characters are not allowed.`)
    err.code = 'EMAIL_HEADER_INJECTION'
    err.status = 400
    throw err
  }
  return String(value ?? '')
}

export function normalizeAndValidateRecipientEmail(email) {
  const raw = String(email ?? '').trim()
  if (!raw || raw.length > 254 || hasHeaderInjection(raw) || hasControlCharacters(raw) || !SINGLE_EMAIL_REGEX.test(raw)) {
    const err = new Error('Invalid recipient email address.')
    err.code = 'INVALID_RECIPIENT'
    err.status = 400
    throw err
  }
  return raw.toLowerCase()
}

export function assertSafeTransactionalScope(eventType, templateKey) {
  const combined = `${String(eventType || '')} ${String(templateKey || '')}`
  for (const pattern of FORBIDDEN_EVENT_OR_TEMPLATE_PATTERNS) {
    if (pattern.test(combined)) {
      const err = new Error('OTPs and password reset tokens must not be queued in email_outbox.')
      err.code = 'SENSITIVE_EVENT_FORBIDDEN'
      err.status = 400
      throw err
    }
  }
}

export function assertNoSensitivePayloadKeys(payload, pathPrefix = '') {
  if (payload === null || payload === undefined) return
  if (Array.isArray(payload)) {
    payload.forEach((item, index) => assertNoSensitivePayloadKeys(item, `${pathPrefix}[${index}]`))
    return
  }
  if (typeof payload !== 'object') return

  for (const [key, val] of Object.entries(payload)) {
    const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key
    if (SENSITIVE_PAYLOAD_KEY_PATTERNS.some((pattern) => pattern.test(key))) {
      const err = new Error(`Sensitive payload key is not allowed in email_outbox: ${fullPath}`)
      err.code = 'SENSITIVE_PAYLOAD_FORBIDDEN'
      err.status = 400
      throw err
    }
    assertNoSensitivePayloadKeys(val, fullPath)
  }
}

export function getTrustedAppBaseUrl(env = process.env) {
  const candidate = String(env.APP_PUBLIC_URL || env.APP_ORIGIN || 'http://127.0.0.1:5173').trim()
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Unsupported protocol')
    }
    return parsed.origin
  } catch {
    return 'http://127.0.0.1:5173'
  }
}

export function resolveTrustedAppUrl(pathOrUrl, env = process.env) {
  const baseOrigin = getTrustedAppBaseUrl(env)
  const raw = String(pathOrUrl ?? '').trim()
  if (!raw) return baseOrigin

  if (raw.startsWith('/') && !raw.startsWith('//')) {
    return `${baseOrigin}${raw}`
  }

  try {
    const parsed = new URL(raw)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === baseOrigin) {
      return parsed.toString()
    }
  } catch {
    // Fall through to rejection
  }

  const err = new Error('Unsafe or untrusted CTA URL rejected.')
  err.code = 'UNSAFE_EMAIL_URL'
  err.status = 400
  throw err
}

const TRUSTED_COURIER_DOMAINS = [
  'delhivery.com',
  'bluedart.com',
  'dtdc.in',
  'ecomexpress.in',
  'xpressbees.com',
  'indiapost.gov.in',
  'shiprocket.co',
  'track.amazon.in',
  'fedex.com',
  'dhl.com',
]

export function isTrustedCourierHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase()
  if (!host) return false
  return TRUSTED_COURIER_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

export function resolveSafeCourierTrackingUrl(trackingUrl, orderId, env = process.env) {
  const fallbackUrl = resolveTrustedAppUrl(`/account/orders?orderId=${encodeURIComponent(String(orderId || ''))}`, env)
  const raw = String(trackingUrl ?? '').trim()
  if (!raw || hasHeaderInjection(raw)) return fallbackUrl

  if (raw.startsWith('/') && !raw.startsWith('//')) {
    return resolveTrustedAppUrl(raw, env)
  }

  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'https:' && isTrustedCourierHostname(parsed.hostname)) {
      return parsed.toString()
    }
  } catch {
    // Fall back to authenticated internal order tracking URL
  }
  return fallbackUrl
}
