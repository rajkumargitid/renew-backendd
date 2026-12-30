import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import cookieParser from 'cookie-parser'
import express from 'express'
import { PDFParse } from 'pdf-parse'
import sharp from 'sharp'
import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { splitSqlStatements } from '../../src/db/migration-lib.js'
import { errorHandler } from '../../src/middleware/error-handler.js'
import { hashSessionToken, SESSION_COOKIE_NAME } from '../../src/modules/auth/session.js'
import { clearSellerLogoSchemaCache, GST_FOUNDATION_TABLES } from '../../src/modules/gst/gst.repository.js'
import { createGstRouter } from '../../src/modules/gst/gst.routes.js'
import { createGstService } from '../../src/modules/gst/gst.service.js'
import { renderCreditNotePdfBuffer, renderInvoicePdfBuffer } from '../../src/modules/gst/invoice-pdf.service.js'
import { createPrivateStorage } from '../../src/services/storage/private-storage.js'

// FICTIONAL TEST FIXTURES ONLY
describe('D19 Seller Invoice Logo Branding & Migration 031', () => {
  it('parses migration 031 SQL cleanly and verifies guarded 031 rollback', async () => {
    const mig031 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/031_seller_invoice_logo.sql'), 'utf8')
    const stmts = splitSqlStatements(mig031)
    expect(stmts.length).toBeGreaterThanOrEqual(6)
    expect(mig031).toContain('logo_object_key')
    expect(mig031).toContain('logo_sha256')

    const rb031 = await fs.readFile(path.resolve(process.cwd(), 'database/migrations/rollbacks/031_seller_invoice_logo.down.sql'), 'utf8')
    expect(rb031).toContain('Rollback 031 blocked')
    expect(rb031).toContain('DROP COLUMN logo_sha256')
    expect(rb031).toContain('DROP COLUMN logo_object_key')
  })

  it('generates 4 offline SAMPLE - NOT VALID PDFs (landscape logo, square logo, no logo, credit note with logo)', async () => {
    const samplesDir = path.resolve(process.cwd(), '../docs/samples')
    await fs.mkdir(samplesDir, { recursive: true })

    const landscapeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80" viewBox="0 0 240 80">
      <circle cx="38" cy="40" r="24" fill="#f59e0b"/>
      <path d="M38 10v8M38 62v8M8 40h8M60 40h8" stroke="#166534" stroke-width="4" stroke-linecap="round"/>
      <text x="76" y="38" font-family="sans-serif" font-size="18" font-weight="bold" fill="#0f172a">SOLAR WORKS</text>
      <text x="76" y="56" font-family="sans-serif" font-size="11" fill="#166534">CLEAN ENERGY TEST</text>
    </svg>`
    const landscapeLogo = await sharp(Buffer.from(landscapeSvg)).png().toBuffer()

    const squareSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">
      <rect x="10" y="10" width="100" height="100" rx="18" fill="none" stroke="#0f172a" stroke-width="6"/>
      <polygon points="64,24 38,66 58,66 52,96 82,52 62,52" fill="#f59e0b"/>
    </svg>`
    const squareLogo = await sharp(Buffer.from(squareSvg)).png().toBuffer()

    const baseInvoice = {
      financialYear: '2026-27',
      issuedAt: '2026-12-22T10:00:00.000Z',
      orderNo: 'GHE-TEST-9001',
      supplyType: 'inter_state',
      placeOfSupplyStateCode: '29',
      reverseCharge: false,
      taxableValuePaise: 100000,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 18000,
      shippingTaxablePaise: 0,
      shippingTaxPaise: 0,
      discountPaise: 0,
      totalTaxPaise: 18000,
      grandTotalPaise: 118000,
      buyerBillingSnapshot: {
        billingType: 'b2c',
        recipientName: 'Fictional Buyer',
        addressLine1: '10 Fictional Road',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560001',
      },
      items: [
        {
          titleSnapshot: 'Fictional Solar Module 540W',
          hsnSacCode: '854143',
          uqc: 'NOS',
          gstRateBps: 1800,
          quantity: 1,
          unitPriceExclGstPaise: 100000,
          taxableValuePaise: 100000,
          discountPaise: 0,
          cgstPaise: 0,
          sgstPaise: 0,
          utgstPaise: 0,
          igstPaise: 18000,
          lineTotalPaise: 118000,
        },
      ],
    }

    const invA = await renderInvoicePdfBuffer(
      {
        ...baseInvoice,
        invoiceNumber: 'INV/2026/000101',
        suborderNo: 'GHE-SUB-A',
        supplierGstin: '27AAAAA0000A1Z5',
        supplierSnapshot: {
          legalName: 'Fictional Seller A Solar Pvt Ltd',
          storeName: 'Seller A Solar',
          gstin: '27AAAAA0000A1Z5',
          gstStateCode: '27',
          registeredAddress: { line1: 'Pune Industrial Estate', state: 'Maharashtra', pincode: '411001' },
        },
      },
      { isSample: true, logoBuffer: landscapeLogo },
    )
    const invB = await renderInvoicePdfBuffer(
      {
        ...baseInvoice,
        invoiceNumber: 'INV/2026/000102',
        suborderNo: 'GHE-SUB-B',
        supplierGstin: '29BBBBB1111B2Z6',
        supplyType: 'intra_state',
        placeOfSupplyStateCode: '29',
        cgstPaise: 9000,
        sgstPaise: 9000,
        utgstPaise: 0,
        igstPaise: 0,
        supplierSnapshot: {
          legalName: 'Fictional Seller B Inverters LLP',
          storeName: 'Seller B Inverters',
          gstin: '29BBBBB1111B2Z6',
          gstStateCode: '29',
          authorizedSignatoryName: 'S. Rao',
          registeredAddress: { line1: 'Bengaluru Tech Park', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' },
        },
        items: [
          {
            ...baseInvoice.items[0],
            cgstPaise: 9000,
            sgstPaise: 9000,
            igstPaise: 0,
          },
        ],
      },
      { isSample: true, logoBuffer: squareLogo },
    )
    const invC = await renderInvoicePdfBuffer(
      {
        ...baseInvoice,
        invoiceNumber: 'INV/2026/000103',
        suborderNo: 'GHE-SUB-C',
        supplierGstin: '27CCCCC2222C3Z7',
        supplierSnapshot: {
          legalName: 'Fictional Seller C Batteries Co',
          storeName: 'Seller C Batteries',
          gstin: '27CCCCC2222C3Z7',
          gstStateCode: '27',
          registeredAddress: { line1: 'Nagpur MIDC', state: 'Maharashtra', pincode: '440001' },
        },
      },
      { isSample: true, logoBuffer: null },
    )
    const cnLogo = await renderCreditNotePdfBuffer(
      {
        creditNoteNumber: 'CN/2026/000101',
        issuedAt: '2026-12-23T10:00:00.000Z',
        financialYear: '2026-27',
        originalInvoiceNumber: 'INV/2026/000101',
        originalInvoiceIssuedAt: '2026-12-22T10:00:00.000Z',
        supplierGstin: '27AAAAA0000A1Z5',
        supplyType: 'inter_state',
        placeOfSupplyStateCode: '29',
        reason: 'FICTIONAL TEST FIXTURE',
        taxableValuePaise: 100000,
        cgstPaise: 0,
        sgstPaise: 0,
        utgstPaise: 0,
        igstPaise: 18000,
        shippingTaxablePaise: 0,
        shippingTaxPaise: 0,
        totalTaxPaise: 18000,
        grandTotalPaise: 118000,
        supplierSnapshot: {
          legalName: 'Fictional Seller A Solar Pvt Ltd',
          storeName: 'Seller A Solar',
          gstin: '27AAAAA0000A1Z5',
          gstStateCode: '27',
          registeredAddress: { line1: 'Pune Industrial Estate', state: 'Maharashtra', pincode: '411001' },
        },
        buyerBillingSnapshot: baseInvoice.buyerBillingSnapshot,
        items: [{ invoiceItemId: 1, titleSnapshot: 'Fictional Solar Module 540W', hsnSacCode: '854143', uqc: 'NOS', gstRateBps: 1800, quantity: 1, taxableValuePaise: 100000, cgstPaise: 0, sgstPaise: 0, utgstPaise: 0, igstPaise: 18000, lineTotalPaise: 118000 }],
      },
      { isSample: true, logoBuffer: landscapeLogo },
    )

    const items25 = Array.from({ length: 25 }, (_, i) => ({
      titleSnapshot: `Fictional Solar Component #${i + 1} (540W Series)`,
      hsnSacCode: '854143',
      uqc: 'NOS',
      gstRateBps: 1800,
      quantity: 2,
      unitPriceExclGstPaise: 60000,
      discountPaise: 20000,
      taxableValuePaise: 100000,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 18000,
      lineTotalPaise: 118000,
    }))
    const invMulti = await renderInvoicePdfBuffer(
      {
        ...baseInvoice,
        invoiceNumber: 'INV/2026/000104-LONG-NUM',
        suborderNo: 'GHE-SUB-MULTI',
        supplierGstin: '27AAAAA0000A1Z5',
        taxableValuePaise: 2500000,
        igstPaise: 450000,
        totalTaxPaise: 450000,
        discountPaise: 500000,
        grandTotalPaise: 2950000,
        supplierSnapshot: {
          legalName: 'Fictional Seller A Solar Pvt Ltd',
          storeName: 'Seller A Solar',
          gstin: '27AAAAA0000A1Z5',
          gstStateCode: '27',
          authorizedSignatoryName: 'R. Deshmukh',
          registeredAddress: { line1: 'Pune Industrial Estate', city: 'Pune', state: 'Maharashtra', pincode: '411001' },
        },
        items: items25,
      },
      { isSample: true, logoBuffer: landscapeLogo },
    )

    const invTamil = await renderInvoicePdfBuffer(
      {
        ...baseInvoice,
        invoiceNumber: 'INV/2026/000105',
        suborderNo: 'GHE-SUB-TN',
        supplierGstin: '33DDDDD3333D4Z8',
        supplyType: 'intra_state',
        placeOfSupplyStateCode: '33',
        cgstPaise: 9000,
        sgstPaise: 9000,
        igstPaise: 0,
        supplierSnapshot: {
          legalName: 'சூரிய சக்தி எரிசக்தி நிறுவனம் (Fictional Tamil Solar Pvt Ltd)',
          storeName: 'Tamil Solar Energy',
          gstin: '33DDDDD3333D4Z8',
          gstStateCode: '33',
          authorizedSignatoryName: 'K. Sundaram',
          registeredAddress: {
            line1: 'எண் 45, அண்ணா சாலை, கிண்டி தொழிற்பேட்டை (45 Anna Salai, Guindy Industrial Estate)',
            city: 'சென்னை (Chennai)',
            state: 'Tamil Nadu',
            pincode: '600032',
          },
        },
        buyerBillingSnapshot: {
          billingType: 'b2c',
          recipientName: 'திரு. அருண் குமார் (Arun Kumar)',
          addressLine1: '120 காந்தி ரோடு, மதுரை நகர் (120 Gandhi Road, Madurai)',
          city: 'மதுரை (Madurai)',
          state: 'Tamil Nadu',
          pincode: '625001',
        },
        items: [
          {
            ...baseInvoice.items[0],
            cgstPaise: 9000,
            sgstPaise: 9000,
            igstPaise: 0,
          },
        ],
      },
      { isSample: true, logoBuffer: null },
    )

    const outputs = [
      ['invoice-sample-seller-a-landscape-logo.pdf', invA.buffer, '1,000.00'],
      ['invoice-sample-seller-b-square-logo.pdf', invB.buffer, 'Intra-State'],
      ['invoice-sample-seller-c-no-logo.pdf', invC.buffer, 'Fictional Seller C Batteries Co'],
      ['credit-note-sample-with-logo.pdf', cnLogo.buffer, 'CN/2026/000101'],
      ['invoice-sample-multipage-25-items.pdf', invMulti.buffer, 'Page 2 of'],
      ['invoice-sample-tamil-english-long-address.pdf', invTamil.buffer, 'Tamil Nadu'],
    ]

    for (const [filename, buf, expected] of outputs) {
      await fs.writeFile(path.join(samplesDir, filename), buf)
      const parser = new PDFParse({ data: buf })
      const parsed = await parser.getText()
      await parser.destroy()
      expect(parsed.text).toContain('SAMPLE')
      expect(parsed.text).toContain(expected)
      expect(parsed.text).not.toContain('controlled-public/')
      expect(parsed.text).not.toContain('immutable GST')
    }

    // Regression: missing unitPriceExclGstPaise must fail loudly instead of substituting 0
    await expect(
      renderInvoicePdfBuffer({
        ...baseInvoice,
        invoiceNumber: 'INV/2026/BAD',
        supplierSnapshot: { legalName: 'Fictional Seller' },
        items: [{ titleSnapshot: 'Broken Item', quantity: 1, taxableValuePaise: 1000, lineTotalPaise: 1180 }],
      }),
    ).rejects.toThrow(/Missing tax-exclusive unit price/i)
  }, 15_000)

  it('maintains compatibility when 031 is absent and validates/stores/removes seller logos when 031 is present', async () => {
    clearSellerLogoSchemaCache()
    const no031Pool = {
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('information_schema.TABLES')) return [GST_FOUNDATION_TABLES.map((TABLE_NAME) => ({ TABLE_NAME }))]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 0 }]]
        if (s.includes('FROM seller_invoice_settings')) return [[{ id: 1, sellerId: 22, verificationStatus: 'approved' }]]
        if (s.includes('FROM seller_profiles')) return [[{ id: 22, businessName: 'Seller', storeName: 'Store', kycStatus: 'approved' }]]
        return [[]]
      }),
    }
    const no031Svc = createGstService(no031Pool)
    const settingsNo031 = await no031Svc.getSellerSettings({ sellerProfile: { id: 22, storeName: 'Store', businessName: 'Seller', kycStatus: 'approved' } })
    expect(settingsNo031.logoSupported).toBe(false)
    expect(settingsNo031.hasLogo).toBe(false)
    await expect(
      no031Svc.uploadSellerInvoiceLogo({ user: { id: 10 }, sellerProfile: { id: 22 } }, { buffer: Buffer.from('x') }),
    ).rejects.toMatchObject({ status: 503, code: 'seller_logo_unavailable' })

    // With 031 present
    clearSellerLogoSchemaCache()
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'seller-logo-test-'))
    const storage = createPrivateStorage({ baseDir: tmpDir })
    let storedLogo = { logoObjectKey: null, logoSha256: null }

    const pool031 = {
      query: vi.fn(async (sql) => {
        const s = String(sql)
        if (s.includes('information_schema.TABLES')) return [GST_FOUNDATION_TABLES.map((TABLE_NAME) => ({ TABLE_NAME }))]
        if (s.includes('information_schema.COLUMNS')) return [[{ cnt: 2 }]]
        if (s.includes('SELECT logo_object_key')) return [[storedLogo]]
        if (s.includes('FROM seller_invoice_settings')) return [[{ id: 1, sellerId: 22, verificationStatus: 'approved' }]]
        return [{ affectedRows: 1, insertId: 1 }]
      }),
      execute: vi.fn(async (sql, params = []) => {
        if (String(sql).includes('UPDATE seller_invoice_settings')) {
          storedLogo = { logoObjectKey: params[0], logoSha256: params[1] }
        }
        return [{ affectedRows: 1 }]
      }),
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        query: (...args) => pool031.query(...args),
        execute: (...args) => pool031.execute(...args),
      }),
    }

    try {
      const svc = createGstService(pool031, { storage })
      const sellerAuth = { user: { id: 10, role: 'seller' }, sellerProfile: { id: 22 } }

      // Oversized rejected
      await expect(
        svc.uploadSellerInvoiceLogo(sellerAuth, { buffer: Buffer.alloc(513 * 1024, 0x89) }),
      ).rejects.toMatchObject({ status: 422, code: 'logo_too_large' })

      // Malformed/unsafe rejected
      await expect(
        svc.uploadSellerInvoiceLogo(sellerAuth, { buffer: Buffer.from('<svg><script>alert(1)</script></svg>') }),
      ).rejects.toMatchObject({ status: 422, code: 'unsupported_logo_format' })

      // Valid PNG uploaded & normalized
      const validPng = await sharp({
        create: { width: 800, height: 400, channels: 4, background: { r: 22, g: 101, b: 52, alpha: 1 } },
      })
        .png()
        .toBuffer()

      const uploaded = await svc.uploadSellerInvoiceLogo(sellerAuth, { buffer: validPng })
      expect(uploaded.hasLogo).toBe(true)
      const firstKey = storedLogo.logoObjectKey
      expect(firstKey).toBeTruthy()

      const fetched = await svc.getSellerInvoiceLogo(sellerAuth)
      expect(fetched.mimeType).toBe('image/png')
      expect(fetched.buffer.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

      // Remove clears DB reference while preserving historical file on disk
      await svc.removeSellerInvoiceLogo(sellerAuth)
      expect(storedLogo.logoObjectKey).toBeNull()
      const historical = await storage.readByPurpose({ purpose: 'seller_logo', objectKey: firstKey })
      expect(historical.buffer.length).toBeGreaterThan(0)

      // HTTP RBAC check
      const app = express()
      app.use(cookieParser())
      app.use('/api/v1', createGstRouter(pool031))
      app.use(errorHandler)
      await request(app).get('/api/v1/seller/gst-settings/logo').expect(401)
      const buyerTok = 'a'.repeat(64)
      pool031.query = vi.fn(async (sql, params = []) => {
        if (String(sql).includes('FROM sessions s') && params[0] === hashSessionToken(buyerTok)) {
          return [[{ sessionId: 1, userId: 55, role: 'buyer', userStatus: 'active', emailVerifiedAt: '2026-01-01' }]]
        }
        return [[]]
      })
      await request(app).get('/api/v1/seller/gst-settings/logo').set('Cookie', `${SESSION_COOKIE_NAME}=${buyerTok}`).expect(403)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  })
})
