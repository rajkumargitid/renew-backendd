import { describe, expect, it } from 'vitest'
import {
  INDIAN_STATES,
  isValidIndianGstCode,
  isValidIndianStateCode,
  normalizeIndianStateCode,
} from '../../src/constants/indian-states.js'
import { sellerRegisterSchema } from '../../src/modules/auth/auth.validators.js'
import { addressCreateSchema, addressUpdateSchema } from '../../src/modules/buyer/buyer.validators.js'
import { updateSellerVerificationBusinessSchema } from '../../src/modules/seller/seller.validators.js'

describe('Backend Indian state validation & normalization', () => {
  it('defines 36 unique states/UTs and rejects obsolete/foreign codes', () => {
    expect(INDIAN_STATES).toHaveLength(36)
    expect(isValidIndianStateCode('TN')).toBe(true)
    expect(isValidIndianStateCode('TG')).toBe(true) // legacy alias
    expect(normalizeIndianStateCode('TG')).toBe('TS')
    expect(normalizeIndianStateCode('OR')).toBe('OD')
    expect(isValidIndianStateCode('XX')).toBe(false)
    expect(isValidIndianStateCode('US')).toBe(false)

    expect(isValidIndianGstCode('07')).toBe(true)
    expect(isValidIndianGstCode('33')).toBe(true)
    expect(isValidIndianGstCode('25')).toBe(false)
    expect(isValidIndianGstCode('28')).toBe(false)
    expect(isValidIndianGstCode('97')).toBe(false)
    expect(isValidIndianGstCode('99')).toBe(false)
  })

  it('validates and normalizes stateCode across seller registration, buyer addresses, and seller KYC', () => {
    const regOk = sellerRegisterSchema.safeParse({
      email: 'seller@example.in',
      fullName: 'Aarav',
      password: 'StrongPassword#2026',
      storeName: 'Aarav Store',
      businessName: 'Aarav Pvt Ltd',
      stateCode: 'tg',
    })
    expect(regOk.success).toBe(true)
    expect(regOk.data.stateCode).toBe('TS')

    const regBad = sellerRegisterSchema.safeParse({
      email: 'seller@example.in',
      fullName: 'Aarav',
      password: 'StrongPassword#2026',
      storeName: 'Aarav Store',
      businessName: 'Aarav Pvt Ltd',
      stateCode: 'XX',
    })
    expect(regBad.success).toBe(false)

    const addrOk = addressCreateSchema.safeParse({
      recipientName: 'Priya',
      phone: '9876543210',
      line1: '12 Anna Salai',
      city: 'Chennai',
      stateCode: 'tn',
      pincode: '600002',
    })
    expect(addrOk.success).toBe(true)
    expect(addrOk.data.stateCode).toBe('TN')

    const addrPatchBad = addressUpdateSchema.safeParse({ stateCode: 'ZZ' })
    expect(addrPatchBad.success).toBe(false)

    const kycOk = updateSellerVerificationBusinessSchema.safeParse({
      storeName: 'Aarav Store',
      businessName: 'Aarav Pvt Ltd',
      businessType: 'proprietorship',
      stateCode: 'or',
      serviceRegion: 'Bhubaneswar',
      supportEmail: 'ops@example.in',
      supportPhone: '9876543210',
    })
    expect(kycOk.success).toBe(true)
    expect(kycOk.data.stateCode).toBe('OD')
  })
})
