-- Rollback script for 029_gst_invoice_pdf_metadata_and_flags.sql
-- Execute only with authorized MySQL admin credentials on the target database.
-- Refuses rollback if any invoice has a pdf_object_key / PDF metadata / active claim or if either seeded GST flag is enabled.
-- Only references objects created by 029_gst_invoice_pdf_metadata_and_flags.sql.

DROP PROCEDURE IF EXISTS sp_guard_and_rollback_029_gst;

CREATE PROCEDURE sp_guard_and_rollback_029_gst()
BEGIN
  DECLARE v_pdf_rows BIGINT DEFAULT 0;
  DECLARE v_enabled_flags INT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    RESIGNAL;
  END;

  SET @rb_cnt = 0;

  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'invoices'
        AND COLUMN_NAME = 'pdf_claim_token'
    ),
    'SELECT COUNT(*) INTO @rb_cnt FROM invoices WHERE pdf_object_key IS NOT NULL OR pdf_sha256 IS NOT NULL OR pdf_generated_at IS NOT NULL OR pdf_retry_count > 0 OR pdf_claim_token IS NOT NULL OR pdf_claimed_at IS NOT NULL',
    'SELECT COUNT(*) INTO @rb_cnt FROM invoices WHERE pdf_object_key IS NOT NULL'
  ) INTO @rb_sql;
  PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s;
  SET v_pdf_rows = @rb_cnt;

  IF v_pdf_rows > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Rollback 029 blocked: invoices contain stored PDF object keys, metadata, or active claims.';
  END IF;

  SELECT COUNT(*) INTO v_enabled_flags
  FROM settings
  WHERE setting_key IN ('gst.dispatch_enforcement_enabled', 'gst.invoice_issuance_enabled')
    AND (setting_value IS NULL OR JSON_TYPE(setting_value) <> 'BOOLEAN' OR setting_value <> CAST('false' AS JSON));

  IF v_enabled_flags > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Rollback 029 blocked: gst.dispatch_enforcement_enabled or gst.invoice_issuance_enabled is configured.';
  END IF;

  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_claimed_at') THEN
    ALTER TABLE invoices DROP COLUMN pdf_claimed_at;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_claim_token') THEN
    ALTER TABLE invoices DROP COLUMN pdf_claim_token;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_last_error') THEN
    ALTER TABLE invoices DROP COLUMN pdf_last_error;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_retry_count') THEN
    ALTER TABLE invoices DROP COLUMN pdf_retry_count;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_generated_at') THEN
    ALTER TABLE invoices DROP COLUMN pdf_generated_at;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_template_version') THEN
    ALTER TABLE invoices DROP COLUMN pdf_template_version;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_sha256') THEN
    ALTER TABLE invoices DROP COLUMN pdf_sha256;
  END IF;

  DELETE FROM settings
  WHERE setting_key IN ('gst.dispatch_enforcement_enabled', 'gst.invoice_issuance_enabled', 'gst.eway_bill_rules');

  DELETE FROM schema_migrations WHERE filename = '029_gst_invoice_pdf_metadata_and_flags.sql';
END;

CALL sp_guard_and_rollback_029_gst();
DROP PROCEDURE IF EXISTS sp_guard_and_rollback_029_gst;
