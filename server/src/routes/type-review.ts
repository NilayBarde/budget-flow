import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { confirmTransactionType, loadTypeReviewQueue } from '../services/type-review.js';

const router = Router();

// Transactions whose type is worth a second look (see services/type-review.ts)
router.get('/', asyncHandler(async (_req, res) => {
  res.json(await loadTypeReviewQueue());
}));

// "Looks right": keep the type and stop flagging it
router.post('/:id/confirm', asyncHandler(async (req, res) => {
  const found = await confirmTransactionType(req.params.id);
  if (!found) {
    res.status(404).json({ message: 'Transaction not found' });
    return;
  }
  res.json({ ok: true });
}));

export default router;
