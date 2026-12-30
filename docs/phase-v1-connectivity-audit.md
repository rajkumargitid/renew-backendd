# AminoWeb (Green Hour Energy) — Phase V1 Connectivity & Functional Audit

## 1. Classification Legend
- **SOURCE CONNECTED**: Source-level frontend handler, API client, backend route, controller/service/repository, and DB schema wiring are present.
- **RUNTIME VERIFIED**: Actually executed and observed in a running environment.
- **FAILED**: Confirmed defect or mismatch.
- **NOT IMPLEMENTED**: Feature is presentation-only or absent.
- **BLOCKED**: Cannot execute due to a dependency (e.g., pending migrations `021`–`022`, unconfigured `vercel.json` backend domain).
- **NOT TESTED**: Runtime behavior not executed during Phase V1 (read-only audit).
- **INTENTIONAL RESTRICTION**: Behavior is enforced by security/business rules.

---

## 2. Urgent Investigation: Image Verifier "Security-Only" Behavior
- **Classification**: **INTENTIONAL RESTRICTION** (with minor UX ambiguity).
- **Root Cause Trace**:
  1. Staff creation/reset in `backend/src/modules/admin/admin-staff.service.js` (`L100`, `L214`) sets `users.must_change_password = TRUE`.
  2. `POST /api/v1/auth/login` (`auth.repository.js`, `auth.service.js:43`) returns `user.mustChangePassword: true`.
  3. `frontend/src/components/auth/LoginForm.jsx` (`L53-55`) redirects `image_verifier` with `mustChangePassword === true` directly to `/image-verifier/security`.
  4. `frontend/src/routes/ProtectedRoute.jsx` (`L74-76`) intercepts any navigation to `/image-verifier/dashboard`, `/pending`, `/approved`, `/rejected`, or `/history` while `mustChangePassword === true` and redirects back to `/image-verifier/security`.
  5. Backend `require-password-changed.js` (`L2`) and `require-role.js` (`L20`, `L73`) independently block non-security endpoints until `POST /api/v1/auth/change-password` sets `must_change_password = FALSE`.
  6. Once changed, `ImageVerifierSecurityPage.jsx` (`L41-42`) updates `AUTH_QUERY_KEY` and navigates to `/image-verifier/dashboard`, unlocking all 6 Image Verifier routes.
- **UX Gap**: `DashboardShell.jsx` still renders all 6 sidebar links as active-looking links while `mustChangePassword === true`, which causes clicking `Overview` or queues to bounce back to `/image-verifier/security` without a sidebar lock indicator.

---

## 3. Exact Route Inventory & Page Counts (`frontend/src/App.jsx` = 81 Routes)
| Category / Role | Count | Routes | Layout / Guard | Status |
|---|---:|---|---|---|
| **Public Pages** | 9 | `/`, `/products`, `/category/:slug`, `/products/:slug`, `/subsidies`, `/news`, `/news/:slug`, `/blog`, `/blog/:slug` | Public (unauthenticated) | SOURCE CONNECTED (NOT TESTED) |
| **Auth / Registration** | 7 | `/login`, `/register`, `/seller/login`, `/seller/register`, `/admin/login`, `/image-verifier/login`, `/blog-manager/login` | `AuthLayout` | SOURCE CONNECTED (NOT TESTED) |
| **Buyer (Shopping + Account)** | 10 | `/cart`, `/checkout`, `/account`, `/account/profile`, `/account/orders`, `/account/orders/:id/confirmation`, `/account/wishlist`, `/account/addresses`, `/account/notifications`, `/account/security` | `ProtectedRoute("buyer")` / `BuyerDashboardLayout` | SOURCE CONNECTED (NOT TESTED) |
| **Seller** | 12 | `/seller/dashboard`, `/seller/profile`, `/seller/verification`, `/seller/categories`, `/seller/products`, `/seller/products/new`, `/seller/products/:id`, `/seller/inventory`, `/seller/orders`, `/seller/earnings`, `/seller/notifications`, `/seller/security` | `ProtectedRoute("seller")` / `SellerDashboardLayout` | SOURCE CONNECTED (NOT TESTED) |
| **Super Admin** | 22 | `/admin/dashboard`, `/admin/users`, `/admin/sellers`, `/admin/products`, `/admin/products/:id`, `/admin/categories`, `/admin/category-requests`, `/admin/orders`, `/admin/reviews`, `/admin/subsidies`, `/admin/payments`, `/admin/refunds`, `/admin/audit`, `/admin/settings`, `/admin/staff`, `/admin/image-history`, `/admin/blog/posts`, `/admin/blog/posts/:id/preview`, `/admin/blog/posts/:id/history`, `/admin/blog/landing-news`, `/admin/blog/activity`, `/admin/security` | `ProtectedRoute("admin")` / `AdminDashboardLayout` | SOURCE CONNECTED (NOT TESTED) |
| **Image Verifier** | 6 | `/image-verifier/dashboard`, `/image-verifier/pending`, `/image-verifier/approved`, `/image-verifier/rejected`, `/image-verifier/history`, `/image-verifier/security` | `ProtectedRoute("image_verifier")` / `ImageVerifierDashboardLayout` | SOURCE CONNECTED (INTENTIONAL RESTRICTION when `mustChangePassword`) |
| **Blog Manager** | 14 | `/blog-manager/dashboard`, `/blog-manager/posts`, `/blog-manager/posts/new`, `/blog-manager/posts/:id/edit`, `/blog-manager/posts/:id/preview`, `/blog-manager/posts/:id/history`, `/blog-manager/drafts`, `/blog-manager/published`, `/blog-manager/trending`, `/blog-manager/landing-news`, `/blog-manager/categories`, `/blog-manager/media`, `/blog-manager/activity`, `/blog-manager/security` | `ProtectedRoute("blog_manager")` / `BlogManagerDashboardLayout` | SOURCE CONNECTED (INTENTIONAL RESTRICTION when `mustChangePassword`) |
| **Catch-All** | 1 | `*` (`NotFoundPage`) | Public | SOURCE CONNECTED |
| **Total** | **81** | Reconciled 1:1 with `App.jsx` | — | **Orphaned file**: `HomePage.jsx` (unrouted) |

