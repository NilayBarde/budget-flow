import { Router, type Response } from 'express';
import { supabase } from '../db/supabase.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  CashSettlementNotFoundError,
  getSettlementSuggestions,
  linkVenmoSettlement,
  loadIgnoredSenders,
  loadPaybacksToMatch,
  loadRepaymentsForTransaction,
  loadUnreviewedVenmoPayments,
  loadUnsettledSplits,
  previewCashSettlement,
  previewVenmoSettlement,
  recordCashSettlement,
  removeCashSettlement,
  setSenderIgnored,
  setVenmoPaymentDismissed,
  unlinkVenmoSettlement,
  VenmoSettlementValidationError,
  VenmoTransactionNotFoundError,
  type OwedToPayer,
} from '../services/venmo-settlement-reconciliation.js';
import type { LinkAllocation } from '../services/venmo-settlement-plan.js';

const router = Router();

/**
 * Answers a known failure (missing record → 404, invalid request → 400) and reports whether it
 * did. Anything else, such as a database error, is left for the global 500.
 */
const sendSettlementError = (res: Response, error: unknown): boolean => {
  if (error instanceof VenmoTransactionNotFoundError || error instanceof CashSettlementNotFoundError) {
    res.status(404).json({ message: error.message });
    return true;
  }
  if (error instanceof VenmoSettlementValidationError) {
    res.status(400).json({ message: error.message });
    return true;
  }
  return false;
};

/** Runs `work`, answering known settlement errors; anything else goes to the global handler. */
const withSettlementErrors = async (res: Response, work: () => Promise<void>): Promise<void> => {
  try {
    await work();
  } catch (error) {
    if (sendSettlementError(res, error)) return;
    throw error;
  }
};

/** Reads `allocations` from a body, or answers 400 and returns null. */
const parseAllocations = (res: Response, body: unknown): LinkAllocation[] | null => {
  const { allocations } = (body ?? {}) as { allocations?: unknown };
  const valid =
    Array.isArray(allocations) &&
    allocations.length > 0 &&
    allocations.every(
      (a) =>
        a &&
        typeof a.splitId === 'string' &&
        typeof a.amount === 'number' &&
        Number.isFinite(a.amount) &&
        (a.stillOwesRest === undefined || typeof a.stillOwesRest === 'boolean'),
    );
  if (!valid) {
    res.status(400).json({ message: 'allocations must be a list of { splitId, amount, stillOwesRest? }' });
    return null;
  }
  return allocations as LinkAllocation[];
};

/** Reads an optional `owed` ({ amount, categoryId }) from a body, or answers 400 and returns false. */
const parseOwed = (res: Response, body: unknown): OwedToPayer | undefined | false => {
  const { owed } = (body ?? {}) as { owed?: unknown };
  if (owed === undefined || owed === null) return undefined;
  const o = owed as { amount?: unknown; categoryId?: unknown };
  if (typeof o.amount !== 'number' || !Number.isFinite(o.amount) || o.amount < 0 || (o.categoryId !== null && o.categoryId !== undefined && typeof o.categoryId !== 'string')) {
    res.status(400).json({ message: 'owed must be { amount, categoryId }' });
    return false;
  }
  return { amount: o.amount, categoryId: (o.categoryId as string | undefined) ?? null };
};

// Pending settlements, with the parent transaction's description for display.
router.get(
  '/pending',
  asyncHandler(async (_req, res) => {
    const unsettled = await loadUnsettledSplits();
    if (unsettled.length === 0) return res.json([]);

    const transactionIds = [...new Set(unsettled.map((s) => s.transactionId))];
    const { data, error } = await supabase
      .from('transactions')
      .select('id, merchant_display_name, merchant_name')
      .in('id', transactionIds);
    if (error) throw error;
    const descriptionById = new Map(
      ((data ?? []) as { id: string; merchant_display_name: string | null; merchant_name: string }[]).map((t) => [
        t.id,
        t.merchant_display_name || t.merchant_name,
      ]),
    );

    res.json(
      unsettled.map((s) => ({
        splitId: s.splitId,
        transactionId: s.transactionId,
        description: descriptionById.get(s.transactionId) ?? '',
        splitDescription: s.splitDescription,
        date: s.date,
        remainingAmount: s.remainingAmount,
      })),
    );
  }),
);

