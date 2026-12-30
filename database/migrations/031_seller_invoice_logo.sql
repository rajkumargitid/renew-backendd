-- 031_seller_invoice_logo.sql
-- Additive seller invoice branding columns on seller_invoice_settings.
-- Guarded with information_schema + PREPARE/EXECUTE for partial-application resilience.
-- Do NOT execute without explicit authorization.

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_invoice_settings' AND COLUMN_NAME = 'logo_object_key'),
  'SELECT 1',
  'ALTER TABLE seller_invoice_settings ADD COLUMN logo_object_key VARCHAR(512) NULL AFTER authorized_signatory_name'
) INTO @sql_031_1;
PREPARE stmt_031_1 FROM @sql_031_1; EXECUTE stmt_031_1; DEALLOCATE PREPARE stmt_031_1;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_invoice_settings' AND COLUMN_NAME = 'logo_sha256'),
  'SELECT 1',
  'ALTER TABLE seller_invoice_settings ADD COLUMN logo_sha256 CHAR(64) NULL AFTER logo_object_key'
) INTO @sql_031_2;
PREPARE stmt_031_2 FROM @sql_031_2; EXECUTE stmt_031_2; DEALLOCATE PREPARE stmt_031_2;
