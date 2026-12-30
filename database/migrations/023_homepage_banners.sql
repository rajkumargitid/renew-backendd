-- 023_homepage_banners.sql
-- Phase D9.1.1: Dynamic Homepage Advertisement Banner Management
-- Note: Prepared only; not applied.

CREATE TABLE IF NOT EXISTS homepage_banners (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  title VARCHAR(160) NOT NULL,
  alt_text VARCHAR(255) NOT NULL DEFAULT '',
  target_url VARCHAR(500) NULL,
  original_object_key VARCHAR(512) NOT NULL,
  optimized_object_key VARCHAR(512) NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  mime_type VARCHAR(120) NOT NULL,
  optimized_mime_type VARCHAR(120) NOT NULL DEFAULT 'image/webp',
  original_size_bytes INT UNSIGNED NOT NULL,
  optimized_size_bytes INT UNSIGNED NOT NULL,
  original_width INT UNSIGNED NOT NULL,
  original_height INT UNSIGNED NOT NULL,
  optimized_width INT UNSIGNED NOT NULL,
  optimized_height INT UNSIGNED NOT NULL,
  asset_version VARCHAR(64) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INT UNSIGNED NOT NULL DEFAULT 0,
  created_by BIGINT UNSIGNED NOT NULL,
  updated_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_homepage_banners_opt_key (optimized_object_key),
  KEY idx_homepage_banners_public (is_active, deleted_at, sort_order, id),
  KEY idx_homepage_banners_admin_list (deleted_at, is_active, sort_order, id),
  CONSTRAINT chk_homepage_banners_orig_size CHECK (original_size_bytes > 0),
  CONSTRAINT chk_homepage_banners_opt_size CHECK (optimized_size_bytes > 0),
  CONSTRAINT fk_homepage_banners_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_homepage_banners_updated_by
    FOREIGN KEY (updated_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
