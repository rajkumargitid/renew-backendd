-- 024_email_verification_and_password_reset.sql
-- Email OTP verification and OTP-based password reset

CREATE TABLE IF NOT EXISTS auth_otps (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  purpose ENUM('email_verify', 'password_reset') NOT NULL,
  code_hash CHAR(64) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  max_attempts TINYINT UNSIGNED NOT NULL DEFAULT 5,
  consumed_at DATETIME(3) NULL,
  reset_token_hash CHAR(64) NULL,
  reset_token_expires_at DATETIME(3) NULL,
  ip_address VARCHAR(45) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_auth_otps_user_purpose_consumed (user_id, purpose, consumed_at),
  KEY idx_auth_otps_reset_token_hash (reset_token_hash),
  CONSTRAINT fk_auth_otps_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

UPDATE users
SET email_verified_at = UTC_TIMESTAMP(3)
WHERE role IN ('admin', 'image_verifier', 'blog_manager')
  AND email_verified_at IS NULL;
