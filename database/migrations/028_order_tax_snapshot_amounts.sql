-- 028_order_tax_snapshot_amounts.sql
-- D19.3B.1: Immutable Checkout-Time Financial & Supplier Tax Snapshots
-- Additive migration only. Does not modify existing order, payment, or product pricing columns.
-- Preserves existing rows safely with NULL for unknown historical values (no artificial zero backfills).

DROP PROCEDURE IF EXISTS sp_add_col_if_missing_028;

CREATE PROCEDURE sp_add_col_if_missing_028(
  IN p_table VARCHAR(64),
  IN p_column VARCHAR(64),
  IN p_definition TEXT
)
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = p_table
      AND COLUMN_NAME = p_column
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD COLUMN `', p_column, '` ', p_definition);
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END;

CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'base_unit_price_excl_gst_paise', 'BIGINT UNSIGNED NULL AFTER uqc');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'discount_paise', 'BIGINT UNSIGNED NULL AFTER base_unit_price_excl_gst_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'taxable_value_paise', 'BIGINT UNSIGNED NULL AFTER discount_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'cgst_paise', 'BIGINT UNSIGNED NULL AFTER taxable_value_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'sgst_paise', 'BIGINT UNSIGNED NULL AFTER cgst_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'utgst_paise', 'BIGINT UNSIGNED NULL AFTER sgst_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'igst_paise', 'BIGINT UNSIGNED NULL AFTER utgst_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'total_gst_paise', 'BIGINT UNSIGNED NULL AFTER igst_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'gross_line_total_paise', 'BIGINT UNSIGNED NULL AFTER total_gst_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'calculation_method', 'VARCHAR(64) NULL AFTER gross_line_total_paise');
CALL sp_add_col_if_missing_028('order_item_tax_snapshots', 'rounding_policy_version', 'VARCHAR(32) NULL AFTER calculation_method');

DROP PROCEDURE IF EXISTS sp_add_col_if_missing_028;

DROP PROCEDURE IF EXISTS sp_add_chk_if_missing_028;

CREATE PROCEDURE sp_add_chk_if_missing_028(
  IN p_table VARCHAR(64),
  IN p_constraint VARCHAR(64),
  IN p_expr TEXT
)
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = p_table
      AND CONSTRAINT_NAME = p_constraint
      AND CONSTRAINT_TYPE = 'CHECK'
  ) THEN
    SET @ddl = CONCAT('ALTER TABLE `', p_table, '` ADD CONSTRAINT `', p_constraint, '` CHECK (', p_expr, ')');
    PREPARE stmt FROM @ddl;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END IF;
END;

CALL sp_add_chk_if_missing_028(
  'order_item_tax_snapshots',
  'chk_oits_gst_split_sum',
  'total_gst_paise IS NULL OR (cgst_paise + sgst_paise + utgst_paise + igst_paise = total_gst_paise)'
);

CALL sp_add_chk_if_missing_028(
  'order_item_tax_snapshots',
  'chk_oits_gross_sum',
  'gross_line_total_paise IS NULL OR (taxable_value_paise + total_gst_paise = gross_line_total_paise)'
);

CALL sp_add_chk_if_missing_028(
  'order_item_tax_snapshots',
  'chk_oits_captured_complete',
  'snapshot_status <> ''captured'' OR (base_unit_price_excl_gst_paise IS NOT NULL AND discount_paise IS NOT NULL AND taxable_value_paise IS NOT NULL AND cgst_paise IS NOT NULL AND sgst_paise IS NOT NULL AND utgst_paise IS NOT NULL AND igst_paise IS NOT NULL AND total_gst_paise IS NOT NULL AND gross_line_total_paise IS NOT NULL AND calculation_method IS NOT NULL AND rounding_policy_version IS NOT NULL)'
);

CALL sp_add_chk_if_missing_028(
  'order_item_tax_snapshots',
  'chk_oits_igst_exclusive',
  'total_gst_paise IS NULL OR (igst_paise = 0 OR (cgst_paise = 0 AND sgst_paise = 0 AND utgst_paise = 0))'
);

CALL sp_add_chk_if_missing_028(
  'order_item_tax_snapshots',
  'chk_oits_sgst_utgst_excl',
  'total_gst_paise IS NULL OR (sgst_paise = 0 OR utgst_paise = 0)'
);

DROP PROCEDURE IF EXISTS sp_add_chk_if_missing_028;

