import express, { Router } from 'express'
import { requireAuth } from '../../middleware/auth/require-auth.js'
import { requireVerifiedEmail } from '../../middleware/auth/require-verified-email.js'
import { requireRole } from '../../middleware/roles/require-role.js'
import { createPaymentsController } from './payments.controller.js'
import { createPaymentsService } from './payments.service.js'
import { createRefundsService } from './refunds.service.js'

export function createWebhookRouter(pool, options = {}) {
  const router = Router()
  const service = options.paymentsService || createPaymentsService(pool, options)
  const controller = createPaymentsController(service)

  router.post(
    '/webhooks/razorpay',
    express.raw({ type: 'application/json', limit: '256kb' }),
    controller.webhook,
  )

  return router
}

export function createPaymentsRouter(pool, options = {}) {
  const router = Router()
  const service = options.paymentsService || createPaymentsService(pool, options)
  const refundsService = options.refundsService || createRefundsService(pool, options)
  const controller = createPaymentsController(service, refundsService)

  router.get('/payments/config', requireAuth(pool), requireRole('buyer'), controller.publicConfig)
  router.post('/buyer/orders/:id/payment/initiate', requireAuth(pool), requireVerifiedEmail, requireRole('buyer'), controller.initiate)
  router.post('/payments/verify', requireAuth(pool), requireRole('buyer'), controller.verify)
  router.post('/admin/payments/reconcile-pending', requireAuth(pool), requireRole('admin'), controller.reconcilePending)
  router.post('/admin/payments/:id/reconcile', requireAuth(pool), requireRole('admin'), controller.adminReconcile)
  router.get('/admin/payment-exceptions', requireAuth(pool), requireRole('admin'), controller.listExceptions)
  router.get('/admin/payment-exceptions/:id', requireAuth(pool), requireRole('admin'), controller.getException)
  router.post('/admin/payment-exceptions/:id/resolve', requireAuth(pool), requireRole('admin'), controller.resolveException)
  router.post('/admin/payment-exceptions/:id/refund', requireAuth(pool), requireRole('admin'), controller.initiateExceptionRefund)

  router.get('/admin/refunds', requireAuth(pool), requireRole('admin'), controller.listAdminRefunds)
  router.post('/admin/refund-obligations/:id/initiate', requireAuth(pool), requireRole('admin'), controller.initiateObligationRefund)
  router.post('/admin/refunds/:id/reconcile', requireAuth(pool), requireRole('admin'), controller.reconcileRefund)
  router.post('/admin/refunds/:id/retry', requireAuth(pool), requireRole('admin'), controller.retryRefund)

  return router
}
