import { parseWithSchema } from '../auth/auth.validators.js'
import { parsePositiveIntId } from '../buyer/buyer.validators.js'
import {
  adminReconcilePaymentSchema,
  listPaymentExceptionsSchema,
  resolvePaymentExceptionSchema,
  verifyPaymentSchema,
} from './payments.validators.js'

function getRequestMeta(req) {
  return {
    ipAddress: req.ip || null,
    userAgent: req.get('user-agent') || null,
  }
}

export function createPaymentsController(paymentsService, refundsService = null) {
  return {
    publicConfig(_req, res) {
      const data = paymentsService.getPublicConfig()
      return res.status(200).json({ success: true, data })
    },

    async initiate(req, res, next) {
      try {
        const orderId = parsePositiveIntId(req.params.id, 'order')
        const data = await paymentsService.initiateOrderPayment(req.auth.user.id, orderId, getRequestMeta(req))
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async verify(req, res, next) {
      try {
        const input = parseWithSchema(verifyPaymentSchema, req.body)
        const data = await paymentsService.verifyBrowserPayment(req.auth.user.id, input, getRequestMeta(req))
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async webhook(req, res, next) {
      try {
        const rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}), 'utf8')
        const signature = req.get('x-razorpay-signature') || ''
        const eventId = req.get('x-razorpay-event-id') || ''
        const data = await paymentsService.handleWebhook({ rawBodyBuffer, signature, eventId })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async adminReconcile(req, res, next) {
      try {
        const paymentId = parsePositiveIntId(req.params.id, 'payment')
        const input = parseWithSchema(adminReconcilePaymentSchema, req.body)
        const data = await paymentsService.reconcileAdminPayment(req.auth.user.id, paymentId, input, getRequestMeta(req))
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async listExceptions(req, res, next) {
      try {
        const filters = parseWithSchema(listPaymentExceptionsSchema, req.query)
        const data = await paymentsService.listPaymentExceptions(filters)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async getException(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'payment exception')
        const data = await paymentsService.getPaymentException(id)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async resolveException(req, res, next) {
      try {
        const id = parsePositiveIntId(req.params.id, 'payment exception')
        const input = parseWithSchema(resolvePaymentExceptionSchema, req.body)
        const data = await paymentsService.resolvePaymentException(req.auth.user.id, id, input, getRequestMeta(req))
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async reconcilePending(req, res, next) {
      try {
        const data = await paymentsService.reconcilePendingPayments({ actorId: req.auth.user.id })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async listAdminRefunds(req, res, next) {
      try {
        const data = await refundsService.listAdminRefunds({
          status: req.query.status || 'all',
          q: req.query.q || '',
          page: Math.max(1, Number(req.query.page || 1)),
          pageSize: Math.min(50, Math.max(1, Number(req.query.pageSize || 20))),
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async initiateObligationRefund(req, res, next) {
      try {
        const obligationId = parsePositiveIntId(req.params.id, 'refund obligation')
        const data = await refundsService.initiateObligationRefund(req.auth.user.id, obligationId, {
          requestMeta: getRequestMeta(req),
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async initiateExceptionRefund(req, res, next) {
      try {
        const exceptionId = parsePositiveIntId(req.params.id, 'payment exception')
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
        if (reason.length < 5) {
          const err = new Error('Exception refund reason must be at least 5 characters.')
          err.status = 422
          err.code = 'validation_error'
          err.publicMessage = err.message
          throw err
        }
        const data = await refundsService.initiateExceptionRefund(req.auth.user.id, exceptionId, {
          reason,
          requestMeta: getRequestMeta(req),
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async reconcileRefund(req, res, next) {
      try {
        const refundId = parsePositiveIntId(req.params.id, 'refund')
        const data = await refundsService.reconcileRefund(req.auth.user.id, refundId)
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async retryRefund(req, res, next) {
      try {
        const refundId = parsePositiveIntId(req.params.id, 'refund')
        const data = await refundsService.retryFailedRefund(req.auth.user.id, refundId, {
          requestMeta: getRequestMeta(req),
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },
  }
}
