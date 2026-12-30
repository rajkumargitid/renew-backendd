-- 019_blog_news_cms.sql
-- Phase 6.2: Complete Blog & News CMS database schema

CREATE TABLE IF NOT EXISTS blog_categories (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(140) NOT NULL,
  description TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INT NOT NULL DEFAULT 0,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_blog_categories_slug (slug),
  KEY idx_blog_categories_active_sort (is_active, sort_order, name),
  CONSTRAINT fk_blog_categories_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS blog_media (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  object_key VARCHAR(255) NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  mime_type VARCHAR(64) NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  width INT UNSIGNED NOT NULL,
  height INT UNSIGNED NOT NULL,
  alt_text VARCHAR(255) NOT NULL,
  caption VARCHAR(500) NULL,
  image_credit VARCHAR(200) NULL,
  uploaded_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) NULL,
  deleted_by BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_blog_media_object_key (object_key),
  KEY idx_blog_media_active_created (deleted_at, created_at),
  KEY idx_blog_media_uploader (uploaded_by, created_at),
  CONSTRAINT fk_blog_media_uploaded_by
    FOREIGN KEY (uploaded_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_blog_media_deleted_by
    FOREIGN KEY (deleted_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS blog_posts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  slug VARCHAR(180) NOT NULL,
  content_type ENUM('news', 'blog', 'announcement') NOT NULL DEFAULT 'news',
  author_id BIGINT UNSIGNED NOT NULL,
  status ENUM('draft', 'published', 'unpublished', 'archived', 'deleted') NOT NULL DEFAULT 'draft',
  draft_revision_id BIGINT UNSIGNED NULL,
  published_revision_id BIGINT UNSIGNED NULL,
  show_on_landing BOOLEAN NOT NULL DEFAULT FALSE,
  is_trending BOOLEAN NOT NULL DEFAULT FALSE,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  landing_priority INT NOT NULL DEFAULT 0,
  first_published_at DATETIME(3) NULL,
  published_at DATETIME(3) NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  updated_by BIGINT UNSIGNED NULL,
  deleted_by BIGINT UNSIGNED NULL,
  deleted_at DATETIME(3) NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_blog_posts_slug (slug),
  KEY idx_blog_posts_status_type_pub (status, content_type, published_at),
  KEY idx_blog_posts_landing (status, show_on_landing, is_trending, is_pinned, landing_priority, published_at),
  KEY idx_blog_posts_featured (status, is_featured, published_at),
  KEY idx_blog_posts_author (author_id, status, updated_at),
  KEY idx_blog_posts_deleted (deleted_at, status),
  CONSTRAINT fk_blog_posts_author
    FOREIGN KEY (author_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_blog_posts_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_blog_posts_updated_by
    FOREIGN KEY (updated_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT,
  CONSTRAINT fk_blog_posts_deleted_by
    FOREIGN KEY (deleted_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS blog_post_revisions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  post_id BIGINT UNSIGNED NOT NULL,
  revision_number INT UNSIGNED NOT NULL,
  is_published_snapshot BOOLEAN NOT NULL DEFAULT FALSE,
  title VARCHAR(220) NOT NULL,
  ticker_headline VARCHAR(180) NULL,
  summary TEXT NULL,
  structured_content JSON NOT NULL,
  category_id BIGINT UNSIGNED NULL,
  author_display_name VARCHAR(150) NOT NULL,
  featured_image_id BIGINT UNSIGNED NULL,
  source_name VARCHAR(160) NULL,
  source_url VARCHAR(500) NULL,
  meta_title VARCHAR(180) NULL,
  meta_description VARCHAR(320) NULL,
  word_count INT UNSIGNED NOT NULL DEFAULT 0,
  reading_time_minutes INT UNSIGNED NOT NULL DEFAULT 1,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_blog_post_revisions_post_num (post_id, revision_number),
  KEY idx_blog_revisions_category (category_id),
  KEY idx_blog_revisions_featured_img (featured_image_id),
  CONSTRAINT fk_blog_revisions_post
    FOREIGN KEY (post_id) REFERENCES blog_posts (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_blog_revisions_category
    FOREIGN KEY (category_id) REFERENCES blog_categories (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_blog_revisions_featured_image
    FOREIGN KEY (featured_image_id) REFERENCES blog_media (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_blog_revisions_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

ALTER TABLE blog_posts
  ADD CONSTRAINT fk_blog_posts_draft_revision
    FOREIGN KEY (draft_revision_id) REFERENCES blog_post_revisions (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  ADD CONSTRAINT fk_blog_posts_published_revision
    FOREIGN KEY (published_revision_id) REFERENCES blog_post_revisions (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT;

CREATE TABLE IF NOT EXISTS blog_post_revision_media (
  revision_id BIGINT UNSIGNED NOT NULL,
  media_id BIGINT UNSIGNED NOT NULL,
  usage_role ENUM('featured', 'inline') NOT NULL,
  PRIMARY KEY (revision_id, media_id, usage_role),
  KEY idx_bprm_media (media_id),
  CONSTRAINT fk_bprm_revision
    FOREIGN KEY (revision_id) REFERENCES blog_post_revisions (id)
    ON DELETE CASCADE
    ON UPDATE RESTRICT,
  CONSTRAINT fk_bprm_media
    FOREIGN KEY (media_id) REFERENCES blog_media (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS blog_tags (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(60) NOT NULL,
  slug VARCHAR(80) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_blog_tags_slug (slug),
  KEY idx_blog_tags_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS blog_post_tags (
  post_id BIGINT UNSIGNED NOT NULL,
  tag_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (post_id, tag_id),
  KEY idx_bpt_tag (tag_id),
  CONSTRAINT fk_bpt_post
    FOREIGN KEY (post_id) REFERENCES blog_posts (id)
    ON DELETE CASCADE
    ON UPDATE RESTRICT,
  CONSTRAINT fk_bpt_tag
    FOREIGN KEY (tag_id) REFERENCES blog_tags (id)
    ON DELETE CASCADE
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS blog_post_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  post_id BIGINT UNSIGNED NOT NULL,
  revision_id BIGINT UNSIGNED NULL,
  actor_id BIGINT UNSIGNED NOT NULL,
  actor_role VARCHAR(32) NOT NULL,
  event_type ENUM(
    'created',
    'draft_updated',
    'published',
    'published_revision_updated',
    'unpublished',
    'archived',
    'deleted',
    'restored',
    'trending_changed',
    'featured_changed',
    'landing_visibility_changed',
    'landing_priority_changed'
  ) NOT NULL,
  previous_status VARCHAR(32) NULL,
  new_status VARCHAR(32) NULL,
  metadata JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_bpe_post_created (post_id, created_at),
  KEY idx_bpe_actor_created (actor_id, created_at),
  KEY idx_bpe_type_created (event_type, created_at),
  CONSTRAINT fk_bpe_post
    FOREIGN KEY (post_id) REFERENCES blog_posts (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_bpe_revision
    FOREIGN KEY (revision_id) REFERENCES blog_post_revisions (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_bpe_actor
    FOREIGN KEY (actor_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TRIGGER trg_bpe_immutable_update
BEFORE UPDATE ON blog_post_events
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'blog_post_events is immutable and cannot be updated';

CREATE TRIGGER trg_bpe_immutable_delete
BEFORE DELETE ON blog_post_events
FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'blog_post_events is immutable and cannot be deleted';