// Paybacks to match, each with its best guess (and whether it is safe to confirm in one tap).
router.get(
  '/inbox',
  asyncHandler(async (_req, res) => {
    res.json(await loadPaybacksToMatch());
  }),
);

// Senders whose payments never need matching (an HSA payout, fantasy league winnings).
router.get(
  '/ignored-senders',
  asyncHandler(async (_req, res) => {
    res.json(await loadIgnoredSenders());
  }),
);

router.post(
  '/ignored-senders',
  asyncHandler(async (req, res) => {
    const { sender, ignored = true } = (req.body ?? {}) as { sender?: unknown; ignored?: unknown };
    if (typeof sender !== 'string' || typeof ignored !== 'boolean') {
      return res.status(400).json({ message: 'sender (string) and ignored (boolean) are required' });
    }
    await withSettlementErrors(res, async () => {
      res.json(await setSenderIgnored(sender, ignored));
    });
  }),
);

// Incoming Venmo payments that might repay a split and have not been linked or dismissed.
router.get(
  '/unreviewed',
  asyncHandler(async (_req, res) => {
    res.json(await loadUnreviewedVenmoPayments());
  }),
);

// Every repayment (Venmo and cash) recorded against a purchase's splits.
router.get(
  '/transactions/:transactionId/repayments',
  asyncHandler(async (req, res) => {
    res.json(await loadRepaymentsForTransaction(req.params.transactionId));
  }),
);

router.post(
  '/cash/preview',
  asyncHandler(async (req, res) => {
    const allocations = parseAllocations(res, req.body);
    if (!allocations) return;
    if (allocations.length !== 1) return res.status(400).json({ message: 'A cash repayment is for one split' });
    await withSettlementErrors(res, async () => {
      res.json(await previewCashSettlement(allocations[0]));
    });
  }),
);

router.post(
  '/cash',
  asyncHandler(async (req, res) => {
    const allocations = parseAllocations(res, req.body);
    if (!allocations) return;
    if (allocations.length !== 1) return res.status(400).json({ message: 'A cash repayment is for one split' });
    await withSettlementErrors(res, async () => {
      res.status(201).json(await recordCashSettlement(allocations[0]));
    });
  }),
);

router.delete(
  '/cash/:settlementId',
  asyncHandler(async (req, res) => {
    await withSettlementErrors(res, async () => {
      await removeCashSettlement(req.params.settlementId);
      res.status(204).send();
    });
  }),
);

router.get(
  '/:venmoTransactionId/suggestions',
  asyncHandler(async (req, res) => {
    await withSettlementErrors(res, async () => {
      res.json(await getSettlementSuggestions(req.params.venmoTransactionId));
    });
  }),
);

router.post(
  '/:venmoTransactionId/preview',
  asyncHandler(async (req, res) => {
    const allocations = parseAllocations(res, req.body);
    if (!allocations) return;
    const owed = parseOwed(res, req.body);
    if (owed === false) return;
    await withSettlementErrors(res, async () => {
      res.json(await previewVenmoSettlement(req.params.venmoTransactionId, allocations, owed));
    });
  }),
);

router.post(
  '/:venmoTransactionId/link',
  asyncHandler(async (req, res) => {
    const allocations = parseAllocations(res, req.body);
    if (!allocations) return;
    const owed = parseOwed(res, req.body);
    if (owed === false) return;
    await withSettlementErrors(res, async () => {
      res.json(await linkVenmoSettlement(req.params.venmoTransactionId, allocations, owed));
    });
  }),
);

router.post(
  '/:venmoTransactionId/dismiss',
  asyncHandler(async (req, res) => {
    await withSettlementErrors(res, async () => {
      await setVenmoPaymentDismissed(req.params.venmoTransactionId, true);
      res.status(204).send();
    });
  }),
);

router.delete(
  '/:venmoTransactionId/dismiss',
  asyncHandler(async (req, res) => {
    await withSettlementErrors(res, async () => {
      await setVenmoPaymentDismissed(req.params.venmoTransactionId, false);
      res.status(204).send();
    });
  }),
);

router.delete(
  '/:venmoTransactionId',
  asyncHandler(async (req, res) => {
    await withSettlementErrors(res, async () => {
      await unlinkVenmoSettlement(req.params.venmoTransactionId);
      res.status(204).send();
    });
  }),
);

export default router;
