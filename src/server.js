import dotenv from 'dotenv'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import { createPool } from './config/database.js'
import { readEnv } from './config/env.js'
import { runDeploymentSeedIfEnabled } from './db/deployment-seed.js'
import { assertOtpPepperConfigured } from './modules/auth/otp.js'
import { createTransactionalEmailWorker } from './services/email/index.js'
import { createInvoicePdfRetryWorker } from './modules/gst/invoice-pdf-worker.js'
import { createMailService } from './services/mail.service.js'
import { createPrivateStorage } from './services/storage/private-storage.js'

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) })

const config = readEnv()
assertOtpPepperConfigured(process.env)
const storage = createPrivateStorage()
await storage.assertReady({ requireConfiguredInProduction: config.NODE_ENV === 'production' })

const host = config.HOST || (config.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1')
const pool = createPool(config)
await pool.query('SELECT 1')
const mailService = createMailService({ env: process.env, logger: console })
await mailService.verifyStartup()
await runDeploymentSeedIfEnabled({ pool, storage })
const emailWorker = createTransactionalEmailWorker({
  pool,
  mailService,
  env: process.env,
  logger: console,
})
emailWorker.start()
const invoicePdfWorker = createInvoicePdfRetryWorker({
  pool,
  storage,
  env: process.env,
  logger: console,
})
invoicePdfWorker.start()
const server = createServer(createApp({ pool, storage }))
let shuttingDown = false

server.listen(config.PORT, host, () => {
  console.info(JSON.stringify({ event: 'server_started', host, port: config.PORT, environment: config.NODE_ENV }))
})

function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.info(JSON.stringify({ event: 'server_shutdown', signal }))
  const timeout = setTimeout(() => process.exit(1), 10_000)
  timeout.unref()
  server.close(async () => {
    await invoicePdfWorker.stop().catch(() => {})
    await emailWorker.stop().catch(() => {})
    await pool.end()
    clearTimeout(timeout)
    process.exit(0)
  })
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
