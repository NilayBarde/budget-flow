import { Router } from 'express';
import { supabase } from '../db/supabase.js';
import { randomUUID } from 'node:crypto';
import { categorizeWithPlaid, cleanMerchantName } from '../services/categorizer.js';
import { getCategoryIdForType } from '../services/category-lookup.js';
import { getMyShareAmount, type SplitShare } from '../services/category-spend.js';
import { filterByTag } from '../services/transaction-filters.js';
import type { TransactionType } from '../services/transaction-type.js';
import { recurringUnmarkUpdate } from '../services/recurring-unmark.js';
import { fetchAllRows } from '../utils/paginate.js';
import { computeAddPersonSplit, AddSplitPersonError } from '../services/add-split-person.js';
import { loadRepaidPurchases, unlinkVenmoSettlement } from '../services/venmo-settlement-reconciliation.js';
import { clearPartner } from '../services/transfer-pairs.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const router = Router();

// Get transactions with filters
router.get('/', async (req, res) => {
  try {
    const { month, year, account_id, category_id, tag_id, search, is_recurring, transaction_type, needs_review, date } = req.query;

    // Explicit embed columns: accounts(*) would ship plaid_access_token and
    // plaid_cursor to the browser. tags embeds through the transaction_tags
    // junction in the same query, replacing a second sequential fetch.
    // Built fresh for each page of results below. Without a month or date filter this reads all
    // history, which is more than the 1000 rows Supabase returns from one request.
    const buildQuery = () => {
      let query = supabase
        .from('transactions')
        .select(`
          *,
          account:accounts(id, institution_name, account_name),
          category:categories(id, name, icon, color),
          splits:transaction_splits(id, parent_transaction_id, amount, description, is_my_share, created_at),
          tags:tags(id, name, color)
        `);

      // Filter by exact date (takes precedence over month/year)
      if (date) {
        query = query.eq('date', date);
      } else if (month && year) {
        // Filter by month and year
        const startDate = new Date(Number(year), Number(month) - 1, 1).toISOString().split('T')[0];
        const endDate = new Date(Number(year), Number(month), 0).toISOString().split('T')[0];
        query = query.gte('date', startDate).lte('date', endDate);
      }

      if (account_id) {
        query = query.eq('account_id', account_id);
      }

      if (category_id) {
        query = query.eq('category_id', category_id);
      }

      if (is_recurring === 'true') {
        query = query.eq('is_recurring', true);
      }

      // Filter by transaction type (income, expense, transfer)
      if (transaction_type) {
        query = query.eq('transaction_type', transaction_type);
      }

      // Filter by needs_review flag
      if (needs_review === 'true') {
        query = query.eq('needs_review', true);
      }

      if (search) {
        query = query.or(`merchant_name.ilike.%${search}%,merchant_display_name.ilike.%${search}%`);
      }

      return query;
    };

    // id breaks ties between rows on the same date, so paging never skips or repeats a row.
    const data = await fetchAllRows((from, to) =>
      buildQuery().order('date', { ascending: false }).order('id').range(from, to),
      { keyOf: row => row.id },
    );

    // A linked repayment is a transfer; say what it repays so it is not mistaken for one.
    const repaidBy = await loadRepaidPurchases(
      data.filter(t => (t as { is_venmo_settlement?: boolean }).is_venmo_settlement).map(t => (t as { id: string }).id),
    );
    const withRepays = data.map(t => {
      const repays = repaidBy.get((t as { id: string }).id);
      return repays ? { ...t, repays } : t;
    });

    res.json(filterByTag(withRepays, typeof tag_id === 'string' ? tag_id : undefined));
  } catch (error) {
    console.error('Error fetching transactions:', error);
    res.status(500).json({ message: 'Failed to fetch transactions' });
  }
});

// Get similar transactions list by merchant name
router.get('/similar/:merchantName', async (req, res) => {
  try {
    const { merchantName } = req.params;
    const { excludeId } = req.query;

    let query = supabase
      .from('transactions')
      .select('id, date, amount, merchant_name, merchant_display_name, category:categories(name, color)')
      .eq('merchant_name', merchantName)
      .order('date', { ascending: false });

    if (excludeId) {
      query = query.neq('id', excludeId);
    }

    const { data, error } = await query;

    if (error) throw error;
    res.json(data || []);
  } catch (error) {
    console.error('Error fetching similar transactions:', error);
    res.status(500).json({ message: 'Failed to fetch similar transactions' });
  }
});

