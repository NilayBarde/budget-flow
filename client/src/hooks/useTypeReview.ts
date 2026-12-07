import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../services/api';
import type { TransactionType } from '../types';

export const useTypeReview = () =>
  useQuery({
    queryKey: ['type-review'],
    queryFn: api.getTypeReview,
  });

// A type change moves money between spending, income and transfers, so every total goes stale.
const invalidateAfterTypeChange = (queryClient: ReturnType<typeof useQueryClient>) => {
  queryClient.invalidateQueries({ queryKey: ['type-review'] });
  queryClient.invalidateQueries({ queryKey: ['transactions'] });
  queryClient.invalidateQueries({ queryKey: ['stats'] });
  queryClient.invalidateQueries({ queryKey: ['insights'] });
  queryClient.invalidateQueries({ queryKey: ['budget-goals'] });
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
