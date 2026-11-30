import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { repo } from '../repos/index.js';

const router = Router();
router.use(requireAuth);

/** GET /api/alerts?page=1&pageSize=20 → { items, total, page, pageSize } */
router.get('/', async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 20));
    const result = await repo.alerts.list(req.user, { page, pageSize });
    res.json(result);
  } catch (e) {
    next(e);
  }
});

/** POST /api/alerts/:id/dismiss → 204 */
router.post('/:id/dismiss', async (req, res, next) => {
  try {
    await repo.alerts.dismissForUser(req.params.id, String(req.user.id));
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

export default router;
