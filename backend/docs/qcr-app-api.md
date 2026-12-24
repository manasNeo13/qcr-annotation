# QCR App Product Data API

Product-data endpoints that serve the **neo_QA** app from the **qcr-annotation** backend.
Login stays in the neo_QA backend; the data comes from here. The two backends use **different
MongoDB databases**, matched by the ids neo_QA stores (`store_id`, `user_id`).

- Base path: `<host><BASE_PATH>/api/qcr-app` (e.g. `https://neophyte.ril.com/qcr/api/qcr-app`)
- Auth: `Authorization: Bearer <neo_QA access token>` (HS256, shared secret)
- Data only — no images, no signed URLs, no tester count, no SOH

---

## Architecture

| Concern | Where it lives |
| --- | --- |
| Login, token issue + renewal | neo_QA backend (`/auth/web-login`, `/auth/login`, `/auth/refresh`) |
| Product data | qcr-annotation backend (this API), its own MongoDB |
| Store / user identity | neo_QA Mongo `_id`s, stored on `session_results` as `store_id` / `user_id` |

The app logs in against neo_QA, gets an access token, and sends that same token here. This backend
only **verifies** the token — it never issues one. Data is scoped to the user in the token, so a
user can only read their own captures.

---

## Authentication

- The token is a neo_QA access token, signed HS256 with its `ACCESS_TOKEN_SECRET`.
- This backend verifies it with `QCR_APP_TOKEN_SECRET` (must equal the neo_QA secret).
- Token claims used: `userId` (user Mongo `_id`, 24-hex). `email` / `category` are read but not used
  for access decisions.
- The **user is taken from the token**, never from the query. `storeId` is trusted from the request
  (this DB has no `user_config` to check store ownership against).

Responses:

| Case | Status | Body |
| --- | --- | --- |
| Valid token | `200` | the payload below |
| No / malformed `Authorization` | `401` | `{ "message": "No access token provided" }` |
| Expired token | `401` | `{ "message": "Access token expired", "code": "TOKEN_EXPIRED" }` |
| Wrong secret / tampered | `401` | `{ "message": "Invalid access token" }` |
| Bad `storeId` or date | `400` | `{ "message": "...", "errors": { "<field>": "..." } }` |
| Backend without Mongo | `501` | `{ "message": "QCR app data needs the Mongo data source" }` |

On `TOKEN_EXPIRED`, the app renews via the neo_QA `/auth/refresh` and retries — the same flow it
already uses against neo_QA.

---

## Endpoints

### GET /api/qcr-app/products

The product list for a store and day range.

Query params:

| Param | Required | Notes |
| --- | --- | --- |
| `storeId` | yes | neo_QA store `_id` (24-hex) |
| `from` | yes | IST day, `YYYY-MM-DD` |
| `to` | no | IST day; defaults to `from`. Max range 31 days |
| `page` | no | default `1` |
| `pageSize` | no | default `10`, max `100` |

Response:

```json
{
  "items": [
    {
      "id": "6b2b97fd76127c41e50d7ad2",
      "ean": "4901499350309",
      "mrp": 167.34,
      "price": 167.34,
      "batch": "WK042",
      "mfgDate": "2026-09-01",
      "expiryDate": "2030-02-28",
      "qty": 0,
      "status": "ok",
      "capturedAt": "2026-12-23T09:44:29.974Z",
      "userId": "691ed89622c6c0b5bb435594"
    }
  ],
  "total": 7,
  "page": 1,
  "pageSize": 10,
  "captureCount": 7
}
```

Rows are sorted newest first. `total` is the full row count, so the app can stop paging without
waiting for an empty page. No match → `{ "items": [], "total": 0, ..., "captureCount": 0 }`.

### GET /api/qcr-app/count

The day's capture count (header/card number).

Query params: `storeId` (required), `from` (required), `to` (optional).

```json
{ "captureCount": 7, "total": 7 }
```

---

## Data fields

| Field | Type | Meaning / source |
| --- | --- | --- |
| `id` | string | `session_results._id` |
| `ean` | string | product EAN (`""` if none) |
| `mrp` | number \| null | MRP, numeric |
| `price` | number \| null | same as `mrp` (no separate selling price in QCR data) |
| `batch` | string \| null | batch number |
| `mfgDate` | string \| null | `YYYY-MM-DD` |
| `expiryDate` | string \| null | `YYYY-MM-DD` |
| `qty` | integer | unit count; `0` when missing |
| `status` | string | `ok` \| `near_expiry` \| `expired` (same rule as the main QCR app) |
| `capturedAt` | string | ISO UTC timestamp |
| `userId` | string \| null | the user who took the photo |

Values are resolved per row as **dashboard edit → SDK edit → predicted** (dashboard wins).
Recaptures (`is_recapture: true`) are excluded.

**Capture count rule:** sum of `qty` over rows that have an EAN, where `qty` of 0 (or missing / not
a number) counts as 1. Matches neo_QA's `total_capture` / `qcrDailyCount`.

---

## Setup & configuration

`backend/.env`:

```
QCR_APP_TOKEN_SECRET=<the neo_QA ACCESS_TOKEN_SECRET>
```

If neo_QA never set `ACCESS_TOKEN_SECRET`, it signs with its hardcoded fallback
`your-access-token-secret-key-change-in-production`, so set that same value here. If neo_QA
production sets a real secret (e.g. in Azure app settings), use that value instead — no code change.

Code:

| File | Role |
| --- | --- |
| `src/routes/qcrApp.js` | the two routes + query validation |
| `src/middleware/appAuth.js` | `requireAppToken` — verifies the neo_QA token |
| `src/repos/mongo.js` | `qcrAppProducts()` / `mongoRepo.qcrApp.products` — the query |
| `src/server.js` | mounts `base.use('/api/qcr-app', qcrAppRouter)` |

An index `session_results { store_id: 1, created_at: -1 }` backs the lookup.

The backend runs with `npm start` (no watch) — **restart it** for changes to take effect.

---

## Testing

Verified read-only against the neo_QA MongoDB:

- Valid token for a real user → correct rows, `captureCount` matches an independent count.
- No token / expired / wrong-secret / non-Bearer → the `401`s above (expired carries
  `code: TOKEN_EXPIRED`).
- A token for a different user returns 0 rows for another user's store data — a user cannot read
  another user's captures.

Live end-to-end check (not yet run): start the neo_QA backend, log in through its real login
endpoint to obtain a genuine token, then call these routes with it. Both sides share the HS256
secret, so it is expected to pass.

---

## Open issues

- **Weak shared secret.** If neo_QA production also uses the hardcoded default, anyone who knows that
  string can forge tokens for both backends. Confirm whether Azure sets a real `ACCESS_TOKEN_SECRET`
  and, if so, mirror it in `QCR_APP_TOKEN_SECRET`.
- **No store-ownership check.** `storeId` is trusted as sent (no `user_config` in this DB). Data is
  still limited to the token's user.
- **Sparse ids in this DB.** In the qcr-annotation DB only a few `session_results` rows carry
  `store_id` / `user_id` so far; the data dump must fill these for older captures to be queryable by
  store/user. (The neo_QA DB is well populated.)
- **Messy quantities.** Some app-edited `qty` values (e.g. `",2"`, `"*4"`, `"-1"`) currently count as
  1. Decide whether to clean these.