// Get count of similar transactions by merchant name
router.get('/similar/:merchantName/count', async (req, res) => {
  try {
    const { merchantName } = req.params;
    const { excludeId } = req.query;

    let query = supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('merchant_name', merchantName);

    if (excludeId) {
      query = query.neq('id', excludeId);
    }

    const { count, error } = await query;

    if (error) throw error;
    res.json({ count: count || 0 });
  } catch (error) {
    console.error('Error fetching similar transactions count:', error);
    res.status(500).json({ message: 'Failed to fetch similar transactions count' });
  }
});

// Find duplicate transactions — only flags exact ID matches
// Matches on plaid_transaction_id or csv_reference
router.get('/duplicates', async (req, res) => {
  try {
    // All history, read in pages: one request returns at most 1000 rows, so older duplicates were missed.
    const transactions = await fetchAllRows((from, to) =>
      supabase
        .from('transactions')
        .select(`
          id,
          date,
          amount,
          merchant_name,
          merchant_display_name,
          transaction_type,
          account_id,
          import_id,
          plaid_transaction_id,
          csv_reference,
          created_at,
          account:accounts(institution_name)
        `)
        .order('date', { ascending: false })
        .order('id')
        .range(from, to),
      { keyOf: row => row.id },
    );

    // Helper: group transactions by a key field, returning groups with 2+ entries
    const groupByField = (
      txns: NonNullable<typeof transactions>,
      getKey: (t: NonNullable<typeof transactions>[number]) => string | null,
    ) => {
      const groups = new Map<string, typeof transactions>();
      for (const t of txns) {
        const key = getKey(t);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(t);
      }
      return Array.from(groups.values()).filter(g => g.length > 1);
    };

    const allTxns = transactions || [];

    // Group by plaid_transaction_id
    const plaidDuplicates = groupByField(allTxns, t => t.plaid_transaction_id);

    // Group by csv_reference (exclude those already caught by plaid ID)
    const plaidGroupedIds = new Set(plaidDuplicates.flatMap(g => g.map(t => t.id)));
    const csvRefDuplicates = groupByField(
      allTxns.filter(t => !plaidGroupedIds.has(t.id)),
      t => t.csv_reference,
    );

    const allDuplicateGroups = [...plaidDuplicates, ...csvRefDuplicates];

    const formatGroup = (group: NonNullable<typeof transactions>) => ({
      count: group.length,
      date: group[0].date,
      amount: group[0].amount,
      merchant: group[0].merchant_display_name || group[0].merchant_name,
      accountName: (group[0].account as unknown as { institution_name: string } | null)?.institution_name || 'Unknown',
      transactions: group.map(t => ({
        id: t.id,
        merchant_name: t.merchant_name,
        merchant_display_name: t.merchant_display_name,
        transaction_type: t.transaction_type,
        import_id: t.import_id,
        plaid_transaction_id: t.plaid_transaction_id,
        csv_reference: t.csv_reference,
        created_at: t.created_at,
      })),
    });

    const duplicateGroups = allDuplicateGroups.map(formatGroup);

    res.json({
      totalGroups: duplicateGroups.length,
      totalDuplicates: duplicateGroups.reduce((sum, g) => sum + g.count - 1, 0),
      groups: duplicateGroups,
    });
  } catch (error) {
    console.error('Error finding duplicates:', error);
    res.status(500).json({ message: 'Failed to find duplicates' });
  }
});

// Bulk delete transactions
router.post('/bulk/delete', async (req, res) => {
  try {
    const { transactionIds } = req.body;

    if (!transactionIds || !Array.isArray(transactionIds) || transactionIds.length === 0) {
      return res.status(400).json({ message: 'Transaction IDs array is required' });
    }

    // Delete splits first
    await supabase.from('transaction_splits').delete().in('parent_transaction_id', transactionIds);

    // Delete tags
    await supabase.from('transaction_tags').delete().in('transaction_id', transactionIds);

    // Delete transactions
    const { error } = await supabase.from('transactions').delete().in('id', transactionIds);

    if (error) throw error;
    res.json({ deleted: transactionIds.length });
  } catch (error) {
    console.error('Error bulk deleting transactions:', error);
    res.status(500).json({ message: 'Failed to bulk delete transactions' });
  }
});

