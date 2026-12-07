import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as api from '../services/api';

export const usePairCandidates = (id: string | null) =>
  useQuery({
    queryKey: ['transfer-pairs', id],
    queryFn: () => api.getPairCandidates(id as string),
    enabled: Boolean(id),
  });

// Pairing makes both rows transfers, which moves money out of spending and income totals.
const useInvalidateAfterPairing = () => {
  const queryClient = useQueryClient();
  return () => {
    for (const key of ['transfer-pairs', 'transactions', 'stats', 'insights', 'budget-goals', 'type-review', 'recurring-transactions', 'recurring-overview']) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
};

export const usePairTransfer = () => {
  const invalidate = useInvalidateAfterPairing();
  return useMutation({
    mutationFn: ({ id, partnerId }: { id: string; partnerId: string }) => api.pairTransfer(id, partnerId),
    onSuccess: invalidate,
  });
};

export const useMarkExternalTransfer = () => {
  const invalidate = useInvalidateAfterPairing();
  return useMutation({ mutationFn: (id: string) => api.markExternalTransfer(id), onSuccess: invalidate });
};

export const useUnpairTransfer = () => {
  const invalidate = useInvalidateAfterPairing();
  return useMutation({ mutationFn: (id: string) => api.unpairTransfer(id), onSuccess: invalidate });
};
