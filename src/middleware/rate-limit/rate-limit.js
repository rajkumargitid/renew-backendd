import { ipKeyGenerator, rateLimit } from 'express-rate-limit'

export function createAuthRateLimiter({ maxRequests = 25, windowMs = 15 * 60_000 } = {}) {
  return rateLimit({
    windowMs,
    limit: maxRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    handler: (req, res) => res.status(429).json({
      success: false,
      error: { code: 'auth_rate_limited', message: 'Too many authentication attempts. Try again later.' },
      meta: { requestId: req.id },
    }),
  })
}

export function createOtpRateLimiter({ maxRequests = 10, windowMs = 15 * 60_000 } = {}) {
  return rateLimit({
    windowMs,
    limit: maxRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    keyGenerator: (req) => {
      const ip = ipKeyGenerator(req.ip || '127.0.0.1')
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
      return email ? `${ip}:${email}` : ip
    },
    handler: (req, res) => res.status(429).json({
      success: false,
      error: { code: 'otp_rate_limited', message: 'Too many verification attempts. Try again later.' },
      meta: { requestId: req.id },
    }),
  })
}

export function createReviewWriteRateLimiter({ maxRequests = 10, windowMs = 60 * 60_000, skipInTest = true } = {}) {
  return rateLimit({
    windowMs,
    limit: maxRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => skipInTest && process.env.NODE_ENV === 'test',
    keyGenerator: (req) => (req.auth?.user?.id ? `user:${req.auth.user.id}` : ipKeyGenerator(req.ip || '127.0.0.1')),
    handler: (req, res) => res.status(429).json({
      success: false,
      error: { code: 'review_rate_limited', message: 'Too many review submissions. Try again later.' },
      meta: { requestId: req.id },
    }),
  })
}
