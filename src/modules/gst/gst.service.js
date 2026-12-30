import crypto from 'node:crypto'
import sharp from 'sharp'
import { createPrivateStorage } from '../../services/storage/private-storage.js'
import { recordAuditLog } from '../audit/audit.repository.js'
import { createGstRepository, hasGstFoundationTables } from './gst.repository.js'
import { calculateGstLine } from './gst.calculator.js'
import {
  adminReviewSellerGstSchema,
  categoryTaxDefaultSchema,
  productTaxAssignmentSchema,
  sellerInvoiceSettingsSchema,
  sellerPricePreviewSchema,
  taxProfileSchema,
} from './gst.validation.js'

async function withTransaction(pool, work) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    const result = await work(conn)
    await conn.commit()
    return result
  } catch (err) {
    await conn.rollback().catch(() => {})
    throw err
  } finally {
    conn.release()
  }
}

function createError(status, code, publicMessage, fieldErrors = null) {
  const err = new Error(publicMessage)
  err.status = status
  err.code = code
  err.publicMessage = publicMessage
  if (fieldErrors) err.fieldErrors = fieldErrors
  return err
}

function assertValidSchema(schema, payload) {
  const parsed = schema.safeParse(payload)
  if (!parsed.success) {
    const fieldErrors = {}
    for (const issue of parsed.error.issues) {
      const key = issue.path.join('.') || 'form'
      if (!fieldErrors[key]) fieldErrors[key] = issue.message
    }
    throw createError(422, 'validation_error', parsed.error.issues[0]?.message || 'Validation failed.', fieldErrors)
  }
  return parsed.data
}

const SIGNIFICANT_FIELDS = [
  'legalBusinessName',
  'gstRegistrationType',
  'gstin',
  'gstStateCode',
  'registeredAddressLine1',
  'registeredAddressLine2',
  'registeredCity',
  'registeredDistrict',
  'registeredState',
  'registeredPincode',
  'hasSeparateDispatchAddress',
  'dispatchAddressLine1',
  'dispatchAddressLine2',
  'dispatchCity',
  'dispatchDistrict',
  'dispatchState',
  'dispatchStateCode',
  'dispatchPincode',
  'invoicePrefix',
  'creditNotePrefix',
  'authorizedSignatoryName',
  'platformInvoiceAuthorized',
  'precedingFyTurnoverBand',
  'crossed5crSince201718',
  'eInvoiceApplicability',
]

function hasSignificantLegalChanges(existing, nextData) {
  if (!existing) return true
  for (const field of SIGNIFICANT_FIELDS) {
    const prevVal = existing[field] ?? null
    const nextVal = nextData[field] ?? null
    if (String(prevVal) !== String(nextVal)) {
      return true
    }
  }
  return false
}

export const SELLER_LOGO_MAX_BYTES = 512 * 1024

function detectPngOrJpegMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'png'
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg'
  }
  return null
}

