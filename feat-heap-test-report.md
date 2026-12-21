# `feat/heap` branch: load, memory and risk report

**Date:** 2026-12-21
**Branch tested:** `upstream/feat/heap` @ `06e7375` ("fix: heap memory issue")
**Compared with:** `prod` @ `e2710ec`
**Setup:** local Node 20 server, run against the real Cosmos Mongo DB (`neo-icr`). Every test call was a read. A memory logger recorded heap use every 2 seconds.

---

## 1. Short answer

| Question | Answer |
|---|---|
| Does `06e7375` fix the memory problem? | **No.** The memory curve matches `prod` exactly (table in section 3). The commit fixes something else: the GRN upload and backfill cache clearing never ran. |
| Is there a real memory risk? | **Yes.** It comes from the 1-minute result cache (`memo` in `mongo.js`). Old results are never thrown away. They stay in memory until 100 entries pile up or someone saves. One CSV export result takes about 20-40 MB of heap. |
| Can the branch be shipped as it is? | **No.** The **frontend build fails** (12 type errors). Two merges dropped code from both sides. Section 4 lists what was lost. |

---

## 2. What the branch contains

| Area | Files | Notes |
|---|---|---|
| "Heap fix" | `backend/src/repos/mongo.js` (wrapper loop at the end) | `upsertGrnData` and `backfillApprovals` live under `sessionResults`, not `documents`. The old loop wrapped functions that do not exist, so the GRN upload and backfill cache clearing never ran. The fix is **correct**, but it **does not fix memory**. |
| Confidence alerts | `services/alerts.js`, `routes/alerts.js`, `repos/mongo.js` → `alerts`, `AlertsBell.tsx`, `LiveContext.tsx` | A worker runs every 15 s and looks for edits made to fields the AI marked "green". |
| Firewall (IP allowlist) | `middleware/ipAllowlist.js`, `repos/security.js`, `routes/security.js`, `SecurityTab.tsx` | Stored in the DB and managed from the UI. If the DB fails, it lets everyone in. |
| Rate limits | `middleware/rateLimit.js` | 300 requests/min per IP for the whole API. 10 logins per 15 min per IP. |
| Security headers | `server.js` (helmet) | Content-Security-Policy (CSP), HSTS, X-Frame-Options. |

---

## 3. Load and memory results

### 3.1 Single user, every page, 3 rounds (heap branch)

| Call | Result | Time |
|---|---|---|
| `/documents/filters` | 200 | 1.4 s first call, then 8 ms (cached) |
| `/documents/dates` (60 days) | 200 | ~1.7 s |
| `/documents/stats` (30 days) | 200 | 0.2-1.5 s |
| `/documents/stats` (**all dates**) | **500** | **120 s, DB timeout** |
| `/documents/accuracy` (30 days) | 200 | 34 s first call, then 6-8 s |
| `/documents/accuracy?view=all` | **500** | **120 s, DB timeout** |
| `/alerts` | 200 | ~170 ms |
| `/live/events` | 200 | <10 ms |
| `/plots/count` (7 days) | 200 | 0.5-2.7 s |

Peak heap: **157 MB**. Afterwards it fell back to ~40 MB.

### 3.2 Ten users at once, 7 heavy pages each

| | `prod` | `feat/heap` |
|---|---|---|
| Heap at idle | 35 MB | 35 MB |
| **Peak heap** | **428 MB** | **429 MB** |
| Heap 2 min later | 84 MB | 85 MB |
| CSV export (`stats?detail=1`, 30 days) | 5.3 MB response, 8-13 s | 5.3 MB response, 10-12 s |
| List for "all dates" (`/documents` with no date) | **500 after 120 s** (5 of 5 admins) | **500 after 120 s** (5 of 5 admins) |
| Total time | 162 s | 161 s |

→ **The two branches behave the same.** The "heap fix" commit changes nothing for memory.

### 3.3 Stress test: memory capped at 512 MB (`--max-old-space-size=512`)

| Test | Result | Peak heap | Heap 2 min later |
|---|---|---|---|
| 20 CSV exports at once (60-day range) | all 200, 65-130 s each, ~6 MB each | **481 MB** (94% of the cap) | **217 MB**, never released |
| 30 CSV exports at once (90-day range) | **all 500**: the DB timed out first | 481 MB | 225 MB |

**What this shows:**
1. 20 people exporting at once nearly crashes a server with 512 MB. A few more, or a longer date range, gives **"JavaScript heap out of memory"**.
2. After the load ends, **~180 MB stays in memory**. These are old cached results that are never thrown away (see 5.1).
3. Under heavy load the **DB fails before memory does**: Cosmos stops queries at 120 s.

