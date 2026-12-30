export function safeLogger(logger = console) {
  return (req, res, next) => {
    const startedAt = Date.now()
    res.on('finish', () => {
      const durationMs = Date.now() - startedAt
      logger.info(JSON.stringify({
        requestId: req.id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs,
        ...(durationMs >= 500 ? { slowRequest: true } : {}),
      }))
    })
    next()
  }
}
