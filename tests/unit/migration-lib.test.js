import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadSqlFiles, sha256Sql, splitSqlStatements } from '../../src/db/migration-lib.js'

const testDir = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(testDir, '../../database/migrations')
const seedsDir = path.resolve(testDir, '../../database/seeds')

describe('database migration loader and SQL splitter', () => {
  it('ignores comments and splits statements without breaking semicolons in strings', () => {
    const sql = `
      -- Leading comment; should be ignored
      /* Block comment; also ignored */
      CREATE TABLE example (
        id INT PRIMARY KEY,
        note VARCHAR(50) DEFAULT 'a;b'
      );
      INSERT INTO example (id, note) VALUES (1, 'hello;world');
    `
    const stmts = splitSqlStatements(sql)
    expect(stmts).toHaveLength(2)
    expect(stmts[0]).toContain("DEFAULT 'a;b'")
    expect(stmts[1]).toContain("VALUES (1, 'hello;world')")
  })

  it('loads all numbered migrations in deterministic dependency order', async () => {
    const migrations = await loadSqlFiles(migrationsDir)
    expect(migrations.map((m) => m.version)).toEqual([
      '001_auth_users_sessions.sql',
      '002_seller_profiles_documents.sql',
      '003_product_catalogue.sql',
      '004_customer_addresses_carts.sql',
      '005_orders_inventory_shipments.sql',
      '006_payments.sql',
      '007_subsidies.sql',
      '008_platform_management.sql',
      '009_seller_category_permissions.sql',
      '010_payment_exceptions.sql',
      '011_seller_fulfilment.sql',
      '012_dashboard_indexes.sql',
      '013_wishlist_and_reviews.sql',
      '014_staff_accounts.sql',
      '015_product_image_moderation.sql',
      '016_image_moderation_events.sql',
      '017_cancellations_and_refunds.sql',
      '018_blog_manager_role.sql',
      '019_blog_news_cms.sql',
      '020_blog_revision_snapshots.sql',
      '021_shipment_tracking_url.sql',
      '022_performance_indexes.sql',
      '023_homepage_banners.sql',
      '024_email_verification_and_password_reset.sql',
      '025_transactional_email_outbox.sql',
      '026_seller_ratings_and_reviews.sql',
      '027_gst_invoice_foundation.sql',
      '028_order_tax_snapshot_amounts.sql',
      '029_gst_invoice_pdf_metadata_and_flags.sql',
      '030_gst_credit_notes_core.sql',
      '031_seller_invoice_logo.sql',
    ])
    for (const migration of migrations) {
      expect(migration.checksum).toMatch(/^[a-f0-9]{64}$/)
      expect(migration.statements.length).toBeGreaterThanOrEqual(1)
    }
  })

  it('computes identical normalized checksums regardless of CRLF/LF line endings', () => {
    expect(sha256Sql('SELECT 1;\r\nSELECT 2;\r\n')).toBe(sha256Sql('SELECT 1;\nSELECT 2;\n'))
  })

  it('loads the initial categories seed script cleanly', async () => {
    const seeds = await loadSqlFiles(seedsDir)
    expect(seeds.map((s) => s.version)).toEqual(['001_initial_categories.sql'])
    expect(seeds[0].statements).toHaveLength(1)
  })

  it('keeps multi-statement BEGIN...END triggers and procedures intact without DELIMITER', () => {
    const sql = `
      DROP TRIGGER IF EXISTS trg_demo;
      CREATE TRIGGER trg_demo
      BEFORE INSERT ON demo
      FOR EACH ROW
      BEGIN
        IF NEW.x < 0 THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'invalid;value';
        END IF;
      END;
      CREATE PROCEDURE sp_demo()
      BEGIN
        DECLARE v INT DEFAULT 0;
        IF v = 0 THEN
          SELECT 1;
        END IF;
      END;
    `
    const stmts = splitSqlStatements(sql)
    expect(stmts).toHaveLength(3)
    expect(stmts[0]).toBe('DROP TRIGGER IF EXISTS trg_demo')
    expect(stmts[1]).toContain('CREATE TRIGGER trg_demo')
    expect(stmts[1]).toContain("SIGNAL SQLSTATE '45000'")
    expect(stmts[2]).toContain('CREATE PROCEDURE sp_demo()')
    expect(stmts[2]).toContain('SELECT 1;')
  })

  it('parses migration 027 triggers without splitting inside BEGIN...END blocks', async () => {
    const migrations = await loadSqlFiles(migrationsDir)
    const m027 = migrations.find((m) => m.version === '027_gst_invoice_foundation.sql')
    expect(m027).toBeTruthy()
    const triggerCreates = m027.statements.filter((s) => s.startsWith('CREATE TRIGGER '))
    expect(triggerCreates).toHaveLength(2)
    for (const trig of triggerCreates) {
      expect(trig).toContain('BEGIN')
      expect(trig).toContain('SIGNAL SQLSTATE')
      expect(trig.trim().endsWith('END')).toBe(true)
    }
  })
})