> Note: these stress tests hit the shared DB for about 2 min each. The live site may have been slow for those few minutes.

---

## 4. Blockers: code lost in merges

Merges `a783566`, `3691523` and `a9548f2` dropped code from **both** sides:

| Lost | Where | Effect |
|---|---|---|
| `ensureIndexes()` call in `init()` | `backend/src/repos/mongo.js` ~L1463 | Indexes are no longer checked at startup. The live DB still has them, but a new or empty DB would have slow lists. |
| `warmDaily()` call in `init()` | same | The saved daily stats are no longer built every 10 min. The stats page gets slower (each day is built when first opened). |
| `adminApi.security` block | `frontend/src/api/admin.ts` | **Frontend build fails.** `SecurityTab.tsx` calls `adminApi.security.*`, which no longer exists. |
| `<AlertsBell />` in the header | `frontend/src/components/AppLayout.tsx` | It is imported but never shown, so the alerts bell is not visible. |

`npm run build` (`tsc -b && vite build`) → **12 type errors → the Docker image will not build.**

```
src/api/admin.ts(20,42): 'AllowlistConfig' is declared but never used.
src/components/admin/SecurityTab.tsx(50,23): Property 'security' does not exist on adminApi  (x4)
src/components/admin/SecurityTab.tsx(89..109): follow-on type errors  (x4)
src/components/admin/SecurityTab.tsx(188,29): Parameter 'e' implicitly has an 'any' type.
src/components/AlertsBell.tsx(183,50): 'i' is declared but never read.
src/components/AppLayout.tsx(37,1): 'AlertsBell' is declared but never read.
```

No other `prod` code was lost: the only files that differ from `prod` are files the branch's own commits changed.

---

## 5. Risks found

### 5.1 Memory (already in prod, the likely cause of the heap crash)

| # | Risk | Where | Detail |
|---|---|---|---|
| M1 | **Result cache never throws out old entries** | `memo()` / `resultCache`, `mongo.js` ~L1212 | Each entry is valid for 60 s, but an expired entry is **not removed**. It goes only when there are more than 100 entries or someone saves. One CSV export result is about 20-40 MB of heap. 100 entries could reach 1-4 GB → crash. Measured: 180 MB still held after the load ended. |
| M2 | Whole history loaded into memory | `rebuildAccuracy`, `autoApproveEnvs`, "all dates" lists and stats, `accuracy?view=all` | `aggregate(...).toArray()` with no date limit. Today these time out at the DB (120 s). If the DB answers faster, all rows land in memory at once. |
| M3 | No cap on parallel CSV exports | `/documents/stats?detail=1` | ~25 MB of heap each. 20 at once ≈ 450 MB. |

**Suggested fixes:**
- M1: in `memo()`, delete expired entries on every call and cap the cache by total size. Do not cache `detail=1` (CSV) results.
- M3: allow 2-3 exports at a time and make the rest wait.
- Set `NODE_OPTIONS=--max-old-space-size=<about 75% of the container memory>` in the Dockerfile so Node knows its real limit.

### 5.2 Rate limit and firewall

| # | Risk | Detail |
|---|---|---|
| R1 | **Office users share one public IP** | 300 requests/min is shared by **the whole office** behind one IP. Each open page polls `/live/events` and loads lists, stats and photos, so 10-15 people can hit the limit → random "Too many requests" errors. Test: 320 fast calls → **24 blocked**. |
| R2 | Login limit is also per IP | 10 logins per 15 min for the whole office. A morning login rush plus a few typos locks everyone out for 15 min. |
| R3 | `trust proxy` = 1 | If there are 2 proxies in front (for example Azure plus nginx), all users look like one IP → R1 for everybody. |
| R4 | The firewall lets everyone in on DB failure | This is on purpose, but if the DB is down the allowlist does nothing. |
| R5 | `ipaddr.js` is not in `package.json` | It works only because Express installs it. Add it as a direct dependency. |

### 5.3 Security headers (break things only in the Docker deploy, where the backend serves the frontend)

| # | Risk | Detail |
|---|---|---|
| H1 | **Google Fonts blocked** | `index.html` loads `fonts.googleapis.com` / `fonts.gstatic.com`. The CSP allows `style-src 'self'` and `font-src 'self'` only → the Baloo 2 font does not load and the page falls back to a default font. |
| H2 | `upgrade-insecure-requests` | Helmet adds it by default. If the site is opened over plain `http://`, the browser asks for every file over https → blank page. Fine only if the site is always https. |
| H3 | HSTS with `preload` and `includeSubDomains` for 1 year | Every subdomain must use https for a year, and this is hard to undo. Drop `preload` unless the whole domain is ready. |
| H4 | `connect-src 'self'` | Breaks if `VITE_API_URL` points to another domain. |

