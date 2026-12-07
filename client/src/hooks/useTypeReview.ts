import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../services/api';
import type { TransactionType } from '../types';

export const useTypeReview = () =>
  useQuery({
    queryKey: ['type-review'],
    queryFn: api.getTypeReview,
  });

// A type change moves money between spending, income and transfers, so everything a transaction
// edit refreshes (useUpdateTransaction) goes stale, plus the review list itself.
const invalidateAfterTypeChange = (queryClient: ReturnType<typeof useQueryClient>) => {
  for (const key of [
    'type-review',
    'transactions',
    'stats',
    'recurring-transactions',
    'recurring-overview',
    'insights',
    'budget-goals',
    'venmo-settlements',
  ]) {
    queryClient.invalidateQueries({ queryKey: [key] });
  }
};

/** "Looks right": keep the type and stop flagging it. */
export const useConfirmTransactionType = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.confirmTransactionType(id),
    onSuccess: () => invalidateAfterTypeChange(queryClient),
  });
};

/** Change a flagged transaction's type. The edit route records it as the user's choice. */
export const useChangeTransactionType = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, type }: { id: string; type: TransactionType }) =>
      api.updateTransaction(id, { transaction_type: type }),
    onSuccess: () => invalidateAfterTypeChange(queryClient),
  });
};