// Get single transaction
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const { data, error } = await supabase
      .from('transactions')
      .select(`
        *,
        account:accounts(id, institution_name, account_name),
        category:categories(id, name, icon, color),
        splits:transaction_splits(id, parent_transaction_id, amount, description, is_my_share, created_at),
        tags:tags(id, name, color)
      `)
      .eq('id', id)
      .single();

    if (error) throw error;
    res.json(data);
  } catch (error) {
    console.error('Error fetching transaction:', error);
    res.status(500).json({ message: 'Failed to fetch transaction' });
  }
});

// Create manual transaction
router.post('/', async (req, res) => {
  try {
    const { amount, date, merchant_name, category_id, notes, transaction_type } = req.body;

    const displayName = cleanMerchantName(merchant_name);

    // Determine transaction type - default to expense for positive, income for negative
    const finalTransactionType = transaction_type || (amount < 0 ? 'income' : 'expense');

    // Get category ID if not provided (for expenses, income, and investments)
    let finalCategoryId = category_id;
    let needsReview = false;

    if (!finalCategoryId) {
      if (finalTransactionType === 'expense') {
        // Use pattern-based categorization for manual transactions (no Plaid data)
        const result = categorizeWithPlaid(merchant_name, null, null);
        const { data: category } = await supabase
          .from('categories')
          .select('id')
          .eq('name', result.categoryName)
          .single();
        finalCategoryId = category?.id || null;
        needsReview = result.needsReview;
      } else if (finalTransactionType === 'income' || finalTransactionType === 'investment') {
        // Auto-assign category based on transaction type
        finalCategoryId = await getCategoryIdForType(finalTransactionType as TransactionType);
      }
    }

    const transaction = {
      id: randomUUID(),
      account_id: null,
      plaid_transaction_id: null,
      amount,
      date,
      merchant_name,
      merchant_display_name: displayName,
      category_id: finalCategoryId,
      transaction_type: finalTransactionType,
      // Typed in by the user, or defaulted from the sign when they left it blank
      type_source: transaction_type ? 'user' : 'sign',
      is_split: false,
      is_recurring: false,
      needs_review: needsReview,
      notes,
      created_at: new Date().toISOString(),
    };

    const { data, error } = await supabase
      .from('transactions')
      .insert(transaction)
      .select()
      .single();

    if (error) throw error;
    res.json(data);
  } catch (error) {
    console.error('Error creating transaction:', error);
    res.status(500).json({ message: 'Failed to create transaction' });
  }
});

