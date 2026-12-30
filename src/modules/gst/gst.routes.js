import { Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { requireAuth } from '../../middleware/auth/require-auth.js'
import { requireRole } from '../../middleware/roles/require-role.js'
import { sellerLogoMultipartUpload } from '../../middleware/uploads/multipart-upload.js'
import { createCreditNoteService } from './credit-note.service.js'
import { createGstReportsService } from './gst-reports.service.js'
import { createGstController } from './gst.controller.js'
import { createGstService } from './gst.service.js'
import { createInvoiceService } from './invoice.service.js'

export function createGstRouter(pool) {
  const router = Router()
  const service = createGstService(pool)
  const invoiceService = createInvoiceService(pool)
  const creditNoteService = createCreditNoteService(pool)
  const reportsService = createGstReportsService(pool)
  const controller = createGstController(service, invoiceService, creditNoteService, reportsService)

  const gstWriteLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.auth?.user?.id ? `user:${req.auth.user.id}` : ipKeyGenerator(req.ip || '127.0.0.1')),
  })

  const gstPdfLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => (req.auth?.user?.id ? `pdf-user:${req.auth.user.id}` : ipKeyGenerator(req.ip || '127.0.0.1')),
  })

  // Seller GST & Invoice Settings + Product Tax Classification
  router.get('/seller/gst-settings', requireAuth(pool), requireRole('seller'), controller.getSellerSettings)
  router.put('/seller/gst-settings', requireAuth(pool), requireRole('seller'), controller.saveSellerSettings)
  router.post('/seller/gst-settings/submit', requireAuth(pool), requireRole('seller'), controller.submitSellerSettings)
  router.get('/seller/gst-settings/logo', requireAuth(pool), requireRole('seller'), gstPdfLimiter, controller.getSellerInvoiceLogo)
  router.post('/seller/gst-settings/logo', requireAuth(pool), requireRole('seller'), gstWriteLimiter, sellerLogoMultipartUpload(), controller.uploadSellerInvoiceLogo)
  router.delete('/seller/gst-settings/logo', requireAuth(pool), requireRole('seller'), gstWriteLimiter, controller.removeSellerInvoiceLogo)
  router.get('/seller/tax-profiles', requireAuth(pool), requireRole('seller'), controller.listSellerTaxProfiles)
  router.get('/seller/products/:id/tax', requireAuth(pool), requireRole('seller'), controller.getSellerProductTax)
  router.put('/seller/products/:id/tax', requireAuth(pool), requireRole('seller'), controller.assignSellerProductTax)
  router.post('/seller/gst/price-preview', requireAuth(pool), requireRole('seller'), controller.previewSellerGstPrice)

  // Seller Invoices, Preview, Issuance, E-Way Bill & Dispatch Eligibility
  router.get('/seller/invoices', requireAuth(pool), requireRole('seller'), controller.listSellerInvoices)
  router.get('/seller/gst/eway-rules', requireAuth(pool), requireRole('seller'), controller.getSellerEwayRules)
  router.get('/seller/invoices/:id', requireAuth(pool), requireRole('seller'), controller.getSellerInvoiceDetail)
  router.get('/seller/invoices/:id/pdf', requireAuth(pool), requireRole('seller'), gstPdfLimiter, controller.downloadSellerInvoicePdf)
  router.post('/seller/invoices/:id/retry-pdf', requireAuth(pool), requireRole('seller'), gstWriteLimiter, controller.retrySellerInvoicePdf)
  router.post('/seller/invoices/:id/eway-bill', requireAuth(pool), requireRole('seller'), gstWriteLimiter, controller.recordSellerEwayBill)
  router.get('/seller/orders/:suborderId/invoice-preview', requireAuth(pool), requireRole('seller'), controller.getSellerInvoicePreview)
  router.post('/seller/orders/:suborderId/invoices', requireAuth(pool), requireRole('seller'), gstWriteLimiter, controller.issueSellerInvoice)
  router.get('/seller/orders/:suborderId/dispatch-eligibility', requireAuth(pool), requireRole('seller'), controller.getSellerDispatchEligibility)

  // Buyer Invoices & Pre-Invoice Billing Corrections
  router.get('/buyer/orders/:orderId/invoices', requireAuth(pool), requireRole('buyer'), controller.listBuyerOrderInvoices)
  router.get('/buyer/invoices/:id', requireAuth(pool), requireRole('buyer'), controller.getBuyerInvoiceDetail)
  router.get('/buyer/invoices/:id/pdf', requireAuth(pool), requireRole('buyer'), gstPdfLimiter, controller.downloadBuyerInvoicePdf)
  router.patch('/buyer/orders/:orderId/billing', requireAuth(pool), requireRole('buyer'), gstWriteLimiter, controller.correctBuyerOrderBilling)

  // Super Admin GST Verification Queue & Tax Profile Management
  router.get('/admin/gst/sellers', requireAuth(pool), requireRole('admin'), controller.listAdminSellerGstQueue)
  router.get('/admin/gst/sellers/:sellerId', requireAuth(pool), requireRole('admin'), controller.getAdminSellerGstDetail)
  router.post('/admin/gst/sellers/:sellerId/review', requireAuth(pool), requireRole('admin'), controller.reviewAdminSellerGst)

  router.get('/admin/gst/governance-status', requireAuth(pool), requireRole('admin'), controller.getAdminGovernanceStatus)
  router.get('/admin/gst/tax-profiles', requireAuth(pool), requireRole('admin'), controller.listAdminTaxProfiles)
  router.post('/admin/gst/tax-profiles', requireAuth(pool), requireRole('admin'), controller.createAdminTaxProfile)
  router.patch('/admin/gst/tax-profiles/:id', requireAuth(pool), requireRole('admin'), controller.updateAdminTaxProfile)
  router.post('/admin/gst/tax-profiles/:id/submit', requireAuth(pool), requireRole('admin'), controller.submitAdminTaxProfile)
  router.post('/admin/gst/tax-profiles/:id/activate', requireAuth(pool), requireRole('admin'), controller.activateAdminTaxProfile)
  router.get('/admin/gst/tax-profiles/:id/retirement-impact', requireAuth(pool), requireRole('admin'), controller.getAdminTaxProfileRetirementImpact)
  router.post('/admin/gst/tax-profiles/:id/retire', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.retireAdminTaxProfile)
  router.delete('/admin/gst/tax-profiles/:id', requireAuth(pool), requireRole('admin'), controller.deleteAdminTaxProfile)

  router.get('/admin/gst/category-defaults', requireAuth(pool), requireRole('admin'), controller.listAdminCategoryTaxDefaults)
  router.post('/admin/gst/category-defaults', requireAuth(pool), requireRole('admin'), controller.createAdminCategoryTaxDefault)
  router.delete('/admin/gst/category-defaults/:id', requireAuth(pool), requireRole('admin'), controller.deactivateAdminCategoryTaxDefault)

  // Super Admin E-Way Bill Configuration & Invoice Management
  router.get('/admin/gst/eway-thresholds', requireAuth(pool), requireRole('admin'), controller.listAdminEwayThresholds)
  router.post('/admin/gst/eway-thresholds', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.createAdminEwayThreshold)
  router.patch('/admin/gst/eway-thresholds/:id', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.toggleAdminEwayThreshold)

  router.get('/admin/invoices', requireAuth(pool), requireRole('admin'), controller.listAdminInvoices)
  router.get('/admin/invoices/:id', requireAuth(pool), requireRole('admin'), controller.getAdminInvoiceDetail)
  router.get('/admin/invoices/:id/pdf', requireAuth(pool), requireRole('admin'), gstPdfLimiter, controller.downloadAdminInvoicePdf)
  router.post('/admin/invoices/:id/retry-pdf', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.retryAdminInvoicePdf)
  router.get('/admin/invoices/:id/events', requireAuth(pool), requireRole('admin'), controller.getAdminInvoiceEvents)

  // D19.5 Credit Notes (fail closed 503 gst_credit_notes_unavailable until 030 + flag enabled)
  router.post('/seller/credit-note-adjustments', requireAuth(pool), requireRole('seller'), gstWriteLimiter, controller.requestCreditNoteAdjustment)
  router.get('/seller/credit-notes', requireAuth(pool), requireRole('seller'), controller.listSellerCreditNotes)
  router.get('/seller/credit-notes/:id', requireAuth(pool), requireRole('seller'), controller.getSellerCreditNoteDetail)
  router.get('/seller/credit-notes/:id/pdf', requireAuth(pool), requireRole('seller'), gstPdfLimiter, controller.downloadSellerCreditNotePdf)
  router.post('/seller/credit-notes/:id/retry-pdf', requireAuth(pool), requireRole('seller'), gstWriteLimiter, controller.retrySellerCreditNotePdf)

  router.get('/buyer/orders/:orderId/credit-notes', requireAuth(pool), requireRole('buyer'), controller.listBuyerOrderCreditNotes)
  router.get('/buyer/credit-notes/:id', requireAuth(pool), requireRole('buyer'), controller.getBuyerCreditNoteDetail)
  router.get('/buyer/credit-notes/:id/pdf', requireAuth(pool), requireRole('buyer'), gstPdfLimiter, controller.downloadBuyerCreditNotePdf)

  router.post('/admin/credit-note-adjustments', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.requestCreditNoteAdjustment)
  router.post('/admin/credit-note-adjustments/:id/review', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.reviewCreditNoteAdjustment)
  router.post('/admin/credit-note-adjustments/:id/issue', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.issueCreditNote)
  router.get('/admin/credit-notes', requireAuth(pool), requireRole('admin'), controller.listAdminCreditNotes)
  router.get('/admin/credit-notes/:id', requireAuth(pool), requireRole('admin'), controller.getAdminCreditNoteDetail)
  router.get('/admin/credit-notes/:id/pdf', requireAuth(pool), requireRole('admin'), gstPdfLimiter, controller.downloadAdminCreditNotePdf)
  router.post('/admin/credit-notes/:id/retry-pdf', requireAuth(pool), requireRole('admin'), gstWriteLimiter, controller.retryAdminCreditNotePdf)

  // D19.7 GST Reports, Reconciliation & CSV Exports
  router.get('/admin/gst/reports/summary', requireAuth(pool), requireRole('admin'), controller.getAdminGstReportSummary)
  router.get('/admin/gst/reports/reconciliation', requireAuth(pool), requireRole('admin'), controller.getAdminGstReconciliation)
  router.get('/admin/gst/reports/export', requireAuth(pool), requireRole('admin'), gstPdfLimiter, controller.exportAdminGstReportCsv)

  router.get('/seller/gst/reports/:reportType', requireAuth(pool), requireRole('seller'), controller.getSellerGstReport)
  router.get('/seller/gst/reconciliation', requireAuth(pool), requireRole('seller'), controller.getSellerGstReconciliation)
  router.get('/seller/gst/reports/:reportType/export', requireAuth(pool), requireRole('seller'), gstPdfLimiter, controller.exportSellerGstReportCsv)

  return router
}
