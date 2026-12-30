import {
  assertNoHeaderInjection,
  escapeHtml,
  resolveSafeCourierTrackingUrl,
  resolveTrustedAppUrl,
} from './email-security.js'

/**
 * Reusable Green Hour Energy email layout (600px max width, inline CSS, no JS,
 * no external tracking pixels, no unsupported glassmorphism).
 */
export function renderBaseEmailLayout({
  subject,
  preheader = '',
  eyebrow = 'Green Hour Energy • Renewable Energy Marketplace',
  heading,
  intro,
  bodyHtml = '',
  ctaLabel = '',
  ctaUrl = '',
  footerNote = 'This is an automated transactional notification from Green Hour Energy.',
  textLines = [],
}) {
  const safeSubject = assertNoHeaderInjection(subject, 'subject')
  const safePreheader = assertNoHeaderInjection(preheader, 'preheader')
  const safeEyebrow = escapeHtml(eyebrow)
  const safeHeading = escapeHtml(heading)
  const safeIntro = escapeHtml(intro)
  const safeFooter = escapeHtml(footerNote)

  const ctaHtml =
    ctaLabel && ctaUrl
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 8px;">
          <tr>
            <td align="center" bgcolor="#14532D" style="border-radius:8px;">
              <a href="${escapeHtml(ctaUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 22px;font-family:'Segoe UI',Arial,sans-serif;font-size:14px;font-weight:700;line-height:1.2;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(ctaLabel)}</a>
            </td>
          </tr>
        </table>`
      : ''

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1.0" />
    <title>${escapeHtml(safeSubject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#f4f7f6;font-family:'Segoe UI',Arial,sans-serif;color:#172b2a;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(safePreheader)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f7f6;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background-color:#ffffff;border:1px solid #d8e5de;border-radius:12px;overflow:hidden;">
            <tr>
              <td style="background-color:#14532D;padding:18px 24px;">
                <p style="margin:0;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#bbf7d0;">${safeEyebrow}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:28px 24px 24px;">
                <h1 style="margin:0 0 12px;font-size:21px;line-height:1.3;font-weight:700;color:#0f2419;">${safeHeading}</h1>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334e4c;">${safeIntro}</p>
                ${bodyHtml}
                ${ctaHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 24px;background-color:#f8faf9;border-top:1px solid #e2ece7;">
                <p style="margin:0;font-size:12px;line-height:1.5;color:#52655d;">${safeFooter}</p>
                <p style="margin:6px 0 0;font-size:12px;line-height:1.5;color:#52655d;">Green Hour Energy &mdash; Renewable Energy Marketplace</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`

  const text = [
    'Green Hour Energy — Renewable Energy Marketplace',
    '',
    heading,
    '',
    intro,
    ...textLines,
    ...(ctaLabel && ctaUrl ? ['', `${ctaLabel}: ${ctaUrl}`] : []),
    '',
    footerNote,
  ]
    .filter((line) => line !== null && line !== undefined)
    .join('\n')

  return {
    subject: safeSubject,
    preheader: safePreheader,
    html,
    text,
  }
}

