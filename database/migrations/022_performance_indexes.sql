-- 022_performance_indexes.sql
-- Phase D5: Composite indexes to eliminate full-table scan and filesort on public catalog & New Arrivals queries
-- Note: Prepared only; not applied. Minimal write overhead on INSERT/UPDATE of products.

ALTER TABLE products
  ADD INDEX idx_products_status_published (status, published_at DESC, id DESC),
  ADD INDEX idx_products_cat_status_pub (category_id, status, published_at DESC, id DESC);
