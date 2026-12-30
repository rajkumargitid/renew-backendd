import { assertSafePositiveInt } from '../checkout/checkout.money.js'

const MAX_INVOICE_NUMBER_LEN = 16
const MAX_SEQUENCE_NUMBER = 999999
const PREFIX_REGEX = /^[A-Z0-9]{1,5}$/
const INVOICE_FORMAT_REGEX = /^[A-Z0-9]{1,5}\/\d{4}\/\d{5,6}$/

function createNumberingError(status, code, publicMessage, details) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  if (details) err.details = details
  return err
}

/**
 * Determines the Indian financial year (April 1 to March 31) in Asia/Kolkata timezone.
 * Example: 2026-04-01 IST -> FY 2026-27 (fyShort: '2627'); 2027-03-31 IST -> FY 2026-27.
 */
export function getIndianFinancialYear(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)

  const year = Number(parts.find((p) => p.type === 'year')?.value)
  const month = Number(parts.find((p) => p.type === 'month')?.value)

  if (!Number.isInteger(year) || !Number.isInteger(month)) {
    throw createNumberingError(500, 'fy_resolution_failed', 'Unable to determine Indian financial year.')
  }

  const startYear = month >= 4 ? year : year - 1
  const endYear = startYear + 1
  const fyShort = `${String(startYear).slice(-2)}${String(endYear).slice(-2)}`
  const fyLabel = `${startYear}-${String(endYear).slice(-2)}`

  return { startYear, endYear, fyShort, fyLabel }
}

export function validateSellerInvoicePrefix(rawPrefix) {
  const prefix = String(rawPrefix || '').trim().toUpperCase()
  if (!PREFIX_REGEX.test(prefix)) {
    throw createNumberingError(
      422,
      'invalid_invoice_prefix',
      'Approved invoice prefix must be 1 to 5 uppercase alphanumeric characters.',
    )
  }
  return prefix
}

export function formatInvoiceNumber({ prefix, fyShort, sequenceNo }) {
  const validPrefix = validateSellerInvoicePrefix(prefix)
  const seq = assertSafePositiveInt(Number(sequenceNo), 'sequenceNo')
  const padWidth = Math.min(6, MAX_INVOICE_NUMBER_LEN - validPrefix.length - fyShort.length - 2)
  const effectiveMaxSeq = Math.min(MAX_SEQUENCE_NUMBER, 10 ** padWidth - 1)
  if (seq > effectiveMaxSeq) {
    throw createNumberingError(
      409,
      'invoice_sequence_exhausted',
      `Invoice sequence capacity (${effectiveMaxSeq}) exhausted for series ${validPrefix}/${fyShort}.`,
    )
  }
  const formatted = `${validPrefix}/${fyShort}/${String(seq).padStart(padWidth, '0')}`
  if (formatted.length > MAX_INVOICE_NUMBER_LEN || !INVOICE_FORMAT_REGEX.test(formatted)) {
    throw createNumberingError(422, 'invalid_invoice_number_format', 'Formatted invoice number exceeds 16 characters or invalid format.')
  }
  return formatted
}

/**
 * Allocates the next sequential invoice or credit-note number inside an active transaction (`conn`).
 * Handles first-ever allocation concurrently without COUNT(*) + 1, locking the sequence row with FOR UPDATE.
 * A transaction rollback before commit leaves no allocated number committed.
 */
export async function allocateNextInvoiceNumber(
  conn,
  { sellerId, sellerGstin, documentType = 'tax_invoice', prefix, issuedAt = new Date() },
) {
  if (!conn) {
    throw createNumberingError(500, 'transaction_required', 'Invoice number allocation requires an active DB transaction.')
  }
  if (!['tax_invoice', 'credit_note'].includes(documentType)) {
    throw createNumberingError(422, 'invalid_document_type', 'Invalid sequence document type.')
  }
  const cleanGstin = String(sellerGstin || '').trim().toUpperCase()
  if (!cleanGstin) {
    throw createNumberingError(422, 'missing_supplier_gstin', 'Supplier GSTIN is required for invoice sequence allocation.')
  }

  const validPrefix = validateSellerInvoicePrefix(prefix)
  const fy = getIndianFinancialYear(issuedAt)

  // Ensure row exists safely under concurrency (INSERT IGNORE / ER_DUP_ENTRY safe) before FOR UPDATE lock.
  try {
    await conn.execute(
      `INSERT INTO invoice_sequences (seller_id, seller_gstin, document_type, financial_year, prefix, last_number)
       VALUES (?, ?, ?, ?, ?, 0)`,
      [sellerId, cleanGstin, documentType, fy.fyLabel, validPrefix],
    )
  } catch (err) {
    if (err?.code !== 'ER_DUP_ENTRY' && err?.errno !== 1062) {
      throw err
    }
  }

  const [[seqRow]] = await conn.query(
    `SELECT id, last_number AS lastNumber
     FROM invoice_sequences
     WHERE seller_id = ?
       AND seller_gstin = ?
       AND document_type = ?
       AND financial_year = ?
       AND prefix = ?
     FOR UPDATE`,
    [sellerId, cleanGstin, documentType, fy.fyLabel, validPrefix],
  )

  if (!seqRow) {
    throw createNumberingError(500, 'sequence_lock_failed', 'Unable to lock invoice sequence row.')
  }

  const nextNumber = Number(seqRow.lastNumber) + 1
  const invoiceNumber = formatInvoiceNumber({
    prefix: validPrefix,
    fyShort: fy.fyShort,
    sequenceNo: nextNumber,
  })

  await conn.execute(
    `UPDATE invoice_sequences
     SET last_number = ?
     WHERE id = ?`,
    [nextNumber, seqRow.id],
  )

  return {
    sequenceId: Number(seqRow.id),
    invoiceNumber,
    financialYear: fy.fyLabel,
    fyShort: fy.fyShort,
    prefix: validPrefix,
    sequenceNo: nextNumber,
    documentType,
  }
}
