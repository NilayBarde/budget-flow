import { Router, type Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  loadPairCandidates,
  markExternalTransfer,
  pairTransactions,
  TransferPairError,
  unpairTransaction,
} from '../services/transfer-pairs.js';

const router = Router();

const handled = async (res: Response, action: () => Promise<unknown>) => {
  try {
    const result = await action();
    res.json(result ?? { ok: true });
  } catch (error) {
    if (error instanceof TransferPairError) {
      res.status(error.message === 'Transaction not found' ? 404 : 400).json({ message: error.message });
      return;
    }
    throw error;
  }
};

// Rows in other accounts that could be the other side of this transaction
router.get('/:id/candidates', asyncHandler(async (req, res) => {
  await handled(res, () => loadPairCandidates(req.params.id));
}));

// Pair with another row ({ partnerId }), or mark the other side as an account not connected
// ({ external: true })
router.post('/:id', asyncHandler(async (req, res) => {
  const { partnerId, external } = req.body ?? {};
  if (external === true) {
    await handled(res, () => markExternalTransfer(req.params.id));
    return;
  }
  if (typeof partnerId !== 'string' || !partnerId) {
    res.status(400).json({ message: 'Give partnerId, or external: true' });
    return;
  }
  await handled(res, () => pairTransactions(req.params.id, partnerId));
}));

// Unlink from the partner; both rows keep their types
router.delete('/:id', asyncHandler(async (req, res) => {
  await handled(res, () => unpairTransaction(req.params.id));
}));

export default router;
