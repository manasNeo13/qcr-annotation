
import ipaddr from 'ipaddr.js';

// ── Parse allowlist once at startup ──────────────────────────────────────
function parseAllowlist(raw) {
  if (!raw?.trim()) return null; // null = disabled (allow all)
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const list = [];
  for (const entry of entries) {
    try {
      if (entry.includes('/')) {
        list.push({ type: 'cidr', cidr: ipaddr.parseCIDR(entry) });
      } else {
        list.push({ type: 'ip', addr: ipaddr.parse(entry) });
      }
    } catch {
      console.warn(`[allowlist] Invalid entry ignored: "${entry}"`);
    }
  }
  return list.length ? list : null;
}

// ── IP check ──────────────────────────────────────────────────────────────
function isAllowed(ip, list) {
  if (!ip) return false;

  let parsed;
  try {
    parsed = ipaddr.parse(ip);
  } catch {
    return false;
  }

  // Normalize IPv4-mapped IPv6 addresses (::ffff:192.168.x.x → 192.168.x.x)
  // so that IPv4 CIDR rules match even when the socket delivers IPv6.
  if (parsed.kind() === 'ipv6' && parsed.isIPv4MappedAddress()) {
    parsed = parsed.toIPv4Address();
  }

  // Localhost is always trusted regardless of the allowlist.
  const str = parsed.toString();
  if (str === '127.0.0.1' || str === '::1') return true;

  for (const entry of list) {
    try {
      if (entry.type === 'ip') {
        if (str === entry.addr.toString()) return true;
      } else {
        // match() throws if address kind (IPv4/IPv6) differs from CIDR kind.
        if (parsed.match(entry.cidr)) return true;
      }
    } catch {
      // Kind mismatch → this entry doesn't apply to this address family.
    }
  }
  return false;
}

// ── Module-level setup (runs once) ───────────────────────────────────────
const allowlist = parseAllowlist(process.env.ALLOWED_IPS);

if (allowlist) {
  console.log(`[allowlist] IP restriction active — ${allowlist.length} entr${allowlist.length === 1 ? 'y' : 'ies'}`);
} else {
  console.warn('[allowlist] ALLOWED_IPS not set — all source IPs permitted');
}

// ── Middleware ────────────────────────────────────────────────────────────
export function ipAllowlist(req, res, next) {
  if (!allowlist) return next();                   // disabled → pass through
  if (isAllowed(req.ip, allowlist)) return next(); // IP on the list → pass through
  // Log the blocked attempt (req.ip is the real IP when trust proxy is set).
  console.warn(`[allowlist] Blocked ${req.ip} → ${req.method} ${req.path}`);
  res.status(403).json({ message: 'Access denied' });
}
