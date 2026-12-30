# AminoWeb — Blog & News CMS Architecture (Phase 6.2)

## 1. Overview
The Blog & News CMS extends the existing AminoWeb Express/MySQL backend (`D:\Ecommerce\AminoWeb-Backup\backend`) with editorial publishing, structured JSON content validation, revision snapshotting, controlled-public media storage, and landing-page news placement for **Green Hour Energy**.

## 2. Database Schema & Migrations
- `018_blog_manager_role.sql` (prepared in Phase 6.1, not yet applied to `aminoweb`): extends `users.role` ENUM with `'blog_manager'`.
- `019_blog_news_cms.sql` (prepared in Phase 6.2, not yet applied to `aminoweb`):
  - `blog_categories`: independent editorial categories (`id`, `name`, `slug`, `description`, `is_active`, `sort_order`, `created_by`, timestamps).
  - `blog_media`: editorial cover & inline image metadata (`id`, `object_key`, `original_filename`, `mime_type`, `size_bytes`, `width`, `height`, `alt_text`, `caption`, `image_credit`, `uploaded_by`, `deleted_at`, `deleted_by`).
  - `blog_posts`: article identity, `content_type` (`news` | `blog` | `announcement`), `status` (`draft` | `published` | `unpublished` | `archived` | `deleted`), pointers `draft_revision_id` and `published_revision_id`, landing placement flags (`show_on_landing`, `is_trending`, `is_featured`, `is_pinned`, `landing_priority`), `first_published_at`, `published_at`, optimistic `version`, and soft-delete fields.
  - `blog_post_revisions`: immutable published snapshots (`is_published_snapshot = TRUE`) and editable working drafts (`is_published_snapshot = FALSE`) with `structured_content` (JSON), `word_count`, `reading_time_minutes`, SEO fields, and source attribution.
  - `blog_post_revision_media`: normalized `(revision_id, media_id, usage_role)` join table used for media deletion protection and public media eligibility checks.
  - `blog_tags` & `blog_post_tags`: normalized article tags.
  - `blog_post_events`: append-only audit trail protected by `BEFORE UPDATE` and `BEFORE DELETE` immutability triggers (`trg_bpe_immutable_update`, `trg_bpe_immutable_delete`).

## 3. Article State Transitions & Revision Workflow
- **States**: `draft` -> `published` -> `unpublished` | `archived` | `deleted`.
- **Working Draft vs Live Revision**:
  - Creating an article creates Revision #1 (`is_published_snapshot = FALSE`) and sets `draft_revision_id`.
  - Publishing validates all publication prerequisites (title, active category, summary, non-empty body, featured image with alt text, author display name, valid media), marks the draft revision `is_published_snapshot = TRUE`, and atomically sets `published_revision_id = draft_revision_id` and `status = 'published'`.
  - Editing an already-published article clones/creates a new working draft revision (`revision_number + 1`) and updates `draft_revision_id`, leaving `published_revision_id` untouched until the manager explicitly publishes the update.
  - `first_published_at` and `published_at` are preserved across subsequent revision updates.
  - `slug` is locked once `first_published_at` is set.
  - Restoring a `deleted` or `archived` article always returns it to `status = 'draft'` with `published_revision_id = NULL` (never auto-published).
  - Optimistic concurrency: `PATCH` and placement updates require `version`, returning `409 stale_post_version` on concurrent edits.

## 4. Structured Content Document Schema (`blog-content.schema.js`)
- Root format: `{ "type": "doc", "content": [...] }` (TipTap/ProseMirror-compatible JSON).
- Allowed nodes: `paragraph`, `heading` (`level` 1–4), `bulletList`, `orderedList`, `listItem`, `blockquote`, `image` (`attrs: { mediaId, alt, caption? }`), `table`, `tableRow`, `tableHeader`, `tableCell`, `horizontalRule`, `text`.
- Allowed marks: `bold`, `italic`, `underline`, `link` (`http://`, `https://`, or safe relative `/...`; `target="_blank"`, `rel="noopener noreferrer nofollow"`).
- Limits: 120,000 bytes max JSON, depth <= 12, nodes <= 2,000.
- `wordCount` and `readingTimeMinutes` (`ceil(wordCount / 200)`) are computed server-side.

## 5. Authorization & Media Security
- **Blog Manager APIs (`/api/v1/blog-manager/*`)**: `requireAuth`, `requireRole('blog_manager')`, `requirePasswordChanged`.
- **Super Admin Oversight (`/api/v1/admin/blog/*`)**: `requireAuth`, `requireRole('admin')`.
- **Public APIs (`/api/v1/news/*`, `/api/v1/blog/*`, `/api/v1/content/*`)**: unauthenticated read-only, `Cache-Control: no-store`.
- **Media Storage**: `blog_media` policy under `controlled-public/blog-media/{uploaderId}/{uuid}.{ext}` (max 2 MB, JPEG/PNG/WebP, `sharp` full pixel decode, animated images rejected). Public access via `/api/v1/content/media/:id/content` is granted only when `deleted_at IS NULL` and the media is referenced by a `published`, non-deleted post's `published_revision_id`. Media referenced by any revision cannot be deleted (`409 media_in_use`).

