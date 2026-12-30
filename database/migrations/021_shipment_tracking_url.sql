-- 021_shipment_tracking_url.sql
-- Phase D2 minimal schema proposal (pending approval): optional manual tracking URL & estimated delivery timestamp on shipments

ALTER TABLE shipments
  ADD COLUMN tracking_url VARCHAR(500) NULL AFTER tracking_number,
  ADD COLUMN estimated_delivery_at DATETIME(3) NULL AFTER shipped_at;