export function createGstService(pool, { storage = null } = {}) {
  const repo = createGstRepository()
  const activeStorage = storage || createPrivateStorage()

  async function requireSchemaReady() {
    const ready = await hasGstFoundationTables(pool)
    if (!ready) {
      throw createError(
        503,
        'gst_foundation_unavailable',
        'GST invoice configuration is temporarily unavailable until database migration 027 is applied.',
      )
    }
  }

  return {
    async isAvailable() {
      return hasGstFoundationTables(pool)
    },

    // --- Seller GST & Invoice Settings ---
    async getSellerSettings(auth) {
      const sellerProfile = auth?.sellerProfile
      if (!sellerProfile?.id) {
        throw createError(403, 'seller_profile_required', 'Seller profile is required.')
      }
      const ready = await hasGstFoundationTables(pool)
      if (!ready) {
        return {
          schemaReady: false,
          settings: null,
          sellerProfileSummary: {
            sellerId: Number(sellerProfile.id),
            businessName: sellerProfile.businessName,
            storeName: sellerProfile.storeName,
            gstin: sellerProfile.gstin || null,
            stateCode: sellerProfile.stateCode || null,
            kycStatus: sellerProfile.kycStatus,
          },
        }
      }
      const settings = await repo.findSellerInvoiceSettings(pool, sellerProfile.id)
      const profile = await repo.findSellerProfileById(pool, sellerProfile.id)
      const logoMeta = await repo.findSellerLogoMetadata(pool, sellerProfile.id)
      return {
        schemaReady: true,
        logoSupported: logoMeta.logoSupported,
        hasLogo: Boolean(logoMeta.logoObjectKey),
        settings,
        sellerProfileSummary: {
          sellerId: Number(sellerProfile.id),
          businessName: profile?.businessName || sellerProfile.businessName,
          storeName: profile?.storeName || sellerProfile.storeName,
          gstin: profile?.gstin || null,
          stateCode: profile?.stateCode || null,
          kycStatus: profile?.kycStatus || sellerProfile.kycStatus,
        },
      }
    },

    async saveSellerSettings(auth, rawInput, { submit = false } = {}) {
      await requireSchemaReady()
      const sellerProfile = auth?.sellerProfile
      if (!sellerProfile?.id) {
        throw createError(403, 'seller_profile_required', 'Seller profile is required.')
      }
      const input = assertValidSchema(sellerInvoiceSettingsSchema, rawInput)
      if (submit && !input.platformInvoiceAuthorized) {
        throw createError(
          422,
          'platform_authorization_required',
          'You must authorize Green Hour Energy to generate supplier invoices on your behalf before submitting for verification.',
          { platformInvoiceAuthorized: 'Authorization is required before submitting.' },
        )
      }

      const normalizedGstin = input.gstin ? input.gstin.trim().toUpperCase() : null
      const normalizedStateCode = input.gstStateCode ? input.gstStateCode.trim() : null

      return withTransaction(pool, async (conn) => {
        const existing = await repo.findSellerInvoiceSettings(conn, sellerProfile.id, { forUpdate: true })
        const significantChange = hasSignificantLegalChanges(existing, {
          ...input,
          gstin: normalizedGstin,
          gstStateCode: normalizedStateCode,
        })

        let nextStatus = existing?.verificationStatus || 'incomplete'
        let nextRegistryStatus =
          input.gstRegistrationType === 'unregistered' ? 'unregistered' : 'unknown'

        if (submit) {
          nextStatus = 'pending_review'
        } else if (existing?.verificationStatus === 'approved' && !significantChange) {
          nextStatus = 'approved'
          nextRegistryStatus = existing.gstRegistryStatus
        } else {
          nextStatus = 'incomplete'
        }

        const declaredEinvoice =
          input.eInvoiceApplicability && input.eInvoiceApplicability !== 'unknown'
        const einvoiceChanged =
          !existing || existing.eInvoiceApplicability !== input.eInvoiceApplicability

        await repo.upsertSellerInvoiceSettings(conn, sellerProfile.id, {
          ...input,
          gstin: normalizedGstin,
          gstStateCode: normalizedStateCode,
          gstRegistryStatus: nextRegistryStatus,
          einvoiceDeclaredAt: declaredEinvoice
            ? einvoiceChanged
              ? new Date()
              : existing?.einvoiceDeclaredAt || new Date()
            : null,
          einvoiceDeclaredBy: declaredEinvoice
            ? einvoiceChanged
              ? auth.user.id
              : existing?.einvoiceDeclaredBy || auth.user.id
            : null,
          verificationStatus: nextStatus,
          rejectionReason: null,
          submittedAt: submit ? new Date() : existing?.submittedAt || null,
        })

        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: submit ? 'seller_gst_settings_submitted' : 'seller_gst_settings_saved',
          entityType: 'seller_invoice_settings',
          entityId: sellerProfile.id,
          metadata: {
            verificationStatus: nextStatus,
            gstRegistrationType: input.gstRegistrationType,
            significantChange,
          },
        })

        return repo.findSellerInvoiceSettings(conn, sellerProfile.id)
      })
    },

    async uploadSellerInvoiceLogo(auth, file) {
      await requireSchemaReady()
      const sellerProfile = auth?.sellerProfile
      if (!sellerProfile?.id) {
        throw createError(403, 'seller_profile_required', 'Seller profile is required.')
      }
      const logoSupported = await repo.hasSellerLogoColumns(pool)
      if (!logoSupported) {
        throw createError(503, 'seller_logo_unavailable', 'Seller invoice logo feature is unavailable until migration 031 is applied.')
      }
      if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
        throw createError(422, 'invalid_logo_file', 'Logo image file is required.')
      }
      if (file.buffer.length > SELLER_LOGO_MAX_BYTES) {
        throw createError(422, 'logo_too_large', 'Seller logo must be 512 KB or smaller.')
      }
      const magic = detectPngOrJpegMagic(file.buffer)
      if (!magic) {
        throw createError(422, 'unsupported_logo_format', 'Only valid PNG or JPEG logo files are accepted.')
      }

      let normalizedBuffer
      let metadata
      try {
        const img = sharp(file.buffer, { failOn: 'error' })
        metadata = await img.metadata()
        if (!['png', 'jpeg'].includes(metadata?.format)) {
          throw new Error('Unsupported decoded format')
        }
        if (!metadata.width || !metadata.height || metadata.width < 32 || metadata.height < 32 || metadata.width > 4096 || metadata.height > 4096) {
          throw createError(422, 'invalid_logo_dimensions', 'Logo dimensions must be between 32x32 and 4096x4096 pixels.')
        }
        // Normalize to PNG and strip EXIF/ICC/text metadata
        normalizedBuffer = await img
          .rotate()
          .resize({ width: 600, height: 300, fit: 'inside', withoutEnlargement: true })
          .png()
          .toBuffer()
      } catch (err) {
        if (err?.status === 422) throw err
        throw createError(422, 'malformed_logo_image', 'Uploaded logo image is malformed or unreadable.')
      }

      const existingSettings = await repo.findSellerInvoiceSettings(pool, sellerProfile.id)
      if (!existingSettings) {
        throw createError(409, 'seller_gst_settings_required', 'Save your GST & Invoice Settings before uploading a seller logo.')
      }

      const logoSha256 = crypto.createHash('sha256').update(normalizedBuffer).digest('hex')
      const saved = await activeStorage.saveByPurpose({
        purpose: 'seller_logo',
        entityId: sellerProfile.id,
        buffer: normalizedBuffer,
        ext: 'png',
      })

      await withTransaction(pool, async (conn) => {
        await repo.updateSellerLogoMetadata(conn, sellerProfile.id, {
          logoObjectKey: saved.objectKey,
          logoSha256,
        })
        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'seller.invoice_logo_updated',
          entityType: 'seller_invoice_settings',
          entityId: sellerProfile.id,
          metadata: { logoSha256 },
        })
      })

      return { hasLogo: true, logoSha256 }
    },

    async getSellerInvoiceLogo(auth) {
      await requireSchemaReady()
      const sellerProfile = auth?.sellerProfile
      if (!sellerProfile?.id) {
        throw createError(403, 'seller_profile_required', 'Seller profile is required.')
      }
      const meta = await repo.findSellerLogoMetadata(pool, sellerProfile.id)
      if (!meta.logoSupported) {
        throw createError(503, 'seller_logo_unavailable', 'Seller invoice logo feature is unavailable until migration 031 is applied.')
      }
      if (!meta.logoObjectKey) {
        throw createError(404, 'seller_logo_not_found', 'No seller invoice logo uploaded.')
      }
      const read = await activeStorage.readByPurpose({ purpose: 'seller_logo', objectKey: meta.logoObjectKey })
      const actualSha = crypto.createHash('sha256').update(read.buffer).digest('hex')
      if (meta.logoSha256 && actualSha !== meta.logoSha256) {
        throw createError(500, 'seller_logo_integrity_mismatch', 'Seller logo integrity verification failed.')
      }
      return { buffer: read.buffer, mimeType: 'image/png', sha256: actualSha }
    },

    async removeSellerInvoiceLogo(auth) {
      await requireSchemaReady()
      const sellerProfile = auth?.sellerProfile
      if (!sellerProfile?.id) {
        throw createError(403, 'seller_profile_required', 'Seller profile is required.')
      }
      const logoSupported = await repo.hasSellerLogoColumns(pool)
      if (!logoSupported) {
        throw createError(503, 'seller_logo_unavailable', 'Seller invoice logo feature is unavailable until migration 031 is applied.')
      }
      await withTransaction(pool, async (conn) => {
        // Note: never delete the underlying storage object so previously issued invoices retain their logo
        await repo.updateSellerLogoMetadata(conn, sellerProfile.id, { logoObjectKey: null, logoSha256: null })
        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'seller.invoice_logo_removed',
          entityType: 'seller_invoice_settings',
          entityId: sellerProfile.id,
          metadata: {},
        })
      })
      return { hasLogo: false }
    },

    // --- Admin Seller GST Verification ---
    async listAdminSellerGstQueue(query = {}) {
      const ready = await hasGstFoundationTables(pool)
      if (!ready) {
        return { schemaReady: false, items: [], total: 0, page: 1, pageSize: 20 }
      }
      const page = Math.max(1, Number(query.page) || 1)
      const pageSize = Math.min(50, Math.max(1, Number(query.pageSize) || 20))
      const res = await repo.listSellerGstQueue(pool, {
        status: String(query.status || '').trim(),
        search: String(query.search || '').trim(),
        page,
        pageSize,
      })
      return { schemaReady: true, ...res }
    },

    async getAdminSellerGstDetail(sellerId) {
      await requireSchemaReady()
      const settings = await repo.findSellerInvoiceSettings(pool, sellerId)
      if (!settings) {
        throw createError(404, 'seller_gst_settings_not_found', 'Seller GST settings not found.')
      }
      return settings
    },

    async reviewSellerGstSettings(adminUserId, sellerId, rawInput) {
      await requireSchemaReady()
      const input = assertValidSchema(adminReviewSellerGstSchema, rawInput)
      return withTransaction(pool, async (conn) => {
        const existing = await repo.findSellerInvoiceSettings(conn, sellerId, { forUpdate: true })
        if (!existing) {
          throw createError(404, 'seller_gst_settings_not_found', 'Seller GST settings not found.')
        }
        if (existing.verificationStatus === 'incomplete') {
          throw createError(
            409,
            'seller_gst_not_submitted',
            'Seller must submit their GST settings before an administrator can review them.',
          )
        }
        const isApprove = input.decision === 'approve'
        const verificationStatus = isApprove ? 'approved' : 'rejected'
        const gstRegistryStatus = isApprove
          ? existing.gstRegistrationType === 'unregistered'
            ? 'unregistered'
            : 'format_verified'
          : existing.gstRegistrationType === 'unregistered'
            ? 'unregistered'
            : 'unknown'

        const snapshot = isApprove
          ? {
              legalBusinessName: existing.legalBusinessName,
              gstRegistrationType: existing.gstRegistrationType,
              gstin: existing.gstin,
              gstStateCode: existing.gstStateCode,
              precedingFyTurnoverBand: existing.precedingFyTurnoverBand,
              crossed5crSince201718: existing.crossed5crSince201718,
              eInvoiceApplicability: existing.eInvoiceApplicability,
              registeredAddressLine1: existing.registeredAddressLine1,
              registeredCity: existing.registeredCity,
              registeredState: existing.registeredState,
              registeredPincode: existing.registeredPincode,
              invoicePrefix: existing.invoicePrefix,
              creditNotePrefix: existing.creditNotePrefix,
              authorizedSignatoryName: existing.authorizedSignatoryName,
              platformInvoiceAuthorized: existing.platformInvoiceAuthorized,
              approvedAt: new Date().toISOString(),
            }
          : null

        await repo.updateSellerGstReview(conn, sellerId, {
          verificationStatus,
          gstRegistryStatus,
          lastVerifiedAt: isApprove ? new Date() : null,
          rejectionReason: isApprove ? null : input.rejectionReason,
          reviewedBy: adminUserId,
          lastApprovedSnapshot: snapshot,
        })

        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: isApprove ? 'seller_gst_approved' : 'seller_gst_rejected',
          entityType: 'seller_invoice_settings',
          entityId: sellerId,
          metadata: {
            verificationStatus,
            gstRegistryStatus,
            hasRejectionReason: Boolean(!isApprove && input.rejectionReason),
          },
        })

        return repo.findSellerInvoiceSettings(conn, sellerId)
      })
    },

    // --- Admin Tax Profiles & Category Defaults ---
    async getAdminGovernanceStatus() {
      const activeAdminCount = await repo.countActiveAdmins(pool)
      return {
        activeAdminCount,
        makerCheckerReady: activeAdminCount >= 2,
        warning:
          activeAdminCount < 2
            ? 'At least 2 active Super Admin accounts are required to activate tax profiles.'
            : null,
      }
    },

    async listTaxProfiles({ activeOnly = false, search = '' } = {}) {
      const ready = await hasGstFoundationTables(pool)
      const governanceStatus = await this.getAdminGovernanceStatus()
      if (!ready) return { schemaReady: false, items: [], governanceStatus }
      const items = await repo.listTaxProfiles(pool, { activeOnly, search })
      return { schemaReady: true, items, governanceStatus }
    },

    async createTaxProfile(adminUserId, rawInput) {
      await requireSchemaReady()
      const input = assertValidSchema(taxProfileSchema, rawInput)
      return withTransaction(pool, async (conn) => {
        let profileKeyId = input.profileKeyId || null
        if (!profileKeyId) {
          profileKeyId = await repo.createTaxProfileKey(conn, input, adminUserId)
        }
        const keyRow = await repo.lockTaxProfileKey(conn, profileKeyId)
        if (!keyRow) {
          throw createError(404, 'tax_profile_key_not_found', 'Parent tax profile key not found.')
        }
        const existingVersions = await repo.lockTaxProfileVersionsByKey(conn, profileKeyId)
        const nextVersionNo =
          existingVersions.reduce((max, r) => Math.max(max, Number(r.versionNo || 0)), 0) + 1

        const overlap = await repo.findOverlappingTaxProfileVersion(conn, {
          profileKeyId,
          effectiveFrom: input.effectiveFrom,
          effectiveTo: input.effectiveTo ?? null,
        })
        if (overlap) {
          throw createError(
            409,
            'overlapping_tax_profile_window',
            'An active or draft version already overlaps this effective date range for this tax profile.',
          )
        }
        const id = await repo.createTaxProfile(
          conn,
          { ...input, profileKeyId, versionNo: nextVersionNo },
          adminUserId,
        )
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'gst_tax_profile_created',
          entityType: 'gst_tax_profiles',
          entityId: id,
          metadata: { profileKeyId, versionNo: nextVersionNo, codeType: input.codeType, hsnSacCode: input.hsnSacCode, gstRateBps: input.gstRateBps },
        })
        return repo.findTaxProfileById(conn, id)
      })
    },

    async updateTaxProfile(adminUserId, profileId, rawInput) {
      await requireSchemaReady()
      const input = assertValidSchema(taxProfileSchema, rawInput)
      return withTransaction(pool, async (conn) => {
        const existing = await repo.findTaxProfileById(conn, profileId)
        if (!existing) throw createError(404, 'tax_profile_not_found', 'GST tax profile not found.')
        if (existing.workflowStatus === 'active' || existing.workflowStatus === 'retired') {
          throw createError(
            409,
            'tax_profile_immutable',
            'Active or retired tax profile versions cannot be edited in place. Create a new effective-dated version instead.',
          )
        }
        await repo.lockTaxProfileKey(conn, existing.profileKeyId)
        await repo.lockTaxProfileVersionsByKey(conn, existing.profileKeyId)

        const financialChanged =
          existing.codeType !== input.codeType ||
          existing.hsnSacCode !== input.hsnSacCode ||
          existing.taxability !== input.taxability ||
          Number(existing.gstRateBps) !== Number(input.gstRateBps) ||
          existing.uqc !== input.uqc ||
          existing.effectiveFrom !== input.effectiveFrom ||
          (existing.effectiveTo || null) !== (input.effectiveTo || null)

        const overlap = await repo.findOverlappingTaxProfileVersion(conn, {
          profileKeyId: existing.profileKeyId,
          effectiveFrom: input.effectiveFrom,
          effectiveTo: input.effectiveTo ?? null,
          excludeId: profileId,
        })
        if (overlap) {
          throw createError(
            409,
            'overlapping_tax_profile_window',
            'An active or draft version already overlaps this effective date range for this tax profile.',
          )
        }

        const resetToDraft = existing.workflowStatus === 'pending_activation' && financialChanged
        await repo.updateTaxProfile(conn, profileId, input, adminUserId, { financialChanged, resetToDraft })
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'gst_tax_profile_updated',
          entityType: 'gst_tax_profiles',
          entityId: profileId,
          metadata: { financialChanged, resetToDraft },
        })
        return repo.findTaxProfileById(conn, profileId)
      })
    },

    async submitTaxProfileForActivation(adminUserId, profileId) {
      await requireSchemaReady()
      return withTransaction(pool, async (conn) => {
        const existing = await repo.findTaxProfileById(conn, profileId)
        if (!existing) throw createError(404, 'tax_profile_not_found', 'GST tax profile not found.')
        if (existing.workflowStatus !== 'draft') {
          throw createError(409, 'invalid_workflow_transition', 'Only draft tax profile versions can be submitted for activation.')
        }
        await repo.lockTaxProfileKey(conn, existing.profileKeyId)
        await repo.lockTaxProfileVersionsByKey(conn, existing.profileKeyId)
        await repo.submitTaxProfileForActivation(conn, profileId, adminUserId)
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'gst_tax_profile_submitted',
          entityType: 'gst_tax_profiles',
          entityId: profileId,
          metadata: { profileKeyId: existing.profileKeyId },
        })
        return repo.findTaxProfileById(conn, profileId)
      })
    },

    async activateTaxProfile(checkerAdminId, profileId) {
      await requireSchemaReady()
      return withTransaction(pool, async (conn) => {
        const existing = await repo.findTaxProfileById(conn, profileId)
        if (!existing) throw createError(404, 'tax_profile_not_found', 'GST tax profile not found.')
        if (existing.workflowStatus === 'active') {
          return existing
        }
        if (existing.workflowStatus !== 'pending_activation' && existing.workflowStatus !== 'draft') {
          throw createError(409, 'tax_profile_retired', 'Retired tax profiles cannot be activated.')
        }
        await repo.lockTaxProfileKey(conn, existing.profileKeyId)
        await repo.lockTaxProfileVersionsByKey(conn, existing.profileKeyId)

        if (
          Number(existing.createdBy) === Number(checkerAdminId) ||
          (existing.lastFinancialEditorId && Number(existing.lastFinancialEditorId) === Number(checkerAdminId))
        ) {
          throw createError(
            403,
            'maker_checker_violation',
            'Maker-checker rule: the creator or last financial editor cannot activate this tax profile version.',
          )
        }
        const overlap = await repo.findOverlappingTaxProfileVersion(conn, {
          profileKeyId: existing.profileKeyId,
          effectiveFrom: existing.effectiveFrom,
          effectiveTo: existing.effectiveTo ?? null,
          excludeId: profileId,
        })
        if (overlap) {
          throw createError(
            409,
            'overlapping_tax_profile_window',
            'Cannot activate: another non-retired version overlaps this effective date range.',
          )
        }
        await repo.activateTaxProfile(conn, profileId, checkerAdminId)
        await recordAuditLog(conn, {
          actorId: checkerAdminId,
          action: 'gst_tax_profile_activated',
          entityType: 'gst_tax_profiles',
          entityId: profileId,
          metadata: { createdBy: existing.createdBy, lastFinancialEditorId: existing.lastFinancialEditorId, activatedBy: checkerAdminId },
        })
        return repo.findTaxProfileById(conn, profileId)
      })
    },

    async deleteTaxProfile(adminUserId, profileId) {
      await requireSchemaReady()
      return withTransaction(pool, async (conn) => {
        const existing = await repo.findTaxProfileById(conn, profileId)
        if (!existing) throw createError(404, 'tax_profile_not_found', 'GST tax profile not found.')
        const refs = await repo.countTaxProfileReferences(conn, profileId)
        if (refs > 0) {
          throw createError(
            409,
            'tax_profile_in_use',
            'This tax profile is referenced by categories, products, or historical orders and cannot be deleted. Deactivate it instead.',
          )
        }
        await repo.deleteTaxProfile(conn, profileId)
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'gst_tax_profile_deleted',
          entityType: 'gst_tax_profiles',
          entityId: profileId,
          metadata: { profileName: existing.profileName },
        })
        return { deleted: true, id: Number(profileId) }
      })
    },

    async getTaxProfileRetirementImpact(profileId) {
      await requireSchemaReady()
      const existing = await repo.findTaxProfileById(pool, profileId)
      if (!existing) throw createError(404, 'tax_profile_not_found', 'GST tax profile not found.')
      const [activeProductAssignments, activeCategoryDefaults] = await Promise.all([
        repo.countActiveProductAssignmentsForProfile(pool, profileId),
        repo.countActiveCategoryDefaultsForProfile(pool, profileId),
      ])
      return {
        profileId: Number(profileId),
        workflowStatus: existing.workflowStatus,
        activeProductAssignments,
        activeCategoryDefaults,
        canRetire: existing.workflowStatus === 'active' && activeProductAssignments === 0 && activeCategoryDefaults === 0,
      }
    },

    async retireTaxProfile(adminUserId, profileId, rawInput = {}) {
      await requireSchemaReady()
      return withTransaction(pool, async (conn) => {
        const existing = await repo.findTaxProfileById(conn, profileId)
        if (!existing) throw createError(404, 'tax_profile_not_found', 'GST tax profile not found.')
        if (existing.workflowStatus !== 'active') {
          throw createError(409, 'invalid_workflow_transition', 'Only active tax profiles can be retired.')
        }
        const [activeProducts, activeCategoryDefaults] = await Promise.all([
          repo.countActiveProductAssignmentsForProfile(conn, profileId),
          repo.countActiveCategoryDefaultsForProfile(conn, profileId),
        ])
        if (activeProducts > 0) {
          throw createError(
            409,
            'tax_profile_in_use_by_products',
            `Cannot retire this tax profile while ${activeProducts} active product(s) rely on it. Reassign those products to another active profile first.`,
            { affectedProductCount: activeProducts },
          )
        }
        if (activeCategoryDefaults > 0) {
          throw createError(
            409,
            'tax_profile_in_use_by_categories',
            `Cannot retire this tax profile while ${activeCategoryDefaults} active category default(s) reference it. Reassign or deactivate those category defaults first.`,
            { affectedCategoryDefaultCount: activeCategoryDefaults },
          )
        }
        await repo.retireTaxProfile(conn, profileId, adminUserId)
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'gst_tax_profile_retired',
          entityType: 'gst_tax_profiles',
          entityId: profileId,
          metadata: {
            profileName: existing.profileName,
            reason: typeof rawInput?.reason === 'string' ? rawInput.reason.trim().slice(0, 255) : null,
          },
        })
        return repo.findTaxProfileById(conn, profileId)
      })
    },

    async listCategoryTaxDefaults() {
      const ready = await hasGstFoundationTables(pool)
      if (!ready) return { schemaReady: false, items: [] }
      const items = await repo.listCategoryTaxDefaults(pool)
      return { schemaReady: true, items }
    },

    async createCategoryTaxDefault(adminUserId, rawInput) {
      await requireSchemaReady()
      const input = assertValidSchema(categoryTaxDefaultSchema, rawInput)
      return withTransaction(pool, async (conn) => {
        const profile = await repo.findTaxProfileById(conn, input.taxProfileId)
        if (!profile || !profile.isActive) {
          throw createError(422, 'invalid_tax_profile', 'Select an active GST tax profile.')
        }
        const overlap = await repo.findOverlappingCategoryDefault(conn, input)
        if (overlap) {
          throw createError(
            409,
            'overlapping_category_tax_default',
            'An active category tax default already covers part of this effective date range.',
          )
        }
        const id = await repo.createCategoryTaxDefault(conn, input, adminUserId)
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'category_tax_default_created',
          entityType: 'category_tax_defaults',
          entityId: id,
          metadata: { categoryId: input.categoryId, taxProfileId: input.taxProfileId },
        })
        return { id }
      })
    },

    async deactivateCategoryTaxDefault(adminUserId, defaultId) {
      await requireSchemaReady()
      return withTransaction(pool, async (conn) => {
        const updated = await repo.deactivateCategoryTaxDefault(conn, defaultId)
        if (!updated) throw createError(404, 'category_tax_default_not_found', 'Category tax default not found.')
        await recordAuditLog(conn, {
          actorId: adminUserId,
          action: 'category_tax_default_deactivated',
          entityType: 'category_tax_defaults',
          entityId: defaultId,
          metadata: {},
        })
        return { deactivated: true, id: Number(defaultId) }
      })
    },

    async previewSellerProductPrice(auth, rawInput) {
      await requireSchemaReady()
      if (auth.user?.role !== 'seller' || !auth.sellerProfile?.id) {
        throw createError(403, 'forbidden', 'Seller account required for GST price preview.')
      }
      if (auth.sellerProfile.kycStatus !== 'approved') {
        throw createError(403, 'seller_kyc_required', 'Seller KYC approval is required before previewing GST pricing.')
      }
      if (
        rawInput &&
        typeof rawInput === 'object' &&
        (Object.hasOwn(rawInput, 'gstRateBps') ||
          Object.hasOwn(rawInput, 'gstRatePercent') ||
          Object.hasOwn(rawInput, 'gstAmountPaise') ||
          Object.hasOwn(rawInput, 'grossPricePaise'))
      ) {
        throw createError(
          422,
          'client_gst_rate_rejected',
          'Sellers cannot override or supply GST rates or tax amounts; rates are resolved from approved tax profiles.',
        )
      }

      const input = assertValidSchema(sellerPricePreviewSchema, rawInput)
      let resolvedCategoryId = input.categoryId ? Number(input.categoryId) : null

      if (input.productId) {
        const product = await repo.findProductForSeller(pool, input.productId)
        if (!product || Number(product.sellerId) !== Number(auth.sellerProfile.id)) {
          throw createError(404, 'product_not_found', 'Product not found.')
        }
        resolvedCategoryId = resolvedCategoryId || Number(product.categoryId)
      }

      if (!resolvedCategoryId) {
        throw createError(422, 'category_required', 'Select a product category before previewing GST pricing.')
      }

      const profile = await repo.findTaxProfileById(pool, input.taxProfileId)
      if (!profile || !profile.isActive || profile.workflowStatus !== 'active') {
        throw createError(422, 'invalid_tax_profile', 'Select an active, checker-approved GST tax profile.')
      }
      const today = new Date().toISOString().slice(0, 10)
      if (profile.effectiveFrom > today || (profile.effectiveTo && profile.effectiveTo < today)) {
        throw createError(422, 'tax_profile_not_effective', 'The selected GST tax profile is not effective today.')
      }

      const authorized = await repo.isTaxProfileAuthorizedForCategory(pool, resolvedCategoryId, profile.id, today)
      if (!authorized) {
        throw createError(
          422,
          'tax_profile_not_authorized_for_category',
          'Selected GST tax profile is not authorized for this product category.',
        )
      }

      const calc = calculateGstLine({
        baseUnitPriceExclGstPaise: input.basePriceExclGstPaise,
        quantity: input.quantity,
        gstRateBps: profile.gstRateBps,
        taxability: profile.taxability,
        supplyType: 'intra_sgst',
        mrpPaise: input.mrpPaise ?? null,
      })

      return {
        isPreview: true,
        livePricingEnabled: false,
        taxProfileId: Number(profile.id),
        profileName: profile.profileName,
        versionNo: Number(profile.versionNo || 1),
        codeType: profile.codeType,
        hsnSacCode: profile.hsnSacCode,
        uqc: profile.uqc,
        taxability: profile.taxability,
        gstRateBps: calc.gstRateBps,
        gstRatePercent: Number((calc.gstRateBps / 100).toFixed(2)),
        baseUnitPriceExclGstPaise: calc.baseUnitPriceExclGstPaise,
        quantity: calc.quantity,
        taxableValuePaise: calc.taxableValuePaise,
        unitGstPaise: calc.unitGstPaise,
        gstAmountPaise: calc.totalGstPaise,
        customerUnitPriceInclGstPaise: calc.customerUnitPriceInclGstPaise,
        grossLineTotalPaise: calc.grossLineTotalPaise,
      }
    },

    // --- Product Tax Classification ---
    async getProductTaxInfo(auth, productId) {
      const ready = await hasGstFoundationTables(pool)
      if (!ready) {
        return {
          schemaReady: false,
          assignment: null,
          suggestedCategoryDefault: null,
          activeProfiles: [],
          invoiceReadiness: 'incomplete',
        }
      }
      const product = await repo.findProductForSeller(pool, productId)
      if (!product) throw createError(404, 'product_not_found', 'Product not found.')
      if (auth.user.role === 'seller' && Number(product.sellerId) !== Number(auth.sellerProfile?.id)) {
        throw createError(404, 'product_not_found', 'Product not found.')
      }
      const [assignment, suggestedCategoryDefault, activeProfiles] = await Promise.all([
        repo.findActiveProductTaxAssignment(pool, productId),
        repo.findSuggestedCategoryTaxDefault(pool, product.categoryId),
        repo.listTaxProfiles(pool, { activeOnly: true }),
      ])
      return {
        schemaReady: true,
        productId: Number(product.id),
        categoryId: Number(product.categoryId),
        assignment,
        suggestedCategoryDefault,
        activeProfiles,
        invoiceReadiness: assignment ? 'configured' : 'incomplete',
      }
    },

    async assignProductTaxProfile(auth, productId, rawInput) {
      await requireSchemaReady()
      const input = assertValidSchema(productTaxAssignmentSchema, rawInput)
      const effectiveFrom = input.effectiveFrom || new Date().toISOString().slice(0, 10)
      if (input.effectiveTo && input.effectiveTo < effectiveFrom) {
        throw createError(422, 'invalid_effective_dates', 'Effective-to date cannot be earlier than effective-from date.')
      }

      return withTransaction(pool, async (conn) => {
        const product = await repo.findProductForSeller(conn, productId)
        if (!product) throw createError(404, 'product_not_found', 'Product not found.')
        if (auth.user.role === 'seller' && Number(product.sellerId) !== Number(auth.sellerProfile?.id)) {
          throw createError(404, 'product_not_found', 'Product not found.')
        }

        const profile = await repo.findTaxProfileById(conn, input.taxProfileId)
        if (!profile || !profile.isActive || profile.workflowStatus !== 'active') {
          throw createError(422, 'invalid_tax_profile', 'Select an active, checker-approved GST tax profile.')
        }
        if (profile.effectiveFrom > effectiveFrom || (profile.effectiveTo && profile.effectiveTo < effectiveFrom)) {
          throw createError(
            422,
            'tax_profile_not_effective',
            'The selected GST tax profile is not effective on the chosen start date.',
          )
        }
        if (auth.user.role === 'seller') {
          const authorized = await repo.isTaxProfileAuthorizedForCategory(
            conn,
            product.categoryId,
            profile.id,
            effectiveFrom,
          )
          if (!authorized) {
            throw createError(
              422,
              'tax_profile_not_authorized_for_category',
              'The selected tax profile is not authorized for this product category.',
            )
          }
        }

        const assignmentSource = auth.user.role === 'admin' ? 'admin_override' : 'seller_selected'
        await repo.replaceProductTaxAssignment(conn, {
          productId,
          taxProfileId: profile.id,
          basePriceExclGstPaise: input.basePriceExclGstPaise ?? null,
          assignmentSource,
          effectiveFrom,
          effectiveTo: input.effectiveTo ?? null,
          sellerDeclarationAccepted: Boolean(input.sellerDeclarationAccepted),
          declaredBy: auth.user.id,
          assignedBy: auth.user.id,
        })

        await recordAuditLog(conn, {
          actorId: auth.user.id,
          action: 'product_tax_profile_assigned',
          entityType: 'products',
          entityId: productId,
          metadata: { taxProfileId: profile.id, hsnSacCode: profile.hsnSacCode, gstRateBps: profile.gstRateBps },
        })

        return repo.findActiveProductTaxAssignment(conn, productId, effectiveFrom)
      })
    },
  }
}
