-- 025_transactional_email_outbox.sql
-- Phase D15.1: Transactional Email Outbox & MySQL-backed worker delivery foundation

CREATE TABLE IF NOT EXISTS email_outbox (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_type VARCHAR(80) NOT NULL,
  dedupe_key VARCHAR(191) NOT NULL,
  recipient_user_id BIGINT UNSIGNED NULL,
  recipient_email VARCHAR(255) NOT NULL,
  template_key VARCHAR(80) NOT NULL,
  template_version VARCHAR(20) NOT NULL DEFAULT 'v1',
  payload_json JSON NOT NULL,
  related_entity_type VARCHAR(60) NULL,
  related_entity_id VARCHAR(64) NULL,
  status ENUM('pending', 'processing', 'sent', 'retry', 'failed') NOT NULL DEFAULT 'pending',
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  max_attempts TINYINT UNSIGNED NOT NULL DEFAULT 5,
  next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  locked_at DATETIME(3) NULL,
  lock_token CHAR(36) NULL,
  lease_expires_at DATETIME(3) NULL,
  sent_at DATETIME(3) NULL,
  last_error_code VARCHAR(80) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_email_outbox_dedupe_key (dedupe_key),
  KEY idx_email_outbox_claim (status, next_attempt_at, id),
  KEY idx_email_outbox_lease (status, lease_expires_at),
  KEY idx_email_outbox_recipient (recipient_user_id, created_at),
  KEY idx_email_outbox_entity (related_entity_type, related_entity_id),
  KEY idx_email_outbox_retention (status, sent_at, created_at),
  CONSTRAINT fk_email_outbox_recipient_user
    FOREIGN KEY (recipient_user_id) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
