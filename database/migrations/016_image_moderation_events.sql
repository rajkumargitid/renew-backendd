-- 016_image_moderation_events.sql
-- Phase 4: Append-only product image moderation events, rejection reasons, and evidence preservation

ALTER TABLE product_images
  ADD COLUMN rejection_reason VARCHAR(120) NULL AFTER review_note;

CREATE TABLE IF NOT EXISTS product_image_moderation_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  product_image_id BIGINT UNSIGNED NOT NULL,
  image_version INT UNSIGNED NOT NULL,
  object_key VARCHAR(255) NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  product_title_snapshot VARCHAR(220) NOT NULL,
  seller_id BIGINT UNSIGNED NOT NULL,
  seller_business_name_snapshot VARCHAR(200) NOT NULL,
  category_id BIGINT UNSIGNED NOT NULL,
  category_name_snapshot VARCHAR(160) NOT NULL,
  verifier_id BIGINT UNSIGNED NOT NULL,
  verifier_name_snapshot VARCHAR(150) NOT NULL,
  verifier_role VARCHAR(32) NOT NULL,
  previous_status VARCHAR(32) NOT NULL,
  new_status VARCHAR(32) NOT NULL,
  decision ENUM('approved', 'rejected', 'admin_override') NOT NULL,
  rejection_reason VARCHAR(120) NULL,
  comments TEXT NULL,
  image_metadata_snapshot JSON NOT NULL,
  reviewed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_pime_image_version (product_image_id, image_version),
  KEY idx_pime_product (product_id, reviewed_at),
  KEY idx_pime_seller (seller_id, reviewed_at),
  KEY idx_pime_category (category_id, reviewed_at),
  KEY idx_pime_verifier (verifier_id, reviewed_at),
  KEY idx_pime_decision (decision, reviewed_at),
  CONSTRAINT fk_pime_product_image
    FOREIGN KEY (product_image_id) REFERENCES product_images (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_pime_product
    FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_pime_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_pime_category
    FOREIGN KEY (category_id) REFERENCES categories (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_pime_verifier
    FOREIGN KEY (verifier_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TRIGGER trg_pime_immutable_update
BEFORE UPDATE ON product_image_moderation_events
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'product_image_moderation_events is immutable and cannot be updated';

CREATE TRIGGER trg_pime_immutable_delete
BEFORE DELETE ON product_image_moderation_events
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'product_image_moderation_events is immutable and cannot be deleted';
