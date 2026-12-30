import { clearSessionCookie, SESSION_COOKIE_NAME, setSessionCookie } from './session.js'
import {
  authChangePasswordSchema,
  buyerRegisterSchema,
  forgotPasswordSchema,
  forgotPasswordVerifySchema,
  loginSchema,
  parseWithSchema,
  resetPasswordSchema,
  sellerRegisterSchema,
  verifyEmailConfirmSchema,
  verifyEmailRequestSchema,
} from './auth.validators.js'

export function createAuthController(authService) {
  return {
    async registerBuyer(req, res, next) {
      try {
        const input = parseWithSchema(buyerRegisterSchema, req.body)
        const data = await authService.registerBuyer(input, { ipAddress: req.ip })
        return res.status(201).json({
          success: true,
          data,
          meta: { requestId: req.id },
        })
      } catch (err) {
        return next(err)
      }
    },

    async registerSeller(req, res, next) {
      try {
        const input = parseWithSchema(sellerRegisterSchema, req.body)
        const data = await authService.registerSeller(input, { ipAddress: req.ip })
        return res.status(201).json({
          success: true,
          data,
          meta: { requestId: req.id },
        })
      } catch (err) {
        return next(err)
      }
    },

    async login(req, res, next) {
      try {
        const input = parseWithSchema(loginSchema, req.body)
        const result = await authService.login({
          ...input,
          ipAddress: req.ip,
          userAgent: req.get('user-agent'),
        })
        setSessionCookie(res, result.rawToken, { expiresAt: result.expiresAt })
        return res.status(200).json({
          success: true,
          data: {
            user: result.user,
            ...(result.sellerProfile ? { sellerProfile: result.sellerProfile } : {}),
          },
          meta: { requestId: req.id },
        })
      } catch (err) {
        return next(err)
      }
    },

    async logout(req, res, next) {
      try {
        const rawToken = req.cookies?.[SESSION_COOKIE_NAME]
        await authService.logout(rawToken)
        clearSessionCookie(res)
        return res.status(200).json({
          success: true,
          data: { loggedOut: true },
          meta: { requestId: req.id },
        })
      } catch (err) {
        return next(err)
      }
    },

    me(req, res) {
      return res.status(200).json({
        success: true,
        data: {
          user: req.auth.user,
          ...(req.auth.sellerProfile ? { sellerProfile: req.auth.sellerProfile } : {}),
        },
        meta: { requestId: req.id },
      })
    },

    async changePassword(req, res, next) {
      try {
        const input = parseWithSchema(authChangePasswordSchema, req.body)
        const result = await authService.changePassword({
          userId: req.auth.user.id,
          currentPassword: input.currentPassword,
          newPassword: input.newPassword,
          ipAddress: req.ip,
          userAgent: req.get('user-agent'),
        })
        setSessionCookie(res, result.rawToken, { expiresAt: result.expiresAt })
        return res.status(200).json({
          success: true,
          data: { user: result.user },
          meta: { requestId: req.id },
        })
      } catch (err) {
        return next(err)
      }
    },

    async requestEmailVerification(req, res, next) {
      try {
        const input = parseWithSchema(verifyEmailRequestSchema, req.body)
        const data = await authService.requestEmailVerification({
          email: input.email,
          ipAddress: req.ip,
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async confirmEmailVerification(req, res, next) {
      try {
        const input = parseWithSchema(verifyEmailConfirmSchema, req.body)
        const data = await authService.confirmEmailVerification({
          email: input.email,
          otp: input.otp,
          ipAddress: req.ip,
          userAgent: req.get('user-agent'),
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async forgotPassword(req, res, next) {
      try {
        const input = parseWithSchema(forgotPasswordSchema, req.body)
        const data = await authService.requestPasswordReset({
          email: input.email,
          ipAddress: req.ip,
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async verifyForgotPasswordOtp(req, res, next) {
      try {
        const input = parseWithSchema(forgotPasswordVerifySchema, req.body)
        const data = await authService.verifyPasswordResetOtp({
          email: input.email,
          otp: input.otp,
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },

    async resetPassword(req, res, next) {
      try {
        const input = parseWithSchema(resetPasswordSchema, req.body)
        const data = await authService.resetPassword({
          resetToken: input.resetToken,
          newPassword: input.newPassword,
          ipAddress: req.ip,
          userAgent: req.get('user-agent'),
        })
        return res.status(200).json({ success: true, data, meta: { requestId: req.id } })
      } catch (err) {
        return next(err)
      }
    },
  }
}