// Update transaction
router.patch('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { recurring_amount: recurringAmountOverride, ...updates } = req.body;
    const applyToAll = req.query.applyToAll === 'true';

    // Get the current transaction to know the merchant and current type
    const { data: transaction } = await supabase
      .from('transactions')
      .select('merchant_name, merchant_display_name, transaction_type, category_id, is_venmo_settlement, date, paired_transaction_id')
      .eq('id', id)
      .single();

    // A paired transfer retyped as something else is no longer one leg of a move between accounts
    if (
      transaction?.paired_transaction_id &&
      updates.transaction_type &&
      updates.transaction_type !== 'transfer'
    ) {
      await clearPartner(id, transaction.paired_transaction_id);
    }

    // A date moved by hand (a charge counted in another month) must survive later Plaid updates
    if (transaction && typeof updates.date === 'string' && updates.date !== transaction.date) {
      updates.date_manually_set = true;
    }

    // A linked Venmo payment is a transfer because it repays a split. Retyping it while still
    // linked would count the money twice (the split already leaves the others' share out), so
    // unlink it first: that puts its splits back and lets the new type stand on its own.
    if (
      transaction?.is_venmo_settlement &&
      updates.transaction_type &&
      updates.transaction_type !== transaction.transaction_type
    ) {
      await unlinkVenmoSettlement(id);
    }

    // If changing transaction_type to 'income' or 'investment' and no category_id provided,
    // auto-assign the corresponding category
    if ((updates.transaction_type === 'income' || updates.transaction_type === 'investment') && !updates.category_id) {
      const categoryId = await getCategoryIdForType(updates.transaction_type as TransactionType);
      if (categoryId) {
        updates.category_id = categoryId;
      }
    }

    // If updating category, type, or merchant display name, create/update merchant mapping
    // This ensures the app "learns" your categorization preferences
    const isCorrectingType = Boolean(updates.transaction_type) &&
      updates.transaction_type !== transaction?.transaction_type;

    if (transaction && (updates.category_id || updates.merchant_display_name || isCorrectingType)) {
      // Clear the needs_review flag since user is manually categorizing
      updates.needs_review = false;

      // Flag the type as user-set so incoming Plaid updates don't overwrite it
      if (isCorrectingType) {
        updates.type_manually_set = true;
        updates.type_source = 'user';
      }

      // Check if a mapping already exists for this merchant
      const { data: existingMapping } = await supabase
        .from('merchant_mappings')
        .select('*')
        .eq('original_name', transaction.merchant_name)
        .single();

      const displayName = updates.merchant_display_name ||
        existingMapping?.display_name ||
        transaction.merchant_display_name ||
        transaction.merchant_name;

      const categoryId = updates.category_id || existingMapping?.default_category_id || null;
      const transactionType = updates.transaction_type ||
        existingMapping?.default_transaction_type ||
        null;

      await supabase
        .from('merchant_mappings')
        .upsert({
          id: existingMapping?.id || randomUUID(),
          original_name: transaction.merchant_name,
          display_name: displayName,
          default_category_id: categoryId,
          default_transaction_type: transactionType,
        }, {
          onConflict: 'original_name',
        });

      // If applyToAll is true, update all transactions from the same merchant
      if (applyToAll && transaction.merchant_name) {
        const bulkUpdates: Record<string, unknown> = {};
        if (updates.category_id) bulkUpdates.category_id = updates.category_id;
        if (updates.merchant_display_name) bulkUpdates.merchant_display_name = updates.merchant_display_name;
        if (isCorrectingType) {
          bulkUpdates.transaction_type = updates.transaction_type;
          bulkUpdates.type_manually_set = true;
          // The other rows follow the rule this edit just saved, not a choice made on each of them
          bulkUpdates.type_source = 'rule';
        }
        bulkUpdates.needs_review = false; // Clear review flag for all matching transactions

        if (Object.keys(bulkUpdates).length > 0) {
          // Linked Venmo payments keep their settlement type and empty category; see above.
          await supabase
            .from('transactions')
            .update(bulkUpdates)
            .eq('merchant_name', transaction.merchant_name)
            .eq('is_venmo_settlement', false);
        }
      }
    }

    // ── Handle is_recurring changes ─────────────────────────────────────
    if (transaction && updates.is_recurring !== undefined) {
      const merchantName = updates.merchant_display_name || transaction.merchant_display_name || transaction.merchant_name;

      // If applyToAll, bulk-update is_recurring for all transactions from this merchant
      if (applyToAll && transaction.merchant_name) {
        await supabase
          .from('transactions')
          .update({ is_recurring: updates.is_recurring })
          .eq('merchant_name', transaction.merchant_name);
      }

      if (updates.is_recurring) {
        // Marking as recurring: upsert into recurring_transactions
        // Query all recurring transactions for this merchant to compute average MONTHLY total (split-aware)
        const { data: recurringTxns } = await supabase
          .from('transactions')
          .select('amount, date, is_split, splits:transaction_splits(amount, is_my_share)')
          .eq('merchant_name', transaction.merchant_name)
          .eq('is_recurring', true)
          .eq('transaction_type', 'expense');

        // Group transaction amounts by month, then average the monthly totals.
        // This correctly handles merchants with multiple charges per month.
        const monthlyTotals = new Map<string, number>();
        const allTxns = recurringTxns || [];
        for (const t of allTxns) {
          const txAmount = getMyShareAmount({ ...t, splits: t.splits as SplitShare[] | null });
          const monthKey = (t.date as string).slice(0, 7); // "YYYY-MM"
          monthlyTotals.set(monthKey, (monthlyTotals.get(monthKey) || 0) + txAmount);
        }

        // If no transactions found yet (single update not yet committed), use current transaction
        if (monthlyTotals.size === 0) {
          const { data: thisTx } = await supabase
            .from('transactions')
            .select('amount, date, is_split, splits:transaction_splits(amount, is_my_share)')
            .eq('id', id)
            .single();
          if (thisTx) {
            const txAmount = getMyShareAmount({ ...thisTx, splits: thisTx.splits as SplitShare[] | null });
            const monthKey = (thisTx.date as string).slice(0, 7);
            monthlyTotals.set(monthKey, txAmount);
          }
        }

        // Use manual override if provided, otherwise average monthly totals
        let avgAmount: number;
        if (recurringAmountOverride && recurringAmountOverride > 0) {
          avgAmount = recurringAmountOverride;
        } else {
          const monthTotalsArr = Array.from(monthlyTotals.values());
          avgAmount = monthTotalsArr.length > 0
            ? monthTotalsArr.reduce((a, b) => a + b, 0) / monthTotalsArr.length
            : 0;
        }

        await supabase
          .from('recurring_transactions')
          .upsert({
            merchant_display_name: merchantName,
            average_amount: avgAmount,
            frequency: 'monthly' as const,
            last_seen: new Date().toISOString().split('T')[0],
            is_active: true,
            // Explicit user intent must survive detection's stale-row sweep,
            // which only deactivates source='detected' rows.
            source: 'manual' as const,
            // Marking recurring again revives a series the user deleted.
            user_hidden: false,
          }, {
            onConflict: 'merchant_display_name',
          });
      } else {
        // Unmarking as recurring: check if any transactions for this merchant are still recurring
        const { count } = await supabase
          .from('transactions')
          .select('id', { count: 'exact', head: true })
          .eq('merchant_name', transaction.merchant_name)
          .eq('is_recurring', true)
          .neq('id', id); // exclude the current one being unmarked

        if (!count || count === 0) {
          // No more recurring transactions for this merchant. Detected series
          // are only deactivated (so detection can still find the real
          // series); manual ones are also hidden so they are not resurrected.
          const { data: row } = await supabase
            .from('recurring_transactions')
            .select('source')
            .eq('merchant_display_name', merchantName)
            .maybeSingle();
          await supabase
            .from('recurring_transactions')
            .update(recurringUnmarkUpdate(row?.source))
            .eq('merchant_display_name', merchantName);
        }
      }
    }

    const { data, error } = await supabase
      .from('transactions')
      .update(updates)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    res.json(data);
  } catch (error) {
    console.error('Error updating transaction:', error);
    res.status(500).json({ message: 'Failed to update transaction' });
  }
});

