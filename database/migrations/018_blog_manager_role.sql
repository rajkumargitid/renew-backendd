-- 018_blog_manager_role.sql
-- Phase 6.1: Extend users.role enum with blog_manager while preserving all existing roles and staff columns

ALTER TABLE users
  MODIFY COLUMN role ENUM('buyer', 'seller', 'admin', 'image_verifier', 'blog_manager') NOT NULL DEFAULT 'buyer';
