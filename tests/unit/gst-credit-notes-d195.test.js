import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import cookieParser from 'cookie-parser'
import express from 'express'
import { PDFParse } from 'pdf-parse'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { splitSqlStatements } from '../../src/db/migration-lib.js'
import { errorHandler } from '../../src/middleware/error-handler.js'
import { hashSessionToken, SESSION_COOKIE_NAME } from '../../src/modules/auth/session.js'
import { clearCreditNoteSchemaCache } from '../../src/modules/gst/credit-note.repository.js'
import {
  allocateLargestRemainder,
  computeCreditNoteAmounts,
  createCreditNoteService,
} from '../../src/modules/gst/credit-note.service.js'
import { createGstRouter } from '../../src/modules/gst/gst.routes.js'
import { paiseToIndianWords, renderCreditNotePdfBuffer } from '../../src/modules/gst/invoice-pdf.service.js'
import { createPrivateStorage } from '../../src/services/storage/private-storage.js'

// FICTIONAL TEST FIXTURES ONLY
describe('D19.5 GST Credit Note Core', () => {
  it('fails closed with 503 gst_credit_notes_unavailable when 030 schema is absent or flag is disabled', async () => {
    clearCreditNoteSchemaCache()
    const no030Svc = createCreditNoteService({
      query: vi.fn(async () => [[{ cnt: 0 }]]),
    })
    await expect(
      no030Svc.requestCreditNoteAdjustment({ user: { id: 1, role: 'admin' } }, {}),
    ).rejects.toMatchObject({ status: 503, code: 'gst_credit_notes_unavailable' })

    clearCreditNoteSchemaCache()
    const disabledSvc = createCreditNoteService({
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('information_schema.TABLES')) return [[{ cnt: 3 }]]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 3 }]]
        if (s.includes("setting_key = 'gst.credit_notes_enabled'")) return [[{ val: false }]]
        return [[]]
      }),
    })
    await expect(
      disabledSvc.requestCreditNoteAdjustment({ user: { id: 1, role: 'admin' } }, {}),
    ).rejects.toMatchObject({ status: 503, code: 'gst_credit_notes_unavailable' })
  })

  it('computes largest-remainder allocations, multiple partial notes with exact final residual, and prevents over-crediting', () => {
    expect(allocateLargestRemainder(100, [1, 1, 1])).toEqual([34, 33, 33])

    const invoice = {
      id: 10,
      shippingTaxablePaise: 10000,
      shippingTaxPaise: 1800,
    }
    const items = [
      {
        id: 101,
        quantity: 3,
        taxableValuePaise: 10000,
        cgstPaise: 250,
        sgstPaise: 250,
        utgstPaise: 0,
        igstPaise: 0,
        lineTotalPaise: 10500,
      },
    ]

    // Partial 1: qty 1 of 3
    const p1 = computeCreditNoteAmounts({
      invoice,
      items,
      lineRequests: [{ invoiceItemId: 101, quantity: 1 }],
    })
    expect(p1.lines[0].taxableValuePaise).toBe(3333)
    expect(p1.lines[0].cgstPaise).toBe(83)
    expect(p1.lines[0].sgstPaise).toBe(83)
    expect(p1.lines[0].lineTotalPaise).toBe(3499)

    // Partial 2 (final remaining qty 2 of 3): takes exact residual so cumulative sum == original 10500
    const p2 = computeCreditNoteAmounts({
      invoice,
      items,
      priorItemSums: [{ invoiceItemId: 101, ...p1.lines[0] }],
      lineRequests: [{ invoiceItemId: 101, quantity: 2 }],
      includeRemainingShipping: true,
    })
    expect(p1.lines[0].taxableValuePaise + p2.lines[0].taxableValuePaise).toBe(10000)
    expect(p1.lines[0].cgstPaise + p2.lines[0].cgstPaise).toBe(250)
    expect(p1.lines[0].sgstPaise + p2.lines[0].sgstPaise).toBe(250)
    expect(p1.lines[0].lineTotalPaise + p2.lines[0].lineTotalPaise).toBe(10500)
    expect(p2.shippingTaxablePaise).toBe(10000)
    expect(p2.shippingTaxPaise).toBe(1800)

    // Over-credit attempt after full credit -> 409 over_credit_blocked
    expect(() =>
      computeCreditNoteAmounts({
        invoice,
        items,
        priorItemSums: [{ invoiceItemId: 101, quantity: 3, taxableValuePaise: 10000, cgstPaise: 250, sgstPaise: 250, utgstPaise: 0, igstPaise: 0, lineTotalPaise: 10500 }],
        lineRequests: [{ invoiceItemId: 101, quantity: 1 }],
      }),
    ).toThrowError(/exceeds remaining/i)
  })

  it('enforces eligibility, refund states, goodwill exclusion, maker-checker, statutory warning, idempotency, and notification resilience', async () => {
    clearCreditNoteSchemaCache()
    let refundStatus = 'pending'
    let refundAmount = 1050000
    let seqLast = 0
    const adjustments = new Map()
    const creditNotesByEvent = new Map()
    const events = []
    let nextAdjId = 1
    let nextCnId = 1

    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim()
        if (s.includes('information_schema.TABLES')) return [[{ cnt: 3 }]]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 3 }]]
        if (s.includes("setting_key = 'gst.credit_notes_enabled'")) return [[{ val: true }]]
        if (s.includes("setting_key = 'gst.credit_note_statutory_days'")) return [[{ val: 30 }]]
        if (s.includes('SELECT i.id, i.seller_order_id AS sellerOrderId FROM invoices i')) {
          return Number(params[0]) === 901 ? [[{ id: 901, sellerOrderId: 601 }]] : [[]]
        }
        if (s.includes('FROM seller_orders so')) {
          return [[{ id: 601, orderId: 501, sellerId: 11, suborderNo: 'AW-501-S11', suborderStatus: 'delivered', buyerId: 77, orderNo: 'AW-501', paymentState: 'paid', creditNotePrefix: 'CN', invoicePrefix: 'GH' }]]
        }
        if (s.includes('FROM invoices WHERE id = ?')) {
          return [[{
            id: 901, orderId: 501, sellerOrderId: 601, sellerId: 11, buyerId: 77,
            supplierGstin: '27AAPFU0939F1ZV', financialYear: '2026-27', invoiceNumber: 'GH/2627/000001',
            invoiceStatus: 'issued', supplyType: 'intra_state', placeOfSupplyStateCode: '27',
            taxableValuePaise: 1000000, cgstPaise: 25000, sgstPaise: 25000, utgstPaise: 0, igstPaise: 0,
            shippingTaxablePaise: 0, shippingTaxPaise: 0, discountPaise: 0, totalTaxPaise: 50000, grandTotalPaise: 1050000,
            issuedAt: '2025-01-01T00:00:00.000Z',
          }]]
        }
        if (s.includes('FROM invoice_items WHERE invoice_id = ?')) {
          return [[{ id: 101, quantity: 1, taxableValuePaise: 1000000, gstRateBps: 500, cgstPaise: 25000, sgstPaise: 25000, utgstPaise: 0, igstPaise: 0, lineTotalPaise: 1050000 }]]
        }
        if (s.includes('FROM credit_note_items cni')) return [[]]
        if (s.includes('SUM(shipping_taxable_paise)')) return [[{ shippingTaxablePaise: 0, shippingTaxPaise: 0, discountPaise: 0 }]]
        if (s.includes('FROM refunds WHERE id = ?')) {
          return [[{ id: 88, orderId: 501, sellerOrderId: 601, amountPaise: refundAmount, refundType: 'full', status: refundStatus }]]
        }
        if (s.includes('SUM(grand_total_paise)')) return [[{ totalCreditedPaise: 0 }]]
        if (s.includes('FROM credit_notes WHERE idempotency_event_id')) {
          const found = creditNotesByEvent.get(params[0])
          return [found ? [found] : []]
        }
        if (s.includes('FROM credit_note_adjustments WHERE id = ?')) {
          const found = adjustments.get(Number(params[0]))
          return [found ? [{ ...found, lineAllocations: JSON.stringify(found.lineAllocations) }] : []]
        }
        if (s.includes('FROM invoice_sequences')) return [[{ id: 1, lastNumber: seqLast }]]
        if (s.includes('FROM credit_notes cn') && s.includes('WHERE cn.id = ?')) {
          const found = [...creditNotesByEvent.values()].find((c) => c.id === Number(params[0]))
          return [found ? [found] : []]
        }
        if (s.includes('FROM credit_note_items WHERE credit_note_id')) return [[]]
        if (s.includes('INSERT INTO notifications')) throw new Error('Simulated notification failure')
        return [[]]
      }),
      execute: vi.fn(async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim()
        if (s.includes('INSERT INTO credit_note_adjustments')) {
          const id = nextAdjId++
          adjustments.set(id, {
            id,
            invoiceId: params[0],
            sellerOrderId: params[1],
            sellerId: params[2],
            refundId: params[3],
            adjustmentType: params[4],
            reasonCode: params[5],
            reasonNote: params[6],
            commercialRefundPaise: params[7],
            computedCreditPaise: params[8],
            shippingTaxablePaise: params[9],
            shippingTaxPaise: params[10],
            discountPaise: params[11],
            lineAllocations: JSON.parse(params[12]),
            status: params[13],
            requestedBy: params[14],
            approvedBy: null,
            statutoryDeadlineWarning: Boolean(params[15]),
          })
          return [{ insertId: id, affectedRows: 1 }]
        }
        if (s.includes('UPDATE credit_note_adjustments SET status = ?')) {
          const adj = adjustments.get(Number(params[params.length - 1]))
          if (adj) {
            adj.status = params[0]
            adj.approvedBy = params[1]
          }
        } else if (s.includes('UPDATE invoice_sequences')) {
          seqLast = params[0]
        } else if (s.includes('INSERT INTO credit_notes')) {
          const id = nextCnId++
          const cn = {
            id,
            invoiceId: params[0],
            sellerOrderId: params[1],
            refundId: params[2],
            adjustmentId: params[3],
            idempotencyEventId: params[4],
            sellerId: params[5],
            creditNoteNumber: params[8],
            financialYear: params[7],
            status: 'issued',
            grandTotalPaise: params[20],
            commercialRefundPaise: params[21],
          }
          creditNotesByEvent.set(params[4], cn)
          return [{ insertId: id, affectedRows: 1 }]
        } else if (s.includes('UPDATE credit_note_adjustments SET status = \'issued\'')) {
          const adj = adjustments.get(Number(params[1]))
          if (adj) {
            adj.status = 'issued'
            adj.creditNoteId = params[0]
          }
        } else if (s.includes('INSERT INTO invoice_events')) {
          events.push(params[3])
        }
        return [{ affectedRows: 1 }]
      }),
    }
    const pool = { getConnection: vi.fn(async () => conn), query: conn.query }
    const svc = createCreditNoteService(pool)

    const sellerAuth = { user: { id: 100, role: 'seller' }, sellerProfile: { id: 11 } }
    const otherSellerAuth = { user: { id: 101, role: 'seller' }, sellerProfile: { id: 12 } }
    const adminAuth = { user: { id: 1, role: 'admin' } }

    // Cross-seller denied with 404
    await expect(
      svc.requestCreditNoteAdjustment(otherSellerAuth, {
        invoiceId: 901,
        adjustmentType: 'return',
        reasonCode: 'BUYER_RETURN',
        lineAllocations: [{ invoiceItemId: 101, quantity: 1 }],
      }),
    ).rejects.toMatchObject({ status: 404, code: 'invoice_not_found' })

    // Goodwill without explicit adjustment note rejected
    await expect(
      svc.requestCreditNoteAdjustment(sellerAuth, {
        invoiceId: 901,
        refundCategory: 'goodwill',
        adjustmentType: 'return',
        reasonCode: 'GOODWILL',
        lineAllocations: [{ invoiceItemId: 101, quantity: 1 }],
      }),
    ).rejects.toMatchObject({ status: 422, code: 'non_tax_refund_excluded' })

    // Non-processed refund rejected
    await expect(
      svc.requestCreditNoteAdjustment(sellerAuth, {
        invoiceId: 901,
        refundId: 88,
        adjustmentType: 'return',
        reasonCode: 'BUYER_RETURN',
        lineAllocations: [{ invoiceItemId: 101, quantity: 1 }],
      }),
    ).rejects.toMatchObject({ status: 409, code: 'refund_not_processed' })

    // Processed refund with mismatched full amount -> flagged review_required
    refundStatus = 'processed'
    refundAmount = 900000
    const mismatchAdj = await svc.requestCreditNoteAdjustment(sellerAuth, {
      invoiceId: 901,
      refundId: 88,
      adjustmentType: 'return',
      reasonCode: 'BUYER_RETURN',
      lineAllocations: [{ invoiceItemId: 101, quantity: 1 }],
    })
    expect(mismatchAdj.status).toBe('review_required')
    expect(mismatchAdj.statutoryDeadlineWarning).toBe(true)

    // Matching processed refund -> requested, approved by admin (different from seller requester), issued once
    refundAmount = 1050000
    const reqAdj = await svc.requestCreditNoteAdjustment(sellerAuth, {
      invoiceId: 901,
      refundId: 88,
      adjustmentType: 'return',
      reasonCode: 'BUYER_RETURN',
      lineAllocations: [{ invoiceItemId: 101, quantity: 1 }],
    })
    expect(reqAdj.status).toBe('requested')

    // Seller cannot self-issue
    await expect(
      svc.issueCreditNote(sellerAuth, reqAdj.adjustmentId, { idempotencyEventId: 'evt-refund-88' }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    // Admin approves
    await svc.reviewCreditNoteAdjustment(1, reqAdj.adjustmentId, { decision: 'approved' })

    // Admin issues (even though post-commit notification throws, issuance succeeds)
    const issued = await svc.issueCreditNote(adminAuth, reqAdj.adjustmentId, { idempotencyEventId: 'evt-refund-88' })
    expect(issued.idempotentReplay).toBe(false)
    expect(issued.creditNote.creditNoteNumber).toMatch(/^CN\/\d{4}\/000001$/)
    expect(issued.creditNote.creditNoteNumber.length).toBeLessThanOrEqual(16)

    // Duplicate refund event returns same credit note idempotently without allocating another number
    const replay = await svc.issueCreditNote(adminAuth, reqAdj.adjustmentId, { idempotencyEventId: 'evt-refund-88' })
    expect(replay.idempotentReplay).toBe(true)
    expect(replay.creditNote.creditNoteNumber).toBe(issued.creditNote.creditNoteNumber)
    expect(events).toContain('credit_note.issued')
  })

  it('parses migration 030 SQL cleanly and verifies 030 rollback guard', async () => {
    const mig030 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/030_gst_credit_notes_core.sql'), 'utf8')
    const stmts = splitSqlStatements(mig030)
    expect(stmts.length).toBeGreaterThanOrEqual(5)
    expect(mig030).toContain('credit_note_adjustments')
    expect(mig030).toContain('gst.credit_notes_enabled')
    expect(mig030).toContain('gst.credit_note_statutory_days')
    expect(mig030).toContain('pdf_sha256')
    expect(mig030).toContain('pdf_claim_token')
    expect(mig030).toContain('pdf_retry_count')

    const rb030 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/rollbacks/030_gst_credit_notes_core.down.sql'), 'utf8')
    expect(rb030).toContain('Rollback 030 blocked')
    expect(rb030).toContain('DROP TABLE IF EXISTS credit_note_adjustments')
    expect(rb030).toContain('pdf_sha256')
  })

  it('blocks silent approval of review_required adjustments without explicit resolution note', async () => {
    clearCreditNoteSchemaCache()
    const pool = {
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('information_schema.TABLES')) return [[{ cnt: 3 }]]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 3 }]]
        if (s.includes("setting_key = 'gst.credit_notes_enabled'")) return [[{ val: true }]]
        if (s.includes('FROM credit_note_adjustments')) {
          return [[{ id: 55, invoiceId: 77, status: 'review_required', requestedBy: 10, lineAllocations: '[]' }]]
        }
        return [[]]
      }),
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        query: (...args) => pool.query(...args),
        execute: vi.fn(async () => [{ affectedRows: 1 }]),
      }),
    }
    const svc = createCreditNoteService(pool)

    await expect(
      svc.reviewCreditNoteAdjustment(1, 55, { decision: 'approved', reviewNote: 'short' }),
    ).rejects.toMatchObject({ status: 422, code: 'discrepancy_resolution_note_required' })

    const ok = await svc.reviewCreditNoteAdjustment(1, 55, {
      decision: 'approved',
      reviewNote: 'Verified commercial refund difference against bank settlement.',
    })
    expect(ok).toEqual({ adjustmentId: 55, status: 'approved' })
  })

  it('generates 3 offline SAMPLE - NOT VALID credit note PDFs and verifies extracted text & numbers', async () => {
    const samplesDir = path.resolve(process.cwd(), '../docs/samples')
    await fs.mkdir(samplesDir, { recursive: true })

    const baseSnapshots = {
      supplierSnapshot: {
        legalName: 'Fictional Solar Works Pvt Ltd',
        storeName: 'Fictional Solar Works',
        gstin: '27AAAAA0000A1Z5',
        gstStateCode: '27',
        authorizedSignatoryName: 'R. Deshmukh',
        registeredAddress: {
          line1: 'Plot 10, Fictional Industrial Area, MIDC',
          city: 'Pune',
          state: 'Maharashtra',
          pincode: '411001',
        },
      },
      buyerBillingSnapshot: {
        billingType: 'b2b',
        businessLegalName: 'Fictional Buyer Enterprises Pvt Ltd',
        buyerGstin: '29BBBBB1111B2Z6',
        addressLine1: '42 Fictional Residency Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560001',
      },
    }

    const scenarios = [
      {
        filename: 'credit-note-sample-full-refund.pdf',
        creditNote: {
          creditNoteNumber: 'CN/2026/000001',
          issuedAt: '2026-12-20T10:30:00.000Z',
          financialYear: '2026-27',
          originalInvoiceNumber: 'GHE/2026/000101',
          originalInvoiceIssuedAt: '2026-12-10T09:00:00.000Z',
          supplierGstin: '27AAAAA0000A1Z5',
          supplyType: 'inter_state',
          placeOfSupplyStateCode: '29',
          reason: 'Full order cancellation after invoice issuance (FICTIONAL TEST FIXTURE)',
          taxableValuePaise: 505000,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 90000,
          shippingTaxablePaise: 5000,
          shippingTaxPaise: 900,
          totalTaxPaise: 90900,
          grandTotalPaise: 595900,
          ...baseSnapshots,
          items: [
            {
              invoiceItemId: 1,
              titleSnapshot: 'Fictional 5kW Solar Hybrid Inverter',
              hsnSacCode: '850440',
              uqc: 'NOS',
              gstRateBps: 1800,
              quantity: 1,
              taxableValuePaise: 500000,
              cgstPaise: 0,
              sgstPaise: 0,
              utgstPaise: 0,
              igstPaise: 90000,
              lineTotalPaise: 590000,
            },
          ],
        },
        expectedSnippets: ['SAMPLE - NOT VALID', 'CN/2026/000001', 'GHE/2026/000101', '5,959.00', '5,050.00', '900.00', '909.00', 'Inter-State'],
      },
      {
        filename: 'credit-note-sample-partial-refund.pdf',
        creditNote: {
          creditNoteNumber: 'CN/2026/000002',
          issuedAt: '2026-12-21T11:00:00.000Z',
          financialYear: '2026-27',
          originalInvoiceNumber: 'GHE/2026/000102',
          originalInvoiceIssuedAt: '2026-12-11T09:00:00.000Z',
          supplierGstin: '27AAAAA0000A1Z5',
          supplyType: 'intra_state',
          placeOfSupplyStateCode: '27',
          reason: 'Partial price correction on solar battery pack (FICTIONAL TEST FIXTURE)',
          taxableValuePaise: 200000,
          cgstPaise: 18000,
          sgstPaise: 18000,
          utgstPaise: 0,
          igstPaise: 0,
          shippingTaxablePaise: 0,
          shippingTaxPaise: 0,
          totalTaxPaise: 36000,
          grandTotalPaise: 236000,
          supplierSnapshot: baseSnapshots.supplierSnapshot,
          buyerBillingSnapshot: {
            billingType: 'b2c',
            recipientName: 'Fictional Retail Customer',
            addressLine1: '15 Fictional Link Road',
            city: 'Pune',
            state: 'Maharashtra',
            pincode: '411004',
          },
          items: [
            {
              invoiceItemId: 2,
              titleSnapshot: 'Fictional 48V Lithium Solar Battery',
              hsnSacCode: '850760',
              uqc: 'NOS',
              gstRateBps: 1800,
              quantity: 1,
              taxableValuePaise: 200000,
              cgstPaise: 18000,
              sgstPaise: 18000,
              utgstPaise: 0,
              igstPaise: 0,
              lineTotalPaise: 236000,
            },
          ],
        },
        expectedSnippets: ['SAMPLE - NOT VALID', 'CN/2026/000002', 'GHE/2026/000102', '2,360.00', '180.00', '360.00'],
      },
      {
        filename: 'credit-note-sample-multi-item-partial-return.pdf',
        creditNote: {
          creditNoteNumber: 'CN/2026/000003',
          issuedAt: '2026-12-22T14:15:00.000Z',
          financialYear: '2026-27',
          originalInvoiceNumber: 'GHE/2026/000103',
          originalInvoiceIssuedAt: '2026-12-12T10:00:00.000Z',
          supplierGstin: '27AAAAA0000A1Z5',
          supplyType: 'inter_state',
          placeOfSupplyStateCode: '29',
          reason: 'Multi-item partial return (2 panels + 1 charge controller, FICTIONAL TEST FIXTURE)',
          taxableValuePaise: 352500,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 51000,
          shippingTaxablePaise: 2500,
          shippingTaxPaise: 450,
          totalTaxPaise: 51450,
          grandTotalPaise: 403950,
          ...baseSnapshots,
          items: [
            {
              invoiceItemId: 31,
              titleSnapshot: 'Fictional 540W Mono PERC Solar Panel',
              hsnSacCode: '854143',
              uqc: 'NOS',
              gstRateBps: 1200,
              quantity: 2,
              taxableValuePaise: 200000,
              cgstPaise: 0,
              sgstPaise: 0,
              utgstPaise: 0,
              igstPaise: 24000,
              lineTotalPaise: 224000,
            },
            {
              invoiceItemId: 32,
              titleSnapshot: 'Fictional 60A MPPT Charge Controller',
              hsnSacCode: '850440',
              uqc: 'NOS',
              gstRateBps: 1800,
              quantity: 1,
              taxableValuePaise: 150000,
              cgstPaise: 0,
              sgstPaise: 0,
              utgstPaise: 0,
              igstPaise: 27000,
              lineTotalPaise: 177000,
            },
          ],
        },
        expectedSnippets: ['SAMPLE - NOT VALID', 'CN/2026/000003', 'GHE/2026/000103', '4,039.50', '514.50', '854143', '850440'],
      },
    ]

    for (const s of scenarios) {
      const { buffer, sha256 } = await renderCreditNotePdfBuffer(s.creditNote, { isSample: true })
      expect(buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-')
      expect(sha256).toMatch(/^[0-9a-f]{64}$/)

      const outPath = path.join(samplesDir, s.filename)
      await fs.writeFile(outPath, buffer)

      const parser = new PDFParse({ data: buffer })
      const parsed = await parser.getText()
      await parser.destroy()
      const text = parsed.text || ''
      for (const snippet of s.expectedSnippets) {
        expect(text).toContain(snippet)
      }
      expect(text).toContain(paiseToIndianWords(s.creditNote.grandTotalPaise))
      expect(text).not.toContain('storage/')
    }
  })

  it('rejects client-supplied tax amounts on adjustment requests with 422', async () => {
    clearCreditNoteSchemaCache()
    const reqPool = {
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('information_schema.TABLES')) return [[{ cnt: 3 }]]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 3 }]]
        if (s.includes("setting_key = 'gst.credit_notes_enabled'")) return [[{ val: true }]]
        return [[]]
      }),
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        query: (...args) => reqPool.query(...args),
        execute: (...args) => reqPool.query(...args),
      }),
    }
    const svc = createCreditNoteService(reqPool)

    await expect(
      svc.requestCreditNoteAdjustment(
        { user: { id: 1, role: 'admin' } },
        { invoiceId: 77, adjustmentType: 'return', reasonCode: 'CUSTOMER_RETURN', items: [{ invoiceItemId: 501, quantity: 1 }], cgstPaise: 999 },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'client_tax_amount_forbidden' })

    await expect(
      svc.requestCreditNoteAdjustment(
        { user: { id: 1, role: 'admin' } },
        { invoiceId: 77, adjustmentType: 'return', reasonCode: 'CUSTOMER_RETURN', items: [{ invoiceItemId: 501, quantity: 1, gstRateBps: 500 }] },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'client_tax_amount_forbidden' })
  })

  it('stores encrypted credit note PDFs, detects SHA-256 mismatch (500), enforces stale claim (409) and retry cap (409)', async () => {
    clearCreditNoteSchemaCache()
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cn-pdf-test-'))
    const storage = createPrivateStorage({
      baseDir: tmpDir,
      encryptionKeyHex: crypto.randomBytes(32).toString('hex'),
    })

    const cnState = {
      id: 900,
      invoiceId: 77,
      orderId: 300,
      sellerOrderId: 400,
      buyerId: 55,
      sellerId: 22,
      creditNoteNumber: 'CN/2026/000099',
      financialYear: '2026-27',
      status: 'issued',
      issuedAt: '2026-12-22T12:00:00.000Z',
      originalInvoiceNumber: 'GHE/2026/000199',
      originalInvoiceIssuedAt: '2026-12-10T12:00:00.000Z',
      supplierGstin: '27AAAAA0000A1Z5',
      supplyType: 'inter_state',
      placeOfSupplyStateCode: '29',
      reason: 'FICTIONAL TEST FIXTURE',
      taxableValuePaise: 10000,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 1800,
      shippingTaxablePaise: 0,
      shippingTaxPaise: 0,
      totalTaxPaise: 1800,
      grandTotalPaise: 11800,
      supplierSnapshot: { legalName: 'Fictional Seller', gstin: '27AAAAA0000A1Z5', stateCode: '27', registeredAddress: 'Pune' },
      buyerBillingSnapshot: { buyerName: 'Fictional Buyer', billingAddress: 'Bengaluru', stateCode: '29' },
      items: [
        {
          invoiceItemId: 501,
          titleSnapshot: 'Fictional Panel',
          hsnSacCode: '854143',
          uqc: 'NOS',
          gstRateBps: 1800,
          quantity: 1,
          taxableValuePaise: 10000,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 1800,
          lineTotalPaise: 11800,
        },
      ],
      pdfStatus: 'not_generated',
      pdfObjectKey: null,
      pdfSha256: null,
      pdfTemplateVersion: null,
      pdfGeneratedAt: null,
      pdfRetryCount: 0,
      pdfLastError: null,
      pdfClaimToken: null,
    }

    let forceStaleClaim = false
    const pool = {
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes('information_schema.TABLES')) return [[{ cnt: 3 }]]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 3 }]]
        if (s.includes("setting_key = 'gst.credit_notes_enabled'")) return [[{ val: true }]]
        if (s.includes('FROM credit_notes cn') && s.includes('pdf_object_key AS pdfObjectKey')) {
          return [[{
            id: cnState.id,
            invoiceId: cnState.invoiceId,
            orderId: cnState.orderId,
            sellerId: cnState.sellerId,
            buyerId: cnState.buyerId,
            creditNoteNumber: cnState.creditNoteNumber,
            status: cnState.status,
            pdfStatus: cnState.pdfStatus,
            pdfObjectKey: cnState.pdfObjectKey,
            pdfSha256: cnState.pdfSha256,
            pdfRetryCount: cnState.pdfRetryCount,
          }]]
        }
        if (s.includes('FROM credit_notes cn') && s.includes('INNER JOIN invoices i')) {
          return [[{
            ...cnState,
            supplierSnapshot: JSON.stringify(cnState.supplierSnapshot),
            buyerBillingSnapshot: JSON.stringify(cnState.buyerBillingSnapshot),
          }]]
        }
        if (s.includes('FROM credit_note_items cni')) {
          return [cnState.items.map((it, idx) => ({ id: idx + 1, ...it }))]
        }
        if (s.includes("SET pdf_status = 'pending'")) {
          cnState.pdfStatus = 'pending'
          cnState.pdfClaimToken = params[0]
          return [{ affectedRows: 1 }]
        }
        if (s.includes("SET pdf_status = 'generated'") && s.includes('pdf_claim_token = ?')) {
          if (forceStaleClaim) return [{ affectedRows: 0 }]
          cnState.pdfStatus = 'generated'
          cnState.pdfObjectKey = params[0]
          cnState.pdfSha256 = params[1]
          cnState.pdfTemplateVersion = params[2]
          cnState.pdfGeneratedAt = params[3]
          cnState.pdfClaimToken = null
          return [{ affectedRows: 1 }]
        }
        return [{ insertId: 1, affectedRows: 1 }]
      }),
      execute: (...args) => pool.query(...args),
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        query: (...args) => pool.query(...args),
        execute: (...args) => pool.query(...args),
      }),
    }

    try {
      const svc = createCreditNoteService(pool, { storage })
      const gen = await svc.generateCreditNotePdf(cnState.id, { actorId: 1 })
      expect(gen.pdfStatus).toBe('generated')
      expect(cnState.pdfObjectKey).toBeTruthy()

      const dl = await svc.getBuyerCreditNotePdf(55, cnState.id)
      expect(dl.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-')

      // Integrity mismatch -> 500 pdf_integrity_mismatch
      const realSha = cnState.pdfSha256
      cnState.pdfSha256 = '0'.repeat(64)
      await expect(svc.getBuyerCreditNotePdf(55, cnState.id)).rejects.toMatchObject({
        status: 500,
        code: 'pdf_integrity_mismatch',
      })
      cnState.pdfSha256 = realSha

      // Stale lease claim -> 409 stale_pdf_claim
      cnState.pdfStatus = 'failed'
      cnState.pdfObjectKey = null
      forceStaleClaim = true
      await expect(svc.generateCreditNotePdf(cnState.id, { actorId: 1, retry: true })).rejects.toMatchObject({
        status: 409,
        code: 'stale_pdf_claim',
      })
      forceStaleClaim = false

      // Retry cap reached -> 409 pdf_retry_cap_reached
      cnState.pdfRetryCount = 5
      await expect(
        svc.sellerRetryCreditNotePdf({ user: { id: 10 }, sellerProfile: { id: 22 } }, cnState.id),
      ).rejects.toMatchObject({ status: 409, code: 'pdf_retry_cap_reached' })
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('enforces HTTP ownership matrix, security headers, per-user rate limits across IPs, and admin audit logs', async () => {
    clearCreditNoteSchemaCache()
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cn-http-test-'))
    const storage = createPrivateStorage({
      baseDir: tmpDir,
      encryptionKeyHex: crypto.randomBytes(32).toString('hex'),
    })

    const tokens = {
      buyer1: 'a'.repeat(64),
      buyer2: 'b'.repeat(64),
      seller1: 'c'.repeat(64),
      seller2: 'd'.repeat(64),
      admin1: 'e'.repeat(64),
    }
    const sessionsByHash = new Map([
      [hashSessionToken(tokens.buyer1), { sessionId: 1, userId: 55, email: 'b1@example.test', fullName: 'Buyer One', phone: null, role: 'buyer', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0 }],
      [hashSessionToken(tokens.buyer2), { sessionId: 2, userId: 56, email: 'b2@example.test', fullName: 'Buyer Two', phone: null, role: 'buyer', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0 }],
      [hashSessionToken(tokens.seller1), { sessionId: 3, userId: 10, email: 's1@example.test', fullName: 'Seller One', phone: null, role: 'seller', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0, sellerProfileId: 22, storeName: 'Seller 1 Store' }],
      [hashSessionToken(tokens.seller2), { sessionId: 4, userId: 11, email: 's2@example.test', fullName: 'Seller Two', phone: null, role: 'seller', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0, sellerProfileId: 23, storeName: 'Seller 2 Store' }],
      [hashSessionToken(tokens.admin1), { sessionId: 5, userId: 1, email: 'a1@example.test', fullName: 'Admin One', phone: null, role: 'admin', userStatus: 'active', emailVerifiedAt: '2026-01-01', mustChangePassword: 0 }],
    ])

    const samplePdf = await renderCreditNotePdfBuffer({
      creditNoteNumber: 'CN/2026/000777',
      issuedAt: '2026-12-22T12:00:00.000Z',
      financialYear: '2026-27',
      originalInvoiceNumber: 'GHE/2026/000777',
      originalInvoiceIssuedAt: '2026-12-10T12:00:00.000Z',
      supplierGstin: '27AAAAA0000A1Z5',
      supplyType: 'inter_state',
      placeOfSupplyStateCode: '29',
      reason: 'FICTIONAL TEST FIXTURE',
      taxableValuePaise: 10000,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 1800,
      shippingTaxablePaise: 0,
      shippingTaxPaise: 0,
      totalTaxPaise: 1800,
      grandTotalPaise: 11800,
      supplierSnapshot: { legalName: 'Fictional Seller', gstin: '27AAAAA0000A1Z5', stateCode: '27', registeredAddress: 'Pune' },
      buyerBillingSnapshot: { buyerName: 'Fictional Buyer', billingAddress: 'Bengaluru', stateCode: '29' },
      items: [{ invoiceItemId: 1, titleSnapshot: 'Fictional Panel', hsnSacCode: '854143', uqc: 'NOS', gstRateBps: 1800, quantity: 1, taxableValuePaise: 10000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 1800, lineTotalPaise: 11800 }],
    })
    const saved = await storage.saveByPurpose({ purpose: 'invoice', entityId: 300, buffer: samplePdf.buffer, ext: 'pdf' })

    const auditActions = []
    const httpPool = {
      query: vi.fn(async (sql, params = []) => {
        const s = String(sql)
        if (s.includes('FROM sessions s')) {
          const row = sessionsByHash.get(params[0])
          return [row ? [row] : []]
        }
        if (s.includes('UPDATE sessions')) return [{ affectedRows: 1 }]
        if (s.includes('information_schema.TABLES')) return [[{ cnt: 3 }]]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 3 }]]
        if (s.includes("setting_key = 'gst.credit_notes_enabled'")) return [[{ val: true }]]
        if (s.includes('INSERT INTO audit_logs')) {
          auditActions.push(params[1])
          return [{ insertId: auditActions.length }]
        }
        if (s.includes('FROM credit_notes cn') && s.includes('pdf_object_key AS pdfObjectKey')) {
          if (Number(params[0]) !== 777) return [[]]
          return [[{
            id: 777,
            invoiceId: 77,
            orderId: 300,
            sellerId: 22,
            buyerId: 55,
            creditNoteNumber: 'CN/2026/000777',
            status: 'issued',
            pdfStatus: 'generated',
            pdfObjectKey: saved.objectKey,
            pdfSha256: samplePdf.sha256,
            pdfRetryCount: 0,
          }]]
        }
        if (s.includes('FROM credit_notes cn') && s.includes('INNER JOIN invoices i')) {
          if (Number(params[0]) !== 777) return [[]]
          return [[{
            id: 777,
            invoiceId: 77,
            orderId: 300,
            sellerOrderId: 400,
            buyerId: 55,
            sellerId: 22,
            creditNoteNumber: 'CN/2026/000777',
            financialYear: '2026-27',
            status: 'issued',
            issuedAt: '2026-12-22T12:00:00.000Z',
            originalInvoiceNumber: 'GHE/2026/000777',
            originalInvoiceIssuedAt: '2026-12-10T12:00:00.000Z',
            supplierGstin: '27AAAAA0000A1Z5',
            supplyType: 'inter_state',
            placeOfSupplyStateCode: '29',
            reason: 'FICTIONAL TEST FIXTURE',
            taxableValuePaise: 10000,
            cgstPaise: 0,
            sgstPaise: 0,
            utgstPaise: 0,
            igstPaise: 1800,
            shippingTaxablePaise: 0,
            shippingTaxPaise: 0,
            totalTaxPaise: 1800,
            grandTotalPaise: 11800,
            supplierSnapshot: '{}',
            buyerBillingSnapshot: '{}',
            pdfStatus: 'generated',
            pdfSha256: samplePdf.sha256,
            pdfTemplateVersion: 'd19-4-v1',
            pdfGeneratedAt: '2026-12-22T12:01:00.000Z',
            pdfRetryCount: 0,
            pdfLastError: null,
          }]]
        }
        if (s.includes('FROM credit_note_items cni')) return [[]]
        return [[]]
      }),
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        query: (...args) => httpPool.query(...args),
        execute: (...args) => httpPool.query(...args),
      }),
    }
    httpPool.execute = (...args) => httpPool.query(...args)

    // Also ensure createPrivateStorage used inside createCreditNoteService(httpPool) reads from tmpDir
    const prevStorageEnv = process.env.PRIVATE_STORAGE_DIR
    const prevKeyEnv = process.env.PRIVATE_DOCUMENT_ENCRYPTION_KEY
    process.env.PRIVATE_STORAGE_DIR = tmpDir
    process.env.PRIVATE_DOCUMENT_ENCRYPTION_KEY = storage.encryptionKeyHex || crypto.randomBytes(32).toString('hex')
    // Wait: storage created above generated a random key; re-save using env key so service's default storage can decrypt it
    const envKey = crypto.randomBytes(32).toString('hex')
    process.env.PRIVATE_DOCUMENT_ENCRYPTION_KEY = envKey
    const envStorage = createPrivateStorage({ baseDir: tmpDir, encryptionKeyHex: envKey })
    const savedForRouter = await envStorage.saveByPurpose({ purpose: 'invoice', entityId: 300, buffer: samplePdf.buffer, ext: 'pdf' })
    // Update mock objectKey to match envStorage
    const origQuery = httpPool.query
    httpPool.query = vi.fn(async (sql, params = []) => {
      const res = await origQuery(sql, params)
      if (Array.isArray(res?.[0]) && res[0][0]?.pdfObjectKey) {
        res[0][0].pdfObjectKey = savedForRouter.objectKey
      }
      return res
    })

    const app = express()
    app.set('trust proxy', 1)
    app.use(cookieParser())
    app.use(express.json())
    app.use('/api/v1/gst', createGstRouter(httpPool))
    app.use(errorHandler)

    try {
      // 1. Anon -> 401
      await request(app).get('/api/v1/gst/buyer/credit-notes/777/pdf').expect(401)
      // 2. Role mismatch -> 403
      await request(app).get('/api/v1/gst/buyer/credit-notes/777/pdf').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.seller1}`).expect(403)
      await request(app).get('/api/v1/gst/seller/credit-notes/777/pdf').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.buyer1}`).expect(403)
      await request(app).get('/api/v1/gst/admin/credit-notes/777/pdf').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.seller1}`).expect(403)
      // 3. Cross-buyer & cross-seller -> 404
      await request(app).get('/api/v1/gst/buyer/credit-notes/777/pdf').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.buyer2}`).expect(404)
      await request(app).get('/api/v1/gst/seller/credit-notes/777/pdf').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.seller2}`).expect(404)
      // 4. Owning buyer -> 200 PDF + security headers
      const buyerRes = await request(app).get('/api/v1/gst/buyer/credit-notes/777/pdf').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.buyer1}`).expect(200)
      expect(buyerRes.headers['content-type']).toContain('application/pdf')
      expect(buyerRes.headers['cache-control']).toBe('no-store')
      expect(buyerRes.headers['x-content-type-options']).toBe('nosniff')
      // 5. Admin PDF download -> 200 + audit log
      await request(app).get('/api/v1/gst/admin/credit-notes/777/pdf').set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.admin1}`).expect(200)
      expect(auditActions).toContain('admin.credit_note_pdf_downloaded')
      // 6. Per-user rate limit across varying X-Forwarded-For IPs (write limiter max = 30)
      for (let i = 0; i < 30; i++) {
        await request(app)
          .post('/api/v1/gst/seller/credit-notes/777/retry-pdf')
          .set('X-Forwarded-For', `10.0.0.${i + 1}`)
          .set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.seller1}`)
          .expect(200)
      }
      await request(app)
        .post('/api/v1/gst/seller/credit-notes/777/retry-pdf')
        .set('X-Forwarded-For', '10.0.1.99')
        .set('Cookie', `${SESSION_COOKIE_NAME}=${tokens.seller1}`)
        .expect(429)
    } finally {
      if (prevStorageEnv === undefined) delete process.env.PRIVATE_STORAGE_DIR
      else process.env.PRIVATE_STORAGE_DIR = prevStorageEnv
      if (prevKeyEnv === undefined) delete process.env.PRIVATE_DOCUMENT_ENCRYPTION_KEY
      else process.env.PRIVATE_DOCUMENT_ENCRYPTION_KEY = prevKeyEnv
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  })
})
