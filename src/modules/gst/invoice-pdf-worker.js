import { hasGstFoundationTables } from './gst.repository.js'
import { createInvoiceService } from './invoice.service.js'

export function createInvoicePdfRetryWorker({
  pool,
  storage = null,
  env = process.env,
  logger = console,
} = {}) {
  const enabled = String(env.INVOICE_PDF_RETRY_ENABLED ?? 'true') !== 'false'
  const intervalMs = Math.max(15_000, Number(env.INVOICE_PDF_RETRY_INTERVAL_MS || 60_000))
  const invoiceService = createInvoiceService(pool, { storage })

  let timer = null
  let running = false
  let stopped = false

  async function runOnce() {
    if (!enabled || stopped || running) return null
    running = true
    try {
      const ready = await hasGstFoundationTables(pool).catch(() => false)
      if (!ready) return { skipped: 'gst_tables_absent' }
      return await invoiceService.processPendingInvoicePdfs({ limit: 20 })
    } catch (err) {
      logger?.warn?.(JSON.stringify({ event: 'invoice_pdf_retry_worker_error', message: err?.message || 'worker_error' }))
      return null
    } finally {
      running = false
    }
  }

  return {
    start() {
      if (!enabled || timer) return
      stopped = false
      timer = setInterval(() => {
        runOnce().catch(() => {})
      }, intervalMs)
      if (typeof timer.unref === 'function') timer.unref()
    },
    async stop() {
      stopped = true
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    },
    runOnce,
  }
}
