const STAFF_EXEMPT_ROLES = new Set(['admin', 'image_verifier', 'blog_manager'])

export function requireVerifiedEmail(req, res, next) {
  const user = req.auth?.user
  if (!user) {
    return res.status(401).json({
      success: false,
      error: { code: 'unauthenticated', message: 'Authentication is required.' },
      meta: { requestId: req.id },
    })
  }

  if (STAFF_EXEMPT_ROLES.has(user.role)) {
    return next()
  }

  if (!user.emailVerifiedAt) {
    return res.status(403).json({
      success: false,
      error: {
        code: 'email_not_verified',
        message: 'Verify your email address before continuing.',
      },
      meta: { requestId: req.id },
    })
  }

  return next()
}
