import rateLimit from 'express-rate-limit';

const json429 = (message) => (_req, res) =>
  res.status(429).json({ message });

/**
 * Login brute-force guard: 10 attempts per 15 min per IP.
 * Timing-safe compare (password.js) means each attempt still takes ~100ms,
 * but this stops automated credential-stuffing before it gets far.
 */
export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: json429('Too many login attempts — try again in 15 minutes'),
});

/**
 * Global API guard: 300 requests per minute per IP.
 * Covers every /api/* route. Generous enough for normal use
 * (SSE is a single long-lived connection, not counted per tick),
 * tight enough to blunt scripted enumeration or scraping.
 */
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: json429('Too many requests — slow down and try again shortly'),
});
