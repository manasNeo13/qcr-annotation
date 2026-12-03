import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requirePerm } from '../middleware/permissions.js';
import { invalidateAllowlistCache } from '../middleware/ipAllowlist.js';
import { securityRepo } from '../repos/security.js';
import { parse } from '../lib/validation.js';

const router = Router();
router.use(requireAuth, requirePerm('manage_users'));

const toggleBody = z.object({ enabled: z.boolean() });
const entryBody = z.object({
  value: z.string().trim().min(1, 'Enter an IP address or CIDR range').max(50),
  label: z.string().trim().max(100).optional().default(''),
});

router.get('/allowlist', async (req, res, next) => {
  try {
    res.json(await securityRepo.getAllowlist());
  } catch (e) { next(e); }
});

router.patch('/allowlist', async (req, res, next) => {
  try {
    const { enabled } = parse(toggleBody, req.body);
    const doc = await securityRepo.setEnabled(enabled, req.user.id);
    invalidateAllowlistCache();
    res.json(doc);
  } catch (e) { next(e); }
});

router.post('/allowlist/entries', async (req, res, next) => {
  try {
    const { value, label } = parse(entryBody, req.body);
    // Server-side validation — ipaddr.js is in middleware, re-validate here via dynamic import.
    const ipaddr = (await import('ipaddr.js')).default;
    try {
      if (value.includes('/')) ipaddr.parseCIDR(value);
      else ipaddr.parse(value);
    } catch {
      return res.status(400).json({ message: `"${value}" is not a valid IP address or CIDR range` });
    }
    const doc = await securityRepo.addEntry(value, label, req.user.id);
    invalidateAllowlistCache();
    res.status(201).json(doc);
  } catch (e) { next(e); }
});

router.delete('/allowlist/entries/:id', async (req, res, next) => {
  try {
    const doc = await securityRepo.removeEntry(req.params.id, req.user.id);
    invalidateAllowlistCache();
    res.json(doc);
  } catch (e) { next(e); }
});

export default router;
