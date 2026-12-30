export function createGstController(service, invoiceService, creditNoteService = null, reportsService = null) {
  return {
    async getSellerSettings(req, res, next) {
      try {
        const data = await service.getSellerSettings(req.auth)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async saveSellerSettings(req, res, next) {
      try {
        const data = await service.saveSellerSettings(req.auth, req.body, { submit: false })
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async submitSellerSettings(req, res, next) {
      try {
        const data = await service.saveSellerSettings(req.auth, req.body, { submit: true })
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getSellerProductTax(req, res, next) {
      try {
        const data = await service.getProductTaxInfo(req.auth, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async assignSellerProductTax(req, res, next) {
      try {
        const data = await service.assignProductTaxProfile(req.auth, Number(req.params.id), req.body)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async previewSellerGstPrice(req, res, next) {
      try {
        const data = await service.previewSellerProductPrice(req.auth, req.body)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listSellerTaxProfiles(req, res, next) {
      try {
        const data = await service.listTaxProfiles({ activeOnly: true, search: String(req.query.search || '') })
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listAdminSellerGstQueue(req, res, next) {
      try {
        const data = await service.listAdminSellerGstQueue(req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getAdminSellerGstDetail(req, res, next) {
      try {
        const data = await service.getAdminSellerGstDetail(Number(req.params.sellerId))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async reviewAdminSellerGst(req, res, next) {
      try {
        const data = await service.reviewSellerGstSettings(req.auth.user.id, Number(req.params.sellerId), req.body)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getAdminGovernanceStatus(req, res, next) {
      try {
        const data = await service.getAdminGovernanceStatus()
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listAdminTaxProfiles(req, res, next) {
      try {
        const activeOnly = req.query.activeOnly === 'true'
        const data = await service.listTaxProfiles({ activeOnly, search: String(req.query.search || '') })
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async createAdminTaxProfile(req, res, next) {
      try {
        const data = await service.createTaxProfile(req.auth.user.id, req.body)
        res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async updateAdminTaxProfile(req, res, next) {
      try {
        const data = await service.updateTaxProfile(req.auth.user.id, Number(req.params.id), req.body)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async submitAdminTaxProfile(req, res, next) {
      try {
        const data = await service.submitTaxProfileForActivation(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async activateAdminTaxProfile(req, res, next) {
      try {
        const data = await service.activateTaxProfile(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async deleteAdminTaxProfile(req, res, next) {
      try {
        const data = await service.deleteTaxProfile(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listAdminCategoryTaxDefaults(req, res, next) {
      try {
        const data = await service.listCategoryTaxDefaults()
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async createAdminCategoryTaxDefault(req, res, next) {
      try {
        const data = await service.createCategoryTaxDefault(req.auth.user.id, req.body)
        res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async deactivateAdminCategoryTaxDefault(req, res, next) {
      try {
        const data = await service.deactivateCategoryTaxDefault(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getAdminTaxProfileRetirementImpact(req, res, next) {
      try {
        const data = await service.getTaxProfileRetirementImpact(Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async retireAdminTaxProfile(req, res, next) {
      try {
        const data = await service.retireTaxProfile(req.auth.user.id, Number(req.params.id), req.body || {})
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    // --- E-Way Bill Management ---
    async listAdminEwayThresholds(req, res, next) {
      try {
        const data = await invoiceService.listAdminEwayThresholds()
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async createAdminEwayThreshold(req, res, next) {
      try {
        const data = await invoiceService.createAdminEwayThreshold(req.auth.user.id, req.body)
        res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async toggleAdminEwayThreshold(req, res, next) {
      try {
        const data = await invoiceService.toggleAdminEwayThreshold(req.auth.user.id, Number(req.params.id), req.body || {})
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getSellerEwayRules(req, res, next) {
      try {
        const data = await invoiceService.getEwayBillRules()
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async recordSellerEwayBill(req, res, next) {
      try {
        const data = await invoiceService.recordSellerManualEwayBill(req.auth, Number(req.params.id), req.body || {})
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    // --- Invoices & Dispatch Eligibility ---
    async getSellerInvoicePreview(req, res, next) {
      try {
        const data = await invoiceService.getSellerInvoicePreview(req.auth, Number(req.params.suborderId))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async issueSellerInvoice(req, res, next) {
      try {
        const idempotencyKey = req.get('Idempotency-Key') || req.body?.idempotencyKey
        const data = await invoiceService.issueSellerInvoice(req.auth, Number(req.params.suborderId), { idempotencyKey })
        res.status(data.idempotentReplay ? 200 : 201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getSellerDispatchEligibility(req, res, next) {
      try {
        const sellerId = req.auth.sellerProfile?.id
        if (!sellerId) {
          return res.status(403).json({
            success: false,
            error: { code: 'forbidden', message: 'Seller profile required.' },
            meta: { requestId: req.id },
          })
        }
        const data = await invoiceService.evaluateDispatchEligibility(Number(req.params.suborderId), { sellerId })
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listSellerInvoices(req, res, next) {
      try {
        const data = await invoiceService.listSellerInvoices(req.auth, req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getSellerInvoiceDetail(req, res, next) {
      try {
        const data = await invoiceService.getSellerInvoiceDetail(req.auth, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listBuyerOrderInvoices(req, res, next) {
      try {
        const data = await invoiceService.listBuyerOrderInvoices(req.auth.user.id, Number(req.params.orderId))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getBuyerInvoiceDetail(req, res, next) {
      try {
        const data = await invoiceService.getBuyerInvoiceDetail(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async correctBuyerOrderBilling(req, res, next) {
      try {
        const data = await invoiceService.correctBuyerOrderBilling(req.auth.user.id, Number(req.params.orderId), req.body)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listAdminInvoices(req, res, next) {
      try {
        const data = await invoiceService.listAdminInvoices(req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getAdminInvoiceDetail(req, res, next) {
      try {
        const data = await invoiceService.getAdminInvoiceDetail(Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getAdminInvoiceEvents(req, res, next) {
      try {
        const data = await invoiceService.getAdminInvoiceEvents(Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    // --- D19.5 Credit Note Core ---
    async requestCreditNoteAdjustment(req, res, next) {
      try {
        const data = await creditNoteService.requestCreditNoteAdjustment(req.auth, req.body || {})
        res.status(201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async reviewCreditNoteAdjustment(req, res, next) {
      try {
        const data = await creditNoteService.reviewCreditNoteAdjustment(
          req.auth.user.id,
          Number(req.params.id),
          req.body || {},
        )
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async issueCreditNote(req, res, next) {
      try {
        const idempotencyEventId = req.get('Idempotency-Key') || req.body?.idempotencyEventId
        const data = await creditNoteService.issueCreditNote(req.auth, Number(req.params.id), { idempotencyEventId })
        res.status(data.idempotentReplay ? 200 : 201).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listBuyerOrderCreditNotes(req, res, next) {
      try {
        const data = await creditNoteService.listBuyerOrderCreditNotes(req.auth.user.id, Number(req.params.orderId))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getBuyerCreditNoteDetail(req, res, next) {
      try {
        const data = await creditNoteService.getBuyerCreditNoteDetail(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async downloadBuyerCreditNotePdf(req, res, next) {
      try {
        const { buffer, filename } = await creditNoteService.getBuyerCreditNotePdf(req.auth.user.id, Number(req.params.id))
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(buffer)
      } catch (err) {
        next(err)
      }
    },

    async listSellerCreditNotes(req, res, next) {
      try {
        const data = await creditNoteService.listSellerCreditNotes(req.auth, req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getSellerCreditNoteDetail(req, res, next) {
      try {
        const data = await creditNoteService.getSellerCreditNoteDetail(req.auth, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async downloadSellerCreditNotePdf(req, res, next) {
      try {
        const { buffer, filename } = await creditNoteService.getSellerCreditNotePdf(req.auth, Number(req.params.id))
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(buffer)
      } catch (err) {
        next(err)
      }
    },

    async retrySellerCreditNotePdf(req, res, next) {
      try {
        const data = await creditNoteService.sellerRetryCreditNotePdf(req.auth, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async listAdminCreditNotes(req, res, next) {
      try {
        const data = await creditNoteService.listAdminCreditNotes(req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getAdminCreditNoteDetail(req, res, next) {
      try {
        const data = await creditNoteService.getAdminCreditNoteDetail(Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async downloadAdminCreditNotePdf(req, res, next) {
      try {
        const { buffer, filename } = await creditNoteService.getAdminCreditNotePdf(Number(req.params.id), req.auth.user.id)
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(buffer)
      } catch (err) {
        next(err)
      }
    },

    async retryAdminCreditNotePdf(req, res, next) {
      try {
        const data = await creditNoteService.adminRetryCreditNotePdf(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async downloadBuyerInvoicePdf(req, res, next) {
      try {
        const { buffer, filename } = await invoiceService.getBuyerInvoicePdf(req.auth.user.id, Number(req.params.id))
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(buffer)
      } catch (err) {
        next(err)
      }
    },

    async downloadSellerInvoicePdf(req, res, next) {
      try {
        const { buffer, filename } = await invoiceService.getSellerInvoicePdf(req.auth, Number(req.params.id))
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(buffer)
      } catch (err) {
        next(err)
      }
    },

    async downloadAdminInvoicePdf(req, res, next) {
      try {
        const { buffer, filename } = await invoiceService.getAdminInvoicePdf(Number(req.params.id), req.auth.user.id)
        res.setHeader('Content-Type', 'application/pdf')
        res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(buffer)
      } catch (err) {
        next(err)
      }
    },

    async retryAdminInvoicePdf(req, res, next) {
      try {
        const data = await invoiceService.adminRetryInvoicePdf(req.auth.user.id, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async retrySellerInvoicePdf(req, res, next) {
      try {
        const data = await invoiceService.sellerRetryInvoicePdf(req.auth, Number(req.params.id))
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    // D19.7 GST Reports, Reconciliation & CSV Exports
    async getAdminGstReportSummary(req, res, next) {
      try {
        const data = await reportsService.getAdminReportSummary(req.auth, req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getAdminGstReconciliation(req, res, next) {
      try {
        const data = await reportsService.getReconciliationReport(req.auth, req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async exportAdminGstReportCsv(req, res, next) {
      try {
        const reportType = String(req.query?.reportType || 'summary')
        const result = await reportsService.exportReportCsv(req.auth, {
          scope: 'admin',
          reportType,
          filters: req.query,
        })
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('X-Report-Row-Count', String(result.rowCount))
        res.setHeader('X-Report-Row-Cap-Reached', result.capped ? 'true' : 'false')
        res.send(result.csv)
      } catch (err) {
        next(err)
      }
    },

    async getSellerGstReport(req, res, next) {
      try {
        const data = await reportsService.getSellerReport(req.auth, String(req.params.reportType || ''), req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getSellerGstReconciliation(req, res, next) {
      try {
        const data = await reportsService.getReconciliationReport(req.auth, req.query)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async exportSellerGstReportCsv(req, res, next) {
      try {
        const reportType = String(req.params.reportType || 'sales_register')
        const result = await reportsService.exportReportCsv(req.auth, {
          scope: 'seller',
          reportType,
          filters: req.query,
        })
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('X-Report-Row-Count', String(result.rowCount))
        res.setHeader('X-Report-Row-Cap-Reached', result.capped ? 'true' : 'false')
        res.send(result.csv)
      } catch (err) {
        next(err)
      }
    },

    // D19 Seller Invoice Logo (031)
    async uploadSellerInvoiceLogo(req, res, next) {
      try {
        const data = await service.uploadSellerInvoiceLogo(req.auth, req.uploadedDocument || req.file)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },

    async getSellerInvoiceLogo(req, res, next) {
      try {
        const { buffer, mimeType } = await service.getSellerInvoiceLogo(req.auth)
        res.setHeader('Content-Type', mimeType)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.send(buffer)
      } catch (err) {
        next(err)
      }
    },

    async removeSellerInvoiceLogo(req, res, next) {
      try {
        const data = await service.removeSellerInvoiceLogo(req.auth)
        res.json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        next(err)
      }
    },
  }
}
