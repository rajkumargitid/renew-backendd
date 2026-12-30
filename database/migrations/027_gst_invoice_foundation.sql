-- 027_gst_invoice_foundation.sql
-- D19.2 (Revised): GST Invoice Foundation
-- NOTE: Schema availability is independent of live GST activation.
-- products.price_paise remains gross GST-inclusive and untouched until D19.3.
-- Base unit price excluding GST lives in product_tax_assignments.base_price_excl_gst_paise.

CREATE TABLE IF NOT EXISTS seller_invoice_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  seller_id BIGINT UNSIGNED NOT NULL,
  legal_business_name VARCHAR(200) NOT NULL,
  store_name VARCHAR(160) NOT NULL,
  gst_registration_type ENUM('regular', 'composition', 'unregistered', 'uin', 'sez', 'other') NOT NULL DEFAULT 'unregistered',
  -- Registry-verified status (distinct from seller declaration/review workflow below):
  -- 'unknown' = not yet verified against GST registry; 'unregistered' = non-GST supplier;
  -- 'format_verified' = syntax/Mod-36 checksum checked by admin; 'active'/'suspended'/'cancelled' = registry status.
  gst_registry_status ENUM('unknown', 'unregistered', 'format_verified', 'active', 'suspended', 'cancelled') NOT NULL DEFAULT 'unknown',
  last_verified_at DATETIME(3) NULL,
  next_verification_due_at DATETIME(3) NULL,
  gstin VARCHAR(15) NULL,
  gst_state_code CHAR(2) NULL,
  preceding_fy_turnover_band ENUM('unknown', 'up_to_5cr', 'above_5cr') NOT NULL DEFAULT 'unknown',
  crossed_5cr_since_2017_18 ENUM('unknown', 'yes', 'no') NOT NULL DEFAULT 'unknown',
  e_invoice_applicability ENUM('unknown', 'not_applicable', 'applicable', 'exempt') NOT NULL DEFAULT 'unknown',
  einvoice_declared_at DATETIME(3) NULL,
  einvoice_declared_by BIGINT UNSIGNED NULL,
  registered_address_line1 VARCHAR(255) NOT NULL,
  registered_address_line2 VARCHAR(255) NULL,
  registered_city VARCHAR(120) NOT NULL,
  registered_district VARCHAR(120) NULL,
  registered_state VARCHAR(120) NOT NULL,
  registered_pincode CHAR(6) NOT NULL,
  has_separate_dispatch_address BOOLEAN NOT NULL DEFAULT FALSE,
  dispatch_address_line1 VARCHAR(255) NULL,
  dispatch_address_line2 VARCHAR(255) NULL,
  dispatch_city VARCHAR(120) NULL,
  dispatch_district VARCHAR(120) NULL,
  dispatch_state VARCHAR(120) NULL,
  dispatch_state_code CHAR(2) NULL,
  dispatch_pincode CHAR(6) NULL,
  invoice_prefix VARCHAR(5) NOT NULL DEFAULT 'INV',
  credit_note_prefix VARCHAR(5) NOT NULL DEFAULT 'CN',
  authorized_signatory_name VARCHAR(160) NOT NULL,
  platform_invoice_authorized BOOLEAN NOT NULL DEFAULT FALSE,
  platform_invoice_authorized_at DATETIME(3) NULL,
  external_accounting_mode ENUM('none', 'manual_export', 'tally_sync', 'zoho_books', 'erp_api') NOT NULL DEFAULT 'none',
  -- Seller declaration & admin review workflow:
  verification_status ENUM('incomplete', 'pending_review', 'approved', 'rejected') NOT NULL DEFAULT 'incomplete',
  rejection_reason TEXT NULL,
  submitted_at DATETIME(3) NULL,
  reviewed_by BIGINT UNSIGNED NULL,
  reviewed_at DATETIME(3) NULL,
  last_approved_snapshot JSON NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_seller_invoice_settings_seller (seller_id),
  KEY idx_seller_invoice_settings_status (verification_status),
  KEY idx_seller_invoice_settings_registry (gst_registry_status),
  KEY idx_seller_invoice_settings_gstin (gstin),
  CONSTRAINT fk_seller_inv_settings_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_seller_inv_settings_reviewer
    FOREIGN KEY (reviewed_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT,
  CONSTRAINT fk_seller_inv_settings_einv_decl
    FOREIGN KEY (einvoice_declared_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS gst_tax_profile_keys (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_code VARCHAR(80) NOT NULL,
  profile_name VARCHAR(160) NOT NULL,
  code_type ENUM('HSN', 'SAC') NOT NULL DEFAULT 'HSN',
  -- Full tariff code stored; D19.3 enforces >= 6 digits on printed HSN goods invoices per statutory rules.
  hsn_sac_code VARCHAR(16) NOT NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_gst_tax_profile_keys_code (profile_code),
  KEY idx_gst_tax_profile_keys_hsn (code_type, hsn_sac_code),
  CONSTRAINT fk_gst_tp_keys_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS gst_tax_profiles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_key_id BIGINT UNSIGNED NOT NULL,
  version_no INT UNSIGNED NOT NULL DEFAULT 1,
  profile_name VARCHAR(160) NOT NULL,
  code_type ENUM('HSN', 'SAC') NOT NULL DEFAULT 'HSN',
  -- Full tariff code stored; D19.3 enforces >= 6 digits on printed HSN goods invoices per statutory rules.
  hsn_sac_code VARCHAR(16) NOT NULL,
  taxability ENUM('taxable', 'exempt', 'nil_rated', 'non_gst') NOT NULL DEFAULT 'taxable',
  gst_rate_bps INT UNSIGNED NOT NULL,
  uqc VARCHAR(20) NOT NULL,
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  workflow_status ENUM('draft', 'pending_activation', 'active', 'retired') NOT NULL DEFAULT 'draft',
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  official_reference VARCHAR(255) NULL,
  internal_notes TEXT NULL,
  created_by BIGINT UNSIGNED NOT NULL,
  last_financial_editor_id BIGINT UNSIGNED NULL,
  updated_by BIGINT UNSIGNED NULL,
  activated_by BIGINT UNSIGNED NULL,
  activated_at DATETIME(3) NULL,
  retired_by BIGINT UNSIGNED NULL,
  retired_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_gst_tax_profiles_key_ver (profile_key_id, version_no),
  KEY idx_gst_tp_key_dates (profile_key_id, workflow_status, effective_from, effective_to),
  KEY idx_gst_tax_profiles_active_dates (is_active, effective_from, effective_to),
  KEY idx_gst_tax_profiles_workflow (workflow_status),
  KEY idx_gst_tax_profiles_code (code_type, hsn_sac_code),
  CONSTRAINT chk_gst_tax_profiles_rate_bps CHECK (gst_rate_bps <= 10000),
  CONSTRAINT chk_gst_tax_profiles_dates CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CONSTRAINT chk_gst_tax_profiles_is_active CHECK (is_active = (workflow_status = 'active')),
  CONSTRAINT fk_gst_tax_profiles_key
    FOREIGN KEY (profile_key_id) REFERENCES gst_tax_profile_keys (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_gst_tax_profiles_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_gst_tax_profiles_fin_editor
    FOREIGN KEY (last_financial_editor_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_gst_tax_profiles_updated_by
    FOREIGN KEY (updated_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT,
  CONSTRAINT fk_gst_tax_profiles_activated_by
    FOREIGN KEY (activated_by) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_gst_tax_profiles_retired_by
    FOREIGN KEY (retired_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Note: MySQL 8.0 does not support PostgreSQL-style exclusion constraints.
-- Overlap prevention for non-retired versions of the SAME profile_key_id is enforced by
-- BEFORE INSERT/UPDATE triggers below AND serialized in the service via SELECT ... FOR UPDATE on gst_tax_profile_keys.
DROP TRIGGER IF EXISTS trg_gst_tax_profiles_overlap_bi;
DROP TRIGGER IF EXISTS trg_gst_tax_profiles_overlap_bu;
DROP TRIGGER IF EXISTS trg_gst_tax_profiles_immutable_bu;
DROP TRIGGER IF EXISTS trg_gst_tax_profiles_bi;
DROP TRIGGER IF EXISTS trg_gst_tax_profiles_bu;

CREATE TRIGGER trg_gst_tax_profiles_bi
BEFORE INSERT ON gst_tax_profiles
FOR EACH ROW
BEGIN
  IF NEW.workflow_status = 'active' OR NEW.is_active = TRUE THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'New tax profile versions cannot be inserted directly as active.';
  END IF;
  IF NEW.is_active <> (NEW.workflow_status = 'active') THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'is_active must match workflow_status = active.';
  END IF;
  IF NEW.activated_by IS NOT NULL THEN
    IF NEW.activated_by = NEW.created_by THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Maker-checker violation: creator cannot activate tax profile.';
    END IF;
    IF NEW.last_financial_editor_id IS NOT NULL AND NEW.activated_by = NEW.last_financial_editor_id THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Maker-checker violation: last financial editor cannot activate tax profile.';
    END IF;
  END IF;
  IF NEW.workflow_status <> 'retired' AND EXISTS (
    SELECT 1 FROM gst_tax_profiles p
    WHERE p.profile_key_id = NEW.profile_key_id
      AND p.workflow_status <> 'retired'
      AND p.effective_from <= COALESCE(NEW.effective_to, '9999-12-31')
      AND COALESCE(p.effective_to, '9999-12-31') >= NEW.effective_from
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Overlapping effective window for the same tax profile key.';
  END IF;
END;

CREATE TRIGGER trg_gst_tax_profiles_bu
BEFORE UPDATE ON gst_tax_profiles
FOR EACH ROW
BEGIN
  -- Enforce allowed workflow transitions:
  -- draft -> draft | pending_activation | retired
  -- pending_activation -> pending_activation | draft | active | retired
  -- active -> active | retired
  -- retired -> retired
  IF NOT (
    (OLD.workflow_status = 'draft' AND NEW.workflow_status IN ('draft', 'pending_activation', 'retired'))
    OR (OLD.workflow_status = 'pending_activation' AND NEW.workflow_status IN ('pending_activation', 'draft', 'active', 'retired'))
    OR (OLD.workflow_status = 'active' AND NEW.workflow_status IN ('active', 'retired'))
    OR (OLD.workflow_status = 'retired' AND NEW.workflow_status = 'retired')
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Disallowed tax profile workflow transition.';
  END IF;

  IF NEW.is_active <> (NEW.workflow_status = 'active') THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'is_active must match workflow_status = active.';
  END IF;

  IF OLD.workflow_status IN ('active', 'retired') AND (
    NEW.profile_key_id <> OLD.profile_key_id
    OR NEW.version_no <> OLD.version_no
    OR NEW.profile_name <> OLD.profile_name
    OR NEW.code_type <> OLD.code_type
    OR NEW.hsn_sac_code <> OLD.hsn_sac_code
    OR NEW.taxability <> OLD.taxability
    OR NEW.gst_rate_bps <> OLD.gst_rate_bps
    OR NEW.uqc <> OLD.uqc
    OR NEW.effective_from <> OLD.effective_from
    OR NOT (NEW.effective_to <=> OLD.effective_to)
    OR NOT (NEW.official_reference <=> OLD.official_reference)
    OR NOT (NEW.internal_notes <=> OLD.internal_notes)
    OR NEW.created_by <> OLD.created_by
    OR NOT (NEW.last_financial_editor_id <=> OLD.last_financial_editor_id)
    OR NOT (NEW.activated_by <=> OLD.activated_by)
    OR NOT (NEW.activated_at <=> OLD.activated_at)
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Active or retired tax profile versions are immutable; only lifecycle fields may change.';
  END IF;

  IF NEW.workflow_status = 'active' THEN
    IF NEW.activated_by IS NULL OR NEW.activated_at IS NULL THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Activation requires activated_by and activated_at.';
    END IF;
    IF NEW.activated_by = NEW.created_by THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Maker-checker violation: creator cannot activate tax profile.';
    END IF;
    IF NEW.last_financial_editor_id IS NOT NULL AND NEW.activated_by = NEW.last_financial_editor_id THEN
      SIGNAL SQLSTATE '45000'
        SET MESSAGE_TEXT = 'Maker-checker violation: last financial editor cannot activate tax profile.';
    END IF;
  END IF;

  IF NEW.workflow_status <> 'retired' AND EXISTS (
    SELECT 1 FROM gst_tax_profiles p
    WHERE p.id <> NEW.id
      AND p.profile_key_id = NEW.profile_key_id
      AND p.workflow_status <> 'retired'
      AND p.effective_from <= COALESCE(NEW.effective_to, '9999-12-31')
      AND COALESCE(p.effective_to, '9999-12-31') >= NEW.effective_from
  ) THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Overlapping effective window for the same tax profile key.';
  END IF;
END;

CREATE TABLE IF NOT EXISTS category_tax_defaults (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  category_id BIGINT UNSIGNED NOT NULL,
  tax_profile_id BIGINT UNSIGNED NOT NULL,
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  notes VARCHAR(255) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_cat_tax_defaults_cat_active (category_id, is_active, effective_from, effective_to),
  KEY idx_cat_tax_defaults_cat_prof (category_id, tax_profile_id, is_active),
  CONSTRAINT chk_cat_tax_defaults_dates CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CONSTRAINT fk_cat_tax_defaults_category
    FOREIGN KEY (category_id) REFERENCES categories (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cat_tax_defaults_profile
    FOREIGN KEY (tax_profile_id) REFERENCES gst_tax_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_cat_tax_defaults_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS product_tax_assignments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  product_id BIGINT UNSIGNED NOT NULL,
  tax_profile_id BIGINT UNSIGNED NOT NULL,
  -- Base unit price excluding GST; products.price_paise remains gross GST-inclusive until D19.3.
  base_price_excl_gst_paise BIGINT UNSIGNED NULL,
  assignment_source ENUM('category_default', 'seller_selected', 'admin_override') NOT NULL DEFAULT 'seller_selected',
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  seller_declaration_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  declared_by BIGINT UNSIGNED NULL,
  declared_at DATETIME(3) NULL,
  assigned_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_prod_tax_assign_prod_active (product_id, is_active, effective_from, effective_to),
  CONSTRAINT chk_prod_tax_assign_dates CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CONSTRAINT fk_prod_tax_assign_product
    FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_prod_tax_assign_profile
    FOREIGN KEY (tax_profile_id) REFERENCES gst_tax_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_prod_tax_assign_declared_by
    FOREIGN KEY (declared_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT,
  CONSTRAINT fk_prod_tax_assign_assigned_by
    FOREIGN KEY (assigned_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- D19.3 note: Billing corrections are allowed only while no sub-order of the order is packed/shipped/invoiced;
-- a billing state change must recompute the tax split in the same transaction without modifying captured payment amounts.
CREATE TABLE IF NOT EXISTS order_billing_snapshots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id BIGINT UNSIGNED NOT NULL,
  billing_type ENUM('b2c', 'b2b') NOT NULL DEFAULT 'b2c',
  business_legal_name VARCHAR(200) NULL,
  buyer_gstin VARCHAR(15) NULL,
  billing_recipient_name VARCHAR(160) NOT NULL,
  billing_phone VARCHAR(20) NULL,
  billing_address_line1 VARCHAR(255) NOT NULL,
  billing_address_line2 VARCHAR(255) NULL,
  billing_city VARCHAR(120) NOT NULL,
  billing_state_code VARCHAR(10) NOT NULL,
  billing_pincode VARCHAR(10) NOT NULL,
  same_as_delivery BOOLEAN NOT NULL DEFAULT TRUE,
  revision_no INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NULL ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_order_billing_snapshots_order (order_id),
  CONSTRAINT fk_order_billing_snapshots_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS order_billing_snapshot_revisions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id BIGINT UNSIGNED NOT NULL,
  revision_no INT UNSIGNED NOT NULL,
  snapshot_json JSON NOT NULL,
  changed_by BIGINT UNSIGNED NULL,
  change_reason VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_obs_revisions_order_rev (order_id, revision_no),
  CONSTRAINT fk_obs_revisions_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_obs_revisions_changed_by
    FOREIGN KEY (changed_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS order_item_tax_snapshots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_item_id BIGINT UNSIGNED NOT NULL,
  tax_profile_id BIGINT UNSIGNED NULL,
  hsn_sac_code VARCHAR(16) NULL,
  code_type ENUM('HSN', 'SAC') NULL,
  taxability ENUM('taxable', 'exempt', 'nil_rated', 'non_gst') NULL,
  gst_rate_bps INT UNSIGNED NULL,
  uqc VARCHAR(20) NULL,
  tax_inclusive BOOLEAN NOT NULL DEFAULT TRUE,
  snapshot_status ENUM('captured', 'incomplete') NOT NULL DEFAULT 'incomplete',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_order_item_tax_snapshots_item (order_item_id),
  CONSTRAINT chk_order_item_tax_snapshots_rate CHECK (gst_rate_bps IS NULL OR gst_rate_bps <= 10000),
  CONSTRAINT fk_order_item_tax_snapshots_item
    FOREIGN KEY (order_item_id) REFERENCES order_items (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_order_item_tax_snapshots_profile
    FOREIGN KEY (tax_profile_id) REFERENCES gst_tax_profiles (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS invoice_sequences (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  seller_id BIGINT UNSIGNED NOT NULL,
  seller_gstin VARCHAR(15) NOT NULL,
  document_type ENUM('tax_invoice', 'credit_note') NOT NULL,
  financial_year VARCHAR(9) NOT NULL,
  prefix VARCHAR(5) NOT NULL,
  last_number INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_invoice_sequences_series (seller_id, seller_gstin, document_type, financial_year, prefix),
  CONSTRAINT fk_invoice_sequences_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS invoices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id BIGINT UNSIGNED NOT NULL,
  seller_order_id BIGINT UNSIGNED NOT NULL,
  shipment_id BIGINT UNSIGNED NULL,
  supply_key VARCHAR(64) NOT NULL,
  seller_id BIGINT UNSIGNED NOT NULL,
  buyer_id BIGINT UNSIGNED NOT NULL,
  supplier_gstin VARCHAR(15) NOT NULL,
  financial_year VARCHAR(9) NOT NULL,
  invoice_number VARCHAR(16) NOT NULL,
  invoice_status ENUM('draft', 'issued', 'cancelled', 'superseded') NOT NULL DEFAULT 'draft',
  pdf_status ENUM('not_generated', 'pending', 'generated', 'failed') NOT NULL DEFAULT 'not_generated',
  pdf_object_key VARCHAR(512) NULL,
  irn VARCHAR(64) NULL,
  ack_no VARCHAR(32) NULL,
  ack_date DATETIME(3) NULL,
  signed_qr_payload TEXT NULL,
  supply_type ENUM('intra_state', 'inter_state', 'utgst') NOT NULL DEFAULT 'intra_state',
  place_of_supply_state_code CHAR(2) NOT NULL,
  reverse_charge BOOLEAN NOT NULL DEFAULT FALSE,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  taxable_value_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  sgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  utgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  igst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_taxable_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  shipping_tax_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  discount_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  total_tax_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  grand_total_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  supplier_snapshot JSON NOT NULL,
  buyer_billing_snapshot JSON NOT NULL,
  retain_until DATE NULL,
  issued_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_invoices_supplier_fy_number (supplier_gstin, financial_year, invoice_number),
  UNIQUE KEY uq_invoices_supply_key (supply_key),
  KEY idx_invoices_order (order_id),
  KEY idx_invoices_seller_status (seller_id, invoice_status),
  KEY idx_invoices_buyer (buyer_id),
  CONSTRAINT chk_invoices_amounts_non_neg CHECK (
    taxable_value_paise >= 0
    AND cgst_paise >= 0
    AND sgst_paise >= 0
    AND utgst_paise >= 0
    AND igst_paise >= 0
    AND shipping_taxable_paise >= 0
    AND shipping_tax_paise >= 0
    AND discount_paise >= 0
    AND total_tax_paise >= 0
    AND grand_total_paise >= 0
  ),
  CONSTRAINT fk_invoices_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoices_seller_order
    FOREIGN KEY (seller_order_id) REFERENCES seller_orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoices_shipment
    FOREIGN KEY (shipment_id) REFERENCES shipments (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoices_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoices_buyer
    FOREIGN KEY (buyer_id) REFERENCES users (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS invoice_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NOT NULL,
  order_item_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  title_snapshot VARCHAR(220) NOT NULL,
  sku_snapshot VARCHAR(80) NOT NULL,
  hsn_sac_code VARCHAR(16) NOT NULL,
  uqc VARCHAR(20) NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  unit_price_paise BIGINT UNSIGNED NOT NULL,
  discount_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  taxable_value_paise BIGINT UNSIGNED NOT NULL,
  gst_rate_bps INT UNSIGNED NOT NULL,
  cgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  sgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  utgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  igst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  line_total_paise BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_invoice_items_invoice (invoice_id),
  CONSTRAINT chk_invoice_items_qty CHECK (quantity > 0),
  CONSTRAINT chk_invoice_items_rate CHECK (gst_rate_bps <= 10000),
  CONSTRAINT fk_invoice_items_invoice
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoice_items_order_item
    FOREIGN KEY (order_item_id) REFERENCES order_items (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoice_items_product
    FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS invoice_tax_breakdowns (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NOT NULL,
  hsn_sac_code VARCHAR(16) NOT NULL,
  gst_rate_bps INT UNSIGNED NOT NULL,
  taxable_value_paise BIGINT UNSIGNED NOT NULL,
  cgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  sgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  utgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  igst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  total_tax_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_invoice_tax_breakdowns_hsn_rate (invoice_id, hsn_sac_code, gst_rate_bps),
  CONSTRAINT fk_invoice_tax_breakdowns_invoice
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- E-way bill thresholds (configurable data only; no hardcoded fallback or unverified statutory values seeded).
-- Missing approved threshold configuration must trigger a compliance-review requirement in D19.3.
CREATE TABLE IF NOT EXISTS gst_eway_bill_thresholds (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  scope ENUM('inter_state', 'intra_state') NOT NULL,
  state_code CHAR(2) NULL,
  threshold_paise BIGINT UNSIGNED NOT NULL,
  effective_from DATE NOT NULL,
  effective_to DATE NULL,
  approval_status ENUM('draft', 'pending_ca_confirmation', 'approved', 'retired') NOT NULL DEFAULT 'pending_ca_confirmation',
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  exemptions_note VARCHAR(500) NULL,
  official_reference VARCHAR(255) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_eway_thresholds_lookup (scope, state_code, is_active, effective_from, effective_to),
  CONSTRAINT chk_eway_thresholds_dates CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CONSTRAINT fk_eway_thresholds_created_by
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS invoice_eway_bills (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NOT NULL,
  eway_bill_no VARCHAR(20) NOT NULL,
  valid_until DATETIME(3) NULL,
  entered_by BIGINT UNSIGNED NULL,
  entered_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_invoice_eway_bills_invoice (invoice_id),
  CONSTRAINT fk_invoice_eway_bills_invoice
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoice_eway_bills_entered_by
    FOREIGN KEY (entered_by) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS credit_notes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NOT NULL,
  seller_order_id BIGINT UNSIGNED NOT NULL,
  refund_id BIGINT UNSIGNED NULL,
  seller_id BIGINT UNSIGNED NOT NULL,
  supplier_gstin VARCHAR(15) NOT NULL,
  financial_year VARCHAR(9) NOT NULL,
  credit_note_number VARCHAR(16) NOT NULL,
  status ENUM('draft', 'issued', 'cancelled') NOT NULL DEFAULT 'draft',
  pdf_status ENUM('not_generated', 'pending', 'generated', 'failed') NOT NULL DEFAULT 'not_generated',
  pdf_object_key VARCHAR(512) NULL,
  reason VARCHAR(255) NOT NULL,
  taxable_value_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  cgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  sgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  utgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  igst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  total_tax_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  grand_total_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  retain_until DATE NULL,
  issued_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_credit_notes_supplier_fy_number (supplier_gstin, financial_year, credit_note_number),
  KEY idx_credit_notes_invoice (invoice_id),
  KEY idx_credit_notes_seller_order (seller_order_id),
  CONSTRAINT fk_credit_notes_invoice
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_credit_notes_seller_order
    FOREIGN KEY (seller_order_id) REFERENCES seller_orders (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_credit_notes_refund
    FOREIGN KEY (refund_id) REFERENCES refunds (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT,
  CONSTRAINT fk_credit_notes_seller
    FOREIGN KEY (seller_id) REFERENCES seller_profiles (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS credit_note_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  credit_note_id BIGINT UNSIGNED NOT NULL,
  invoice_item_id BIGINT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  taxable_value_paise BIGINT UNSIGNED NOT NULL,
  cgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  sgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  utgst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  igst_paise BIGINT UNSIGNED NOT NULL DEFAULT 0,
  line_total_paise BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_credit_note_items_cn (credit_note_id),
  CONSTRAINT chk_credit_note_items_qty CHECK (quantity > 0),
  CONSTRAINT fk_credit_note_items_cn
    FOREIGN KEY (credit_note_id) REFERENCES credit_notes (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_credit_note_items_invoice_item
    FOREIGN KEY (invoice_item_id) REFERENCES invoice_items (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS invoice_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  invoice_id BIGINT UNSIGNED NULL,
  credit_note_id BIGINT UNSIGNED NULL,
  actor_id BIGINT UNSIGNED NULL,
  event_type VARCHAR(64) NOT NULL,
  metadata JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_invoice_events_invoice (invoice_id, created_at),
  KEY idx_invoice_events_cn (credit_note_id, created_at),
  CONSTRAINT fk_invoice_events_invoice
    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoice_events_cn
    FOREIGN KEY (credit_note_id) REFERENCES credit_notes (id)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT fk_invoice_events_actor
    FOREIGN KEY (actor_id) REFERENCES users (id)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Unconfigured GST settings placeholders (JSON false/null; preserves any existing values).
-- gst.checkout_snapshots_enabled defaults to JSON false (OFF).
INSERT IGNORE INTO settings (setting_key, setting_value)
VALUES
  ('gst.checkout_snapshots_enabled', CAST('false' AS JSON)),
  ('gst.go_live_at', CAST('null' AS JSON)),
  ('gst.retention_years', CAST('null' AS JSON));
