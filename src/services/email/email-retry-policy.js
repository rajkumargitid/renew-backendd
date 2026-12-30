const RETRY_DELAYS_MS = [
  60 * 1000,       // 1 minute
  5 * 60 * 1000,   // 5 minutes
  15 * 60 * 1000,  // 15 minutes
  60 * 60 * 1000,  // 60 minutes
]

const PERMANENT_ERROR_CODES = new Set([
  'INVALID_TEMPLATE_KEY',
  'INVALID_RECIPIENT',
  'EMAIL_HEADER_INJECTION',
  'UNSAFE_EMAIL_URL',
  'TEMPLATE_RENDER_ERROR',
  'SENSITIVE_EVENT_FORBIDDEN',
  'SENSITIVE_PAYLOAD_FORBIDDEN',
  'EAUTH',
])

const TEMPORARY_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ESOCKET',
  'ENOTFOUND',
  'EPIPE',
  'EHOSTUNREACH',
])

export function getRetryDelayMs(attemptNumber) {
  const idx = Math.max(0, Math.min(RETRY_DELAYS_MS.length - 1, Number(attemptNumber || 1) - 1))
  return RETRY_DELAYS_MS[idx]
}

export function classifySmtpError(err) {
  const rawCode = String(err?.code || '').trim().toUpperCase()
  const responseCode = Number(err?.responseCode || 0)

  if (PERMANENT_ERROR_CODES.has(rawCode)) {
    return {
      permanent: true,
      errorCode: rawCode.slice(0, 80),
    }
  }

  if (responseCode >= 500 && responseCode < 600) {
    return {
      permanent: true,
      errorCode: `SMTP_${responseCode}`,
    }
  }

  if (responseCode >= 400 && responseCode < 500) {
    return {
      permanent: false,
      errorCode: `SMTP_${responseCode}`,
    }
  }

  if (TEMPORARY_NETWORK_CODES.has(rawCode)) {
    return {
      permanent: false,
      errorCode: `SMTP_${rawCode}`.slice(0, 80),
    }
  }

  return {
    permanent: false,
    errorCode: rawCode ? `SMTP_${rawCode}`.slice(0, 80) : 'SMTP_TRANSIENT_ERROR',
  }
}
