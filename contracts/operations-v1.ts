import type { ReportView } from './reports-v1';

export const reviewDecisions = ['APPROVE', 'REQUEST_EVIDENCE', 'REJECT', 'RESTRICT', 'RESTORE'] as const;
export type ReviewDecision = typeof reviewDecisions[number];
export type StaffReport = ReportView & {
  publication?: { id: string; state: string; summary: string | null };
  proofs?: { id: string; mime: string; status: string; redactions: { id: string; status: string }[] }[];
};
export type QuotaPolicy = {
  base: number;
  established: { days: number; approvals: number; limit: number };
  trusted: { days: number; approvals: number; limit: number };
  backlog: { limit: number; until: string } | null;
};
export const initialQuota: QuotaPolicy = {
  base: 2, established: { days: 14, approvals: 1, limit: 5 },
  trusted: { days: 60, approvals: 5, limit: 10 }, backlog: null,
};
export type NoticeKind = 'REPORT_REVIEWED' | 'REPORT_RESPONSE_REQUESTED' | 'DISPUTE_UPDATED' | 'PRIVACY_UPDATED' | 'DRAFT_EXPIRING';
