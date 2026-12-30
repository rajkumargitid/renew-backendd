-- Rollback script for 027_gst_invoice_foundation.sql
-- Execute only with authorized MySQL admin credentials on the target database.
-- Uses MySQL 8.0-compatible syntax only (no MariaDB-only syntax, no CREATE TEMPORARY PROCEDURE).
-- Handles half-applied 027 via dynamic SQL (information_schema + PREPARE/EXECUTE) and EXIT HANDLER RESIGNAL.
-- Preserves all settings rows to guarantee pre-existing settings are never deleted.

DROP PROCEDURE IF EXISTS sp_guard_and_rollback_027_gst;

CREATE PROCEDURE sp_guard_and_rollback_027_gst()
BEGIN
  DECLARE v_total BIGINT DEFAULT 0;
  DECLARE v_configured INT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    RESIGNAL;
  END;

  SET @rb_cnt = 0;

  -- Dynamic count across all 17 tables (only if table exists; handles half-applied 027 safely)
  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices'),
    'SELECT COUNT(*) INTO @rb_cnt FROM invoices', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes'),
    'SELECT COUNT(*) INTO @rb_cnt FROM credit_notes', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoice_items'),
    'SELECT COUNT(*) INTO @rb_cnt FROM invoice_items', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoice_events'),
    'SELECT COUNT(*) INTO @rb_cnt FROM invoice_events', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoice_tax_breakdowns'),
    'SELECT COUNT(*) INTO @rb_cnt FROM invoice_tax_breakdowns', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_note_items'),
    'SELECT COUNT(*) INTO @rb_cnt FROM credit_note_items', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoice_eway_bills'),
    'SELECT COUNT(*) INTO @rb_cnt FROM invoice_eway_bills', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_billing_snapshots'),
    'SELECT COUNT(*) INTO @rb_cnt FROM order_billing_snapshots', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_billing_snapshot_revisions'),
    'SELECT COUNT(*) INTO @rb_cnt FROM order_billing_snapshot_revisions', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots'),
    'SELECT COUNT(*) INTO @rb_cnt FROM order_item_tax_snapshots', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_invoice_settings'),
    'SELECT COUNT(*) INTO @rb_cnt FROM seller_invoice_settings', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'product_tax_assignments'),
    'SELECT COUNT(*) INTO @rb_cnt FROM product_tax_assignments', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'gst_tax_profiles'),
    'SELECT COUNT(*) INTO @rb_cnt FROM gst_tax_profiles', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'gst_tax_profile_keys'),
    'SELECT COUNT(*) INTO @rb_cnt FROM gst_tax_profile_keys', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'category_tax_defaults'),
    'SELECT COUNT(*) INTO @rb_cnt FROM category_tax_defaults', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'gst_eway_bill_thresholds'),
    'SELECT COUNT(*) INTO @rb_cnt FROM gst_eway_bill_thresholds', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoice_sequences'),
    'SELECT COUNT(*) INTO @rb_cnt FROM invoice_sequences WHERE last_number > 0', 'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql; PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s; SET v_total = v_total + @rb_cnt;

  IF v_total > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Rollback 027 blocked: GST tables contain business or configuration records.';
  END IF;

  SELECT COUNT(*) INTO v_configured
  FROM settings
  WHERE (setting_key = 'gst.go_live_at' AND (setting_value IS NULL OR JSON_TYPE(setting_value) <> 'NULL'))
     OR (setting_key = 'gst.retention_years' AND (setting_value IS NULL OR JSON_TYPE(setting_value) <> 'NULL'))
     OR (setting_key IN ('gst.checkout_snapshots_enabled', 'gst.dispatch_enforcement_enabled', 'gst.invoice_issuance_enabled')
         AND (setting_value IS NULL OR JSON_TYPE(setting_value) <> 'BOOLEAN' OR setting_value <> CAST('false' AS JSON)));

  IF v_configured > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Rollback 027 blocked: GST settings have been configured.';
  END IF;

  -- Drop triggers and all 17 tables in reverse FK dependency order
  DROP TRIGGER IF EXISTS trg_gst_tax_profiles_bu;
  DROP TRIGGER IF EXISTS trg_gst_tax_profiles_bi;
  DROP TRIGGER IF EXISTS trg_gst_tax_profiles_immutable_bu;
  DROP TRIGGER IF EXISTS trg_gst_tax_profiles_overlap_bu;
  DROP TRIGGER IF EXISTS trg_gst_tax_profiles_overlap_bi;

  DROP TABLE IF EXISTS invoice_events;
  DROP TABLE IF EXISTS credit_note_items;
  DROP TABLE IF EXISTS credit_notes;
  DROP TABLE IF EXISTS invoice_eway_bills;
  DROP TABLE IF EXISTS gst_eway_bill_thresholds;
  DROP TABLE IF EXISTS invoice_tax_breakdowns;
  DROP TABLE IF EXISTS invoice_items;
  DROP TABLE IF EXISTS invoices;
  DROP TABLE IF EXISTS invoice_sequences;
  DROP TABLE IF EXISTS order_item_tax_snapshots;
  DROP TABLE IF EXISTS order_billing_snapshot_revisions;
  DROP TABLE IF EXISTS order_billing_snapshots;
  DROP TABLE IF EXISTS product_tax_assignments;
  DROP TABLE IF EXISTS category_tax_defaults;
  DROP TABLE IF EXISTS gst_tax_profiles;
  DROP TABLE IF EXISTS gst_tax_profile_keys;
  DROP TABLE IF EXISTS seller_invoice_settings;

  -- Preserve settings rows to guarantee pre-existing settings are never deleted.
  DELETE FROM schema_migrations WHERE version = '027_gst_invoice_foundation.sql';
END;

CALL sp_guard_and_rollback_027_gst();

DROP PROCEDURE IF EXISTS sp_guard_and_rollback_027_gst;
