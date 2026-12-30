-- 026_seller_ratings_and_reviews.sql
-- D17.1: Seller ratings, verified sub-order reviews, seller replies, abuse reports, and immutable moderation history

CREATE TABLE IF NOT EXISTS seller_reviews (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  seller_id BIGINT UNSIGNED NOT NULL,
  buyer_id BIGINT UNSIGNED NOT NULL,
  seller_order_id BIGINT UNSIGNED NOT NULL,
  order_id BIGINT UNSIGNED NOT NULL,
  rating TINYINT UNSIGNED NOT NULL,
  comment VARCHAR(1000) NULL,
  status ENUM('published', 'hidden', 'deleted') NOT NULL DEFAULT 'published',
  deleted_at DATETIME(3) NULL,
  deleted_by BIGINT UNSIGNED NULL,
  moderation_note VARCHAR(500) NULL,
  moderated_by BIGINT UNSIGNED NULL,
  moderated_at DATETIME(3) NULL,
  edited_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_seller_reviews_suborder (seller_order_id),
  KEY idx_seller_reviews_seller_status_created (seller_id, status, deleted_at, created_at),
  KEY idx_seller_reviews_buyer_created (buyer_id, created_at),
  KEY idx_seller_reviews_status_created (status, created_at),
  CONSTRAINT chk_seller_review_rating_range CHECK (rating >= 1 AND rating <= 5),
  CONSTRAINT fk_sr_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sr_buyer
    FOREIGN KEY (buyer_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sr_seller_order
    FOREIGN KEY (seller_order_id) REFERENCES seller_orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sr_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sr_deleted_by
    FOREIGN KEY (deleted_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sr_moderated_by
    FOREIGN KEY (moderated_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS seller_review_responses (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  seller_review_id BIGINT UNSIGNED NOT NULL,
  seller_id BIGINT UNSIGNED NOT NULL,
  responder_user_id BIGINT UNSIGNED NOT NULL,
  response_text VARCHAR(1000) NOT NULL,
  status ENUM('published', 'hidden') NOT NULL DEFAULT 'published',
  hidden_reason VARCHAR(500) NULL,
  hidden_by BIGINT UNSIGNED NULL,
  hidden_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_srr_review (seller_review_id),
  KEY idx_srr_seller_created (seller_id, created_at),
  CONSTRAINT fk_srr_review
    FOREIGN KEY (seller_review_id) REFERENCES seller_reviews (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_srr_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_srr_responder
    FOREIGN KEY (responder_user_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_srr_hidden_by
    FOREIGN KEY (hidden_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS seller_review_reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  seller_review_id BIGINT UNSIGNED NOT NULL,
  reporter_user_id BIGINT UNSIGNED NOT NULL,
  reason ENUM('spam', 'abusive', 'off_topic', 'false_claim', 'other') NOT NULL,
  details VARCHAR(500) NULL,
  status ENUM('open', 'reviewed', 'dismissed') NOT NULL DEFAULT 'open',
  reviewed_by BIGINT UNSIGNED NULL,
  reviewed_at DATETIME(3) NULL,
  resolution_note VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_sr_reports_review_reporter (seller_review_id, reporter_user_id),
  KEY idx_sr_reports_status_created (status, created_at),
  CONSTRAINT fk_sr_reports_review
    FOREIGN KEY (seller_review_id) REFERENCES seller_reviews (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sr_reports_reporter
    FOREIGN KEY (reporter_user_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_sr_reports_reviewer
    FOREIGN KEY (reviewed_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS seller_review_moderation_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  seller_review_id BIGINT UNSIGNED NOT NULL,
  actor_id BIGINT UNSIGNED NULL,
  actor_role ENUM('buyer', 'seller', 'admin', 'system') NOT NULL,
  action VARCHAR(80) NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NULL,
  note VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_srme_review_created (seller_review_id, created_at),
  CONSTRAINT fk_srme_review
    FOREIGN KEY (seller_review_id) REFERENCES seller_reviews (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_srme_actor
    FOREIGN KEY (actor_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DROP TRIGGER IF EXISTS trg_srme_immutable_update;
CREATE TRIGGER trg_srme_immutable_update
BEFORE UPDATE ON seller_review_moderation_events
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'seller_review_moderation_events is immutable and cannot be updated';

DROP TRIGGER IF EXISTS trg_srme_immutable_delete;
CREATE TRIGGER trg_srme_immutable_delete
BEFORE DELETE ON seller_review_moderation_events
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'seller_review_moderation_events is immutable and cannot be deleted';

SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_profiles' AND COLUMN_NAME = 'rating_avg') = 0,
  'ALTER TABLE seller_profiles ADD COLUMN rating_avg DECIMAL(3,2) NOT NULL DEFAULT 0.00 AFTER commission_bps_override',
  'SELECT 1'
) INTO @stmt_add_rating_avg;
PREPARE stmt1 FROM @stmt_add_rating_avg;
EXECUTE stmt1;
DEALLOCATE PREPARE stmt1;

SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_profiles' AND COLUMN_NAME = 'rating_count') = 0,
  'ALTER TABLE seller_profiles ADD COLUMN rating_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER rating_avg',
  'SELECT 1'
) INTO @stmt_add_rating_count;
PREPARE stmt2 FROM @stmt_add_rating_count;
EXECUTE stmt2;
DEALLOCATE PREPARE stmt2;
