import nodemailer from 'nodemailer'

const OTP_EXPIRY_MINUTES = 10

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Reads SMTP configuration from environment variables.
 * Note: When using Gmail (smtp.gmail.com, port 587, STARTTLS via requireTLS),
 * MAIL_FROM must use the same email address as SMTP_USER.
 */
export function getMailConfig(env = process.env) {
  const host = String(env.SMTP_HOST || '').trim()
  const port = Number(env.SMTP_PORT || 587)
  const user = String(env.SMTP_USER || '').trim()
  const pass = String(env.SMTP_PASS || '').trim()
  const from = String(env.MAIL_FROM || '').trim()
  const configured = Boolean(host && user && pass && from && Number.isInteger(port) && port > 0)

  return {
    configured,
    host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    user,
    pass,
    from,
  }
}

export function createMailTransporter(env = process.env) {
  const cfg = getMailConfig(env)
  if (!cfg.configured) return null
  const connectionTimeout = Math.max(1000, Number(env.SMTP_CONNECTION_TIMEOUT_MS || 10_000))
  const greetingTimeout = Math.max(1000, Number(env.SMTP_GREETING_TIMEOUT_MS || 10_000))
  const socketTimeout = Math.max(1000, Number(env.SMTP_SOCKET_TIMEOUT_MS || 15_000))
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.requireTLS,
    connectionTimeout,
    greetingTimeout,
    socketTimeout,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
  })
}

export function buildOtpEmailTemplate({ purpose, code, fullName = 'Customer' }) {
  const safeName = escapeHtml(fullName || 'Customer')
  const safeCode = escapeHtml(code)
  const isVerify = purpose === 'email_verify'

  const subject = isVerify
    ? 'Your Green Hour Energy email verification code'
    : 'Your Green Hour Energy password reset code'

  const headline = isVerify
    ? 'Verify your email address'
    : 'Reset your account password'

  const intro = isVerify
    ? 'Use the verification code below to confirm your email address on Green Hour Energy.'
    : 'Use the security code below to continue resetting your Green Hour Energy password.'

  const text = [
    `Hello ${fullName || 'Customer'},`,
    '',
    intro,
    '',
    `Code: ${code}`,
    `This code expires in ${OTP_EXPIRY_MINUTES} minutes.`,
    '',
    'If you did not request this, you can safely ignore this email.',
    '— Green Hour Energy',
  ].join('\n')

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f4f7f6;font-family:Segoe UI,Arial,sans-serif;color:#172b2a;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d9e5e2;border-radius:12px;padding:28px;">
      <p style="margin:0 0 8px;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#0f766e;">Green Hour Energy</p>
      <h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;color:#102a28;">${headline}</h1>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${safeName},</p>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#334e4c;">${intro}</p>
      <div style="margin:0 0 18px;padding:16px;border-radius:10px;background:#f0fdfa;border:1px solid #99f6e4;text-align:center;">
        <span style="font-size:28px;font-weight:700;letter-spacing:0.25em;color:#0f766e;">${safeCode}</span>
      </div>
      <p style="margin:0 0 16px;font-size:13px;color:#475569;">This code is valid for <strong>${OTP_EXPIRY_MINUTES} minutes</strong> and can only be used once.</p>
      <p style="margin:0;font-size:12px;color:#64748b;">If you did not request this email, no action is required.</p>
    </div>
  </body>
</html>`

  return { subject, text, html }
}

export function createMailService({ env = process.env, logger = console, transporter = null } = {}) {
  const cfg = getMailConfig(env)
  const activeTransporter = transporter ?? (cfg.configured ? createMailTransporter(env) : null)

  return {
    isConfigured() {
      return Boolean(activeTransporter && cfg.from)
    },

    async verifyStartup() {
      if (!activeTransporter) {
        logger.info?.(JSON.stringify({ event: 'mail_transport_unconfigured', environment: env.NODE_ENV || 'development' }))
        return false
      }
      try {
        await activeTransporter.verify()
        logger.info?.(JSON.stringify({ event: 'mail_transport_verified', host: cfg.host, port: cfg.port }))
        return true
      } catch (err) {
        logger.error?.(JSON.stringify({ event: 'mail_transport_verify_failed', host: cfg.host, port: cfg.port, error: err?.message || 'verify_failed' }))
        return false
      }
    },

    async sendOtpEmail({ to, fullName, purpose, code }) {
      const template = buildOtpEmailTemplate({ purpose, code, fullName })

      if (!activeTransporter) {
        if (env.NODE_ENV === 'development') {
          logger.info?.(JSON.stringify({ event: 'mail_dev_otp', purpose, to, code }))
        } else {
          logger.warn?.(JSON.stringify({ event: 'mail_not_configured_otp_skipped', purpose, to }))
        }
        return { delivered: false, devLogged: env.NODE_ENV === 'development' }
      }

      try {
        await activeTransporter.sendMail({
          from: cfg.from,
          to,
          subject: template.subject,
          text: template.text,
          html: template.html,
        })
        return { delivered: true }
      } catch (err) {
        logger.error?.(JSON.stringify({ event: 'mail_send_failed', purpose, to, error: err?.message || 'send_failed' }))
        return { delivered: false }
      }
    },

    async sendRawMail({ to, subject, text, html }) {
      if (!activeTransporter || !cfg.from) {
        const err = new Error('SMTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and MAIL_FROM.')
        err.code = 'SMTP_NOT_CONFIGURED'
        throw err
      }
      return activeTransporter.sendMail({
        from: cfg.from,
        to,
        subject,
        text,
        html,
      })
    },

    async sendTestEmail(to) {
      if (!activeTransporter) {
        throw new Error('SMTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and MAIL_FROM.')
      }
      return activeTransporter.sendMail({
        from: cfg.from,
        to,
        subject: 'Green Hour Energy SMTP Configuration Test',
        text: 'This is a test email from the Green Hour Energy backend mail service.',
        html: '<p>This is a test email from the <strong>Green Hour Energy</strong> backend mail service.</p>',
      })
    },
  }
}

export async function verifyMailTransportOnStartup({ env = process.env, logger = console } = {}) {
  const service = createMailService({ env, logger })
  return service.verifyStartup()
}
