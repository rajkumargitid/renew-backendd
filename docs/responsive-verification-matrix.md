# AminoWeb — Phase R1 Responsive Verification Matrix

> Status: **Prepared for Phase 6.5 / Coordinated Browser Verification** (not yet executed).

## 1. Target Viewport & Orientation Matrix
| ID | Category | Dimensions | Orientation | Key Checks |
|---|---|---|---|---|
| VP-01 | Compact Mobile | 320 × 568 | Portrait | Zero horizontal overflow, single-col forms, modal scroll, readable 320px cards |
| VP-02 | Small Mobile | 360 × 800 | Portrait | Hero + News stacked, hamburger nav, touch targets >= 40px |
| VP-03 | Standard Mobile | 390 × 844 | Portrait | Checkout stacking, table horizontal containment, Tiptap toolbar wrap |
| VP-04 | Large Mobile | 430 × 932 | Portrait | Media grid 1-col, dialog action stacking, cart controls |
| VP-05 | Small Tablet | 600 × 960 | Portrait | 2-col summary grids, filter bar wrap, footer 2-col |
| VP-06 | Tablet Portrait | 768 × 1024 | Portrait | Collapsible sidebar drawer, stacked Hero + News, readable article column |
| VP-07 | Tablet Landscape | 1024 × 768 | Landscape | 75:25 Hero/News grid, sidebar visible, article sidebar |
| VP-08 | Small Laptop | 1280 × 800 | Landscape | Full dashboard shell, 2-col editor, charts + legends |
| VP-09 | Standard Laptop | 1366 × 768 | Landscape | Short-height modal scrolling, hero above-the-fold framing |
| VP-10 | Desktop | 1440 × 900 | Landscape | Balanced 24–32px hero/news gap, full admin/seller tables |
| VP-11 | Full HD | 1920 × 1080 | Landscape | Multi-col product grids, comfortable reading width (760px) |
| VP-12 | QHD | 2560 × 1440 | Landscape | Centered `1680px` max dashboard container, balanced outer margins |
| VP-13 | Ultrawide | 3440 × 1440 | Landscape | No stretched article text or oversized buttons |
| VP-14 | Mobile Landscape | 844 × 390 | Landscape | `100dvh` modal internal scroll, accessible submit buttons |
| VP-15 | Zoom Reflow | 1280 × 800 @ 200% | Landscape | Content reflows cleanly without horizontal page scroll |

## 2. Reconciled Route & Component Coverage (80 Routes Total: 79 Named + 1 Catch-All)
- **Public (6)**: `/`, `/subsidies`, `/news`, `/news/:slug`, `/blog`, `/blog/:slug`.
- **Buyer-Protected Shopping (5)**: `/products`, `/category/:slug` (alias -> `CatalogPage`), `/products/:slug`, `/cart`, `/checkout`.
- **Authentication (7)**: `/login`, `/register`, `/seller/login`, `/seller/register`, `/admin/login`, `/image-verifier/login`, `/blog-manager/login`.
- **Buyer Account (7)**: `/account`, `/account/profile`, `/account/orders`, `/account/wishlist`, `/account/addresses`, `/account/notifications`, `/account/security`.
- **Seller (12)**: `/seller/dashboard`, `/seller/profile`, `/seller/verification`, `/seller/categories`, `/seller/products`, `/seller/products/new`, `/seller/products/:id` (`SellerProductEditorPage`), `/seller/inventory`, `/seller/orders`, `/seller/earnings`, `/seller/notifications`, `/seller/security`.
- **Super Admin (22)**: `/admin/dashboard`, `/admin/users`, `/admin/sellers`, `/admin/products`, `/admin/products/:id`, `/admin/categories`, `/admin/category-requests`, `/admin/orders`, `/admin/reviews`, `/admin/subsidies`, `/admin/payments`, `/admin/refunds`, `/admin/audit`, `/admin/settings`, `/admin/staff`, `/admin/image-history`, `/admin/blog/posts`*, `/admin/blog/posts/:id/preview`*, `/admin/blog/posts/:id/history`*, `/admin/blog/landing-news`*, `/admin/blog/activity`*, `/admin/security`.
- **Image Verifier (6)**: `/image-verifier/dashboard`, `/image-verifier/pending`, `/image-verifier/approved`, `/image-verifier/rejected` (`ImageVerifierQueuePage`), `/image-verifier/history`, `/image-verifier/security`.
- **Blog Manager (14)* **: `/blog-manager/dashboard`, `/blog-manager/posts`, `/blog-manager/posts/new`, `/blog-manager/posts/:id/edit` (`BlogPostEditorPage`), `/blog-manager/posts/:id/preview`, `/blog-manager/posts/:id/history`, `/blog-manager/drafts`, `/blog-manager/published`, `/blog-manager/trending` (`BlogPostsListPage`), `/blog-manager/landing-news`, `/blog-manager/categories`, `/blog-manager/media`, `/blog-manager/activity`, `/blog-manager/security`.
- **Catch-All (1)**: `*` (`NotFoundPage`).

> `*` Marked CMS routes (14 Blog Manager + 5 Super Admin Blog Oversight) and live populated `/news`, `/news/:slug`, `/blog`, `/blog/:slug` data remain blocked by unapplied migrations `018`–`020`.

## 3. Mandatory Pass Criteria per Viewport
1. `document.documentElement.scrollWidth <= window.innerWidth` (no page-level horizontal overflow).
2. Zero overlapping navigation, sticky headers, or clipped controls.
3. All dialogs (`ConfirmDialog`, media picker, image inspection) fit within `100dvh - 32px` and scroll internally.
4. Tables use contained `.dash-table-wrap` scrolling; long IDs/emails wrap cleanly.
5. `prefers-reduced-motion: reduce` disables ticker/marquee and transition animations.
6. Keyboard focus (`:focus-visible`) and touch targets remain accessible across all breakpoints.
