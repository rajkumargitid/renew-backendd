export function requirePasswordChanged(req, res, next) {
  if (req.auth?.user?.mustChangePassword) {
    return res.status(403).json({
      success: false,
      error: {
        code: 'password_change_required',
        message: 'You must change your temporary password before accessing this resource.',
      },
      meta: { requestId: req.id },
    })
  }
  return next()
}
