-- Rollback script for 026_seller_ratings_and_reviews.sql
-- Execute only with authorized MySQL admin credentials on the target database.
-- Uses MySQL 8.0-compatible information_schema + PREPARE/EXECUTE guards (no DROP COLUMN IF EXISTS).

DROP TRIGGER IF EXISTS trg_srme_immutable_delete;
DROP TRIGGER IF EXISTS trg_srme_immutable_update;

DROP TABLE IF EXISTS seller_review_moderation_events;
DROP TABLE IF EXISTS seller_review_reports;
DROP TABLE IF EXISTS seller_review_responses;
DROP TABLE IF EXISTS seller_reviews;

SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_profiles' AND COLUMN_NAME = 'rating_count') > 0,
  'ALTER TABLE seller_profiles DROP COLUMN rating_count',
  'SELECT 1'
) INTO @stmt_drop_rating_count;
PREPARE stmt_drop_rc FROM @stmt_drop_rating_count;
EXECUTE stmt_drop_rc;
DEALLOCATE PREPARE stmt_drop_rc;

SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seller_profiles' AND COLUMN_NAME = 'rating_avg') > 0,
  'ALTER TABLE seller_profiles DROP COLUMN rating_avg',
  'SELECT 1'
) INTO @stmt_drop_rating_avg;
PREPARE stmt_drop_ra FROM @stmt_drop_rating_avg;
EXECUTE stmt_drop_ra;
DEALLOCATE PREPARE stmt_drop_ra;

DELETE FROM schema_migrations WHERE version = '026_seller_ratings_and_reviews.sql';
