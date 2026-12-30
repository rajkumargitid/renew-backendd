import crypto from 'node:crypto'

function constantTimeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

export function createRazorpayAdapter({ keyId, keySecret, webhookSecret, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const authHeader = keyId && keySecret ? `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` : ''

  async function rzpRequest(method, path, body, extraHeaders = {}) {
    if (!authHeader) {
      const err = new Error('Razorpay test credentials are not configured.')
      err.status = 503
      err.code = 'payment_gateway_unconfigured'
      throw err
    }
    const res = await fetchImpl(`https://api.razorpay.com/v1${path}`, {
      method,
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(data?.error?.description || `Razorpay API error (${res.status})`)
      err.status = res.status >= 400 && res.status < 500 ? 422 : 502
      err.code = res.status >= 400 && res.status < 500 ? 'provider_rejected' : 'provider_unavailable'
      err.providerStatus = res.status
      throw err
    }
    return data
  }

  return {
    createOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
      return rzpRequest('POST', '/orders', {
        amount: Number(amountPaise),
        currency,
        receipt,
        partial_payment: false,
        notes,
      })
    },

    fetchOrder(providerOrderId) {
      return rzpRequest('GET', `/orders/${encodeURIComponent(providerOrderId)}`)
    },

    fetchOrdersByReceipt(receipt) {
      return rzpRequest('GET', `/orders?receipt=${encodeURIComponent(receipt)}`)
    },

    fetchOrderPayments(providerOrderId) {
      return rzpRequest('GET', `/orders/${encodeURIComponent(providerOrderId)}/payments`)
    },

    fetchPayment(providerPaymentId) {
      return rzpRequest('GET', `/payments/${encodeURIComponent(providerPaymentId)}`)
    },

    createRefund({ providerPaymentId, amountPaise, receipt, notes = {}, idempotencyKey }) {
      const headers = idempotencyKey ? { 'X-Refund-Idempotency': String(idempotencyKey) } : {}
      return rzpRequest(
        'POST',
        `/payments/${encodeURIComponent(providerPaymentId)}/refund`,
        {
          amount: Number(amountPaise),
          speed: 'normal',
          receipt: String(receipt).slice(0, 40),
          notes,
        },
        headers,
      )
    },

    fetchRefund(providerRefundId) {
      return rzpRequest('GET', `/refunds/${encodeURIComponent(providerRefundId)}`)
    },

    fetchPaymentRefunds(providerPaymentId, { count = 100, skip = 0 } = {}) {
      return rzpRequest(
        'GET',
        `/payments/${encodeURIComponent(providerPaymentId)}/refunds?count=${Number(count)}&skip=${Number(skip)}`,
      )
    },

    verifyPaymentSignature({ providerOrderId, providerPaymentId, signature }) {
      if (!keySecret || !providerOrderId || !providerPaymentId || !signature) return false
      const expected = crypto
        .createHmac('sha256', keySecret)
        .update(`${providerOrderId}|${providerPaymentId}`, 'utf8')
        .digest('hex')
      return constantTimeHexEqual(expected, signature)
    },

    verifyWebhookSignature({ rawBodyBuffer, signature }) {
      if (!webhookSecret || !rawBodyBuffer || !signature) return false
      const expected = crypto
        .createHmac('sha256', webhookSecret)
        .update(rawBodyBuffer)
        .digest('hex')
      return constantTimeHexEqual(expected, signature)
    },
  }
}
