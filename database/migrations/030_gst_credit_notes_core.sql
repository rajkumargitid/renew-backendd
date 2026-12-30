-- 030_gst_credit_notes_core.sql
-- Additive GST Credit Note adjustment/approval workflow, idempotent refund linkage, and feature flag.
-- Do NOT execute without explicit authorization.

CREATE TABLE IF NOT EXISTS credit_note_adjustments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NOT NULL,
  seller_order_id BIGINT UNSIGNED NOT NULL,
  seller_id BIGINT UNSIGNED NOT NULL,
  refund_id BIGINT UNSIGNED NULL,
  adjustment_type ENUM(
    'return',
    'price_correction',
    'tax_rate_correction',
    'goodwill_tax_adjustment',
    'post_invoice_cancellation'
  ) NOT NULL,
  reason_code VARCHAR(64) NOT NULL,
  reason_note VARCHAR(500) NULL,
  commercial_refund_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  computed_credit_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_taxable_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_tax_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  discount_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  line_allocations JSON NOT NULL,
  status ENUM('requested', 'approved', 'rejected', 'issued', 'review_required') NOT NULL DEFAULT 'requested',
  requested_by BIGINT UNSIGNED NOT NULL,
  approved_by BIGINT UNSIGNED NULL,
  approved_at DATETIME(3) NULL,
  rejection_reason VARCHAR(255) NULL,
  statutory_deadline_warning BOOLEAN NOT NULL DEFAULT FALSE,
  review_note VARCHAR(500) NULL,
  credit_note_id BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_cn_adj_invoice (invoice_id, status),
  KEY idx_cn_adj_seller (seller_id, status),
  KEY idx_cn_adj_refund (refund_id, status),
  CONSTRAINT fk_cn_adj_invoice
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cn_adj_seller_order
    FOREIGN KEY (seller_order_id) REFERENCES seller_orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cn_adj_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cn_adj_refund
    FOREIGN KEY (refund_id) REFERENCES refunds (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cn_adj_requested_by
    FOREIGN KEY (requested_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cn_adj_approved_by
    FOREIGN KEY (approved_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cn_adj_credit_note
    FOREIGN KEY (credit_note_id) REFERENCES credit_notes (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TRIGGER IF EXISTS trg_cn_adj_maker_checker_bi;

CREATE TRIGGER trg_cn_adj_maker_checker_bi
BEFORE INSERT ON credit_note_adjustments
FOR EACH ROW
BEGIN
  IF NEW.approved_by IS NOT NULL AND NEW.approved_by = NEW.requested_by THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Maker-checker violation: credit note approver must differ from requester.';
  END IF;
END;

DROP TRIGGER IF EXISTS trg_cn_adj_maker_checker_bu;

CREATE TRIGGER trg_cn_adj_maker_checker_bu
BEFORE UPDATE ON credit_note_adjustments
FOR EACH ROW
BEGIN
  IF NEW.approved_by IS NOT NULL AND NEW.approved_by = NEW.requested_by THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Maker-checker violation: credit note approver must differ from requester.';
  END IF;
END;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'adjustment_id'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN adjustment_id BIGINT UNSIGNED NULL AFTER refund_id'
) INTO @sql_030_c1;
PREPARE stmt_030_c1 FROM @sql_030_c1; EXECUTE stmt_030_c1; DEALLOCATE PREPARE stmt_030_c1;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'idempotency_event_id'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN idempotency_event_id VARCHAR(128) NULL AFTER adjustment_id'
) INTO @sql_030_c2;
PREPARE stmt_030_c2 FROM @sql_030_c2; EXECUTE stmt_030_c2; DEALLOCATE PREPARE stmt_030_c2;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_sha256'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN pdf_sha256 CHAR(64) NULL AFTER pdf_object_key'
) INTO @sql_030_c3;
PREPARE stmt_030_c3 FROM @sql_030_c3; EXECUTE stmt_030_c3; DEALLOCATE PREPARE stmt_030_c3;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_template_version'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN pdf_template_version VARCHAR(32) NULL AFTER pdf_sha256'
) INTO @sql_030_c4;
PREPARE stmt_030_c4 FROM @sql_030_c4; EXECUTE stmt_030_c4; DEALLOCATE PREPARE stmt_030_c4;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_generated_at'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN pdf_generated_at DATETIME(3) NULL AFTER pdf_template_version'
) INTO @sql_030_c5;
PREPARE stmt_030_c5 FROM @sql_030_c5; EXECUTE stmt_030_c5; DEALLOCATE PREPARE stmt_030_c5;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_retry_count'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN pdf_retry_count SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER pdf_generated_at'
) INTO @sql_030_c6;
PREPARE stmt_030_c6 FROM @sql_030_c6; EXECUTE stmt_030_c6; DEALLOCATE PREPARE stmt_030_c6;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_last_error'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN pdf_last_error VARCHAR(255) NULL AFTER pdf_retry_count'
) INTO @sql_030_c7;
PREPARE stmt_030_c7 FROM @sql_030_c7; EXECUTE stmt_030_c7; DEALLOCATE PREPARE stmt_030_c7;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_claim_token'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN pdf_claim_token CHAR(36) NULL AFTER pdf_last_error'
) INTO @sql_030_c8;
PREPARE stmt_030_c8 FROM @sql_030_c8; EXECUTE stmt_030_c8; DEALLOCATE PREPARE stmt_030_c8;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_claimed_at'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN pdf_claimed_at DATETIME(3) NULL AFTER pdf_claim_token'
) INTO @sql_030_c9;
PREPARE stmt_030_c9 FROM @sql_030_c9; EXECUTE stmt_030_c9; DEALLOCATE PREPARE stmt_030_c9;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'shipping_taxable_paise'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN shipping_taxable_paise BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER igst_paise'
) INTO @sql_030_c10;
PREPARE stmt_030_c10 FROM @sql_030_c10; EXECUTE stmt_030_c10; DEALLOCATE PREPARE stmt_030_c10;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'shipping_tax_paise'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN shipping_tax_paise BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER shipping_taxable_paise'
) INTO @sql_030_c11;
PREPARE stmt_030_c11 FROM @sql_030_c11; EXECUTE stmt_030_c11; DEALLOCATE PREPARE stmt_030_c11;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'discount_paise'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN discount_paise BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER shipping_tax_paise'
) INTO @sql_030_c12;
PREPARE stmt_030_c12 FROM @sql_030_c12; EXECUTE stmt_030_c12; DEALLOCATE PREPARE stmt_030_c12;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'commercial_refund_paise'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD COLUMN commercial_refund_paise BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER grand_total_paise'
) INTO @sql_030_c13;
PREPARE stmt_030_c13 FROM @sql_030_c13; EXECUTE stmt_030_c13; DEALLOCATE PREPARE stmt_030_c13;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND INDEX_NAME = 'uq_credit_notes_idempotency_event'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD UNIQUE KEY uq_credit_notes_idempotency_event (idempotency_event_id)'
) INTO @sql_030_i1;
PREPARE stmt_030_i1 FROM @sql_030_i1; EXECUTE stmt_030_i1; DEALLOCATE PREPARE stmt_030_i1;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND INDEX_NAME = 'idx_credit_notes_refund'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD KEY idx_credit_notes_refund (refund_id)'
) INTO @sql_030_i2;
PREPARE stmt_030_i2 FROM @sql_030_i2; EXECUTE stmt_030_i2; DEALLOCATE PREPARE stmt_030_i2;

SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND CONSTRAINT_NAME = 'fk_credit_notes_adjustment' AND CONSTRAINT_TYPE = 'FOREIGN KEY'),
  'SELECT 1',
  'ALTER TABLE credit_notes ADD CONSTRAINT fk_credit_notes_adjustment FOREIGN KEY (adjustment_id) REFERENCES credit_note_adjustments (id) ON DELETE RESTRICT ON UPDATE RESTRICT'
) INTO @sql_030_fk1;
PREPARE stmt_030_fk1 FROM @sql_030_fk1; EXECUTE stmt_030_fk1; DEALLOCATE PREPARE stmt_030_fk1;

INSERT IGNORE INTO settings (setting_key, setting_value)
VALUES
  ('gst.credit_notes_enabled', CAST('false' AS JSON)),
  ('gst.credit_note_statutory_days', CAST('null' AS JSON));
