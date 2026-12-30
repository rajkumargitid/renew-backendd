# AminoWeb — Performance & Scalability Verification Plan (Phase D5)

> Status: **Prepared for Final QA / Staging** (not yet executed).

## 1. Frontend & Asset Verification
- Compare `vite dev` vs `vite build` + `vite preview` initial load times (cold cache vs warm cache).
- Inspect Rollup/Vite chunk sizes (`dist/assets/*.js`) to confirm landing visitors do not download `@tiptap/*`, `recharts`, or Seller/Admin/ImageVerifier/BlogManager chunks.
- Measure image transfer sizes (WebP hero slides `slide-1..5.webp` + `page-bg.webp`) and verify `fetchPriority="high"` on LCP slide-1 vs `loading="lazy"` on below-the-fold cards.
- Run Lighthouse (Mobile + Desktop) for LCP, CLS, INP, and TBT.

## 2. Backend & MySQL Concurrency Plan (Isolated `aminoweb_test` Only)
- **Staged load**:
  - Stage 1: 10 VUs (public catalog browsing, New Arrivals, category filtering, news ticker).
  - Stage 2: 25 VUs (concurrent buyer login, cart updates, checkout preview).
  - Stage 3: 50 VUs (concurrent checkout contention on limited stock, duplicate payment prevention, refund consistency).
- Capture: P50/P95/P99 latency, API error rate, `slowRequest: true` logs (`>= 500ms`), MySQL pool wait/active connections, and Node.js RSS/heap memory.
- **Never** run load tests against production or the main `aminoweb` database.

## 3. Production Nginx / Reverse-Proxy Recommendations
- Enable `gzip` and `brotli` for `text/css`, `application/javascript`, `application/json`, `image/svg+xml`.
- Serve `/assets/*` (Vite content-hashed files) with `Cache-Control: public, max-age=31536000, immutable`.
- Serve `index.html` with `Cache-Control: no-cache, no-store, must-revalidate`.
- Never cache `/api/v1/auth/*`, `/api/v1/cart/*`, `/api/v1/checkout/*`, `/api/v1/buyer/*`, `/api/v1/seller/*`, `/api/v1/admin/*`, or `/api/v1/blog-manager/*`.