---

## 4. API Connectivity & Endpoint Inventory
- **Backend Endpoints**: **217** route handlers across 14 `*.routes.js` modules (`admin`: 69, `seller`: 49, `blog-manager`: 23, `buyer`: 17, `payments`: 14, `public-content`: 9, `image-verifier`: 7, `auth`: 6, `catalog`: 6, `reviews`: 6, `cart`: 5, `wishlist`: 3, `checkout`: 2, `health`: 1).
- **Frontend API Functions**: **191** `apiRequest(...)` calls across 14 modules in `frontend/src/api/`.
- **Mismatches / Unconnected Controls**:
  - **Public Contact Form / Modal** (`Footer.jsx`, `ContactSection.jsx`): Presentation-only (`setSubmitted(true)`); no backend `/api/v1/contact` endpoint (**NOT IMPLEMENTED**).
  - **`LoginForm.jsx` (`L54`)**: Explicitly checks `role === 'image_verifier' && mustChangePassword`; `blog_manager` relies on `ProtectedRoute.jsx` (`L77-79`) to bounce from `/blog-manager/dashboard` to `/blog-manager/security`.
  - **Migration-Gated Features**: `tracking_url` & `estimated_delivery_at` in `shipments` require migration `021` (protected by `409 MIGRATION_REQUIRED` pre-021); catalog composite indexes require migration `022`.

---

## 5. Local vs Deployed (`https://re-frontend-lilac.vercel.app/`)
- **Local Commits**: Frontend `3f0583cf`, Backend `5f818bd` + uncommitted D1–D8.1 working-tree changes.
- **Vercel Config**: `frontend/vercel.json` contains placeholder `"destination": "https://REPLACE_WITH_RAILWAY_BACKEND_DOMAIN/api/v1/:path*"`.
- **Deployed State**: Live Vercel build/API state was not probed in runtime; local D1–D8.1 changes have not been committed or deployed.

---

## 6. Database Data-Flow & Cross-Role Sync Summary
- **Seller Verification**: Seller KYC -> Admin review -> `seller_profiles` + `users` -> Seller dashboard (`SOURCE CONNECTED`, `NOT TESTED`).
- **Product & Image Moderation**: Seller upload -> `product_images` (`pending`) -> Image Verifier decision + `image_moderation_events` -> Admin product approve -> Seller publish -> Public catalog eligibility (`SOURCE CONNECTED`, `NOT TESTED`).
- **Multi-Vendor Order & Fulfilment**: Buyer cart -> Checkout -> `orders` + `seller_orders` -> Razorpay verify -> Seller accept/pack/ship/deliver + `shipments` -> Buyer tracking (`SOURCE CONNECTED`, `NOT TESTED`).
- **Cancellation & Refund**: Buyer/Seller/Admin cancel -> stock restore -> `seller_order_refund_obligations` -> Admin refund (`REFUNDS_EXECUTION_ENABLED`) -> `refunds` + reconciliation (`SOURCE CONNECTED`, `NOT TESTED`).
- **CMS Publishing**: Blog Manager draft/revision -> publish -> `blog_posts` + `blog_post_revisions` -> `/api/v1/news/ticker` & `/api/v1/news` (`SOURCE CONNECTED`, `NOT TESTED`).

---

## 7. Prioritized Correction & Verification Plan (Phase V2 / D8.2)
1. **High**: Configure `frontend/vercel.json` destination or `VITE_API_BASE_URL` for staging/Vercel deployment; verify deployed commit parity.
2. **Medium**: In `DashboardShell.jsx`, visually badge/disable locked sidebar links when `mustChangePassword === true`, and align `LoginForm.jsx` to redirect `blog_manager` directly to `/blog-manager/security` on first login.
3. **Medium**: Decide whether Landing Contact Form (`ContactSection.jsx` / `Footer.jsx`) should submit to a backend inquiry endpoint or display direct contact channels only.
4. **Low**: Archive or remove orphaned `frontend/src/pages/public/HomePage.jsx` after confirming no test imports it.
5. **Prerequisites for V2**: Take `aminoweb` backup -> apply migrations `021` & `022` -> run frontend `lint`, `build`, `vitest`, backend unit tests, and 5-role browser E2E verification.
