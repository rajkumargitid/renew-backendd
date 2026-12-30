import { describe, expect, it } from 'vitest'
import { getDefaultCommissionConfig } from '../../src/modules/checkout/checkout.repository.js'
import { shipSuborderSchema } from '../../src/modules/orders/fulfilment.validators.js'

describe('Phase D3 Optional Commission & Shipment Validators', () => {
  it('defaults commission to disabled (effectiveBps = 0) when no setting row exists', async () => {
    const mockExecutor = {
      query: async () => [[]],
    }
    const cfg = await getDefaultCommissionConfig(mockExecutor)
    expect(cfg).toEqual({ enabled: false, defaultCommissionBps: 800, effectiveBps: 0 })
  })

  it('uses configured bps only when commission is explicitly enabled', async () => {
    const mockExecutor = {
      query: async () => [[{ settingValue: JSON.stringify({ value: 500, enabled: true }) }]],
    }
    const cfg = await getDefaultCommissionConfig(mockExecutor)
    expect(cfg).toEqual({ enabled: true, defaultCommissionBps: 500, effectiveBps: 500 })
  })

  it('validates optional trackingUrl and estimatedDeliveryAt in shipSuborderSchema', () => {
    const valid = shipSuborderSchema.parse({
      courier: 'Delhivery',
      trackingNumber: 'DLV123456',
      trackingUrl: 'https://track.delhivery.example/DLV123456',
      estimatedDeliveryAt: '2026-12-22',
    })
    expect(valid.trackingUrl).toBe('https://track.delhivery.example/DLV123456')

    expect(() =>
      shipSuborderSchema.parse({
        courier: 'Delhivery',
        trackingNumber: 'DLV123456',
        trackingUrl: 'javascript:alert(1)',
      }),
    ).toThrow(/http:\/\/ or https:\/\//i)
  })
})
