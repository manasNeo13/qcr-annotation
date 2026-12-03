/**
 * IP allowlist middleware — DB-backed, UI-manageable.
 *
 * Config is stored in MongoDB `security` collection (_id = 'ip_allowlist').
 * When `enabled = false` (the default), all IPs pass through.
 * When `enabled = true`, only IPs/CIDRs in `entries[]` are allowed.
 *
 * The DB config is cached for 30 s (stale-while-revalidate) so there is
 * no DB hit on every request. Calling invalidateAllowlistCache() (done by
 * the security route after every write) forces the next request to reload
 * immediately.
 *
 * Fallback: if the DB is unavailable, the middleware fails open (allows all)
 * and logs a warning — a DB outage should not lock everyone out.
 *
 * Env var ALLOWED_IPS is still supported as a fallback when no DB config
 * document exists yet (e.g. first deploy before an admin visits the UI).
 *
 * Localhost (127.0.0.1 / ::1) is always allowed regardless of the config.
 */
import ipaddr from 'ipaddr.js';

// ── IP parsing helpers ────────────────────────────────────────────────────
function parseEntries(entries = []) {
  const list = [];
  for (const e of entries) {
    if (!e?.value) continue;
    try {
      if (e.value.includes('/')) {
        list.push({ type: 'cidr', cidr: ipaddr.parseCIDR(e.value) });
      } else {
        list.push({ type: 'ip', addr: ipaddr.parse(e.value) });
      }
    } catch {
      console.warn(`[allowlist] Cannot parse entry "${e.value}" — skipped`);
    }
  }
  return list;
}

/** Parse comma-separated env-var string (legacy fallback). null = not set. */
function parseEnvVar(raw) {
  if (!raw?.trim()) return null;
  return parseEntries(
    raw.split(',').map((s) => ({ value: s.trim() })).filter((e) => e.value),
  );
}

function isAllowed(ip, parsedList) {
  if (!ip || !parsedList) return false;
  let parsed;
  try { parsed = ipaddr.parse(ip); } catch { return false; }

  // Normalize ::ffff:x.x.x.x → IPv4 so IPv4 CIDR rules match dual-stack sockets.
  if (parsed.kind() === 'ipv6' && parsed.isIPv4MappedAddress()) {
    parsed = parsed.toIPv4Address();
  }

  const str = parsed.toString();
  if (str === '127.0.0.1' || str === '::1') return true; // localhost always trusted

  for (const entry of parsedList) {
    try {
      if (entry.type === 'ip'   && str === entry.addr.toString()) return true;
      if (entry.type === 'cidr' && parsed.match(entry.cidr))      return true;
    } catch { /* kind mismatch (IPv4 vs IPv6 range) → not a match */ }
  }
  return false;
}

/** Validate a single IP or CIDR string. Returns error message or null. */
export function validateIpEntry(value) {
  if (!value?.trim()) return 'Enter an IP address or CIDR range';
  try {
    if (value.includes('/')) ipaddr.parseCIDR(value);
    else ipaddr.parse(value);
    return null;
  } catch {
    return `"${value}" is not a valid IP address or CIDR range`;
  }
}

// ── DB-backed cache ───────────────────────────────────────────────────────
const CACHE_TTL = 30_000;
let cache = null;    // { enabled, parsedEntries, at }
let pending = null;  // in-flight promise (avoid thundering herd on cold start)

async function fetchFromDb() {
  try {
    const { getDb } = await import('../repos/mongo.js');
    const db = getDb();
    if (!db) return null; // DB not ready yet (early startup)
    const doc = await db.collection('security').findOne({ _id: 'ip_allowlist' });
    if (!doc) {
      // No DB config yet → check env var fallback.
      const envEntries = parseEnvVar(process.env.ALLOWED_IPS);
      return envEntries ? { enabled: true, parsedEntries: envEntries } : { enabled: false, parsedEntries: [] };
    }
    return { enabled: !!doc.enabled, parsedEntries: parseEntries(doc.entries) };
  } catch (e) {
    console.warn(`[allowlist] DB load failed — failing open: ${e.message}`);
    return null; // fail open on DB error
  }
}

async function getConfig() {
  if (cache) {
    if (Date.now() - cache.at > CACHE_TTL) {
      // Stale: serve existing cache, refresh in background.
      if (!pending) {
        pending = fetchFromDb()
          .then((cfg) => { if (cfg) cache = { ...cfg, at: Date.now() }; })
          .catch(() => null)
          .finally(() => { pending = null; });
      }
    }
    return cache;
  }
  // Cold start: must wait for the first load.
  if (!pending) {
    pending = fetchFromDb()
      .then((cfg) => { if (cfg) cache = { ...cfg, at: Date.now() }; })
      .catch(() => null)
      .finally(() => { pending = null; });
  }
  await pending;
  return cache;
}

/** Call after every DB write so the change takes effect on the next request. */
export function invalidateAllowlistCache() {
  cache = null;
}

// ── Middleware ────────────────────────────────────────────────────────────
export async function ipAllowlist(req, res, next) {
  const config = await getConfig();

  // No config loaded (DB down at startup) or allowlist disabled → allow all.
  if (!config || !config.enabled) return next();

  if (isAllowed(req.ip, config.parsedEntries)) return next();

  console.warn(`[allowlist] Blocked ${req.ip} → ${req.method} ${req.path}`);
  res.status(403).json({ message: 'Access denied' });
}
