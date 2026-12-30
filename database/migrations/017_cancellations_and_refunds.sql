-- 017_cancellations_and_refunds.sql
-- Phase 5: Paid order/suborder cancellation metadata, partial refund states, and durable refund ledger

ALTER TABLE orders
  MODIFY COLUMN payment_state ENUM(
    'created',
    'pending',
    'paid',
    'failed',
    'expired',
    'needs_review',
    'partially_refunded',
    'refunded',
    'simulated'
  ) NOT NULL DEFAULT 'created';

ALTER TABLE payments
  MODIFY COLUMN status ENUM(
    'created',
    'pending',
    'paid',
    'failed',
    'expired',
    'needs_review',
    'partially_refunded',
    'refunded',
    'simulated'
  ) NOT NULL DEFAULT 'created',
  ADD COLUMN refunded_paise BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER amount_paise,
  ADD CONSTRAINT chk_payments_refunded_lte_amount CHECK (refunded_paise <= amount_paise);

ALTER TABLE seller_orders
  ADD COLUMN cancelled_by BIGINT UNSIGNED NULL AFTER rejection_reason,
  ADD COLUMN cancelled_role ENUM('buyer', 'seller', 'admin', 'system') NULL AFTER cancelled_by,
  ADD COLUMN cancelled_at DATETIME(3) NULL AFTER cancelled_role,
  ADD CONSTRAINT fk_seller_orders_cancelled_by
    FOREIGN KEY (cancelled_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT;

CREATE TABLE IF NOT EXISTS refunds (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id BIGINT UNSIGNED NOT NULL,
  payment_id BIGINT UNSIGNED NOT NULL,
  seller_order_id BIGINT UNSIGNED NULL,
  obligation_id BIGINT UNSIGNED NULL,
  payment_exception_id BIGINT UNSIGNED NULL,
  provider VARCHAR(40) NOT NULL DEFAULT 'razorpay',
  provider_payment_id VARCHAR(128) NOT NULL,
  provider_refund_id VARCHAR(128) NULL,
  idempotency_key VARCHAR(64) NOT NULL,
  receipt VARCHAR(64) NOT NULL,
  request_payload JSON NOT NULL,
  request_fingerprint CHAR(64) NOT NULL,
  amount_paise BIGINT UNSIGNED NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  refund_type ENUM('full', 'partial') NOT NULL,
  status ENUM(
    'requested',
    'dispatching',
    'pending',
    'reconciliation_required',
    'processed',
    'failed'
  ) NOT NULL DEFAULT 'requested',
  provider_status VARCHAR(64) NULL,
  reason VARCHAR(500) NOT NULL,
  failure_reason VARCHAR(500) NULL,
  reconciliation_note VARCHAR(500) NULL,
  last_reconciled_at DATETIME(3) NULL,
  initiated_by BIGINT UNSIGNED NULL,
  dispatch_token VARCHAR(64) NULL,
  dispatched_at DATETIME(3) NULL,
  confirmed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_refunds_idempotency_key (idempotency_key),
  UNIQUE KEY uq_refunds_receipt (receipt),
  UNIQUE KEY uq_refunds_provider_refund_id (provider_refund_id),
  KEY idx_refunds_order_status (order_id, status),
  KEY idx_refunds_payment_status (payment_id, status),
  KEY idx_refunds_obligation (obligation_id, status),
  KEY idx_refunds_exception (payment_exception_id, status),
  KEY idx_refunds_status_created (status, created_at),
  CONSTRAINT chk_refunds_amount_positive CHECK (amount_paise > 0),
  CONSTRAINT fk_refunds_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_refunds_payment
    FOREIGN KEY (payment_id) REFERENCES payments (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_refunds_seller_order
    FOREIGN KEY (seller_order_id) REFERENCES seller_orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_refunds_obligation
    FOREIGN KEY (obligation_id) REFERENCES seller_order_refund_obligations (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_refunds_exception
    FOREIGN KEY (payment_exception_id) REFERENCES payment_exceptions (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_refunds_initiated_by
    FOREIGN KEY (initiated_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
