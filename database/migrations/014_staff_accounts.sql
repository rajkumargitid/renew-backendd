-- 014_staff_accounts.sql
-- Phase 2A: Staff account foundation (image_verifier role and staff lifecycle metadata)

ALTER TABLE users
  MODIFY COLUMN role ENUM('buyer', 'seller', 'admin', 'image_verifier') NOT NULL,
  ADD COLUMN created_by BIGINT UNSIGNED NULL AFTER email_verified_at,
  ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT FALSE AFTER created_by,
  ADD COLUMN last_login_at DATETIME(3) NULL AFTER must_change_password,
  ADD COLUMN password_changed_at DATETIME(3) NULL AFTER last_login_at,
  ADD KEY idx_users_created_by (created_by),
  ADD CONSTRAINT fk_users_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT;