### 5.4 Alerts feature

| # | Risk | Detail |
|---|---|---|
| A1 | **Split-team members see every client's alerts** | `scope()` returns `clientKeys: null` for members, so `alerts.list` applies no client filter. |
| A2 | No index for the worker query | It runs every 15 s with `edited: true, updated_at > X` sorted by `updated_at`. `session_results` (124k docs) only has `_id`, `metadata_id` and `env_id+request_id` indexes → a full scan 4 times a minute on Cosmos. Add `{ edited: 1, updated_at: 1 }`. |
| A3 | Change stream not supported on Cosmos | Log: `Stage $changeStream is not supported yet`. Polling still works, so this is harmless, but the message misleads. |
| A4 | Dismissing a bad id → 500 | `POST /alerts/not-an-id/dismiss` → 500 Internal server error. It should be 400. |
| A5 | The alerts collection only grows | No clean-up. Users count and skip through all alerts they have not dismissed. Add a TTL index or a time window. |
| A6 | Edits can be skipped | `updated_at > bookmark` with `limit 500`: if more than 500 edits share the same time, the ones past 500 are never checked. |
| A7 | `metadata.client` exists on only 11k of 32k docs | Older captures get no alert (they are skipped because `client`/`colors` is missing). Elsewhere the app gets the client from `environment.client_name`. |

### 5.5 DB load (already in prod)

| # | Risk | Detail |
|---|---|---|
| D1 | The "all dates" pages always fail | List, stats and accuracy (`view=all`) with no date → Cosmos timeout at 120 s → 500. Users wait 2 min and get an error. |
| D2 | The first accuracy call is slow | 34 s on a cold start, 6-10 s when warm. |

---

## 6. What works

- Server starts. The alert worker runs. There are no tick failures in the logs.
- `/alerts` returns data (3 alerts, `shipsy`, `mrp` field).
- The rate limiter works (header `ratelimit-policy: 300;w=60`, returns 429 past the limit).
- Security headers are present: CSP, HSTS, `X-Frame-Options: DENY`.
- The GRN upload and backfill cache clearing now really runs. This is the actual effect of `06e7375`.
- The backend JS syntax check passes.

---

## 7. Suggested order before merge

1. **Restore the lost code:** `adminApi.security`, `<AlertsBell />`, and `ensureIndexes()` + `warmDaily()` in `init()`. Get `npm run build` green.
2. **Real memory fix (M1):** make `memo()` drop expired entries and stop caching CSV results.
3. Raise the rate limits or count them per user (R1, R2), and confirm the proxy count (R3).
4. Allow Google Fonts in the CSP, or self-host the font (H1). Confirm the site is https-only (H2, H3).
5. Fix the alerts scope for split-team members (A1) and add the `session_results` index (A2).
6. Set `--max-old-space-size` in the Dockerfile.

---

### Test files (scratchpad)
- Memory logger: `C:\Users\ADMIN\AppData\Local\Temp\claude\s\246943554536\scratchpad\heap\memlog.mjs`
- Load scripts: `load.mjs`, `concurrent.mjs`, `stress.mjs`, `checks.mjs` (same folder)
- Raw memory logs: `heap.mem.log`, `prod.mem.log`, `stress.mem.log` (same folder)

---

## 8. After the app-side fixes (uncommitted, `backend/src/repos/mongo.js`)

**Changes:**
1. `memo()`: drops expired results on every call. Keeps at most 30 (was 100). Never keeps CSV (`detail=1`) results.
2. `exportSlot()`: at most 2 CSV exports run at once. Others wait in line.
3. `editStatsRaw`: frees the raw rows before building stats.
4. `init()`: restored `ensureIndexes()` + `warmDaily()` (lost in merge).
5. New index `session_results { edited: 1, updated_at: 1 }` for the alert worker (created on the live DB by this test run).

**Same tests, 512 MB cap:**

| Test | Before | After |
|---|---|---|
| 20 CSV exports at once: peak heap | 481 MB | **224 MB** |
| 20 CSV exports: heap after | 217 MB (stuck) | **79 MB** right away |
| 20 CSV exports: total time | 130 s | 231 s (exports queue; last one waits ~3.8 min) |
| 10 users, normal pages: peak heap | 429 MB | **≤224 MB** |
| 10 users: heap 90 s later | 85 MB | **45 MB** |
| Normal page speed | same | same |

**Trade-off:** when many people export at once, later exports wait longer. You can raise `EXPORT_SLOTS` to 3 for more speed, at the cost of more memory.
