# AminoWeb (Green Hour Energy) — Phase D8.1 Closure & D8.2 Verification Matrix

## 1. Completed Development Modules (Source-Code Complete)
- **Marketplace Core & Multi-Vendor Cart**: Buyer, Seller, Super Admin, Image Verifier, and Blog Manager role experiences with opaque database-backed HttpOnly cookie sessions.
- **Checkout, Payments & Refunds**: Unified multi-vendor cart, parent orders + seller suborders, inventory reservation/deduction/restoration, Razorpay Test Mode order creation & signature verification, cancellation, partial/full refunds, refund reconciliation, optional platform commission (`default_commission_bps` + `commission_enabled`), and seller earnings snapshots.
- **Product & Image Moderation**: Technical image validation, immutable versioned storage keys, Image Verifier workflow, and Super Admin approval + Seller publish gates.
- **Manual Order Tracking**: Seller-wise fulfilment lifecycle (`placed -> accepted -> packed -> shipped -> delivered`), immutable `seller_order_events`, optional `tracking_url` & `estimated_delivery_at` (migration `021`-gated), and Buyer/Seller/Admin tracking views.
- **Blog & News CMS**: Blog Manager dashboard, Tiptap rich-text editor, media library, revision snapshots, dynamic landing `HeroNewsCard`, and `/news` + `/blog` public pages.
- **Frontend UI/UX & Motion**: Unified Glassmorphism design system (light/dark parity, reduced-transparency fallbacks), optimized WebP landing assets, route-based code splitting, compact homepage `ProductCard` variant, bounded `excludeIds` homepage discovery deduplication, and `gsap@3.15.1` + `@gsap/react@2.1.2` restrained motion with `prefers-reduced-motion` support.

## 2. Environment Variable Names (No Secret Values)
- **Backend**: `PORT`, `NODE_ENV`, `APP_ORIGIN`, `DATABASE_URL` / `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `MIGRATION_DB_USER`, `MIGRATION_DB_PASSWORD`, `SESSION_SECRET`, `COOKIE_SECURE`, `PAYMENT_MODE` (`test`), `REFUNDS_EXECUTION_ENABLED` (`false`), `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `STORAGE_ROOT`.
- **Frontend**: `VITE_API_BASE_URL`.

## 3. Pending Migrations & Prerequisites
1. **`021_shipment_tracking_url.sql`**: Adds `tracking_url VARCHAR(500) NULL` and `estimated_delivery_at DATETIME(3) NULL` to `shipments`. Until applied, `upsertShipmentTracking` permits `courier` + `trackingNumber` and returns a controlled `409 MIGRATION_REQUIRED` error if `trackingUrl` or `estimatedDeliveryAt` is supplied.
2. **`022_performance_indexes.sql`**: Adds `idx_products_status_published (status, published_at DESC, id DESC)` and `idx_products_cat_status_pub (category_id, status, published_at DESC, id DESC)` on `products` to support public catalog & New Arrivals sorting.
- **Prerequisite**: Take a verified `mysqldump` + storage backup before applying migrations `021`–`022` via the authorized migration account (`aminoweb_app` must remain without DDL privileges).

## 4. Known Limitations & Deferred Scope
- Automated Vitest, backend test suites, ESLint, Vite production build, Lighthouse, and browser E2E verification are deferred to **Phase D8.2**.
- Live Razorpay webhook signature delivery and multi-user inventory concurrency stress testing are deferred to isolated test / VPS staging environments (never run destructive tests against `aminoweb`).
- Actual bank payout/settlement transfers, automatic courier APIs, and chatbot functionality remain out of scope.

---

## 5. Phase D8.2 Comprehensive Verification Matrix

| Area | Local Synthetic Verification (D8.2) | Production / Staging Release Verification |
|---|---|---|
| **Five Roles & Auth** | Verify login, session cookies, logout, and role isolation for Buyer, Seller, Super Admin, Image Verifier (`/image-verifier/login`), Blog Manager (`/blog-manager/login`), and mandatory first-login password change. | Verify HTTPS `Secure` cookies, private staff URLs unlisted in public nav, and rate limiting. |
| **Database Migrations** | Backup `aminoweb`, apply `021` & `022`, verify repeatability (no-op on rerun), verify `EXPLAIN` on catalog queries. | Apply via CI/migration runbook with rollback snapshot. |
| **Seller Verification & Moderation** | Seller KYC submission, Super Admin KYC approval, category approval, Image Verifier image approval/rejection, Super Admin product approval, explicit Seller publish. | Audit trail & immutable `image_moderation_events` trigger verification. |
| **Catalogue & Homepage Discovery** | Public browsing without login; New Arrivals (max 8) vs Discover Our Products (`excludeIds` deduplication); category filters; 24-per-page pagination. | Cache headers and DB index query plans under staging load. |
| **Multi-Vendor Cart & Checkout** | Multi-seller cart grouping, quantity steppers, stock limits, address selection, order creation, and `PAYMENT_MODE=test` Razorpay verification. | Signed Razorpay webhook delivery over HTTPS; live-key cutover checklist. |
| **Cancellation & Refunds** | Buyer/Seller/Admin cancellation, stock restoration, refund obligation uniqueness, partial/full refund with `REFUNDS_EXECUTION_ENABLED=true` in test mode, duplicate prevention, and `refunded` UI banner state. | Refund reconciliation cron/webhook monitoring; disable test fixtures. |
| **Inventory Concurrency** | Run concurrency tests only against isolated `aminoweb_test` (never `aminoweb`) to verify `FOR UPDATE` reservation & zero oversell. | Staging load test before launch. |
| **Seller Earnings & Commission** | Verify `commission_enabled=false` records `0` commission on new orders while preserving historical snapshots; verify earnings vs pending/settled labels. | Confirm business policy on commission rates prior to launch. |
| **Shipment Tracking** | Dispatch with `trackingUrl` + `estimatedDeliveryAt` post-migration `021`; verify `409 MIGRATION_REQUIRED` guard if pre-021; verify `OrderTrackingTimeline` and `ShipmentInfoCard`. | Verify external `http://`/`https://` link safety (`rel="noopener noreferrer"`). |
| **Blog & News CMS** | Draft/publish/revision snapshot CRUD, media upload, `HeroNewsCard` ticker, `/news` & `/blog` public pages. | Content sanitization & CSP verification. |
| **Responsive, Themes & GSAP Motion** | Verify 320px–3440px viewports, light/dark themes, reduced-transparency fallback, `prefers-reduced-motion: reduce`, one-time section reveals, and StrictMode cleanup. | Lighthouse performance & accessibility audit on production build. |
| **Build & Lint Gates** | Run frontend `npm run lint`, `npm run build`, `npm test`, and backend unit/integration tests. | Reproducible production bundle & health check verification. |
