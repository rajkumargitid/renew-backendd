import dotenv from 'dotenv'
import { fileURLToPath } from 'node:url'
import { createMailService } from '../src/services/mail.service.js'

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) })

const recipient = String(process.argv[2] || '').trim()
if (!recipient || !recipient.includes('@')) {
  console.error('Usage: npm run mail:test -- <recipient@example.com>')
  process.exit(1)
}

const mailService = createMailService({ env: process.env, logger: console })

try {
  const info = await mailService.sendTestEmail(recipient)
  console.info(JSON.stringify({ event: 'test_mail_sent', to: recipient, messageId: info?.messageId || null }))
} catch (err) {
  console.error(JSON.stringify({ event: 'test_mail_failed', to: recipient, error: err?.message || 'send_failed' }))
  process.exit(1)
}
