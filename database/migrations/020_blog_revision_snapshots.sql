-- 020_blog_revision_snapshots.sql
-- Phase 6.3 backend alignment: isolate draft/published tags and snapshot featured image metadata on publish

ALTER TABLE blog_post_revisions
  ADD COLUMN tags_json JSON NULL AFTER meta_description,
  ADD COLUMN featured_image_snapshot JSON NULL AFTER featured_image_id;
