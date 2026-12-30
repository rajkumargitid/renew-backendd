# Phase D9.1.1 — Homepage Advertisement Banners API Contract (For D9.1.2 & D9.1.3)

## 1. Super Admin Endpoints (`requireAuth` + `requireRole('admin')`)

| Method | Endpoint | Purpose | Request Body / Params |
|---|---|---|---|
| `GET` | `/api/v1/admin/banners` | Paginated banner list | Query: `page` (1+), `pageSize` (1–50, default 20), `status` (`all` \| `active` \| `inactive`) |
| `POST` | `/api/v1/admin/banners` | Upload 1–5 banner images | `multipart/form-data`: `file` or `files` (JPEG/PNG/WebP, max 10 MB each, 32 MB total), optional `title`, `altText`, `targetUrl`, `isActive` (`'true'`/`'false'`, default `false`) |
| `GET` | `/api/v1/admin/banners/:id` | Single banner metadata | Path `:id` |
| `PATCH` | `/api/v1/admin/banners/:id` | Update metadata | JSON: `{ title?, altText?, targetUrl?, sortOrder? }` |
| `POST` | `/api/v1/admin/banners/:id/image` | Replace banner image | `multipart/form-data`: `file` (JPEG/PNG/WebP, max 10 MB) |
| `POST` | `/api/v1/admin/banners/:id/activate` | Activate banner (max 10 active) | — |
| `POST` | `/api/v1/admin/banners/:id/deactivate` | Deactivate banner | — |
| `PATCH` | `/api/v1/admin/banners/reorder` | Atomic display reorder | JSON: `{ bannerIds: number[] }` (1–200 unique existing IDs) |
| `GET` | `/api/v1/admin/banners/:id/preview` | Authorized image preview (active or inactive) | Query `?v=<version>` |
| `DELETE` | `/api/v1/admin/banners/:id` | Soft-delete banner & clean up assets | Path `:id` |

### Admin List Response (`200`)
```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": 1,
        "title": "Summer Solar Promo",
        "altText": "Summer Solar Promo",
        "targetUrl": "/products?category=solar-panels",
        "originalFilename": "hero-1.png",
        "mimeType": "image/png",
        "optimizedMimeType": "image/webp",
        "originalSizeBytes": 2450000,
        "optimizedSizeBytes": 182400,
        "originalWidth": 2880,
        "originalHeight": 900,
        "optimizedWidth": 2880,
        "optimizedHeight": 900,
        "version": "a1b2c3d4e5f6",
        "isActive": false,
        "sortOrder": 1,
        "previewUrl": "/api/v1/admin/banners/1/preview?v=a1b2c3d4e5f6",
        "publicImageUrl": null,
        "createdBy": 1,
        "updatedBy": 1,
        "createdAt": "...",
        "updatedAt": "..."
      }
    ],
    "activeCount": 0,
    "maxActiveBanners": 10,
    "pagination": { "page": 1, "pageSize": 20, "total": 1, "totalPages": 1 }
  }
}
```

## 2. Public Endpoints (Unauthenticated)

| Method | Endpoint | Purpose | Caching |
|---|---|---|---|
| `GET` | `/api/v1/banners/landing` | Active non-deleted banners (max 10, ordered by `sortOrder ASC, id ASC`) | `public, max-age=30, stale-while-revalidate=60` |
| `GET` | `/api/v1/banners/:id/image` | Serve active banner WebP image | `public, max-age=31536000, immutable` when `?v=` is present |

### Public Landing Response (`200`)
```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": 1,
        "title": "Summer Solar Promo",
        "imageUrl": "/api/v1/banners/1/image?v=a1b2c3d4e5f6",
        "altText": "Summer Solar Promo",
        "width": 2880,
        "height": 900,
        "targetUrl": "/products?category=solar-panels",
        "sortOrder": 1,
        "version": "a1b2c3d4e5f6"
      }
    ]
  }
}
```

## 3. Controlled Error Codes
- `401` `unauthenticated` / `403` `forbidden` — Non-admin access to `/api/v1/admin/banners*`
- `404` `banner_not_found` — Missing, deleted, or inactive banner on public image endpoint
- `409` `MAX_ACTIVE_BANNERS_REACHED` — `"Maximum 10 active banners allowed. Deactivate an existing banner before activating another."`
- `413` `file_too_large` — Source image exceeds 10 MB or multi-upload exceeds 32 MB
- `422` `missing_file` / `empty_file` / `unsupported_image_format` / `corrupted_image` / `invalid_image_payload` / `animated_image_not_supported` / `invalid_reorder_ids` / `validation_error` (e.g. `javascript:` or `data:` redirect URL)
- `503` `storage_unavailable` — Storage filesystem write failure
