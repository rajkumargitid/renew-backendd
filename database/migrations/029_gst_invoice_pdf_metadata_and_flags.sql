-- 029_gst_invoice_pdf_metadata_and_flags.sql
-- Adds PDF integrity, template version, timestamp, retry count, sanitized error, and lease claim columns to invoices,
-- and seeds gst.dispatch_enforcement_enabled, gst.invoice_issuance_enabled, and gst.eway_bill_rules.
-- Guarded with information_schema + PREPARE/EXECUTE for partial-application resilience.
-- Do NOT execute without explicit authorization.

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_sha256'),
  'SELECT 1',
  'ALTER TABLE invoices ADD COLUMN pdf_sha256 CHAR(64) NULL AFTER pdf_object_key'
) INTO @sql_029_1;
PREPARE stmt_029_1 FROM @sql_029_1; EXECUTE stmt_029_1; DEALLOCATE PREPARE stmt_029_1;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_template_version'),
  'SELECT 1',
  'ALTER TABLE invoices ADD COLUMN pdf_template_version VARCHAR(32) NULL AFTER pdf_sha256'
) INTO @sql_029_2;
PREPARE stmt_029_2 FROM @sql_029_2; EXECUTE stmt_029_2; DEALLOCATE PREPARE stmt_029_2;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_generated_at'),
  'SELECT 1',
  'ALTER TABLE invoices ADD COLUMN pdf_generated_at DATETIME(3) NULL AFTER pdf_template_version'
) INTO @sql_029_3;
PREPARE stmt_029_3 FROM @sql_029_3; EXECUTE stmt_029_3; DEALLOCATE PREPARE stmt_029_3;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_retry_count'),
  'SELECT 1',
  'ALTER TABLE invoices ADD COLUMN pdf_retry_count SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER pdf_generated_at'
) INTO @sql_029_4;
PREPARE stmt_029_4 FROM @sql_029_4; EXECUTE stmt_029_4; DEALLOCATE PREPARE stmt_029_4;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_last_error'),
  'SELECT 1',
  'ALTER TABLE invoices ADD COLUMN pdf_last_error VARCHAR(255) NULL AFTER pdf_retry_count'
) INTO @sql_029_5;
PREPARE stmt_029_5 FROM @sql_029_5; EXECUTE stmt_029_5; DEALLOCATE PREPARE stmt_029_5;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_claim_token'),
  'SELECT 1',
  'ALTER TABLE invoices ADD COLUMN pdf_claim_token CHAR(36) NULL AFTER pdf_last_error'
) INTO @sql_029_6;
PREPARE stmt_029_6 FROM @sql_029_6; EXECUTE stmt_029_6; DEALLOCATE PREPARE stmt_029_6;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND COLUMN_NAME = 'pdf_claimed_at'),
  'SELECT 1',
  'ALTER TABLE invoices ADD COLUMN pdf_claimed_at DATETIME(3) NULL AFTER pdf_claim_token'
) INTO @sql_029_7;
PREPARE stmt_029_7 FROM @sql_029_7; EXECUTE stmt_029_7; DEALLOCATE PREPARE stmt_029_7;

INSERT IGNORE INTO settings (setting_key, setting_value)
VALUES
  ('gst.dispatch_enforcement_enabled', CAST('false' AS JSON)),
  ('gst.invoice_issuance_enabled', CAST('false' AS JSON)),
  ('gst.eway_bill_rules', CAST('{"digitLength":12,"pattern":"^\\\\d{12}$","lockedSuborderStatuses":["shipped","delivered","completed","cancelled"]}' AS JSON));