## 6. Landing News Eligibility (`GET /api/v1/news/ticker`)
- **Trending**: `status = 'published'`, `deleted_at IS NULL`, `show_on_landing = TRUE`, `is_trending = TRUE`, ordered by `is_pinned DESC, landing_priority DESC, published_at DESC`.
- **Latest**: `status = 'published'`, `deleted_at IS NULL`, `show_on_landing = TRUE`, `is_trending = FALSE`, `published_at >= NOW - 7 days`, ordered by `is_pinned DESC, published_at DESC`.
- Duplicate headlines between `trending` and `latest` are prevented by `is_trending = FALSE` on `latest`.

## 7. Known Limitations (Deferred to Phase 6.3–6.5)
- Migrations `018` and `019` are not yet applied to `aminoweb`.
- Frontend CMS editor, public news/blog pages, and landing Today's Top News integration are scheduled for Phases 6.3–6.4.
- Test execution, lint, production build, and live MySQL verification are deferred to Phase 6.5.

## 8. Phase 6.3 Frontend CMS Architecture & Alignment Updates
- **Migration `020_blog_revision_snapshots.sql`** (prepared, not yet applied): adds `tags_json` and `featured_image_snapshot` to `blog_post_revisions` so draft tag edits and media metadata edits do not retroactively mutate already-published revisions; `getPublicLandingTicker` latest news query also orders by `is_pinned DESC, landing_priority DESC, published_at DESC`.
- **Frontend Routes**:
  - Blog Manager (`/blog-manager/*`): `/dashboard`, `/posts`, `/posts/new`, `/posts/:id/edit`, `/posts/:id/preview`, `/posts/:id/history`, `/drafts`, `/published`, `/trending`, `/landing-news`, `/categories`, `/media`, `/activity`, `/security`.
  - Super Admin Oversight (`/admin/blog/*`): `/posts`, `/posts/:id/preview`, `/posts/:id/history`, `/landing-news`, `/activity`.
- **Rich Text Editor (`BlogRichTextEditor.jsx`)**: Built on `@tiptap/react` + `StarterKit` (headings 1–4, no `codeBlock`/`code`/`strike`) + `Underline` + `Link` (`http://`, `https://`, or safe relative `/...`) + `Table` + custom `BlogImage` node (`mediaId`, `alt`, `caption`). Disallowed HTML/scripts/iframes are stripped by ProseMirror schema validation and rejected server-side by `blog-content.schema.js`.
- **TanStack Query Invalidation**: Centralized `blogKeys` factory in `src/api/blogManager.js`; all mutations invalidate `['blog-cms']` (and update `blogKeys.post` cache directly where appropriate).
- **Reusable Phase 6.4 Components**: `ArticleContentRenderer.jsx`, `ArticleHeader.jsx`, `ArticleCard`, and `LandingNewsPreviewPanel` in `src/components/blog/`.
- **Responsive Design**: Scoped `src/styles/blog-cms.css` using CSS Grid (`minmax(0, 1fr)`), `clamp()`, single-column editor fallback below `1024px`, and contained table horizontal scrolling via `DataTable`.

## 9. Phase 6.4 Public Editorial & Landing Integration
- **Landing Hero & News Panel**: [Hero.css](file:///D:/Ecommerce/AminoWeb-Backup/frontend/src/styles/landing/Hero.css) and [CinematicScene.css](file:///D:/Ecommerce/AminoWeb-Backup/frontend/src/styles/landing/CinematicScene.css) use CSS Grid (`minmax(0, 3fr) minmax(300px, 1fr)`, `gap: clamp(20px, 2vw, 32px)`) on desktop and stack Hero first / News second below `1024px`.
- **Dynamic Ticker**: [HeroNewsCard.jsx](file:///D:/Ecommerce/AminoWeb-Backup/frontend/src/components/landing/HeroNewsCard.jsx) queries `GET /api/v1/news/ticker` via TanStack Query (`refetchInterval: 30_000`, `refetchOnWindowFocus: true`), separates `TRENDING NEWS` and `LATEST NEWS`, opens articles in a new tab (`target="_blank" rel="noopener noreferrer"`), and pauses scroll on hover, focus, touch, reduced motion, or manual toggle.
- **Public Routes**: `/news`, `/news/:slug`, `/blog`, `/blog/:slug` using `/api/v1/content/media/:id/content` for public images.
- **SEO & SPA Limitation**: Client-side `<title>`, `<meta name="description">`, canonical `<link>`, Open Graph tags, and JSON-LD (`NewsArticle`/`BlogPosting`) are injected dynamically in `PublicArticleDetailPage.jsx`. Because this is a Vite SPA, social crawlers that do not execute JavaScript will only see static `index.html` metadata unless a reverse proxy / prerender route is configured on VPS deployment.
