import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import * as api from '../services/api';
import type { OwedToPayer, RepaymentAllocation } from '../types';

export const usePendingVenmoSettlements = () =>
  useQuery({
    queryKey: ['venmo-settlements', 'pending'],
    queryFn: api.getPendingVenmoSettlements,
  });

export const useUnreviewedRepayments = () =>
  useQuery({
    queryKey: ['venmo-settlements', 'unreviewed'],
    queryFn: api.getUnreviewedRepayments,
  });

export const usePaybackInbox = () =>
  useQuery({
    queryKey: ['venmo-settlements', 'inbox'],
    queryFn: api.getPaybackInbox,
  });

export const useRepaymentSuggestions = (paymentId: string | null) =>
  useQuery({
    queryKey: ['venmo-settlements', 'suggestions', paymentId],
    queryFn: () => api.getRepaymentSuggestions(paymentId as string),
    enabled: Boolean(paymentId),
  });

export const useRepaymentsForTransaction = (transactionId: string | null) =>
  useQuery({
    queryKey: ['venmo-settlements', 'repayments', transactionId],
    queryFn: () => api.getRepaymentsForTransaction(transactionId as string),
    enabled: Boolean(transactionId),
  });

// Recording or removing a repayment changes a payment's type (transfer vs. return) and can resize
// splits, so every total that counts by type or by share goes stale too, not just the settlement lists.
const invalidateAfterRepaymentChange = (queryClient: QueryClient) => {
  queryClient.invalidateQueries({ queryKey: ['venmo-settlements'] });
  queryClient.invalidateQueries({ queryKey: ['transactions'] });
  queryClient.invalidateQueries({ queryKey: ['stats'] });
  queryClient.invalidateQueries({ queryKey: ['insights'] });
  queryClient.invalidateQueries({ queryKey: ['budget-goals'] });
};

export const useLinkVenmoSettlement = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      venmoTransactionId,
      allocations,
      owed,
    }: {
      venmoTransactionId: string;
      allocations: RepaymentAllocation[];
      owed?: OwedToPayer;
    }) => (owed ? api.linkVenmoSettlement(venmoTransactionId, allocations, owed) : api.linkVenmoSettlement(venmoTransactionId, allocations)),
    onSuccess: () => invalidateAfterRepaymentChange(queryClient),
  });
};

export const useUnlinkVenmoSettlement = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (venmoTransactionId: string) => api.unlinkVenmoSettlement(venmoTransactionId),
    onSuccess: () => invalidateAfterRepaymentChange(queryClient),
  });
};

export const useDismissRepayment = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (paymentId: string) => api.dismissRepayment(paymentId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['venmo-settlements'] }),
  });
};

// Hiding a sender only changes which payments need matching, not any total.
export const useIgnorePaybackSender = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sender: string) => api.ignorePaybackSender(sender),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['venmo-settlements'] }),
  });
};

export const useRecordCashRepayment = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (allocation: RepaymentAllocation) => api.recordCashRepayment(allocation),
    onSuccess: () => invalidateAfterRepaymentChange(queryClient),
  });
};

export const useRemoveCashRepayment = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settlementId: string) => api.removeCashRepayment(settlementId),
    onSuccess: () => invalidateAfterRepaymentChange(queryClient),
  });
};
