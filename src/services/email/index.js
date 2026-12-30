export { createEmailOutboxRepository } from './email-outbox.repository.js'
export { createTransactionalEmailService, isTransactionalEmailEnabled } from './email-outbox.service.js'
export { createTransactionalEmailWorker, getEmailWorkerConfig } from './email-worker.js'
export { renderBaseEmailLayout, renderTransactionalTemplate, isAllowedTemplateKey } from './email-templates.js'
export { classifySmtpError, getRetryDelayMs } from './email-retry-policy.js'
export {
  escapeHtml,
  normalizeAndValidateRecipientEmail,
  resolveTrustedAppUrl,
  resolveSafeCourierTrackingUrl,
  getTrustedAppBaseUrl,
} from './email-security.js'
