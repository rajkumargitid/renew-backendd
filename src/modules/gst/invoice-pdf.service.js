import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import PDFDocument from 'pdfkit'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FONTS_DIR = path.resolve(__dirname, '../../../assets/fonts')

const FONT_PATHS = Object.freeze({
  latinRegular: path.join(FONTS_DIR, 'NotoSans_400Regular.ttf'),
  latinBold: path.join(FONTS_DIR, 'NotoSans_700Bold.ttf'),
  devanagariRegular: path.join(FONTS_DIR, 'NotoSansDevanagari_400Regular.ttf'),
  devanagariBold: path.join(FONTS_DIR, 'NotoSansDevanagari_700Bold.ttf'),
  tamilRegular: path.join(FONTS_DIR, 'NotoSansTamil_400Regular.ttf'),
  tamilBold: path.join(FONTS_DIR, 'NotoSansTamil_700Bold.ttf'),
})

export const INVOICE_PDF_TEMPLATE_VERSION = 'd19.4-v1'

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen',
]
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']

function twoDigitsToWords(n) {
  if (n < 20) return ONES[n]
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`
}

function integerToIndianWords(num) {
  if (num === 0) return 'Zero'
  const parts = []
  const crore = Math.floor(num / 10000000)
  let rem = num % 10000000
  const lakh = Math.floor(rem / 100000)
  rem %= 100000
  const thousand = Math.floor(rem / 1000)
  rem %= 1000
  const hundred = Math.floor(rem / 100)
  rem %= 100

  if (crore > 0) parts.push(`${integerToIndianWords(crore)} Crore`)
  if (lakh > 0) parts.push(`${twoDigitsToWords(lakh)} Lakh`)
  if (thousand > 0) parts.push(`${twoDigitsToWords(thousand)} Thousand`)
  if (hundred > 0) parts.push(`${ONES[hundred]} Hundred`)
  if (rem > 0) parts.push(twoDigitsToWords(rem))
  return parts.join(' ').trim()
}

export function paiseToIndianWords(paise) {
  const safe = Math.max(0, Math.round(Number(paise) || 0))
  const rupees = Math.floor(safe / 100)
  const remPaise = safe % 100
  const rupeePart = `Rupees ${integerToIndianWords(rupees)}`
  if (remPaise > 0) {
    return `${rupeePart} And Paise ${twoDigitsToWords(remPaise)} Only`
  }
  return `${rupeePart} Only`
}

const INDIAN_STATE_NAMES = Object.freeze({
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
})

function formatStateWithCode(code) {
  const c = String(code || '').trim()
  if (!c) return '—'
  const name = INDIAN_STATE_NAMES[c]
  return name ? `${c} (${name})` : c
}

function formatSupplyTypeLabel(supplyType) {
  if (supplyType === 'inter_state') return 'Inter-State'
  if (supplyType === 'intra_state') return 'Intra-State'
  if (supplyType === 'utgst') return 'Intra-State (UTGST)'
  return supplyType || '—'
}

export function formatInrFromPaise(paise) {
  const val = (Number(paise) || 0) / 100
  return `₹${val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatDateIst(val) {
  if (!val) return '—'
  const d = new Date(val)
  if (Number.isNaN(d.getTime())) return '—'
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(d)
}

function formatRatePercent(bps) {
  const pct = (Number(bps) || 0) / 100
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(2)}%`
}

function formatAddress(addr) {
  if (!addr || typeof addr !== 'object') return ''
  const parts = [
    addr.line1 || addr.addressLine1,
    addr.line2 || addr.addressLine2,
    addr.city,
    addr.district,
    addr.state || addr.stateCode,
    addr.pincode,
  ]
    .map((p) => (p ? String(p).trim() : ''))
    .filter(Boolean)
  return parts.join(', ')
}

function splitScriptRuns(text) {
  const str = String(text ?? '')
  if (!str) return [{ text: '', script: 'latin' }]
  const runs = []
  let current = ''
  let currentScript = null

  for (const ch of str) {
    const code = ch.codePointAt(0)
    let script = currentScript || 'latin'
    if (code >= 0x0900 && code <= 0x097f) script = 'devanagari'
    else if (code >= 0x0b80 && code <= 0x0bff) script = 'tamil'
    else if (/[A-Za-z\u20B9]/.test(ch)) script = 'latin'

    if (currentScript === null) {
      currentScript = script
      current = ch
    } else if (script === currentScript) {
      current += ch
    } else {
      runs.push({ text: current, script: currentScript })
      current = ch
      currentScript = script
    }
  }
  if (current) runs.push({ text: current, script: currentScript })
  return runs
}

function fontNameFor(script, bold) {
  if (script === 'devanagari') return bold ? 'NotoDevanagariBold' : 'NotoDevanagari'
  if (script === 'tamil') return bold ? 'NotoTamilBold' : 'NotoTamil'
  return bold ? 'NotoLatinBold' : 'NotoLatin'
}

/**
 * Draws text with automatic per-script font switching across Latin (+ ₹), Devanagari (Hindi), and Tamil.
 * Handles multi-line text line-by-line so mixed-script wrapping and right-alignment never overlap.
 */
function drawMixedText(doc, text, x, y, options = {}) {
  const { bold = false, width = 500, align = 'left', lineGap = 1 } = options
  const paragraphs = String(text ?? '').split('\n')
  let cursorY = y

  for (const para of paragraphs) {
    const runs = splitScriptRuns(para)
    if (runs.length === 1) {
      doc.font(fontNameFor(runs[0].script, bold))
      const h = doc.heightOfString(runs[0].text || ' ', { width, align, lineGap })
      doc.text(runs[0].text, x, cursorY, { width, align, lineGap })
      cursorY += h + lineGap
      continue
    }

    // Measure total single-line width to support clean right-alignment when line fits
    let totalW = 0
    let maxRunH = 0
    for (const run of runs) {
      doc.font(fontNameFor(run.script, bold))
      totalW += doc.widthOfString(run.text)
      maxRunH = Math.max(maxRunH, doc.currentLineHeight(true))
    }

    if (align === 'right' && totalW <= width) {
      let rx = x + width - totalW
      for (const run of runs) {
        doc.font(fontNameFor(run.script, bold))
        doc.text(run.text, rx, cursorY, { lineBreak: false })
        rx += doc.widthOfString(run.text)
      }
      cursorY += maxRunH + lineGap
      continue
    }

    doc.x = x
    doc.y = cursorY
    runs.forEach((run, idx) => {
      doc.font(fontNameFor(run.script, bold))
      const isLast = idx === runs.length - 1
      doc.text(run.text, idx === 0 ? x : undefined, idx === 0 ? cursorY : undefined, {
        width,
        align: align === 'right' ? 'left' : align,
        lineGap,
        continued: !isLast,
      })
    })
    cursorY = Math.max(cursorY + maxRunH + lineGap, doc.y + lineGap)
  }
}

function measureMixedTextHeight(doc, text, width, fontSize, { bold = false, lineGap = 1 } = {}) {
  doc.fontSize(fontSize)
  const paragraphs = String(text ?? '').split('\n')
  let totalH = 0
  for (const para of paragraphs) {
    const runs = splitScriptRuns(para)
    if (runs.length === 1) {
      doc.font(fontNameFor(runs[0].script, bold))
      totalH += doc.heightOfString(runs[0].text || ' ', { width, lineGap }) + lineGap
      continue
    }
    let paraW = 0
    let maxLineH = 0
    for (const run of runs) {
      doc.font(fontNameFor(run.script, bold))
      paraW += doc.widthOfString(run.text)
      maxLineH = Math.max(maxLineH, doc.currentLineHeight(true))
    }
    const wrappedLines = Math.max(1, Math.ceil((paraW * 1.25) / Math.max(1, width - 8))) + (runs.length > 1 ? Math.floor(runs.length / 2) : 0)
    totalH += wrappedLines * (maxLineH + lineGap)
  }
  return Math.max(totalH + 4, 12)
}

/**
 * Renders a deterministic A4 Tax Invoice PDF exclusively from immutable issued invoice data.
 * Never recalculates tax/prices from live catalog or mutable tables, and never renders
 * internal database IDs, private storage keys, commissions, or seller payouts.
 */
export async function renderInvoicePdfBuffer(invoice, { isSample = false, logoBuffer = null } = {}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 36,
        bufferPages: true,
        info: {
          Title: `Tax Invoice ${invoice.invoiceNumber || ''}`,
          Author: 'Green Hour Energy Marketplace',
          Subject: `GST Tax Invoice ${invoice.invoiceNumber || ''}`,
          Creator: `AminoWeb GST Engine (${INVOICE_PDF_TEMPLATE_VERSION})`,
        },
      })

      doc.registerFont('NotoLatin', FONT_PATHS.latinRegular)
      doc.registerFont('NotoLatinBold', FONT_PATHS.latinBold)
      doc.registerFont('NotoDevanagari', FONT_PATHS.devanagariRegular)
      doc.registerFont('NotoDevanagariBold', FONT_PATHS.devanagariBold)
      doc.registerFont('NotoTamil', FONT_PATHS.tamilRegular)
      doc.registerFont('NotoTamilBold', FONT_PATHS.tamilBold)

      const chunks = []
      doc.on('data', (c) => chunks.push(c))
      doc.on('error', reject)
      doc.on('end', () => {
        const buffer = Buffer.concat(chunks)
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
        resolve({
          buffer,
          sha256,
          templateVersion: INVOICE_PDF_TEMPLATE_VERSION,
        })
      })

      const pageLeft = 36
      const pageWidth = doc.page.width - 72
      const pageBottom = doc.page.height - 46
      const supplier = invoice.supplierSnapshot || {}
      const buyer = invoice.buyerBillingSnapshot || {}
      const shipping = invoice.shippingSnapshot || null
      const items = Array.isArray(invoice.items) ? invoice.items : []
      const breakdowns = Array.isArray(invoice.taxBreakdowns) ? invoice.taxBreakdowns : []

      const drawWatermarkIfSample = () => {
        if (!isSample) return
        doc.save()
        doc.fillColor('#dc2626').opacity(0.14).font('NotoLatinBold').fontSize(42)
        doc.rotate(-30, { origin: [doc.page.width / 2, doc.page.height / 2] })
        doc.text('SAMPLE — NOT VALID', 60, doc.page.height / 2 - 20, {
          width: doc.page.width - 120,
          align: 'center',
        })
        doc.restore()
        doc.opacity(1).fillColor('#0f172a')
      }

      const drawHeaderBanner = (continuedPage = false) => {
        drawWatermarkIfSample()
        let y = 36
        const hasLogo = Boolean(!continuedPage && Buffer.isBuffer(logoBuffer) && logoBuffer.length > 0)
        if (hasLogo) {
          doc.image(logoBuffer, pageLeft, y, { fit: [100, 34] })
        }
        const titleText = isSample ? 'TAX INVOICE\n(SAMPLE - NOT VALID)' : 'TAX INVOICE'
        const titleX = hasLogo ? pageLeft + 110 : pageLeft
        const titleW = hasLogo ? pageWidth * 0.56 - 110 : pageWidth * 0.56
        const rightX = pageLeft + pageWidth * 0.56
        const rightW = pageWidth * 0.44
        const rightText = `Invoice No: ${invoice.invoiceNumber || '—'}`

        doc.fontSize(14).fillColor('#0f172a')
        const titleH = measureMixedTextHeight(doc, titleText, titleW, 14)
        drawMixedText(doc, titleText, titleX, y, { bold: true, width: titleW })

        doc.fontSize(9).fillColor('#475569')
        const rightH = measureMixedTextHeight(doc, rightText, rightW, 9)
        drawMixedText(doc, rightText, rightX, y + 2, { bold: true, width: rightW, align: 'right' })

        y += Math.max(titleH, rightH, hasLogo ? 36 : 0) + 6
        doc.fontSize(8.5).fillColor('#334155')
        const metaLine = `Date: ${formatDateIst(invoice.issuedAt)}  |  FY: ${invoice.financialYear || '—'}  |  Order Ref: ${invoice.orderNo || '—'}${invoice.suborderNo ? ` (${invoice.suborderNo})` : ''}`
        const metaH = measureMixedTextHeight(doc, metaLine, pageWidth, 8.5)
        drawMixedText(doc, metaLine, pageLeft, y, { width: pageWidth })
        y += metaH + 5
        doc.moveTo(pageLeft, y).lineTo(pageLeft + pageWidth, y).strokeColor('#cbd5e1').lineWidth(0.8).stroke()
        y += 8

        if (continuedPage) {
          doc.fontSize(8).fillColor('#64748b')
          drawMixedText(doc, `${supplier.legalName || supplier.storeName || 'Supplier'} — GSTIN: ${supplier.gstin || invoice.supplierGstin || 'Unregistered'} (Continued)`, pageLeft, y, { width: pageWidth })
          return y + 14
        }

        // Supplier + Buyer/Shipping two-column block
        const colW = (pageWidth - 16) / 2
        const supLines = [
          supplier.legalName || supplier.storeName || '—',
          supplier.storeName && supplier.storeName !== supplier.legalName ? `Trade Name: ${supplier.storeName}` : '',
          `GSTIN: ${supplier.gstin || invoice.supplierGstin || 'Unregistered'}  |  State: ${formatStateWithCode(supplier.gstStateCode)}`,
          formatAddress(supplier.registeredAddress) ? `Reg. Address: ${formatAddress(supplier.registeredAddress)}` : '',
          formatAddress(supplier.dispatchAddress) ? `Dispatch From: ${formatAddress(supplier.dispatchAddress)}` : '',
        ].filter(Boolean)

        const buyerAddr = formatAddress(buyer)
        const shipAddr = shipping ? formatAddress(shipping) : ''
        const buyLines = [
          buyer.billingType === 'b2b' ? (buyer.businessLegalName || buyer.recipientName || 'Business Buyer') : (buyer.recipientName || 'Buyer'),
          buyer.billingType === 'b2b' && buyer.buyerGstin ? `Buyer GSTIN: ${buyer.buyerGstin}` : '',
          buyerAddr ? `Billing: ${buyerAddr}` : '',
          shipAddr && shipAddr !== buyerAddr ? `Shipping: ${shipAddr}` : '',
          `Place of Supply: ${formatStateWithCode(invoice.placeOfSupplyStateCode)}  |  Supply: ${formatSupplyTypeLabel(invoice.supplyType)}  |  Reverse Charge: ${invoice.reverseCharge ? 'Yes' : 'No'}`,
        ].filter(Boolean)

        const supText = supLines.join('\n')
        const buyText = buyLines.join('\n')
        const boxH = Math.max(
          measureMixedTextHeight(doc, supText, colW - 12, 8.2),
          measureMixedTextHeight(doc, buyText, colW - 12, 8.2),
          56,
        ) + 22

        doc.roundedRect(pageLeft, y, colW, boxH, 4).strokeColor('#e2e8f0').lineWidth(0.7).stroke()
        doc.roundedRect(pageLeft + colW + 16, y, colW, boxH, 4).strokeColor('#e2e8f0').lineWidth(0.7).stroke()

        doc.fontSize(8).fillColor('#475569')
        drawMixedText(doc, 'SUPPLIER DETAILS', pageLeft + 6, y + 5, { bold: true, width: colW - 12 })
        drawMixedText(doc, 'BILL TO & PLACE OF SUPPLY', pageLeft + colW + 22, y + 5, { bold: true, width: colW - 12 })

        doc.fontSize(8.2).fillColor('#0f172a')
        drawMixedText(doc, supText, pageLeft + 6, y + 17, { width: colW - 12, lineGap: 1.5 })
        drawMixedText(doc, buyText, pageLeft + colW + 22, y + 17, { width: colW - 12, lineGap: 1.5 })

        return y + boxH + 10
      }

      // Column layout summing to pageWidth (~523 pt)
      const cols = [
        { key: 'desc', label: 'Item / HSN / UQC', w: 163, align: 'left' },
        { key: 'qty', label: 'Qty', w: 30, align: 'right' },
        { key: 'rate', label: 'Unit', w: 58, align: 'right' },
        { key: 'disc', label: 'Disc', w: 48, align: 'right' },
        { key: 'taxable', label: 'Taxable', w: 62, align: 'right' },
        { key: 'gst', label: 'GST %', w: 38, align: 'right' },
        { key: 'tax', label: 'Tax Amt', w: 58, align: 'right' },
        { key: 'total', label: 'Total', w: 66, align: 'right' },
      ]

      const drawTableHeader = (y) => {
        doc.rect(pageLeft, y, pageWidth, 20).fillColor('#f1f5f9').fill()
        doc.fillColor('#0f172a').fontSize(7.8)
        let cx = pageLeft + 4
        for (const c of cols) {
          drawMixedText(doc, c.label, cx, y + 6, { bold: true, width: c.w - 6, align: c.align })
          cx += c.w
        }
        return y + 22
      }

      let y = drawHeaderBanner(false)
      y = drawTableHeader(y)

      for (const it of items) {
        const descText = `${it.titleSnapshot || 'Item'}\nHSN/SAC: ${it.hsnSacCode || '—'}  |  UQC: ${it.uqc || 'NOS'}`
        const descH = measureMixedTextHeight(doc, descText, cols[0].w - 6, 8)
        const rowH = Math.max(24, descH + 8)

        if (y + rowH > pageBottom) {
          doc.addPage()
          y = drawHeaderBanner(true)
          y = drawTableHeader(y)
        }

        const rawUnitPrice = it.unitPriceExclGstPaise ?? it.unit_price_excl_gst_paise ?? it.unitPricePaise
        if (rawUnitPrice == null || !Number.isFinite(Number(rawUnitPrice))) {
          throw new Error(`Missing tax-exclusive unit price on invoice item "${it.titleSnapshot || it.id || ''}".`)
        }
        const itemTax =
          (Number(it.cgstPaise) || 0) +
          (Number(it.sgstPaise) || 0) +
          (Number(it.utgstPaise) || 0) +
          (Number(it.igstPaise) || 0)

        doc.fillColor('#0f172a').fontSize(8)
        let cx = pageLeft + 4
        drawMixedText(doc, descText, cx, y + 4, { width: cols[0].w - 6, lineGap: 1 })
        cx += cols[0].w
        drawMixedText(doc, String(it.quantity ?? 1), cx, y + 4, { width: cols[1].w - 6, align: 'right' })
        cx += cols[1].w
        drawMixedText(doc, formatInrFromPaise(rawUnitPrice), cx, y + 4, { width: cols[2].w - 6, align: 'right' })
        cx += cols[2].w
        drawMixedText(doc, formatInrFromPaise(it.discountPaise), cx, y + 4, { width: cols[3].w - 6, align: 'right' })
        cx += cols[3].w
        drawMixedText(doc, formatInrFromPaise(it.taxableValuePaise), cx, y + 4, { width: cols[4].w - 6, align: 'right' })
        cx += cols[4].w
        drawMixedText(doc, formatRatePercent(it.gstRateBps), cx, y + 4, { width: cols[5].w - 6, align: 'right' })
        cx += cols[5].w
        drawMixedText(doc, formatInrFromPaise(itemTax), cx, y + 4, { width: cols[6].w - 6, align: 'right' })
        cx += cols[6].w
        drawMixedText(doc, formatInrFromPaise(it.lineTotalPaise), cx, y + 4, { bold: true, width: cols[7].w - 6, align: 'right' })

        y += rowH
        doc.moveTo(pageLeft, y).lineTo(pageLeft + pageWidth, y).strokeColor('#e2e8f0').lineWidth(0.5).stroke()
      }

      // Shipping row (if any shipping charge or tax)
      const shipTaxable = Number(invoice.shippingTaxablePaise) || 0
      const shipTax = Number(invoice.shippingTaxPaise) || 0
      if (shipTaxable > 0 || shipTax > 0) {
        if (y + 24 > pageBottom) {
          doc.addPage()
          y = drawHeaderBanner(true)
          y = drawTableHeader(y)
        }
        doc.fillColor('#0f172a').fontSize(8)
        let cx = pageLeft + 4
        drawMixedText(doc, 'Shipping & Handling Charges', cx, y + 5, { width: cols[0].w - 6 })
        cx += cols[0].w + cols[1].w + cols[2].w + cols[3].w
        drawMixedText(doc, formatInrFromPaise(shipTaxable), cx, y + 5, { width: cols[4].w - 6, align: 'right' })
        cx += cols[4].w + cols[5].w
        drawMixedText(doc, formatInrFromPaise(shipTax), cx, y + 5, { width: cols[6].w - 6, align: 'right' })
        cx += cols[6].w
        drawMixedText(doc, formatInrFromPaise(shipTaxable + shipTax), cx, y + 5, { bold: true, width: cols[7].w - 6, align: 'right' })
        y += 22
        doc.moveTo(pageLeft, y).lineTo(pageLeft + pageWidth, y).strokeColor('#e2e8f0').lineWidth(0.5).stroke()
      }

      // Keep Totals + Tax Breakdown + Words + Signature block together
      const totalsReserve = 175 + breakdowns.length * 16 + (invoice.irn ? 44 : 0)
      if (y + totalsReserve > pageBottom) {
        doc.addPage()
        y = drawHeaderBanner(true)
      }

      y += 10
      // Tax Breakdown by Rate & HSN
      if (breakdowns.length > 0) {
        doc.fontSize(8).fillColor('#475569')
        drawMixedText(doc, 'TAX BREAKDOWN BY HSN / GST RATE', pageLeft, y, { bold: true, width: pageWidth })
        y += 13
        for (const b of breakdowns) {
          doc.fontSize(7.8).fillColor('#0f172a')
          const line = `HSN ${b.hsnSacCode} @ ${formatRatePercent(b.gstRateBps)}: Taxable ${formatInrFromPaise(b.taxableValuePaise)} | CGST ${formatInrFromPaise(b.cgstPaise)} | SGST ${formatInrFromPaise(b.sgstPaise)} | UTGST ${formatInrFromPaise(b.utgstPaise)} | IGST ${formatInrFromPaise(b.igstPaise)} | Total Tax ${formatInrFromPaise(b.totalTaxPaise)}`
          drawMixedText(doc, line, pageLeft, y, { width: pageWidth })
          y += 14
        }
        y += 6
      }

      // Summary Totals Box
      const sumW = 240
      const sumX = pageLeft + pageWidth - sumW
      const summaryRows = [
        ['Total Taxable Value', formatInrFromPaise(invoice.taxableValuePaise)],
        Number(invoice.discountPaise) > 0 ? ['Total Discount', `-${formatInrFromPaise(invoice.discountPaise)}`] : null,
        Number(invoice.cgstPaise) > 0 ? ['CGST', formatInrFromPaise(invoice.cgstPaise)] : null,
        Number(invoice.sgstPaise) > 0 ? ['SGST', formatInrFromPaise(invoice.sgstPaise)] : null,
        Number(invoice.utgstPaise) > 0 ? ['UTGST', formatInrFromPaise(invoice.utgstPaise)] : null,
        Number(invoice.igstPaise) > 0 ? ['IGST', formatInrFromPaise(invoice.igstPaise)] : null,
        ['Total GST', formatInrFromPaise(invoice.totalTaxPaise)],
      ].filter(Boolean)

      const boxHeight = summaryRows.length * 14 + 26
      doc.roundedRect(sumX, y, sumW, boxHeight, 4).strokeColor('#cbd5e1').lineWidth(0.7).stroke()

      let sy = y + 6
      for (const [label, val] of summaryRows) {
        doc.fontSize(8.2).fillColor('#334155')
        drawMixedText(doc, label, sumX + 8, sy, { width: 120 })
        drawMixedText(doc, val, sumX + 128, sy, { width: 104, align: 'right' })
        sy += 14
      }
      doc.moveTo(sumX + 6, sy).lineTo(sumX + sumW - 6, sy).strokeColor('#94a3b8').lineWidth(0.6).stroke()
      sy += 4
      doc.fontSize(9.5).fillColor('#0f172a')
      drawMixedText(doc, 'Grand Total', sumX + 8, sy, { bold: true, width: 110 })
      drawMixedText(doc, formatInrFromPaise(invoice.grandTotalPaise), sumX + 118, sy, { bold: true, width: 114, align: 'right' })

      // Amount in Words on the left
      const wordsW = pageWidth - sumW - 16
      doc.fontSize(8).fillColor('#475569')
      drawMixedText(doc, 'GRAND TOTAL IN WORDS', pageLeft, y, { bold: true, width: wordsW })
      doc.fontSize(8.3).fillColor('#0f172a')
      drawMixedText(doc, paiseToIndianWords(invoice.grandTotalPaise), pageLeft, y + 12, { width: wordsW, lineGap: 1.5 })
      doc.fontSize(8).fillColor('#475569')
      drawMixedText(doc, 'GST AMOUNT IN WORDS', pageLeft, y + 40, { bold: true, width: wordsW })
      doc.fontSize(8.2).fillColor('#0f172a')
      drawMixedText(doc, paiseToIndianWords(invoice.totalTaxPaise), pageLeft, y + 52, { width: wordsW, lineGap: 1.5 })

      y += Math.max(boxHeight, 84) + 14

      // Genuine IRN / Ack / QR only if present
      if (invoice.irn) {
        doc.fontSize(8).fillColor('#0f172a')
        drawMixedText(
          doc,
          `IRN: ${invoice.irn}${invoice.ackNo ? `  |  Ack No: ${invoice.ackNo}` : ''}${invoice.ackDate ? `  |  Ack Date: ${formatDateIst(invoice.ackDate)}` : ''}`,
          pageLeft,
          y,
          { bold: true, width: pageWidth },
        )
        y += 14
      }

      // Authorized Signatory (only if genuine signatory name exists in supplier snapshot)
      if (supplier.authorizedSignatoryName) {
        doc.fontSize(8.2).fillColor('#334155')
        drawMixedText(
          doc,
          `For ${supplier.legalName || supplier.storeName || 'Supplier'} — Authorized Signatory: ${supplier.authorizedSignatoryName}`,
          pageLeft,
          y,
          { width: pageWidth, align: 'right' },
        )
      }

      // Page numbers on all buffered pages
      const range = doc.bufferedPageRange()
      for (let i = 0; i < range.count; i += 1) {
        doc.switchToPage(range.start + i)
        doc.page.margins.bottom = 10
        doc.font('NotoLatin').fontSize(7.5).fillColor('#64748b')
        doc.text(
          `Page ${i + 1} of ${range.count}  |  Green Hour Energy — Computer-generated GST Tax Invoice`,
          pageLeft,
          doc.page.height - 28,
          { width: pageWidth, align: 'center', lineBreak: false },
        )
      }

      doc.end()
    } catch (err) {
      reject(err)
    }
  })
}

/**
 * Renders a deterministic A4 GST Credit Note PDF exclusively from immutable credit note & original invoice snapshots.
 */
export async function renderCreditNotePdfBuffer(creditNote, { isSample = false, logoBuffer = null } = {}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 36,
        bufferPages: true,
        info: {
          Title: `Tax Credit Note ${creditNote.creditNoteNumber || ''}`,
          Author: 'Green Hour Energy Marketplace',
          Subject: `GST Tax Credit Note ${creditNote.creditNoteNumber || ''}`,
          Creator: `AminoWeb GST Engine (${INVOICE_PDF_TEMPLATE_VERSION})`,
        },
      })

      doc.registerFont('NotoLatin', FONT_PATHS.latinRegular)
      doc.registerFont('NotoLatinBold', FONT_PATHS.latinBold)
      doc.registerFont('NotoDevanagari', FONT_PATHS.devanagariRegular)
      doc.registerFont('NotoDevanagariBold', FONT_PATHS.devanagariBold)
      doc.registerFont('NotoTamil', FONT_PATHS.tamilRegular)
      doc.registerFont('NotoTamilBold', FONT_PATHS.tamilBold)

      const chunks = []
      doc.on('data', (c) => chunks.push(c))
      doc.on('error', reject)
      doc.on('end', () => {
        const buffer = Buffer.concat(chunks)
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
        resolve({
          buffer,
          sha256,
          templateVersion: INVOICE_PDF_TEMPLATE_VERSION,
        })
      })

      const pageLeft = 36
      const pageWidth = doc.page.width - 72
      const pageBottom = doc.page.height - 46
      const supplier = creditNote.supplierSnapshot || {}
      const buyer = creditNote.buyerBillingSnapshot || {}
      const items = Array.isArray(creditNote.items) ? creditNote.items : []

      const drawWatermarkIfSample = () => {
        if (!isSample) return
        doc.save()
        doc.fillColor('#dc2626').opacity(0.14).font('NotoLatinBold').fontSize(42)
        doc.rotate(-30, { origin: [doc.page.width / 2, doc.page.height / 2] })
        doc.text('SAMPLE - NOT VALID', 60, doc.page.height / 2 - 20, {
          width: doc.page.width - 120,
          align: 'center',
        })
        doc.restore()
        doc.opacity(1).fillColor('#0f172a')
      }

      const drawHeader = (continued = false) => {
        drawWatermarkIfSample()
        let y = 36
        const hasLogo = Boolean(!continued && Buffer.isBuffer(logoBuffer) && logoBuffer.length > 0)
        if (hasLogo) {
          doc.image(logoBuffer, pageLeft, y, { fit: [100, 34] })
        }
        const titleText = isSample ? 'TAX CREDIT NOTE\n(SAMPLE - NOT VALID)' : 'TAX CREDIT NOTE'
        const titleX = hasLogo ? pageLeft + 110 : pageLeft
        const titleW = hasLogo ? pageWidth * 0.56 - 110 : pageWidth * 0.56
        const rightX = pageLeft + pageWidth * 0.56
        const rightW = pageWidth * 0.44
        const rightText = `Credit Note No: ${creditNote.creditNoteNumber || '—'}`

        doc.fontSize(14).fillColor('#0f172a')
        const titleH = measureMixedTextHeight(doc, titleText, titleW, 14)
        drawMixedText(doc, titleText, titleX, y, { bold: true, width: titleW })

        doc.fontSize(9).fillColor('#475569')
        const rightH = measureMixedTextHeight(doc, rightText, rightW, 9)
        drawMixedText(doc, rightText, rightX, y + 2, { bold: true, width: rightW, align: 'right' })

        y += Math.max(titleH, rightH, hasLogo ? 36 : 0) + 6
        doc.fontSize(8.5).fillColor('#334155')
        const metaLine = `Date: ${formatDateIst(creditNote.issuedAt)}  |  FY: ${creditNote.financialYear || '—'}  |  Original Invoice: ${creditNote.originalInvoiceNumber || '—'} (${formatDateIst(creditNote.originalInvoiceIssuedAt)})`
        const metaH = measureMixedTextHeight(doc, metaLine, pageWidth, 8.5)
        drawMixedText(doc, metaLine, pageLeft, y, { width: pageWidth })
        y += metaH + 5
        doc.moveTo(pageLeft, y).lineTo(pageLeft + pageWidth, y).strokeColor('#cbd5e1').lineWidth(0.8).stroke()
        y += 8

        if (continued) return y

        const colW = (pageWidth - 16) / 2
        const supLines = [
          supplier.legalName || supplier.storeName || '—',
          supplier.storeName && supplier.storeName !== supplier.legalName ? `Trade Name: ${supplier.storeName}` : '',
          `GSTIN: ${supplier.gstin || creditNote.supplierGstin || 'Unregistered'}  |  State: ${formatStateWithCode(supplier.gstStateCode)}`,
          formatAddress(supplier.registeredAddress) ? `Reg. Address: ${formatAddress(supplier.registeredAddress)}` : '',
        ].filter(Boolean)

        const buyerAddr = formatAddress(buyer)
        const buyLines = [
          buyer.billingType === 'b2b' ? (buyer.businessLegalName || buyer.recipientName || 'Business Buyer') : (buyer.recipientName || 'Buyer'),
          buyer.billingType === 'b2b' && buyer.buyerGstin ? `Buyer GSTIN: ${buyer.buyerGstin}` : '',
          buyerAddr ? `Billing: ${buyerAddr}` : '',
          `Place of Supply: ${formatStateWithCode(creditNote.placeOfSupplyStateCode)}  |  Supply: ${formatSupplyTypeLabel(creditNote.supplyType)}`,
        ].filter(Boolean)

        const supText = supLines.join('\n')
        const buyText = buyLines.join('\n')
        const boxH = Math.max(
          measureMixedTextHeight(doc, supText, colW - 12, 8.2),
          measureMixedTextHeight(doc, buyText, colW - 12, 8.2),
          52,
        ) + 22

        doc.roundedRect(pageLeft, y, colW, boxH, 4).strokeColor('#e2e8f0').lineWidth(0.7).stroke()
        doc.roundedRect(pageLeft + colW + 16, y, colW, boxH, 4).strokeColor('#e2e8f0').lineWidth(0.7).stroke()

        doc.fontSize(8).fillColor('#475569')
        drawMixedText(doc, 'SUPPLIER DETAILS', pageLeft + 6, y + 5, { bold: true, width: colW - 12 })
        drawMixedText(doc, 'BUYER DETAILS & PLACE OF SUPPLY', pageLeft + colW + 22, y + 5, { bold: true, width: colW - 12 })
        doc.fontSize(8.2).fillColor('#0f172a')
        drawMixedText(doc, supText, pageLeft + 6, y + 17, { width: colW - 12, lineGap: 1.5 })
        drawMixedText(doc, buyText, pageLeft + colW + 22, y + 17, { width: colW - 12, lineGap: 1.5 })

        y += boxH + 8
        doc.fontSize(8.2).fillColor('#334155')
        drawMixedText(doc, `Reason for Credit Note: ${creditNote.reason || '—'}`, pageLeft, y, { bold: true, width: pageWidth })
        return y + 16
      }

      const cols = [
        { label: 'Original Item / HSN / UQC', w: 193, align: 'left' },
        { label: 'Credited Qty', w: 56, align: 'right' },
        { label: 'Taxable Adj.', w: 72, align: 'right' },
        { label: 'GST %', w: 46, align: 'right' },
        { label: 'Tax Adj.', w: 74, align: 'right' },
        { label: 'Credited Total', w: 82, align: 'right' },
      ]

      const drawTableHeader = (y) => {
        doc.rect(pageLeft, y, pageWidth, 20).fillColor('#f1f5f9').fill()
        doc.fillColor('#0f172a').fontSize(7.8)
        let cx = pageLeft + 4
        for (const c of cols) {
          drawMixedText(doc, c.label, cx, y + 6, { bold: true, width: c.w - 6, align: c.align })
          cx += c.w
        }
        return y + 22
      }

      let y = drawHeader(false)
      y = drawTableHeader(y)

      for (const it of items) {
        const descText = `${it.titleSnapshot || `Item #${it.invoiceItemId}`}\nHSN/SAC: ${it.hsnSacCode || '—'}  |  UQC: ${it.uqc || 'NOS'}`
        const descH = measureMixedTextHeight(doc, descText, cols[0].w - 6, 8)
        const rowH = Math.max(24, descH + 8)
        if (y + rowH > pageBottom) {
          doc.addPage()
          y = drawHeader(true)
          y = drawTableHeader(y)
        }
        const itemTax = (Number(it.cgstPaise) || 0) + (Number(it.sgstPaise) || 0) + (Number(it.utgstPaise) || 0) + (Number(it.igstPaise) || 0)
        doc.fillColor('#0f172a').fontSize(8)
        let cx = pageLeft + 4
        drawMixedText(doc, descText, cx, y + 4, { width: cols[0].w - 6, lineGap: 1 })
        cx += cols[0].w
        drawMixedText(doc, String(it.quantity ?? 1), cx, y + 4, { width: cols[1].w - 6, align: 'right' })
        cx += cols[1].w
        drawMixedText(doc, formatInrFromPaise(it.taxableValuePaise), cx, y + 4, { width: cols[2].w - 6, align: 'right' })
        cx += cols[2].w
        drawMixedText(doc, formatRatePercent(it.gstRateBps), cx, y + 4, { width: cols[3].w - 6, align: 'right' })
        cx += cols[3].w
        drawMixedText(doc, formatInrFromPaise(itemTax), cx, y + 4, { width: cols[4].w - 6, align: 'right' })
        cx += cols[4].w
        drawMixedText(doc, formatInrFromPaise(it.lineTotalPaise), cx, y + 4, { bold: true, width: cols[5].w - 6, align: 'right' })
        y += rowH
        doc.moveTo(pageLeft, y).lineTo(pageLeft + pageWidth, y).strokeColor('#e2e8f0').lineWidth(0.5).stroke()
      }

      const shipTaxable = Number(creditNote.shippingTaxablePaise) || 0
      const shipTax = Number(creditNote.shippingTaxPaise) || 0
      if (shipTaxable > 0 || shipTax > 0) {
        doc.fillColor('#0f172a').fontSize(8)
        let cx = pageLeft + 4
        drawMixedText(doc, 'Shipping Adjustment', cx, y + 5, { width: cols[0].w - 6 })
        cx += cols[0].w + cols[1].w
        drawMixedText(doc, formatInrFromPaise(shipTaxable), cx, y + 5, { width: cols[2].w - 6, align: 'right' })
        cx += cols[2].w + cols[3].w
        drawMixedText(doc, formatInrFromPaise(shipTax), cx, y + 5, { width: cols[4].w - 6, align: 'right' })
        cx += cols[4].w
        drawMixedText(doc, formatInrFromPaise(shipTaxable + shipTax), cx, y + 5, { bold: true, width: cols[5].w - 6, align: 'right' })
        y += 22
      }

      if (y + 150 > pageBottom) {
        doc.addPage()
        y = drawHeader(true)
      }
      y += 12

      const sumW = 250
      const sumX = pageLeft + pageWidth - sumW
      const cnTaxableTotal = Number(creditNote.taxableValuePaise || 0)
      const itemsOnlyTaxable = Math.max(0, cnTaxableTotal - shipTaxable)
      const summaryRows = [
        shipTaxable > 0 ? ['Items Taxable Adj.', formatInrFromPaise(itemsOnlyTaxable)] : null,
        shipTaxable > 0 ? ['Shipping Taxable Adj.', formatInrFromPaise(shipTaxable)] : null,
        ['Taxable Adjustment', formatInrFromPaise(cnTaxableTotal)],
        Number(creditNote.cgstPaise) > 0 ? ['CGST Adjustment', formatInrFromPaise(creditNote.cgstPaise)] : null,
        Number(creditNote.sgstPaise) > 0 ? ['SGST Adjustment', formatInrFromPaise(creditNote.sgstPaise)] : null,
        Number(creditNote.utgstPaise) > 0 ? ['UTGST Adjustment', formatInrFromPaise(creditNote.utgstPaise)] : null,
        Number(creditNote.igstPaise) > 0 ? ['Items IGST Adj.', formatInrFromPaise(creditNote.igstPaise)] : null,
        shipTax > 0 ? ['Shipping GST Adj.', formatInrFromPaise(shipTax)] : null,
        ['Total GST Adjustment', formatInrFromPaise(creditNote.totalTaxPaise)],
      ].filter(Boolean)

      const boxHeight = summaryRows.length * 14 + 26
      doc.roundedRect(sumX, y, sumW, boxHeight, 4).strokeColor('#cbd5e1').lineWidth(0.7).stroke()
      let sy = y + 6
      for (const [label, val] of summaryRows) {
        doc.fontSize(8.2).fillColor('#334155')
        drawMixedText(doc, label, sumX + 8, sy, { width: 120 })
        drawMixedText(doc, val, sumX + 128, sy, { width: 104, align: 'right' })
        sy += 14
      }
      doc.moveTo(sumX + 6, sy).lineTo(sumX + sumW - 6, sy).strokeColor('#94a3b8').lineWidth(0.6).stroke()
      sy += 4
      doc.fontSize(9.5).fillColor('#0f172a')
      drawMixedText(doc, 'Total Credited Value', sumX + 8, sy, { bold: true, width: 118 })
      drawMixedText(doc, formatInrFromPaise(creditNote.grandTotalPaise), sumX + 126, sy, { bold: true, width: 106, align: 'right' })

      const wordsW = pageWidth - sumW - 16
      doc.fontSize(8).fillColor('#475569')
      drawMixedText(doc, 'TOTAL CREDITED IN WORDS', pageLeft, y, { bold: true, width: wordsW })
      doc.fontSize(8.3).fillColor('#0f172a')
      drawMixedText(doc, paiseToIndianWords(creditNote.grandTotalPaise), pageLeft, y + 12, { width: wordsW, lineGap: 1.5 })
      doc.fontSize(8).fillColor('#475569')
      drawMixedText(doc, 'GST ADJUSTMENT IN WORDS', pageLeft, y + 40, { bold: true, width: wordsW })
      doc.fontSize(8.2).fillColor('#0f172a')
      drawMixedText(doc, paiseToIndianWords(creditNote.totalTaxPaise), pageLeft, y + 52, { width: wordsW, lineGap: 1.5 })

      y += Math.max(boxHeight, 84) + 14
      if (supplier.authorizedSignatoryName) {
        doc.fontSize(8.2).fillColor('#334155')
        drawMixedText(
          doc,
          `For ${supplier.legalName || supplier.storeName || 'Supplier'} — Authorized Signatory: ${supplier.authorizedSignatoryName}`,
          pageLeft,
          y,
          { width: pageWidth, align: 'right' },
        )
      }

      const range = doc.bufferedPageRange()
      for (let i = 0; i < range.count; i += 1) {
        doc.switchToPage(range.start + i)
        doc.page.margins.bottom = 10
        doc.font('NotoLatin').fontSize(7.5).fillColor('#64748b')
        doc.text(
          `Page ${i + 1} of ${range.count}  |  Green Hour Energy — Computer-generated GST Credit Note`,
          pageLeft,
          doc.page.height - 28,
          { width: pageWidth, align: 'center', lineBreak: false },
        )
      }

      doc.end()
    } catch (err) {
      reject(err)
    }
  })
}