// Delete transaction
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Delete splits first
    await supabase.from('transaction_splits').delete().eq('parent_transaction_id', id);

    // Delete tags
    await supabase.from('transaction_tags').delete().eq('transaction_id', id);

    const { error } = await supabase.from('transactions').delete().eq('id', id);

    if (error) throw error;
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting transaction:', error);
    res.status(500).json({ message: 'Failed to delete transaction' });
  }
});

// Bulk split multiple transactions (must be before /:id/splits to avoid route conflict)
router.post('/bulk/splits', async (req, res) => {
  try {
    const { transactionIds, numPeople } = req.body;

    if (!transactionIds || !Array.isArray(transactionIds) || transactionIds.length === 0) {
      return res.status(400).json({ message: 'Transaction IDs array is required' });
    }

    if (!numPeople || numPeople < 2) {
      return res.status(400).json({ message: 'Number of people must be at least 2' });
    }

    // Get all selected transactions
    const { data: transactions, error: fetchError } = await supabase
      .from('transactions')
      .select('id, amount, is_split')
      .in('id', transactionIds);

    if (fetchError) throw fetchError;

    if (!transactions || transactions.length === 0) {
      return res.status(404).json({ message: 'No transactions found' });
    }

    let splitCount = 0;
    let skippedCount = 0;

    for (const tx of transactions) {
      // Skip transactions that are already split
      if (tx.is_split) {
        skippedCount++;
        continue;
      }

      const totalAmount = Math.abs(tx.amount);
      const myShare = parseFloat((totalAmount / numPeople).toFixed(2));
      const othersShare = parseFloat((totalAmount - myShare).toFixed(2));

      // Create splits
      const splitRecords = [
        {
          id: randomUUID(),
          parent_transaction_id: tx.id,
          amount: myShare,
          description: 'Your portion',
          is_my_share: true,
          created_at: new Date().toISOString(),
        },
        {
          id: randomUUID(),
          parent_transaction_id: tx.id,
          amount: othersShare,
          description: 'Others',
          is_my_share: false,
          created_at: new Date().toISOString(),
        },
      ].filter(s => s.amount > 0);

      const { error: insertError } = await supabase
        .from('transaction_splits')
        .insert(splitRecords);

      if (insertError) {
        console.error(`Failed to create splits for transaction ${tx.id}:`, insertError);
        continue;
      }

      // Mark transaction as split
      await supabase
        .from('transactions')
        .update({ is_split: true })
        .eq('id', tx.id);

      splitCount++;
    }

    res.json({ split: splitCount, skipped: skippedCount });
  } catch (error) {
    console.error('Error bulk splitting transactions:', error);
    res.status(500).json({ message: 'Failed to bulk split transactions' });
  }
});

