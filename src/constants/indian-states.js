/**
 * Canonical 36 Indian States (28) and Union Territories (8).
 * Excludes obsolete GST codes (25, 28) and special codes (97, 99) from new selections,
 * while preserving legacy aliases for reading/validating historical records.
 */
export const INDIAN_STATES = Object.freeze([
  Object.freeze({ name: 'Andaman and Nicobar Islands', stateCode: 'AN', gstCode: '35' }),
  Object.freeze({ name: 'Andhra Pradesh', stateCode: 'AP', gstCode: '37' }),
  Object.freeze({ name: 'Arunachal Pradesh', stateCode: 'AR', gstCode: '12' }),
  Object.freeze({ name: 'Assam', stateCode: 'AS', gstCode: '18' }),
  Object.freeze({ name: 'Bihar', stateCode: 'BR', gstCode: '10' }),
  Object.freeze({ name: 'Chandigarh', stateCode: 'CH', gstCode: '04' }),
  Object.freeze({ name: 'Chhattisgarh', stateCode: 'CG', gstCode: '22' }),
  Object.freeze({ name: 'Dadra and Nagar Haveli and Daman and Diu', stateCode: 'DN', gstCode: '26' }),
  Object.freeze({ name: 'Delhi', stateCode: 'DL', gstCode: '07' }),
  Object.freeze({ name: 'Goa', stateCode: 'GA', gstCode: '30' }),
  Object.freeze({ name: 'Gujarat', stateCode: 'GJ', gstCode: '24' }),
  Object.freeze({ name: 'Haryana', stateCode: 'HR', gstCode: '06' }),
  Object.freeze({ name: 'Himachal Pradesh', stateCode: 'HP', gstCode: '02' }),
  Object.freeze({ name: 'Jammu and Kashmir', stateCode: 'JK', gstCode: '01' }),
  Object.freeze({ name: 'Jharkhand', stateCode: 'JH', gstCode: '20' }),
  Object.freeze({ name: 'Karnataka', stateCode: 'KA', gstCode: '29' }),
  Object.freeze({ name: 'Kerala', stateCode: 'KL', gstCode: '32' }),
  Object.freeze({ name: 'Ladakh', stateCode: 'LA', gstCode: '38' }),
  Object.freeze({ name: 'Lakshadweep', stateCode: 'LD', gstCode: '31' }),
  Object.freeze({ name: 'Madhya Pradesh', stateCode: 'MP', gstCode: '23' }),
  Object.freeze({ name: 'Maharashtra', stateCode: 'MH', gstCode: '27' }),
  Object.freeze({ name: 'Manipur', stateCode: 'MN', gstCode: '14' }),
  Object.freeze({ name: 'Meghalaya', stateCode: 'ML', gstCode: '17' }),
  Object.freeze({ name: 'Mizoram', stateCode: 'MZ', gstCode: '15' }),
  Object.freeze({ name: 'Nagaland', stateCode: 'NL', gstCode: '13' }),
  Object.freeze({ name: 'Odisha', stateCode: 'OD', gstCode: '21' }),
  Object.freeze({ name: 'Puducherry', stateCode: 'PY', gstCode: '34' }),
  Object.freeze({ name: 'Punjab', stateCode: 'PB', gstCode: '03' }),
  Object.freeze({ name: 'Rajasthan', stateCode: 'RJ', gstCode: '08' }),
  Object.freeze({ name: 'Sikkim', stateCode: 'SK', gstCode: '11' }),
  Object.freeze({ name: 'Tamil Nadu', stateCode: 'TN', gstCode: '33' }),
  Object.freeze({ name: 'Telangana', stateCode: 'TS', gstCode: '36' }),
  Object.freeze({ name: 'Tripura', stateCode: 'TR', gstCode: '16' }),
  Object.freeze({ name: 'Uttar Pradesh', stateCode: 'UP', gstCode: '09' }),
  Object.freeze({ name: 'Uttarakhand', stateCode: 'UK', gstCode: '05' }),
  Object.freeze({ name: 'West Bengal', stateCode: 'WB', gstCode: '19' }),
])

export const LEGACY_TWO_LETTER_ALIASES = Object.freeze({
  UA: 'UK',
  OR: 'OD',
  CT: 'CG',
  DD: 'DN',
  DH: 'DN',
  TG: 'TS',
})

const VALID_CANONICAL_STATE_CODES = new Set(INDIAN_STATES.map((s) => s.stateCode))
const VALID_GST_CODES = new Set(INDIAN_STATES.map((s) => s.gstCode))

export function isValidIndianStateCode(rawCode, { allowLegacy = true } = {}) {
  const upper = String(rawCode || '').trim().toUpperCase()
  if (VALID_CANONICAL_STATE_CODES.has(upper)) return true
  if (allowLegacy && Object.prototype.hasOwnProperty.call(LEGACY_TWO_LETTER_ALIASES, upper)) return true
  return false
}

export function normalizeIndianStateCode(rawCode) {
  const upper = String(rawCode || '').trim().toUpperCase()
  if (VALID_CANONICAL_STATE_CODES.has(upper)) return upper
  if (Object.prototype.hasOwnProperty.call(LEGACY_TWO_LETTER_ALIASES, upper)) {
    return LEGACY_TWO_LETTER_ALIASES[upper]
  }
  return upper
}

export function isValidIndianGstCode(rawCode) {
  return VALID_GST_CODES.has(String(rawCode || '').trim())
}
