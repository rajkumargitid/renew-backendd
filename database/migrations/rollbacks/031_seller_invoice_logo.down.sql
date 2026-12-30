-- Rollback script for 031_seller_invoice_logo.sql
-- Refuses rollback if any seller_invoice_settings row has logo_object_key or logo_sha256 populated.

DROP PROCEDURE IF EXISTS sp_guard_and_rollback_031_gst;

CREATE PROCEDURE sp_guard_and_rollback_031_gst()
BEGIN
  DECLARE v_logo_rows BIGINT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    RESIGNAL;
  END;

  SET @rb_cnt = 0;

  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'seller_invoice_settings'
        AND COLUMN_NAME = 'logo_object_key'
    ),
    'SELECT COUNT(*) INTO @rb_cnt FROM seller_invoice_settings WHERE logo_object_key IS NOT NULL OR logo_sha256 IS NOT NULL',
    'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql;
  PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s;
  SET v_logo_rows = @rb_cnt;

  IF v_logo_rows > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Rollback 031 blocked: seller_invoice_settings contains protected seller logo data.';
  END IF;

  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_invoice_settings' AND COLUMN_NAME = 'logo_sha256') THEN
    ALTER TABLE seller_invoice_settings DROP COLUMN logo_sha256;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_invoice_settings' AND COLUMN_NAME = 'logo_object_key') THEN
    ALTER TABLE seller_invoice_settings DROP COLUMN logo_object_key;
  END IF;

  DELETE FROM schema_migrations WHERE filename = '031_seller_invoice_logo.sql';
END;

CALL sp_guard_and_rollback_031_gst();
DROP PROCEDURE IF EXISTS sp_guard_and_rollback_031_gst;