// Create splits for a transaction
router.post('/:id/splits', async (req, res) => {
  try {
    const { id } = req.params;
    const { splits } = req.body;

    // Mark transaction as split
    await supabase
      .from('transactions')
      .update({ is_split: true })
      .eq('id', id);

    const splitRecords = splits.map((s: { amount: number; description: string; is_my_share?: boolean }) => ({
      id: randomUUID(),
      parent_transaction_id: id,
      amount: s.amount,
      description: s.description,
      is_my_share: s.is_my_share ?? true,  // Default to true if not specified
      created_at: new Date().toISOString(),
    }));

    const { data, error } = await supabase
      .from('transaction_splits')
      .insert(splitRecords)
      .select();

    if (error) throw error;
    res.json(data);
  } catch (error) {
    console.error('Error creating splits:', error);
    res.status(500).json({ message: 'Failed to create splits' });
  }
});

// Add one more person to an already-split transaction, carving their share out of the
// current user's own portion. Every other person's existing split row (and any settlement
// already linked to it) is left untouched.
router.post(
  '/:id/splits/people',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { name, amount } = req.body as { name?: string; amount?: number };

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ message: 'A name is required' });
    }
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      return res.status(400).json({ message: 'A valid amount is required' });
    }

    const { data: splits, error: splitsError } = await supabase
      .from('transaction_splits')
      .select('id, amount, is_my_share')
      .eq('parent_transaction_id', id);
    if (splitsError) throw splitsError;

    const myShareRow = (splits ?? []).find((s) => s.is_my_share);
    if (!myShareRow) {
      return res.status(400).json({ message: 'This transaction has not been split yet' });
    }

    let newMyShareAmount: number;
    try {
      newMyShareAmount = computeAddPersonSplit(myShareRow.amount, amount);
    } catch (error) {
      if (error instanceof AddSplitPersonError) return res.status(400).json({ message: error.message });
      throw error;
    }

    // Insert the new row before shrinking "my share": if the update below fails, the splits
    // temporarily sum to more than the transaction (visibly wrong, easy to retry) rather than
    // less (money silently missing from the total with no row showing where it went).
    const { data: inserted, error: insertError } = await supabase
      .from('transaction_splits')
      .insert({
        id: randomUUID(),
        parent_transaction_id: id,
        amount,
        description: name.trim(),
        is_my_share: false,
        created_at: new Date().toISOString(),
      })
      .select();
    if (insertError) throw insertError;

    const { error: updateError } = await supabase
      .from('transaction_splits')
      .update({ amount: newMyShareAmount })
      .eq('id', myShareRow.id);
    if (updateError) throw updateError;

    res.json(inserted?.[0]);
  }),
);

