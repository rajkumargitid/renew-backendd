-- Rollback script for 030_gst_credit_notes_core.sql
-- Execute only with authorized MySQL admin credentials on the target database.
-- Refuses rollback if credit_notes or credit_note_adjustments contain any rows or gst.credit_notes_enabled is not false.

DROP PROCEDURE IF EXISTS sp_guard_and_rollback_030_gst;

CREATE PROCEDURE sp_guard_and_rollback_030_gst()
BEGIN
  DECLARE v_total BIGINT DEFAULT 0;
  DECLARE v_flags INT DEFAULT 0;

  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    RESIGNAL;
  END;

  SET @rb_cnt = 0;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_note_adjustments'),
    'SELECT COUNT(*) INTO @rb_cnt FROM credit_note_adjustments',
    'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql;
  PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s;
  SET v_total = v_total + @rb_cnt;

  SELECT IF(
    EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes'),
    'SELECT COUNT(*) INTO @rb_cnt FROM credit_notes',
    'SELECT 0 INTO @rb_cnt'
  ) INTO @rb_sql;
  PREPARE s FROM @rb_sql; EXECUTE s; DEALLOCATE PREPARE s;
  SET v_total = v_total + @rb_cnt;

  IF v_total > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Rollback 030 blocked: credit notes or adjustment records exist.';
  END IF;

  SELECT COUNT(*) INTO v_flags
  FROM settings
  WHERE setting_key = 'gst.credit_notes_enabled'
    AND (setting_value IS NULL OR JSON_TYPE(setting_value) <> 'BOOLEAN' OR setting_value <> CAST('false' AS JSON));

  IF v_flags > 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Rollback 030 blocked: gst.credit_notes_enabled is configured.';
  END IF;

  DROP TRIGGER IF EXISTS trg_cn_adj_maker_checker_bi;
  DROP TRIGGER IF EXISTS trg_cn_adj_maker_checker_bu;

  IF EXISTS(SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND CONSTRAINT_NAME = 'fk_credit_notes_adjustment' AND CONSTRAINT_TYPE = 'FOREIGN KEY') THEN
    ALTER TABLE credit_notes DROP FOREIGN KEY fk_credit_notes_adjustment;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND INDEX_NAME = 'uq_credit_notes_idempotency_event') THEN
    ALTER TABLE credit_notes DROP INDEX uq_credit_notes_idempotency_event;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND INDEX_NAME = 'idx_credit_notes_refund') THEN
    ALTER TABLE credit_notes DROP INDEX idx_credit_notes_refund;
  END IF;

  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_claimed_at') THEN
    ALTER TABLE credit_notes DROP COLUMN pdf_claimed_at;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_claim_token') THEN
    ALTER TABLE credit_notes DROP COLUMN pdf_claim_token;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_last_error') THEN
    ALTER TABLE credit_notes DROP COLUMN pdf_last_error;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_retry_count') THEN
    ALTER TABLE credit_notes DROP COLUMN pdf_retry_count;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_generated_at') THEN
    ALTER TABLE credit_notes DROP COLUMN pdf_generated_at;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_template_version') THEN
    ALTER TABLE credit_notes DROP COLUMN pdf_template_version;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'pdf_sha256') THEN
    ALTER TABLE credit_notes DROP COLUMN pdf_sha256;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'commercial_refund_paise') THEN
    ALTER TABLE credit_notes DROP COLUMN commercial_refund_paise;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'discount_paise') THEN
    ALTER TABLE credit_notes DROP COLUMN discount_paise;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'shipping_tax_paise') THEN
    ALTER TABLE credit_notes DROP COLUMN shipping_tax_paise;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'shipping_taxable_paise') THEN
    ALTER TABLE credit_notes DROP COLUMN shipping_taxable_paise;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'idempotency_event_id') THEN
    ALTER TABLE credit_notes DROP COLUMN idempotency_event_id;
  END IF;
  IF EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'credit_notes' AND COLUMN_NAME = 'adjustment_id') THEN
    ALTER TABLE credit_notes DROP COLUMN adjustment_id;
  END IF;

  DROP TABLE IF EXISTS credit_note_adjustments;

  DELETE FROM settings
  WHERE setting_key IN ('gst.credit_notes_enabled', 'gst.credit_note_statutory_days');

  DELETE FROM schema_migrations WHERE filename = '030_gst_credit_notes_core.sql';
END;

CALL sp_guard_and_rollback_030_gst();
DROP PROCEDURE IF EXISTS sp_guard_and_rollback_030_gst;
