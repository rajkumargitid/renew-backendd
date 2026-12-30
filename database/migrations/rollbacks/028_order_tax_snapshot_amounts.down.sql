-- Rollback script for 028_order_tax_snapshot_amounts.sql
-- Execute only with authorized MySQL admin credentials on the target database.
-- Refuses execution if any financial snapshot data exists in seller_order_tax_snapshots
-- or in the extended columns of order_item_tax_snapshots.

DROP PROCEDURE IF EXISTS sp_guard_and_rollback_028_gst;

CREATE PROCEDURE sp_guard_and_rollback_028_gst()
BEGIN
  DECLARE v_total BIGINT DEFAULT 0;
  DECLARE v_configured INT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    RESIGNAL;
  END;

  SELECT COUNT(*) INTO v_configured
  FROM settings
  WHERE setting_key IN ('gst.checkout_snapshots_enabled', 'gst.dispatch_enforcement_enabled', 'gst.invoice_issuance_enabled')
    AND (setting_value IS NULL OR JSON_TYPE(setting_value) <> 'BOOLEAN' OR setting_value <> CAST('false' AS JSON));

  IF v_configured > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Refusing rollback of 028: GST feature flags are enabled.';
  END IF;

  SET @rb_cnt = 0;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_order_tax_snapshots'),
    'SELECT COUNT(*) INTO @rb_cnt FROM seller_order_tax_snapshots',
    'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql;
  PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s;
  SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'order_item_tax_snapshots'
        AND COLUMN_NAME = 'taxable_value_paise'
    ),
    'SELECT COUNT(*) INTO @rb_cnt FROM order_item_tax_snapshots WHERE base_unit_price_excl_gst_paise IS NOT NULL OR discount_paise IS NOT NULL OR taxable_value_paise IS NOT NULL OR cgst_paise IS NOT NULL OR sgst_paise IS NOT NULL OR utgst_paise IS NOT NULL OR igst_paise IS NOT NULL OR total_gst_paise IS NOT NULL OR gross_line_total_paise IS NOT NULL OR calculation_method IS NOT NULL OR rounding_policy_version IS NOT NULL',
    'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql;
  PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s;
  SET v_total = v_total + @rb_cnt;

  IF v_total > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Refusing rollback of 028: confirmed financial snapshot records exist.';
  END IF;

  DROP TRIGGER IF EXISTS trg_sots_immutable_bd;
  DROP TRIGGER IF EXISTS trg_sots_immutable_bu;
  DROP TRIGGER IF EXISTS trg_oits_immutable_bd;
  DROP TRIGGER IF EXISTS trg_oits_immutable_bu;

  DROP TABLE IF EXISTS seller_order_tax_snapshots;

  IF EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND CONSTRAINT_NAME = 'chk_oits_sgst_utgst_excl' AND CONSTRAINT_TYPE = 'CHECK') THEN
    ALTER TABLE order_item_tax_snapshots DROP CHECK chk_oits_sgst_utgst_excl;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND CONSTRAINT_NAME = 'chk_oits_igst_exclusive' AND CONSTRAINT_TYPE = 'CHECK') THEN
    ALTER TABLE order_item_tax_snapshots DROP CHECK chk_oits_igst_exclusive;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND CONSTRAINT_NAME = 'chk_oits_captured_complete' AND CONSTRAINT_TYPE = 'CHECK') THEN
    ALTER TABLE order_item_tax_snapshots DROP CHECK chk_oits_captured_complete;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND CONSTRAINT_NAME = 'chk_oits_gross_sum' AND CONSTRAINT_TYPE = 'CHECK') THEN
    ALTER TABLE order_item_tax_snapshots DROP CHECK chk_oits_gross_sum;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'order_item_tax_snapshots' AND CONSTRAINT_NAME = 'chk_oits_gst_split_sum' AND CONSTRAINT_TYPE = 'CHECK') THEN
    ALTER TABLE order_item_tax_snapshots DROP CHECK chk_oits_gst_split_sum;
  END IF;

  DROP PROCEDURE IF EXISTS sp_drop_col_if_exists_028;
  CREATE PROCEDURE sp_drop_col_if_exists_028(IN p_table VARCHAR(64), IN p_column VARCHAR(64))
  BEGIN
    IF EXISTS (
      SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = p_table AND COLUMN_NAME = p_column
    ) THEN
      SET @ddl = CONCAT('ALTER TABLE `', p_table, '` DROP COLUMN `', p_column, '`');
      PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
    END IF;
  END;

  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'rounding_policy_version');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'calculation_method');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'gross_line_total_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'total_gst_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'igst_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'utgst_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'sgst_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'cgst_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'taxable_value_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'discount_paise');
  CALL sp_drop_col_if_exists_028('order_item_tax_snapshots', 'base_unit_price_excl_gst_paise');

  DROP PROCEDURE IF EXISTS sp_drop_col_if_exists_028;

  DELETE FROM schema_migrations WHERE version = '028_order_tax_snapshot_amounts.sql';
END;

CALL sp_guard_and_rollback_028_gst();
DROP PROCEDURE IF EXISTS sp_guard_and_rollback_028_gst;