// Delete all splits for a transaction
router.delete('/:id/splits', async (req, res) => {
  try {
    const { id } = req.params;

    await supabase
      .from('transactions')
      .update({ is_split: false })
      .eq('id', id);

    const { error } = await supabase
      .from('transaction_splits')
      .delete()
      .eq('parent_transaction_id', id);

    if (error) throw error;
    res.status(204).send();
  } catch (error) {
    console.error('Error deleting splits:', error);
    res.status(500).json({ message: 'Failed to delete splits' });
  }
});

// Add tag to transaction
router.post('/:id/tags/:tagId', async (req, res) => {
  try {
    const { id, tagId } = req.params;

    const { error } = await supabase
      .from('transaction_tags')
      .insert({ transaction_id: id, tag_id: tagId });

    if (error) throw error;
    res.status(201).send();
  } catch (error) {
    console.error('Error adding tag:', error);
    res.status(500).json({ message: 'Failed to add tag' });
  }
});

// Bulk set the category on multiple transactions (e.g. clearing the "needs review" backlog
// a page at a time). Also clears needs_review, same as a single-transaction category edit does.
router.post('/bulk/category', async (req, res) => {
  try {
    const { transactionIds, categoryId } = req.body;

    if (!transactionIds || !Array.isArray(transactionIds) || transactionIds.length === 0) {
      return res.status(400).json({ message: 'Transaction IDs array is required' });
    }

    if (!categoryId) {
      return res.status(400).json({ message: 'Category ID is required' });
    }

    const { error } = await supabase
      .from('transactions')
      .update({ category_id: categoryId, needs_review: false })
      .in('id', transactionIds);

    if (error) throw error;
    res.json({ updated: transactionIds.length });
  } catch (error) {
    console.error('Error bulk setting category:', error);
    res.status(500).json({ message: 'Failed to bulk set category' });
  }
});

// Bulk add tag to multiple transactions
router.post('/bulk/tags', async (req, res) => {
  try {
    const { transactionIds, tagId } = req.body;

    if (!transactionIds || !Array.isArray(transactionIds) || transactionIds.length === 0) {
      return res.status(400).json({ message: 'Transaction IDs array is required' });
    }

    if (!tagId) {
      return res.status(400).json({ message: 'Tag ID is required' });
    }

    // Get existing transaction-tag pairs to avoid duplicates
    const { data: existing } = await supabase
      .from('transaction_tags')
      .select('transaction_id')
      .eq('tag_id', tagId)
      .in('transaction_id', transactionIds);

    const existingIds = new Set(existing?.map(e => e.transaction_id) || []);
    const newPairs = transactionIds
      .filter(id => !existingIds.has(id))
      .map(transactionId => ({ transaction_id: transactionId, tag_id: tagId }));

    if (newPairs.length > 0) {
      const { error } = await supabase
        .from('transaction_tags')
        .insert(newPairs);

      if (error) throw error;
    }

    res.json({ added: newPairs.length, skipped: existingIds.size });
  } catch (error) {
    console.error('Error bulk adding tags:', error);
    res.status(500).json({ message: 'Failed to bulk add tags' });
  }
});

// Bulk remove tag from multiple transactions
router.delete('/bulk/tags', async (req, res) => {
  try {
    const { transactionIds, tagId } = req.body;

    if (!transactionIds || !Array.isArray(transactionIds) || transactionIds.length === 0) {
      return res.status(400).json({ message: 'Transaction IDs array is required' });
    }

    if (!tagId) {
      return res.status(400).json({ message: 'Tag ID is required' });
    }

    const { error } = await supabase
      .from('transaction_tags')
      .delete()
      .eq('tag_id', tagId)
      .in('transaction_id', transactionIds);

    if (error) throw error;
    res.status(204).send();
  } catch (error) {
    console.error('Error bulk removing tags:', error);
    res.status(500).json({ message: 'Failed to bulk remove tags' });
  }
});

// Remove tag from transaction
router.delete('/:id/tags/:tagId', async (req, res) => {
  try {
    const { id, tagId } = req.params;

    const { error } = await supabase
      .from('transaction_tags')
      .delete()
      .eq('transaction_id', id)
      .eq('tag_id', tagId);

    if (error) throw error;
    res.status(204).send();
  } catch (error) {
    console.error('Error removing tag:', error);
    res.status(500).json({ message: 'Failed to remove tag' });
  }
});

export default router;

