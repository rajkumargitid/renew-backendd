export const EDITABLE_PRODUCT_STATES = new Set(['draft', 'rejected', 'approved'])
export const SUBMITTABLE_PRODUCT_STATES = new Set(['draft', 'rejected'])
export const REVIEWABLE_PRODUCT_STATES = new Set(['pending_review'])
export const ARCHIVABLE_PRODUCT_STATES = new Set(['draft', 'approved', 'rejected'])
export const CAPACITY_UNITS = ['W', 'kW', 'kWh', 'Ah', 'V', 'A']

export const MAX_PRICE_PAISE = 10_000_000_000
export const MAX_STOCK_ON_HAND = 1_000_000
export const MIN_PRODUCT_IMAGES = 2
export const MAX_PRODUCT_IMAGES = 5
export const MAX_PRODUCT_TOTAL_IMAGE_BYTES = 7_500_000
export const MAX_PRODUCT_SPECS = 20

export const MATERIAL_PRODUCT_FIELDS = [
  'title',
  'sku',
  'categoryId',
  'brandId',
  'shortSummary',
  'description',
  'warrantyMonths',
  'capacityValue',
  'capacityUnit',
]

export function slugifyProductTitle(title) {
  return String(title || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140) || 'solar-product'
}

export function evaluateProductCompleteness({ product, specsCount = 0, imagesCount = 0, images = null }) {
  const missing = []
  if (!product?.title || String(product.title).trim().length < 3) missing.push('title')
  if (!product?.sku || String(product.sku).trim().length < 2) missing.push('sku')
  if (!Number(product?.categoryId)) missing.push('categoryId')
  if (!product?.description || String(product.description).trim().length < 20) missing.push('description')
  if (!Number.isInteger(Number(product?.pricePaise)) || Number(product.pricePaise) <= 0) missing.push('pricePaise')

  const activeImages = Array.isArray(images) ? images : null
  const effectiveCount = activeImages ? activeImages.length : Number(imagesCount)
  if (effectiveCount < MIN_PRODUCT_IMAGES || effectiveCount > MAX_PRODUCT_IMAGES) {
    missing.push('images')
  } else if (activeImages) {
    const primaryCount = activeImages.filter((img) => Boolean(img.isPrimary)).length
    const totalBytes = activeImages.reduce((sum, img) => sum + Number(img.sizeBytes || 0), 0)
    if (primaryCount !== 1) missing.push('primaryImage')
    if (totalBytes > MAX_PRODUCT_TOTAL_IMAGE_BYTES) missing.push('imageTotalSize')
  }

  if (Number(specsCount) < 1) missing.push('specifications')

  return {
    readyToSubmit: missing.length === 0,
    missing,
    imagesCount: effectiveCount,
    specsCount: Number(specsCount),
  }
}
