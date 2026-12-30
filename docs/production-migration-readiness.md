# AminoWeb — Production Migration & Railway Deployment Readiness Guide

## 1. Local Baseline Verified (MySQL 8.0.46, `aminoweb`)
- **Tables**: **44** (`43` application tables + `schema_migrations`).
- **Migrations**: `001`–`023` applied, **0** checksum mismatches.
- **Data Preserved**: `products: 30`, `users: 10`, `shipments: 0`, `homepage_banners: 0`.
- **Untracked Migrations in Git**: `021_shipment_tracking_url.sql`, `022_performance_indexes.sql`, `023_homepage_banners.sql` (none excluded by `.gitignore`; `.gitignore` excludes `.env`, `*.bak`, `backups/`, `private-uploads/`).

## 2. Read-Only Production Inspection SQL (Run on Railway MySQL)
```sql
SELECT DATABASE() AS db, VERSION() AS mysql_version;
SELECT version, checksum_sha256, applied_at FROM schema_migrations ORDER BY version;
SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME;
SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role';
SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shipments' AND COLUMN_NAME IN ('tracking_url', 'estimated_delivery_at');
SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND INDEX_NAME IN ('idx_products_status_published', 'idx_products_cat_status_pub');
```

## 3. Railway Pre-Deploy Command & Credential Isolation
- **`railway.json`**: `preDeployCommand` is set to `npm run db:init && npm run db:verify`.
- **Required Railway Env Vars (Names Only)**:
  - Runtime app: `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` (restricted `aminoweb_app`), `DB_PASSWORD`, `DB_SSL_MODE` / `DB_CA_CERT` (if TLS required).
  - Pre-deploy migration: `MIGRATION_DB_USER` (distinct privileged migration account, must not equal `DB_USER`), `MIGRATION_DB_PASSWORD`.
- **Note on `016_image_moderation_events.sql`**: Contains `CREATE TRIGGER trg_pime_immutable_update`. If Railway MySQL binary logging blocks trigger creation (`errno 1419`), enable `log_bin_trust_function_creators=1` or apply the trigger via an authorized DBA account before re-running `npm run db:init`.

## 4. Production Release Checklist
1. Commit and push all `database/migrations/001–023` and `backend/src/` changes to GitHub.
2. Take a verified `mysqldump` backup of the production database before deploying.
3. Verify `MIGRATION_DB_USER`, `MIGRATION_DB_PASSWORD`, `KYC_ENCRYPTION_KEY` (64 hex chars), `STORAGE_ROOT_DIR`, and `RAILWAY_VOLUME_MOUNT_PATH` on Railway.
4. Deploy backend on Railway; confirm `preDeployCommand` (`npm run db:init && npm run db:verify`) exits `0` and `/api/v1/health` returns `{"status":"healthy","database":"connected"}`.
5. Configure `frontend/vercel.json` destination (or `VITE_API_BASE_URL`) and verify `/image-verifier/login`, `/blog-manager/login`, `/admin/banners`, and `/api/v1/news/ticker`.
6. **Failure Recovery**: If a migration fails mid-file, MySQL DDL commits implicitly; inspect the failed statement number in logs, resolve the schema/privilege issue, and re-run `npm run migrate` (never mark a failed migration as applied in `schema_migrations`).
