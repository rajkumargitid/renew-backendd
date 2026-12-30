-- 015_product_image_moderation.sql
-- Phase 3: Product image policy, metadata, immutable versioning, archival, and legacy compatibility

ALTER TABLE products
  ADD COLUMN legacy_image_exempt BOOLEAN NOT NULL DEFAULT FALSE AFTER published_at;

ALTER TABLE product_images
  ADD COLUMN status ENUM('pending', 'approved', 'rejected', 'legacy_exempt') NOT NULL DEFAULT 'pending' AFTER sort_order,
  ADD COLUMN is_primary BOOLEAN NOT NULL DEFAULT FALSE AFTER status,
  ADD COLUMN version INT UNSIGNED NOT NULL DEFAULT 1 AFTER is_primary,
  ADD COLUMN replaced_image_id BIGINT UNSIGNED NULL AFTER version,
  ADD COLUMN uploaded_by BIGINT UNSIGNED NULL AFTER replaced_image_id,
  ADD COLUMN mime_type VARCHAR(64) NULL AFTER uploaded_by,
  ADD COLUMN size_bytes INT UNSIGNED NULL AFTER mime_type,
  ADD COLUMN width INT UNSIGNED NULL AFTER size_bytes,
  ADD COLUMN height INT UNSIGNED NULL AFTER width,
  ADD COLUMN size_warning BOOLEAN NOT NULL DEFAULT FALSE AFTER height,
  ADD COLUMN review_note TEXT NULL AFTER size_warning,
  ADD COLUMN reviewed_by BIGINT UNSIGNED NULL AFTER review_note,
  ADD COLUMN reviewed_at DATETIME(3) NULL AFTER reviewed_by,
  ADD COLUMN deleted_at DATETIME(3) NULL AFTER reviewed_at,
  ADD KEY idx_product_images_product_active (product_id, deleted_at, sort_order),
  ADD KEY idx_product_images_status (status, deleted_at),
  ADD CONSTRAINT fk_product_images_replaced
    FOREIGN KEY (replaced_image_id) REFERENCES product_images (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT,
  ADD CONSTRAINT fk_product_images_uploaded_by
    FOREIGN KEY (uploaded_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT,
  ADD CONSTRAINT fk_product_images_reviewed_by
    FOREIGN KEY (reviewed_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT;

-- Explicit legacy exemption for existing published approved products (never fabricates verifier or timestamp)
UPDATE products
SET legacy_image_exempt = TRUE
WHERE status = 'approved' AND published_at IS NOT NULL;

UPDATE product_images pi
INNER JOIN products p ON p.id = pi.product_id
SET pi.status = 'legacy_exempt'
WHERE p.legacy_image_exempt = TRUE;

-- Mark the first image (lowest sort_order, then lowest id) as primary for existing products
UPDATE product_images pi
INNER JOIN (
  SELECT product_id, MIN(sort_order) AS min_sort
  FROM product_images
  WHERE deleted_at IS NULL
  GROUP BY product_id
) first_sort ON first_sort.product_id = pi.product_id AND first_sort.min_sort = pi.sort_order
INNER JOIN (
  SELECT product_id, sort_order, MIN(id) AS min_id
  FROM product_images
  WHERE deleted_at IS NULL
  GROUP BY product_id, sort_order
) first_id ON first_id.product_id = pi.product_id AND first_id.sort_order = pi.sort_order AND first_id.min_id = pi.id
SET pi.is_primary = TRUE;