-- Immutable original checkout snapshot per seller sub-order.
-- Future authorized billing corrections (before packing/shipping/invoicing) must append to
-- order_billing_snapshot_revisions / credit_notes rather than mutating this original record.
CREATE TABLE IF NOT EXISTS seller_order_tax_snapshots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  seller_order_id BIGINT UNSIGNED NOT NULL,
  order_id BIGINT UNSIGNED NOT NULL,
  seller_id BIGINT UNSIGNED NOT NULL,
  supplier_gstin VARCHAR(15) NULL,
  supplier_legal_name VARCHAR(200) NOT NULL,
  supplier_store_name VARCHAR(160) NOT NULL,
  gst_registration_type ENUM('regular', 'composition', 'unregistered', 'uin', 'sez', 'other') NOT NULL,
  supplier_gst_state_code CHAR(2) NOT NULL,
  registered_address_snapshot JSON NOT NULL,
  dispatch_address_snapshot JSON NULL,
  place_of_supply_state_code CHAR(2) NOT NULL,
  pos_determination_method VARCHAR(64) NOT NULL,
  billing_type ENUM('b2c', 'b2b') NOT NULL DEFAULT 'b2c',
  supply_type ENUM('intra_sgst', 'intra_utgst', 'inter_igst') NOT NULL,
  tax_treatment VARCHAR(32) NOT NULL DEFAULT 'regular_goods',
  shipping_taxable_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_gst_rate_bps INT UNSIGNED NOT NULL DEFAULT 0,
  shipping_cgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_sgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_utgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_igst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_total_gst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  seller_taxable_paise BIGINT UNSIGNED NOT NULL,
  seller_total_gst_paise BIGINT UNSIGNED NOT NULL,
  seller_gross_total_paise BIGINT UNSIGNED NOT NULL,
  calculation_method VARCHAR(64) NOT NULL,
  rounding_policy_version VARCHAR(32) NOT NULL,
  revision_no INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_sots_seller_order (seller_order_id),
  KEY idx_sots_order (order_id),
  KEY idx_sots_seller (seller_id),
  CONSTRAINT chk_sots_ship_rate CHECK (shipping_gst_rate_bps <= 10000),
  CONSTRAINT chk_sots_ship_split CHECK (
    shipping_cgst_paise + shipping_sgst_paise + shipping_utgst_paise + shipping_igst_paise = shipping_total_gst_paise
  ),
  CONSTRAINT chk_sots_ship_igst_excl CHECK (
    shipping_igst_paise = 0 OR (shipping_cgst_paise = 0 AND shipping_sgst_paise = 0 AND shipping_utgst_paise = 0)
  ),
  CONSTRAINT chk_sots_ship_sgst_utgst CHECK (
    shipping_sgst_paise = 0 OR shipping_utgst_paise = 0
  ),
  CONSTRAINT chk_sots_gross CHECK (
    seller_taxable_paise + seller_total_gst_paise + shipping_taxable_paise + shipping_total_gst_paise = seller_gross_total_paise
  ),
  CONSTRAINT fk_sots_seller_order
    FOREIGN KEY (seller_order_id) REFERENCES seller_orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sots_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sots_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Immutability triggers: prevent silent updates or deletions of captured financial snapshots.
DROP TRIGGER IF EXISTS trg_oits_immutable_bu;
CREATE TRIGGER trg_oits_immutable_bu
BEFORE UPDATE ON order_item_tax_snapshots
FOR EACH ROW
BEGIN
  IF OLD.snapshot_status = 'captured' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Captured order_item_tax_snapshots rows are immutable.';
  END IF;
END;

DROP TRIGGER IF EXISTS trg_oits_immutable_bd;
CREATE TRIGGER trg_oits_immutable_bd
BEFORE DELETE ON order_item_tax_snapshots
FOR EACH ROW
BEGIN
  IF OLD.snapshot_status = 'captured' THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Captured order_item_tax_snapshots rows cannot be deleted.';
  END IF;
END;

DROP TRIGGER IF EXISTS trg_sots_immutable_bu;
CREATE TRIGGER trg_sots_immutable_bu
BEFORE UPDATE ON seller_order_tax_snapshots
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'Confirmed seller_order_tax_snapshots rows are immutable.';
END;

DROP TRIGGER IF EXISTS trg_sots_immutable_bd;
CREATE TRIGGER trg_sots_immutable_bd
BEFORE DELETE ON seller_order_tax_snapshots
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000'
    SET MESSAGE_TEXT = 'Confirmed seller_order_tax_snapshots rows cannot be deleted.';
END;