const TEMPLATE_REGISTRY = {
  infrastructure_demo: {
    v1(payload = {}, { env = process.env } = {}) {
      const recipientName = String(payload.recipientName || 'Partner').trim()
      const referenceCode = String(payload.referenceCode || 'DEMO-0001').trim()
      const summaryText = String(
        payload.summaryText || 'This synthetic verification message confirms transactional email layout rendering.',
      ).trim()
      const actionUrl = resolveTrustedAppUrl(payload.actionPath || '/products', env)

      const safeName = escapeHtml(recipientName)
      const safeRef = escapeHtml(referenceCode)
      const safeSummary = escapeHtml(summaryText)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${safeName},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Reference</p>
          <p style="margin:0;font-size:15px;font-weight:700;color:#0f2419;">${safeRef}</p>
        </div>
        <p style="margin:0;font-size:14px;line-height:1.6;color:#334e4c;">${safeSummary}</p>
      `

      return renderBaseEmailLayout({
        subject: `Green Hour Energy Notification (${referenceCode})`,
        preheader: `Reference ${referenceCode} — Green Hour Energy transactional update`,
        heading: 'Transactional Delivery Check',
        intro: 'Automated notification from the Green Hour Energy marketplace.',
        bodyHtml,
        ctaLabel: 'Open Marketplace',
        ctaUrl: actionUrl,
        textLines: ['', `Hello ${recipientName},`, `Reference: ${referenceCode}`, summaryText],
      })
    },
  },

  buyer_order_received: {
    v1(payload = {}, { env = process.env } = {}) {
      const orderId = payload.orderId
      const orderNo = String(payload.orderNo || '').trim()
      const buyerName = String(payload.buyerName || 'Customer').trim()
      const orderDate = formatEmailDate(payload.orderCreatedAt)
      const paymentStatusLabel = formatPaymentStateLabel(payload.paymentState || 'awaiting_payment')
      const sellerGroups = Array.isArray(payload.sellerGroups) ? payload.sellerGroups : []
      const shippingFormatted = formatInrFromPaise(payload.shippingTotalPaise || 0)
      const grandTotalFormatted = formatInrFromPaise(payload.grandTotalPaise || 0)
      const ctaUrl = resolveTrustedAppUrl(`/account/orders?orderId=${encodeURIComponent(String(orderId || ''))}`, env)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(buyerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Payment Status: ${escapeHtml(paymentStatusLabel)}</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#78350f;">Your order has been created and stock is temporarily reserved. This order is not confirmed until payment is completed.</p>
        </div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;font-size:13px;color:#334e4c;">
          <tr>
            <td style="padding:4px 0;"><strong>Order Number:</strong> ${escapeHtml(orderNo)}</td>
            <td align="right" style="padding:4px 0;"><strong>Order Date:</strong> ${escapeHtml(orderDate)}</td>
          </tr>
        </table>
        ${renderSellerGroupsHtml(sellerGroups)}
        ${renderOrderTotalsHtml({ shippingFormatted, grandTotalFormatted, totalLabel: 'Amount Payable' })}
      `

      return renderBaseEmailLayout({
        subject: `Order received – ${orderNo} | Green Hour Energy`,
        preheader: `Order ${orderNo} received (${paymentStatusLabel}). Complete payment of ${grandTotalFormatted} to confirm.`,
        heading: 'Order Received — Payment Pending',
        intro: `We have received your order ${orderNo}. Please complete payment to confirm your order with the seller(s).`,
        bodyHtml,
        ctaLabel: 'Complete Payment',
        ctaUrl,
        textLines: [
          '',
          `Hello ${buyerName},`,
          `Order Number: ${orderNo}`,
          `Order Date: ${orderDate}`,
          `Payment Status: ${paymentStatusLabel} (Unpaid orders are not confirmed)`,
          '',
          ...renderSellerGroupsText(sellerGroups),
          `Shipping Charges: ${shippingFormatted}`,
          `Grand Total: ${grandTotalFormatted}`,
        ],
      })
    },
  },

  buyer_payment_success: {
    v1(payload = {}, { env = process.env } = {}) {
      const orderId = payload.orderId
      const orderNo = String(payload.orderNo || '').trim()
      const buyerName = String(payload.buyerName || 'Customer').trim()
      const paymentDate = formatEmailDate(payload.paidAt)
      const sellerGroups = Array.isArray(payload.sellerGroups) ? payload.sellerGroups : []
      const paidAmountFormatted = formatInrFromPaise(payload.paidAmountPaise ?? payload.grandTotalPaise ?? 0)
      const shippingFormatted = formatInrFromPaise(payload.shippingTotalPaise || 0)
      const grandTotalFormatted = formatInrFromPaise(payload.grandTotalPaise || 0)
      const ctaUrl = resolveTrustedAppUrl(`/account/orders/${encodeURIComponent(String(orderId || ''))}/confirmation`, env)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(buyerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Payment Confirmed</p>
          <p style="margin:0;font-size:16px;font-weight:700;color:#0f2419;">${escapeHtml(paidAmountFormatted)} paid on ${escapeHtml(paymentDate)}</p>
        </div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;font-size:13px;color:#334e4c;">
          <tr>
            <td style="padding:4px 0;"><strong>Order Number:</strong> ${escapeHtml(orderNo)}</td>
            <td align="right" style="padding:4px 0;"><strong>Status:</strong> Confirmed &amp; Placed</td>
          </tr>
        </table>
        ${renderSellerGroupsHtml(sellerGroups)}
        ${renderOrderTotalsHtml({ shippingFormatted, grandTotalFormatted, totalLabel: 'Grand Total Paid' })}
        <div style="margin:16px 0 0;padding:12px 14px;background-color:#f8faf9;border:1px solid #e2ece7;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;color:#14532D;">Next Fulfilment Steps</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#334e4c;">Your order has been routed to each seller. You will receive updates in your account as each seller packs and dispatches your items.</p>
        </div>
      `

      return renderBaseEmailLayout({
        subject: `Payment successful – Order ${orderNo} confirmed`,
        preheader: `Payment of ${paidAmountFormatted} confirmed for order ${orderNo}.`,
        heading: 'Payment Successful — Order Confirmed',
        intro: `Thank you! Your payment for order ${orderNo} has been captured and your order is now confirmed.`,
        bodyHtml,
        ctaLabel: 'View Order',
        ctaUrl,
        textLines: [
          '',
          `Hello ${buyerName},`,
          `Order Number: ${orderNo}`,
          `Confirmed Payment Amount: ${paidAmountFormatted}`,
          `Payment Date: ${paymentDate}`,
          '',
          ...renderSellerGroupsText(sellerGroups),
          `Shipping Charges: ${shippingFormatted}`,
          `Grand Total: ${grandTotalFormatted}`,
          '',
          'Next Fulfilment Steps: Your order has been placed with each seller. Track fulfilment progress from your account.',
        ],
      })
    },
  },

  buyer_order_accepted: {
    v1(payload = {}, { env = process.env } = {}) {
      const orderId = payload.orderId
      const orderNo = String(payload.orderNo || '').trim()
      const suborderNo = String(payload.suborderNo || '').trim()
      const buyerName = String(payload.buyerName || 'Customer').trim()
      const storeName = String(payload.storeName || 'Verified Seller').trim()
      const items = Array.isArray(payload.items) ? payload.items : []
      const ctaUrl = resolveTrustedAppUrl(`/account/orders?orderId=${encodeURIComponent(String(orderId || ''))}`, env)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(buyerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Status: Accepted by Seller</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#334e4c;"><strong>${escapeHtml(storeName)}</strong> has accepted suborder <strong>${escapeHtml(suborderNo)}</strong> and is preparing it for dispatch.</p>
        </div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px;font-size:13px;color:#334e4c;">
          <tr>
            <td style="padding:4px 0;"><strong>Parent Order:</strong> ${escapeHtml(orderNo)}</td>
            <td align="right" style="padding:4px 0;"><strong>Suborder:</strong> ${escapeHtml(suborderNo)}</td>
          </tr>
        </table>
        ${renderSimpleItemListHtml({ heading: `Seller: ${storeName}`, items })}
      `

      return renderBaseEmailLayout({
        subject: `Order accepted – ${suborderNo} | Green Hour Energy`,
        preheader: `${storeName} accepted suborder ${suborderNo} for order ${orderNo}.`,
        heading: 'Seller Accepted Your Suborder',
        intro: `${storeName} has accepted suborder ${suborderNo} (Order ${orderNo}).`,
        bodyHtml,
        ctaLabel: 'View Order',
        ctaUrl,
        textLines: [
          '',
          `Hello ${buyerName},`,
          `Parent Order: ${orderNo}`,
          `Seller Suborder: ${suborderNo}`,
          `Seller: ${storeName}`,
          'Status: Accepted by Seller',
          '',
          ...renderSimpleItemListText(items),
        ],
      })
    },
  },

  buyer_order_shipped: {
    v1(payload = {}, { env = process.env } = {}) {
      const orderId = payload.orderId
      const orderNo = String(payload.orderNo || '').trim()
      const suborderNo = String(payload.suborderNo || '').trim()
      const buyerName = String(payload.buyerName || 'Customer').trim()
      const storeName = String(payload.storeName || 'Verified Seller').trim()
      const courier = String(payload.courier || 'Courier').trim()
      const trackingNumber = String(payload.trackingNumber || 'Pending').trim()
      const shippedDate = formatEmailDate(payload.shippedAt)
      const etaDate = payload.estimatedDeliveryAt ? formatEmailDate(payload.estimatedDeliveryAt) : null
      const items = Array.isArray(payload.items) ? payload.items : []
      const viewOrderUrl = resolveTrustedAppUrl(`/account/orders?orderId=${encodeURIComponent(String(orderId || ''))}`, env)
      const trackUrl = resolveSafeCourierTrackingUrl(payload.trackingUrl, orderId, env)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(buyerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Shipment Dispatched</p>
          <p style="margin:0;font-size:13px;line-height:1.6;color:#0f2419;">
            <strong>Courier:</strong> ${escapeHtml(courier)}<br/>
            <strong>Tracking Number:</strong> ${escapeHtml(trackingNumber)}<br/>
            <strong>Shipped Date:</strong> ${escapeHtml(shippedDate)}${etaDate ? `<br/><strong>Estimated Delivery:</strong> ${escapeHtml(etaDate)}` : ''}
          </p>
        </div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px;font-size:13px;color:#334e4c;">
          <tr>
            <td style="padding:4px 0;"><strong>Parent Order:</strong> ${escapeHtml(orderNo)}</td>
            <td align="right" style="padding:4px 0;"><strong>Suborder:</strong> ${escapeHtml(suborderNo)}</td>
          </tr>
        </table>
        ${renderSimpleItemListHtml({ heading: `Shipped by ${storeName}`, items })}
        <p style="margin:12px 0 0;font-size:12px;color:#52655d;">You can also view full order details anytime: <a href="${escapeHtml(viewOrderUrl)}" style="color:#14532D;font-weight:600;">View Order</a></p>
      `

      return renderBaseEmailLayout({
        subject: `Order shipped – ${suborderNo} | Green Hour Energy`,
        preheader: `Suborder ${suborderNo} shipped via ${courier} (Tracking: ${trackingNumber}).`,
        heading: 'Your Shipment Is on the Way',
        intro: `${storeName} has dispatched suborder ${suborderNo} for order ${orderNo}.`,
        bodyHtml,
        ctaLabel: 'Track Shipment',
        ctaUrl: trackUrl,
        textLines: [
          '',
          `Hello ${buyerName},`,
          `Parent Order: ${orderNo}`,
          `Seller Suborder: ${suborderNo}`,
          `Seller: ${storeName}`,
          `Courier: ${courier}`,
          `Tracking Number: ${trackingNumber}`,
          `Shipped Date: ${shippedDate}`,
          ...(etaDate ? [`Estimated Delivery: ${etaDate}`] : []),
          '',
          ...renderSimpleItemListText(items),
          `View Order: ${viewOrderUrl}`,
        ],
      })
    },
  },

  buyer_order_delivered: {
    v1(payload = {}, { env = process.env } = {}) {
      const orderId = payload.orderId
      const orderNo = String(payload.orderNo || '').trim()
      const suborderNo = String(payload.suborderNo || '').trim()
      const buyerName = String(payload.buyerName || 'Customer').trim()
      const storeName = String(payload.storeName || 'Verified Seller').trim()
      const deliveredDate = formatEmailDate(payload.deliveredAt)
      const items = Array.isArray(payload.items) ? payload.items : []
      const canReview = payload.canReview !== false
      const ctaUrl = resolveTrustedAppUrl(`/account/orders?orderId=${encodeURIComponent(String(orderId || ''))}`, env)

      const reviewHintHtml = canReview
        ? `<div style="margin:14px 0 0;padding:12px 14px;background-color:#f8faf9;border:1px solid #e2ece7;border-radius:8px;">
             <p style="margin:0;font-size:13px;line-height:1.5;color:#334e4c;">Purchased items from this delivery are eligible for review from your <a href="${escapeHtml(ctaUrl)}" style="color:#14532D;font-weight:700;">Order Details</a> page.</p>
           </div>`
        : ''

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(buyerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Suborder Delivered</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#0f2419;">Suborder <strong>${escapeHtml(suborderNo)}</strong> from <strong>${escapeHtml(storeName)}</strong> was marked delivered on <strong>${escapeHtml(deliveredDate)}</strong>.</p>
        </div>
        <p style="margin:0 0 12px;font-size:13px;color:#52655d;"><strong>Order Number:</strong> ${escapeHtml(orderNo)} (Applies to seller suborder ${escapeHtml(suborderNo)})</p>
        ${renderSimpleItemListHtml({ heading: `Delivered Items — ${storeName}`, items })}
        ${reviewHintHtml}
      `

      return renderBaseEmailLayout({
        subject: `Order delivered – ${suborderNo} | Green Hour Energy`,
        preheader: `Suborder ${suborderNo} from ${storeName} was delivered on ${deliveredDate}.`,
        heading: 'Suborder Delivered',
        intro: `Your seller suborder ${suborderNo} (Order ${orderNo}) has been delivered.`,
        bodyHtml,
        ctaLabel: canReview ? 'View Order & Review Products' : 'View Order',
        ctaUrl,
        textLines: [
          '',
          `Hello ${buyerName},`,
          `Order Number: ${orderNo}`,
          `Seller Suborder: ${suborderNo}`,
          `Seller: ${storeName}`,
          `Delivery Date: ${deliveredDate}`,
          '',
          ...renderSimpleItemListText(items),
        ],
      })
    },
  },

  buyer_order_cancelled: {
    v1(payload = {}, { env = process.env } = {}) {
      return renderCancellationOrRejectionEmail(payload, { env, isSellerRejection: false })
    },
  },

  buyer_order_rejected: {
    v1(payload = {}, { env = process.env } = {}) {
      return renderCancellationOrRejectionEmail(payload, { env, isSellerRejection: true })
    },
  },

  buyer_partial_refund_confirmed: {
    v1(payload = {}, { env = process.env } = {}) {
      return renderRefundConfirmedEmail(payload, { env, isFullRefund: false })
    },
  },

  buyer_full_refund_confirmed: {
    v1(payload = {}, { env = process.env } = {}) {
      return renderRefundConfirmedEmail(payload, { env, isFullRefund: true })
    },
  },

  seller_kyc_submitted: {
    v1(payload = {}, { env = process.env } = {}) {
      const sellerName = String(payload.sellerName || 'Seller').trim()
      const storeName = String(payload.storeName || 'Your Store').trim()
      const submittedDate = formatEmailDate(payload.submittedAt)
      const ctaUrl = resolveTrustedAppUrl('/seller/verification', env)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(sellerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Verification Status: Submitted for Review</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#0f2419;">Your seller verification application for <strong>${escapeHtml(storeName)}</strong> was received on <strong>${escapeHtml(submittedDate)}</strong>.</p>
        </div>
        <p style="margin:0;font-size:13px;line-height:1.6;color:#334e4c;">Our compliance team will review your submitted business profile and documents. You can check your verification status anytime from your Seller Portal.</p>
      `

      return renderBaseEmailLayout({
        subject: `Seller verification submitted – ${storeName} | Green Hour Energy`,
        preheader: `Verification application for ${storeName} submitted on ${submittedDate}.`,
        heading: 'Seller Verification Submitted',
        intro: `We have received your KYC verification application for ${storeName}.`,
        bodyHtml,
        ctaLabel: 'View Verification Status',
        ctaUrl,
        textLines: [
          '',
          `Hello ${sellerName},`,
          `Store: ${storeName}`,
          `Submission Date: ${submittedDate}`,
          'Status: Submitted for Review',
        ],
      })
    },
  },

  seller_kyc_approved: {
    v1(payload = {}, { env = process.env } = {}) {
      const sellerName = String(payload.sellerName || 'Seller').trim()
      const storeName = String(payload.storeName || 'Your Store').trim()
      const ctaUrl = resolveTrustedAppUrl('/seller/dashboard', env)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(sellerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">KYC Verification Approved</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#0f2419;"><strong>${escapeHtml(storeName)}</strong> is now verified for selling on Green Hour Energy.</p>
        </div>
        <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#14532D;">Next Steps:</p>
        <ul style="margin:0 0 12px;padding-left:18px;font-size:13px;line-height:1.6;color:#334e4c;">
          <li>List products only in your approved product categories (you can request additional categories from Seller Categories).</li>
          <li>Upload product details and images for Image Verifier and Super Admin review before publishing.</li>
        </ul>
      `

      return renderBaseEmailLayout({
        subject: `Seller verification approved – ${storeName} | Green Hour Energy`,
        preheader: `${storeName} is verified on Green Hour Energy.`,
        heading: 'Seller Verification Approved',
        intro: `Congratulations! Your seller verification for ${storeName} has been approved.`,
        bodyHtml,
        ctaLabel: 'Open Seller Dashboard',
        ctaUrl,
        textLines: [
          '',
          `Hello ${sellerName},`,
          `Store: ${storeName}`,
          'Next Steps: List products in your approved categories and submit them for image and admin review.',
        ],
      })
    },
  },

  seller_kyc_rejected: {
    v1(payload = {}, { env = process.env } = {}) {
      const sellerName = String(payload.sellerName || 'Seller').trim()
      const storeName = String(payload.storeName || 'Your Store').trim()
      const reason = String(payload.customerSafeReason || 'Verification details require correction.').trim()
      const ctaUrl = resolveTrustedAppUrl('/seller/verification', env)

      const bodyHtml = `
        <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(sellerName)},</p>
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Verification Action Required</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#78350f;"><strong>Reason:</strong> ${escapeHtml(reason)}</p>
        </div>
        <p style="margin:0;font-size:13px;line-height:1.6;color:#334e4c;">Please review your business details and re-upload any corrected verification documents in the Seller Verification page to resubmit your application.</p>
      `

      return renderBaseEmailLayout({
        subject: `Seller verification update – ${storeName} | Green Hour Energy`,
        preheader: `Verification for ${storeName} requires updates before approval.`,
        heading: 'Seller Verification Requires Updates',
        intro: `Your verification application for ${storeName} was not approved.`,
        bodyHtml,
        ctaLabel: 'Update & Resubmit Verification',
        ctaUrl,
        textLines: ['', `Hello ${sellerName},`, `Store: ${storeName}`, `Reason: ${reason}`],
      })
    },
  },

  seller_category_approved: {
    v1(payload = {}, { env = process.env } = {}) {
      const storeName = String(payload.storeName || 'Your Store').trim()
      const categoryName = String(payload.categoryName || 'Category').trim()
      const decisionDate = formatEmailDate(payload.reviewedAt)
      const ctaUrl = resolveTrustedAppUrl('/seller/categories', env)

      const bodyHtml = `
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Category Permission Approved</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#0f2419;"><strong>${escapeHtml(storeName)}</strong> is now approved to list products in <strong>${escapeHtml(categoryName)}</strong> (Approved on ${escapeHtml(decisionDate)}).</p>
        </div>
      `

      return renderBaseEmailLayout({
        subject: `Category approved – ${categoryName} | Green Hour Energy`,
        preheader: `${storeName} can now list products in ${categoryName}.`,
        heading: 'Category Permission Approved',
        intro: `Your category permission request for ${categoryName} has been approved.`,
        bodyHtml,
        ctaLabel: 'Manage Seller Categories',
        ctaUrl,
        textLines: ['', `Store: ${storeName}`, `Category: ${categoryName}`, `Decision Date: ${decisionDate}`],
      })
    },
  },

  seller_category_rejected: {
    v1(payload = {}, { env = process.env } = {}) {
      const storeName = String(payload.storeName || 'Your Store').trim()
      const categoryName = String(payload.categoryName || 'Category').trim()
      const decisionDate = formatEmailDate(payload.reviewedAt)
      const reason = String(payload.customerSafeReason || 'Request did not meet category eligibility criteria.').trim()
      const ctaUrl = resolveTrustedAppUrl('/seller/categories', env)

      const bodyHtml = `
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Category Request Not Approved</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#78350f;"><strong>Category:</strong> ${escapeHtml(categoryName)}<br/><strong>Date:</strong> ${escapeHtml(decisionDate)}<br/><strong>Reason:</strong> ${escapeHtml(reason)}</p>
        </div>
      `

      return renderBaseEmailLayout({
        subject: `Category request update – ${categoryName} | Green Hour Energy`,
        preheader: `Category request for ${categoryName} was not approved.`,
        heading: 'Category Permission Request Rejected',
        intro: `Your category permission request for ${storeName} (${categoryName}) was not approved.`,
        bodyHtml,
        ctaLabel: 'View Seller Categories',
        ctaUrl,
        textLines: ['', `Store: ${storeName}`, `Category: ${categoryName}`, `Date: ${decisionDate}`, `Reason: ${reason}`],
      })
    },
  },

  seller_product_submitted: {
    v1(payload = {}, { env = process.env } = {}) {
      const productTitle = String(payload.productTitle || 'Product').trim()
      const sku = payload.sku ? String(payload.sku).trim() : null
      const categoryName = String(payload.categoryName || 'Catalog').trim()
      const submittedDate = formatEmailDate(payload.submittedAt)
      const ctaUrl = resolveTrustedAppUrl('/seller/products', env)

      const bodyHtml = `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;font-size:13px;color:#334e4c;border:1px solid #d8e5de;border-radius:8px;">
          <tr><td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">Product</td><td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;font-weight:700;">${escapeHtml(productTitle)}</td></tr>
          ${sku ? `<tr><td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">SKU</td><td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;">${escapeHtml(sku)}</td></tr>` : ''}
          <tr><td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">Category</td><td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;">${escapeHtml(categoryName)}</td></tr>
          <tr><td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">Submission Date</td><td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;">${escapeHtml(submittedDate)}</td></tr>
          <tr><td style="padding:8px 12px;">Review Status</td><td align="right" style="padding:8px 12px;font-weight:700;color:#14532D;">Pending Review</td></tr>
        </table>
        <div style="margin:0;padding:12px 14px;background-color:#f8faf9;border:1px solid #e2ece7;border-radius:8px;">
          <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#14532D;">Review Process</p>
          <ul style="margin:0;padding-left:18px;font-size:13px;line-height:1.5;color:#334e4c;">
            <li>Product images require Image Verifier approval.</li>
            <li>Final product approval is handled by Super Admin.</li>
            <li>Marketplace publication depends on completing all eligibility checks.</li>
          </ul>
        </div>
      `

      return renderBaseEmailLayout({
        subject: `Product submitted for review – ${productTitle} | Green Hour Energy`,
        preheader: `${productTitle} is now pending image and admin review.`,
        heading: 'Product Submitted for Review',
        intro: `Your product "${productTitle}" has been submitted for marketplace review.`,
        bodyHtml,
        ctaLabel: 'Manage Products',
        ctaUrl,
        textLines: ['', `Product: ${productTitle}`, ...(sku ? [`SKU: ${sku}`] : []), `Category: ${categoryName}`, `Submitted: ${submittedDate}`, 'Status: Pending Review'],
      })
    },
  },

  seller_product_image_rejected: {
    v1(payload = {}, { env = process.env } = {}) {
      const productId = payload.productId
      const productTitle = String(payload.productTitle || 'Product').trim()
      const sku = payload.sku ? String(payload.sku).trim() : null
      const imageLabel = payload.isPrimary ? 'Primary Product Image' : `Product Image #${payload.imageId || ''}`
      const reason = String(payload.customerSafeReason || 'Image did not meet marketplace quality standards.').trim()
      const ctaUrl = resolveTrustedAppUrl(`/seller/products/${encodeURIComponent(String(productId || ''))}`, env)

      const bodyHtml = `
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Image Replacement Required</p>
          <p style="margin:0;font-size:13px;line-height:1.6;color:#78350f;">
            <strong>Product:</strong> ${escapeHtml(productTitle)}${sku ? ` (${escapeHtml(sku)})` : ''}<br/>
            <strong>Affected Image:</strong> ${escapeHtml(imageLabel)}<br/>
            <strong>Reason:</strong> ${escapeHtml(reason)}
          </p>
        </div>
        <p style="margin:0;font-size:13px;line-height:1.6;color:#334e4c;">Open the product editor to replace the rejected image. Once replaced, the new image will enter verification.</p>
      `

      return renderBaseEmailLayout({
        subject: `Product image requires replacement – ${productTitle} | Green Hour Energy`,
        preheader: `${imageLabel} for ${productTitle} was rejected and needs replacement.`,
        heading: 'Product Image Rejected',
        intro: `An image for "${productTitle}" requires replacement before publication.`,
        bodyHtml,
        ctaLabel: 'Open Product Editor',
        ctaUrl,
        textLines: ['', `Product: ${productTitle}`, `Affected Image: ${imageLabel}`, `Reason: ${reason}`],
      })
    },
  },

  seller_product_approved: {
    v1(payload = {}, { env = process.env } = {}) {
      const productTitle = String(payload.productTitle || 'Product').trim()
      const sku = payload.sku ? String(payload.sku).trim() : null
      const ctaUrl = resolveTrustedAppUrl('/seller/products', env)

      const bodyHtml = `
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Product Approved</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#0f2419;"><strong>${escapeHtml(productTitle)}</strong>${sku ? ` (${escapeHtml(sku)})` : ''} has been approved. You can publish it to the marketplace from Seller Products when eligible.</p>
        </div>
      `

      return renderBaseEmailLayout({
        subject: `Product approved – ${productTitle} | Green Hour Energy`,
        preheader: `${productTitle} is approved and ready to publish when eligible.`,
        heading: 'Product Approved',
        intro: `Your product "${productTitle}" has been approved by Super Admin.`,
        bodyHtml,
        ctaLabel: 'Manage Seller Products',
        ctaUrl,
        textLines: ['', `Product: ${productTitle}`, ...(sku ? [`SKU: ${sku}`] : []), 'Status: Approved (Ready to Publish when eligible)'],
      })
    },
  },

  seller_product_published: {
    v1(payload = {}, { env = process.env } = {}) {
      const productTitle = String(payload.productTitle || 'Product').trim()
      const sku = payload.sku ? String(payload.sku).trim() : null
      const slug = String(payload.slug || '').trim()
      const publicUrl = slug ? resolveTrustedAppUrl(`/products/${encodeURIComponent(slug)}`, env) : resolveTrustedAppUrl('/seller/products', env)

      const bodyHtml = `
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Live on Marketplace</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#0f2419;"><strong>${escapeHtml(productTitle)}</strong>${sku ? ` (${escapeHtml(sku)})` : ''} is now published and visible to buyers.</p>
        </div>
      `

      return renderBaseEmailLayout({
        subject: `Product published – ${productTitle} | Green Hour Energy`,
        preheader: `${productTitle} is now live on Green Hour Energy.`,
        heading: 'Product Published to Marketplace',
        intro: `Your product "${productTitle}" is now published on Green Hour Energy.`,
        bodyHtml,
        ctaLabel: slug ? 'View Live Product' : 'Manage Seller Products',
        ctaUrl: publicUrl,
        textLines: ['', `Product: ${productTitle}`, ...(sku ? [`SKU: ${sku}`] : []), `URL: ${publicUrl}`],
      })
    },
  },

  seller_product_rejected: {
    v1(payload = {}, { env = process.env } = {}) {
      const productId = payload.productId
      const productTitle = String(payload.productTitle || 'Product').trim()
      const reason = String(payload.customerSafeReason || 'Product submission requires updates.').trim()
      const ctaUrl = resolveTrustedAppUrl(`/seller/products/${encodeURIComponent(String(productId || ''))}`, env)

      const bodyHtml = `
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Product Updates Required</p>
          <p style="margin:0;font-size:13px;line-height:1.5;color:#78350f;"><strong>Reason:</strong> ${escapeHtml(reason)}</p>
        </div>
        <p style="margin:0;font-size:13px;line-height:1.6;color:#334e4c;">Update the product details in the Product Editor and resubmit for review when ready.</p>
      `

      return renderBaseEmailLayout({
        subject: `Product requires updates – ${productTitle} | Green Hour Energy`,
        preheader: `${productTitle} was rejected and requires updates.`,
        heading: 'Product Submission Rejected',
        intro: `Your product "${productTitle}" was not approved.`,
        bodyHtml,
        ctaLabel: 'Edit & Resubmit Product',
        ctaUrl,
        textLines: ['', `Product: ${productTitle}`, `Reason: ${reason}`],
      })
    },
  },

  seller_new_paid_order: {
    v1(payload = {}, { env = process.env } = {}) {
      const storeName = String(payload.storeName || 'Your Store').trim()
      const suborderNo = String(payload.suborderNo || '').trim()
      const orderDate = formatEmailDate(payload.orderCreatedAt)
      const items = Array.isArray(payload.items) ? payload.items : []
      const subtotalFormatted = formatInrFromPaise(payload.itemSubtotalPaise || 0)
      const shippingFormatted = formatInrFromPaise(payload.shippingTotalPaise || 0)
      const fulfilmentStatus = String(payload.fulfilmentStatus || 'placed').replace(/_/g, ' ')
      const ctaUrl = resolveTrustedAppUrl('/seller/orders', env)

      const rowsHtml = items
        .map(
          (item) => `
            <tr>
              <td style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;color:#172b2a;">${escapeHtml(item.title)}${item.sku ? ` <span style="color:#64748b;font-size:11px;">(${escapeHtml(item.sku)})</span>` : ''}</td>
              <td align="center" style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;">${Number(item.quantity || 0)}</td>
              <td align="right" style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;">${escapeHtml(formatInrFromPaise(item.unitPricePaise))}</td>
              <td align="right" style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;font-weight:600;">${escapeHtml(formatInrFromPaise(item.lineTotalPaise))}</td>
            </tr>`,
        )
        .join('')

      const bodyHtml = `
        <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">New Paid Suborder</p>
          <p style="margin:0;font-size:13px;color:#0f2419;"><strong>Store:</strong> ${escapeHtml(storeName)} &bull; <strong>Suborder:</strong> ${escapeHtml(suborderNo)} &bull; <strong>Status:</strong> ${escapeHtml(fulfilmentStatus)}</p>
        </div>
        <p style="margin:0 0 10px;font-size:13px;color:#52655d;"><strong>Order Date:</strong> ${escapeHtml(orderDate)}</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px;border:1px solid #d8e5de;border-radius:8px;overflow:hidden;">
          <thead>
            <tr style="background-color:#f8faf9;font-size:11px;color:#52655d;text-transform:uppercase;">
              <th align="left" style="padding:6px;">Item</th>
              <th align="center" style="padding:6px;">Qty</th>
              <th align="right" style="padding:6px;">Unit</th>
              <th align="right" style="padding:6px;">Total</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 14px;font-size:13px;color:#334e4c;">
          <tr><td>Seller Subtotal</td><td align="right" style="font-weight:700;">${escapeHtml(subtotalFormatted)}</td></tr>
          <tr><td>Shipping</td><td align="right">${escapeHtml(shippingFormatted)}</td></tr>
        </table>
        <p style="margin:0;font-size:12px;color:#52655d;">Open your authenticated Seller Orders dashboard for buyer delivery details and fulfilment actions.</p>
      `

      return renderBaseEmailLayout({
        subject: `New paid order – ${suborderNo} | Green Hour Energy`,
        preheader: `New paid suborder ${suborderNo} (${subtotalFormatted}) ready for fulfilment.`,
        heading: 'New Paid Order Received',
        intro: `You have a new paid suborder (${suborderNo}) for ${storeName}.`,
        bodyHtml,
        ctaLabel: 'Manage Order',
        ctaUrl,
        textLines: [
          '',
          `Store: ${storeName}`,
          `Suborder: ${suborderNo}`,
          `Order Date: ${orderDate}`,
          `Status: ${fulfilmentStatus}`,
          ...items.map((i) => `  - ${i.title} | Qty: ${Number(i.quantity || 0)} | Total: ${formatInrFromPaise(i.lineTotalPaise)}`),
          `Seller Subtotal: ${subtotalFormatted}`,
          `Shipping: ${shippingFormatted}`,
        ],
      })
    },
  },

  seller_order_cancelled_by_buyer: {
    v1(payload = {}, { env = process.env } = {}) {
      return renderSellerOrderCancelledEmail(payload, { env, cancelledBy: 'buyer' })
    },
  },

  seller_order_cancelled_by_admin: {
    v1(payload = {}, { env = process.env } = {}) {
      return renderSellerOrderCancelledEmail(payload, { env, cancelledBy: 'admin' })
    },
  },
}

function renderSellerOrderCancelledEmail(payload, { env, cancelledBy }) {
  const storeName = String(payload.storeName || 'Your Store').trim()
  const suborderNo = String(payload.suborderNo || '').trim()
  const cancelledDate = formatEmailDate(payload.cancelledAt)
  const items = Array.isArray(payload.items) ? payload.items : []
  const reason = payload.customerSafeReason ? String(payload.customerSafeReason).trim() : null
  const ctaUrl = resolveTrustedAppUrl('/seller/orders', env)
  const actorLabel = cancelledBy === 'admin' ? 'Marketplace Support' : 'Buyer'

  const bodyHtml = `
    <div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
      <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Suborder Cancelled by ${escapeHtml(actorLabel)}</p>
      <p style="margin:0;font-size:13px;line-height:1.6;color:#78350f;">
        <strong>Suborder:</strong> ${escapeHtml(suborderNo)}<br/>
        <strong>Date:</strong> ${escapeHtml(cancelledDate)}${reason ? `<br/><strong>Information:</strong> ${escapeHtml(reason)}` : ''}
      </p>
    </div>
    ${renderSimpleItemListHtml({ heading: `Cancelled Items — ${storeName}`, items })}
  `

  return renderBaseEmailLayout({
    subject: `Suborder cancelled – ${suborderNo} | Green Hour Energy`,
    preheader: `Suborder ${suborderNo} was cancelled by ${actorLabel}.`,
    heading: `Suborder Cancelled by ${actorLabel}`,
    intro: `Suborder ${suborderNo} for ${storeName} has been cancelled.`,
    bodyHtml,
    ctaLabel: 'View Seller Orders',
    ctaUrl,
    textLines: [
      '',
      `Store: ${storeName}`,
      `Suborder: ${suborderNo}`,
      `Cancelled By: ${actorLabel}`,
      `Date: ${cancelledDate}`,
      ...(reason ? [`Information: ${reason}`] : []),
      ...renderSimpleItemListText(items),
    ],
  })
}

function renderSimpleItemListHtml({ heading, items }) {
  const rowsHtml = items
    .map(
      (item) => `
        <tr>
          <td style="padding:8px 10px;border-bottom:1px solid #edf2ef;font-size:13px;color:#172b2a;">${escapeHtml(item.title)}</td>
          <td align="right" style="padding:8px 10px;border-bottom:1px solid #edf2ef;font-size:13px;font-weight:600;color:#0f2419;">Qty: ${Number(item.quantity || 0)}</td>
        </tr>`,
    )
    .join('')

  return `
    <div style="margin:0 0 14px;border:1px solid #d8e5de;border-radius:8px;overflow:hidden;">
      <div style="padding:8px 12px;background-color:#f0fdf4;border-bottom:1px solid #d8e5de;font-size:12px;font-weight:700;color:#14532D;">
        ${escapeHtml(heading)}
      </div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `
}

function renderSimpleItemListText(items) {
  return items.map((item) => `  - ${item.title} | Qty: ${Number(item.quantity || 0)}`)
}

function renderCancellationOrRejectionEmail(payload, { env, isSellerRejection }) {
  const orderId = payload.orderId
  const orderNo = String(payload.orderNo || '').trim()
  const buyerName = String(payload.buyerName || 'Customer').trim()
  const cancelledDate = formatEmailDate(payload.cancelledAt)
  const isFullOrderCancellation = Boolean(payload.isFullOrderCancellation)
  const sellerGroups = Array.isArray(payload.sellerGroups) ? payload.sellerGroups : []
  const suborderNumbers = sellerGroups.map((g) => g.suborderNo).filter(Boolean).join(', ')
  const reason = payload.customerSafeReason ? String(payload.customerSafeReason).trim() : null
  const refundAmountPaise = Number(payload.refundAmountPaise || 0)
  const confirmedRefundPaise = Number(payload.confirmedRefundPaise || 0)
  const hasRefundObligation = Boolean(payload.hasRefundObligation && refundAmountPaise > 0)
  const refundDisplayMode =
    payload.refundDisplayMode || (hasRefundObligation ? 'pending' : 'none')
  const ctaUrl = resolveTrustedAppUrl(`/account/orders?orderId=${encodeURIComponent(String(orderId || ''))}`, env)

  const titlePrefix = isSellerRejection
    ? `Seller update – Suborder ${suborderNumbers || orderNo} cancelled`
    : isFullOrderCancellation
      ? `Order cancelled – ${orderNo}`
      : `Order partially cancelled – ${orderNo}`

  const heading = isSellerRejection
    ? 'Seller Cancelled Suborder'
    : isFullOrderCancellation
      ? 'Order Cancelled'
      : 'Partial Order Cancellation'

  let refundStatusText = 'No refund required (order was not paid).'
  let refundBoxHtml = `<div style="margin:0 0 16px;padding:12px 14px;background-color:#f8faf9;border:1px solid #e2ece7;border-radius:8px;">
         <p style="margin:0;font-size:13px;color:#334e4c;"><strong>Refund Status:</strong> No payment was captured for this order.</p>
       </div>`

  if (refundDisplayMode === 'confirmed') {
    const amountNote = confirmedRefundPaise > 0 ? ` (${formatInrFromPaise(confirmedRefundPaise)})` : ''
    refundStatusText = `Refund confirmed${amountNote} for the cancelled item(s).`
    refundBoxHtml = `<div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
         <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">Refund Status: Confirmed</p>
         <p style="margin:0;font-size:13px;line-height:1.5;color:#0f2419;">${escapeHtml(refundStatusText)} View your order details for full refund breakdown.</p>
       </div>`
  } else if (refundDisplayMode === 'partial_pending') {
    refundStatusText = `Confirmed refund: ${formatInrFromPaise(confirmedRefundPaise)}; Remaining pending refund obligation: ${formatInrFromPaise(refundAmountPaise)}.`
    refundBoxHtml = `<div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
         <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Refund Status: Partially Confirmed &amp; Pending Balance</p>
         <p style="margin:0;font-size:13px;line-height:1.5;color:#78350f;">Confirmed so far: <strong>${escapeHtml(formatInrFromPaise(confirmedRefundPaise))}</strong>. Remaining pending refund obligation: <strong>${escapeHtml(formatInrFromPaise(refundAmountPaise))}</strong>.</p>
       </div>`
  } else if (refundDisplayMode === 'neutral') {
    refundStatusText = 'A refund update applies to this order. Please view your order details page for current refund status.'
    refundBoxHtml = `<div style="margin:0 0 16px;padding:12px 14px;background-color:#f8faf9;border:1px solid #e2ece7;border-radius:8px;">
         <p style="margin:0;font-size:13px;line-height:1.5;color:#334e4c;"><strong>Refund Status:</strong> ${escapeHtml(refundStatusText)}</p>
       </div>`
  } else if (refundDisplayMode === 'pending' && hasRefundObligation) {
    refundStatusText = `Pending Refund Obligation: ${formatInrFromPaise(refundAmountPaise)} (Refund obligation recorded; not yet provider-confirmed).`
    refundBoxHtml = `<div style="margin:0 0 16px;padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;">
         <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#92400e;">Refund Status: Pending Refund Obligation</p>
         <p style="margin:0;font-size:13px;line-height:1.5;color:#78350f;">Pending refund amount: <strong>${escapeHtml(formatInrFromPaise(refundAmountPaise))}</strong>. You will receive a separate confirmation once the refund is processed by the payment provider.</p>
       </div>`
  }

  const groupsHtml = sellerGroups
    .map((g) =>
      renderSimpleItemListHtml({
        heading: `${g.storeName || 'Seller'}${g.suborderNo ? ` (${g.suborderNo})` : ''}`,
        items: Array.isArray(g.items) ? g.items : [],
      }),
    )
    .join('')

  const bodyHtml = `
    <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(buyerName)},</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 14px;font-size:13px;color:#334e4c;">
      <tr>
        <td style="padding:4px 0;"><strong>Parent Order:</strong> ${escapeHtml(orderNo)}</td>
        <td align="right" style="padding:4px 0;"><strong>Date:</strong> ${escapeHtml(cancelledDate)}</td>
      </tr>
      ${suborderNumbers ? `<tr><td colspan="2" style="padding:4px 0;"><strong>Affected Suborder(s):</strong> ${escapeHtml(suborderNumbers)}</td></tr>` : ''}
      ${reason ? `<tr><td colspan="2" style="padding:4px 0;"><strong>Reason:</strong> ${escapeHtml(reason)}</td></tr>` : ''}
    </table>
    ${refundBoxHtml}
    ${groupsHtml}
  `

  const textGroups = sellerGroups.flatMap((g) => [
    `Seller: ${g.storeName || 'Seller'}${g.suborderNo ? ` (${g.suborderNo})` : ''}`,
    ...renderSimpleItemListText(Array.isArray(g.items) ? g.items : []),
  ])

  return renderBaseEmailLayout({
    subject: `${titlePrefix} | Green Hour Energy`,
    preheader: `${heading} for ${orderNo}. ${refundStatusText}`,
    heading,
    intro: isFullOrderCancellation
      ? `Your order ${orderNo} has been cancelled.`
      : `Affected suborder(s) in order ${orderNo} have been cancelled.`,
    bodyHtml,
    ctaLabel: 'View Order',
    ctaUrl,
    textLines: [
      '',
      `Hello ${buyerName},`,
      `Parent Order: ${orderNo}`,
      ...(suborderNumbers ? [`Affected Suborder(s): ${suborderNumbers}`] : []),
      `Date: ${cancelledDate}`,
      ...(reason ? [`Reason: ${reason}`] : []),
      `Refund Status: ${refundStatusText}`,
      '',
      ...textGroups,
    ],
  })
}

function renderRefundConfirmedEmail(payload, { env, isFullRefund }) {
  const orderId = payload.orderId
  const orderNo = String(payload.orderNo || '').trim()
  const buyerName = String(payload.buyerName || 'Customer').trim()
  const confirmedDate = formatEmailDate(payload.confirmedAt)
  const originalPaidFormatted = formatInrFromPaise(payload.originalPaidPaise || 0)
  const currentRefundFormatted = formatInrFromPaise(payload.currentRefundPaise || 0)
  const cumulativeRefundFormatted = formatInrFromPaise(payload.cumulativeRefundPaise || 0)
  const remainingNetFormatted = formatInrFromPaise(payload.remainingNetPaidPaise || 0)
  const sellerGroups = Array.isArray(payload.sellerGroups) ? payload.sellerGroups : []
  const ctaUrl = resolveTrustedAppUrl(`/account/orders?orderId=${encodeURIComponent(String(orderId || ''))}`, env)

  const heading = isFullRefund ? 'Full Refund Processed' : 'Partial Refund Processed'
  const subject = `${isFullRefund ? 'Full refund' : 'Partial refund'} processed – Order ${orderNo} | Green Hour Energy`

  const groupsHtml = sellerGroups
    .map((g) =>
      renderSimpleItemListHtml({
        heading: `${g.storeName || 'Seller'}${g.suborderNo ? ` (${g.suborderNo})` : ''}`,
        items: Array.isArray(g.items) ? g.items : [],
      }),
    )
    .join('')

  const bodyHtml = `
    <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#334e4c;">Hello ${escapeHtml(buyerName)},</p>
    <div style="margin:0 0 16px;padding:14px 16px;background-color:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;">
      <p style="margin:0 0 4px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#14532D;">${escapeHtml(heading)}</p>
      <p style="margin:0;font-size:16px;font-weight:700;color:#0f2419;">${escapeHtml(currentRefundFormatted)} confirmed on ${escapeHtml(confirmedDate)}</p>
    </div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;font-size:13px;color:#334e4c;border:1px solid #d8e5de;border-radius:8px;">
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">Order Number</td>
        <td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;font-weight:700;">${escapeHtml(orderNo)}</td>
      </tr>
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">Original Captured Amount</td>
        <td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;">${escapeHtml(originalPaidFormatted)}</td>
      </tr>
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">Current Confirmed Refund</td>
        <td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;font-weight:700;color:#14532D;">${escapeHtml(currentRefundFormatted)}</td>
      </tr>
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #edf2ef;">Cumulative Confirmed Refund</td>
        <td align="right" style="padding:8px 12px;border-bottom:1px solid #edf2ef;">${escapeHtml(cumulativeRefundFormatted)}</td>
      </tr>
      <tr>
        <td style="padding:8px 12px;">Remaining Net Paid Amount</td>
        <td align="right" style="padding:8px 12px;font-weight:700;">${escapeHtml(remainingNetFormatted)}</td>
      </tr>
    </table>
    ${groupsHtml}
  `

  const textGroups = sellerGroups.flatMap((g) => [
    `Seller: ${g.storeName || 'Seller'}${g.suborderNo ? ` (${g.suborderNo})` : ''}`,
    ...renderSimpleItemListText(Array.isArray(g.items) ? g.items : []),
  ])

  return renderBaseEmailLayout({
    subject,
    preheader: `${heading} of ${currentRefundFormatted} for order ${orderNo}.`,
    heading,
    intro: `A refund of ${currentRefundFormatted} for order ${orderNo} has been confirmed by our payment provider.`,
    bodyHtml,
    ctaLabel: 'View Order',
    ctaUrl,
    textLines: [
      '',
      `Hello ${buyerName},`,
      `Order Number: ${orderNo}`,
      `Original Captured Amount: ${originalPaidFormatted}`,
      `Current Confirmed Refund: ${currentRefundFormatted}`,
      `Cumulative Confirmed Refund: ${cumulativeRefundFormatted}`,
      `Remaining Net Paid Amount: ${remainingNetFormatted}`,
      `Confirmation Date: ${confirmedDate}`,
      '',
      ...textGroups,
    ],
  })
}

function formatInrFromPaise(paise) {
  const rupees = Number(paise || 0) / 100
  return `₹${rupees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function formatEmailDate(isoOrDate) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date()
  if (Number.isNaN(d.getTime())) return 'Recent'
  return d.toLocaleDateString('en-IN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

function formatPaymentStateLabel(state) {
  const map = {
    created: 'Awaiting Payment (Pending)',
    awaiting_payment: 'Awaiting Payment (Pending)',
    pending: 'Payment Pending Capture',
    failed: 'Payment Failed (Retry Available)',
    paid: 'Paid',
    partially_refunded: 'Partially Refunded',
    refunded: 'Refunded',
    expired: 'Expired',
    needs_review: 'Under Review',
  }
  return map[String(state || '')] || 'Awaiting Payment'
}

function renderSellerGroupsHtml(sellerGroups) {
  return sellerGroups
    .map((group) => {
      const storeName = escapeHtml(group.storeName || 'Verified Seller')
      const items = Array.isArray(group.items) ? group.items : []
      const rowsHtml = items
        .map(
          (item) => `
            <tr>
              <td style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;color:#172b2a;">${escapeHtml(item.title)}</td>
              <td align="center" style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;color:#334e4c;">${Number(item.quantity || 0)}</td>
              <td align="right" style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;color:#334e4c;">${escapeHtml(formatInrFromPaise(item.unitPricePaise))}</td>
              <td align="right" style="padding:8px 6px;border-bottom:1px solid #edf2ef;font-size:13px;font-weight:600;color:#0f2419;">${escapeHtml(formatInrFromPaise(item.lineTotalPaise))}</td>
            </tr>`,
        )
        .join('')

      return `
        <div style="margin:0 0 14px;border:1px solid #d8e5de;border-radius:8px;overflow:hidden;">
          <div style="padding:8px 12px;background-color:#f0fdf4;border-bottom:1px solid #d8e5de;font-size:12px;font-weight:700;color:#14532D;">
            Seller: ${storeName}
          </div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <thead>
              <tr style="background-color:#f8faf9;font-size:11px;color:#52655d;text-transform:uppercase;">
                <th align="left" style="padding:6px;">Item</th>
                <th align="center" style="padding:6px;">Qty</th>
                <th align="right" style="padding:6px;">Unit</th>
                <th align="right" style="padding:6px;">Total</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      `
    })
    .join('')
}

function renderSellerGroupsText(sellerGroups) {
  const lines = []
  for (const group of sellerGroups) {
    lines.push(`Seller: ${group.storeName || 'Verified Seller'}`)
    for (const item of Array.isArray(group.items) ? group.items : []) {
      lines.push(
        `  - ${item.title} | Qty: ${Number(item.quantity || 0)} | Unit: ${formatInrFromPaise(item.unitPricePaise)} | Line Total: ${formatInrFromPaise(item.lineTotalPaise)}`,
      )
    }
  }
  return lines
}

function renderOrderTotalsHtml({ shippingFormatted, grandTotalFormatted, totalLabel }) {
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 4px;border-top:1px solid #d8e5de;padding-top:10px;font-size:13px;color:#334e4c;">
      <tr>
        <td style="padding:4px 0;">Shipping Charges</td>
        <td align="right" style="padding:4px 0;">${escapeHtml(shippingFormatted)}</td>
      </tr>
      <tr>
        <td style="padding:6px 0 0;font-size:15px;font-weight:700;color:#0f2419;">${escapeHtml(totalLabel)}</td>
        <td align="right" style="padding:6px 0 0;font-size:15px;font-weight:700;color:#14532D;">${escapeHtml(grandTotalFormatted)}</td>
      </tr>
    </table>
  `
}

export function isAllowedTemplateKey(templateKey) {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_REGISTRY, String(templateKey || ''))
}

export function assertAllowedTemplate(templateKey, templateVersion = 'v1') {
  const key = String(templateKey || '').trim()
  const ver = String(templateVersion || 'v1').trim()
  const entry = TEMPLATE_REGISTRY[key]
  if (!entry || typeof entry[ver] !== 'function') {
    const err = new Error(`Template "${key}" (${ver}) is not registered in the allowlist.`)
    err.code = 'INVALID_TEMPLATE_KEY'
    err.status = 400
    throw err
  }
  return entry[ver]
}

export function renderTransactionalTemplate({ templateKey, templateVersion = 'v1', payload = {}, env = process.env }) {
  const renderer = assertAllowedTemplate(templateKey, templateVersion)
  return renderer(payload, { env })
}
