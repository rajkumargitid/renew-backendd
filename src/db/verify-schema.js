import dotenv from 'dotenv'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPool } from '../config/database.js'
import { loadSqlFiles } from './migration-lib.js'

const dbDir = path.dirname(fileURLToPath(import.meta.url))
const backendDir = path.resolve(dbDir, '../..')
const migrationsDir = path.join(backendDir, 'database', 'migrations')

dotenv.config({ path: path.join(backendDir, '.env') })

const REQUIRED_TABLES = [
  'schema_migrations',
  'users',
  'sessions',
  'seller_profiles',
  'seller_documents',
  'seller_categories',
  'seller_category_requests',
  'categories',
  'brands',
  'products',
  'product_images',
  'product_specifications',
  'addresses',
  'carts',
  'cart_items',
  'orders',
  'seller_orders',
  'seller_order_events',
  'seller_order_refund_obligations',
  'order_items',
  'inventory_reservations',
  'shipments',
  'payments',
  'payment_events',
  'payment_exceptions',
  'refunds',
  'subsidy_schemes',
  'subsidy_states',
  'product_subsidies',
  'notifications',
  'audit_logs',
  'settings',
  'wishlists',
  'product_reviews',
  'product_image_moderation_events',
  'blog_categories',
  'blog_media',
  'blog_posts',
  'blog_post_revisions',
  'blog_post_revision_media',
  'blog_tags',
  'blog_post_tags',
  'blog_post_events',
  'homepage_banners',
  'auth_otps',
  'email_outbox',
]

const pool = createPool()

try {
  const [versionRows] = await pool.query('SELECT VERSION() AS version')
  const [tableRows] = await pool.query(
    `SELECT TABLE_NAME AS tableName FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`,
  )
  const existingTables = new Set(tableRows.map((r) => r.tableName))
  const missingTables = REQUIRED_TABLES.filter((t) => !existingTables.has(t))

  const optionalSellerReviewTables = [
    'seller_reviews',
    'seller_review_responses',
    'seller_review_reports',
    'seller_review_moderation_events',
  ]
  const missingSellerReviewTables = optionalSellerReviewTables.filter((t) => !existingTables.has(t))

  const optionalGstTables = [
    'seller_invoice_settings',
    'gst_tax_profile_keys',
    'gst_tax_profiles',
    'category_tax_defaults',
    'product_tax_assignments',
    'order_billing_snapshots',
    'order_billing_snapshot_revisions',
    'order_item_tax_snapshots',
    'seller_order_tax_snapshots',
    'invoice_sequences',
    'invoices',
    'invoice_items',
    'invoice_tax_breakdowns',
    'gst_eway_bill_thresholds',
    'invoice_eway_bills',
    'credit_notes',
    'credit_note_items',
    'invoice_events',
  ]
  const missingGstTables = optionalGstTables.filter((t) => !existingTables.has(t))

  const [fkRows] = await pool.query(
    `SELECT COUNT(*) AS fkCount FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()`,
  )
  const [uqRows] = await pool.query(
    `SELECT COUNT(*) AS uqCount FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'UNIQUE'`,
  )
  const [idxRows] = await pool.query(
    `SELECT COUNT(DISTINCT INDEX_NAME) AS idxCount FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME <> 'PRIMARY'`,
  )
  const [migRows] = await pool.query('SELECT version, checksum_sha256, applied_at FROM schema_migrations ORDER BY version')
  const expectedMigrations = await loadSqlFiles(migrationsDir)
  const appliedMap = new Map(migRows.map((r) => [r.version, r.checksum_sha256]))
  const missingMigrations = expectedMigrations.filter((m) => !appliedMap.has(m.version)).map((m) => m.version)
  const checksumMismatches = expectedMigrations
    .filter((m) => appliedMap.has(m.version) && appliedMap.get(m.version) !== m.checksum)
    .map((m) => m.version)

  const [roleRows] = await pool.query(
    `SELECT COLUMN_TYPE AS columnType FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'`,
  )
  const roleEnum = String(roleRows[0]?.columnType || '')
  const missingRoles = ['buyer', 'seller', 'admin', 'image_verifier', 'blog_manager'].filter(
    (r) => !roleEnum.includes(`'${r}'`),
  )

  const [shipCols] = await pool.query(
    `SELECT COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shipments' AND COLUMN_NAME IN ('tracking_url', 'estimated_delivery_at')`,
  )
  const missingShipmentCols = ['tracking_url', 'estimated_delivery_at'].filter(
    (c) => !shipCols.some((r) => r.col === c),
  )

  const [prodIdx] = await pool.query(
    `SELECT DISTINCT INDEX_NAME AS idx FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND INDEX_NAME IN ('idx_products_status_published', 'idx_products_cat_status_pub')`,
  )
  const missingProductIdx = ['idx_products_status_published', 'idx_products_cat_status_pub'].filter(
    (i) => !prodIdx.some((r) => r.idx === i),
  )

  const [catRows] = await pool.query('SELECT id, name, slug, sort_order, active FROM categories ORDER BY sort_order ASC')
  const [grantRows] = await pool.query('SHOW GRANTS FOR CURRENT_USER()')

  if (
    missingTables.length > 0 ||
    missingMigrations.length > 0 ||
    checksumMismatches.length > 0 ||
    missingRoles.length > 0 ||
    missingShipmentCols.length > 0 ||
    missingProductIdx.length > 0
  ) {
    console.error(
      JSON.stringify(
        {
          schemaReady: false,
          missingTables,
          missingMigrations,
          checksumMismatches,
          missingRoles,
          missingShipmentCols,
          missingProductIdx,
        },
        null,
        2,
      ),
    )
    process.exitCode = 1
  }

  // Disposable constraint check inside a rolled-back transaction
  const conn = await pool.getConnection()
  let constraintCheck = 'not_run'
  try {
    await conn.beginTransaction()
    let fkRejected = false
    try {
      await conn.query(
        `INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (999999999, REPEAT('a', 64), DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 1 HOUR))`,
      )
    } catch (err) {
      if ([1216, 1452].includes(err?.errno)) {
        fkRejected = true
      } else {
        console.error('Constraint probe error:', {
          code: err?.code,
          errno: err?.errno,
          message: err?.sqlMessage ?? err?.message,
        })
      }
    }
    await conn.rollback()
    constraintCheck = fkRejected ? 'PASS (FK rejected orphan session; rolled back)' : 'FAIL'
  } finally {
    conn.release()
  }

  console.log(
    JSON.stringify(
      {
        mysqlVersion: versionRows[0]?.version,
        tableCount: existingTables.size,
        missingTables,
        missingSellerReviewTables,
        sellerReviewSchemaReady: missingSellerReviewTables.length === 0,
        missingGstTables,
        gstSchemaReady: missingGstTables.length === 0,
        foreignKeys: fkRows[0]?.fkCount,
        uniqueConstraints: uqRows[0]?.uqCount,
        nonPrimaryIndexes: idxRows[0]?.idxCount,
        appliedMigrations: migRows.map((m) => m.version),
        seededCategories: catRows.map((c) => ({ name: c.name, slug: c.slug, active: Boolean(c.active) })),
        constraintCheck,
        grants: grantRows,
      },
      null,
      2,
    ),
  )

  if (missingTables.length > 0 || !constraintCheck.startsWith("PASS")) process.exitCode = 1
} finally {
  await pool.end()
}
