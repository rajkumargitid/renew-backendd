import { Router } from 'express'
import { requireAuth } from '../../middleware/auth/require-auth.js'
import { createAuthRateLimiter, createOtpRateLimiter } from '../../middleware/rate-limit/rate-limit.js'
import { createAuthController } from './auth.controller.js'
import { createAuthService } from './auth.service.js'

export function createAuthRouter(pool, options = {}) {
  const router = Router()
  const authService = options.authService || createAuthService(pool, options)
  const controller = createAuthController(authService)
  const authLimiter = createAuthRateLimiter()
  const otpLimiter = createOtpRateLimiter()

  router.post('/auth/buyer/register', authLimiter, controller.registerBuyer)
  router.post('/auth/seller/register', authLimiter, controller.registerSeller)
  router.post('/auth/login', authLimiter, controller.login)
  router.post('/auth/verify-email/request', otpLimiter, controller.requestEmailVerification)
  router.post('/auth/verify-email/confirm', otpLimiter, controller.confirmEmailVerification)
  router.post('/auth/forgot-password', otpLimiter, controller.forgotPassword)
  router.post('/auth/forgot-password/verify', otpLimiter, controller.verifyForgotPasswordOtp)
  router.post('/auth/reset-password', otpLimiter, controller.resetPassword)
  router.post('/auth/logout', controller.logout)
  router.get('/auth/me', requireAuth(pool), controller.me)
  router.post('/auth/change-password', requireAuth(pool), authLimiter, controller.changePassword)

  return router
}
