export type SubmittedRetentionPolicy = {
  version: string;
  rejectedDays: number;
  retractedDays: number;
};

export function submittedRetention(input: {
  state: string; changedAt: Date; firstSubmittedAt: Date | null; legalHold: Date | null;
  activeDispute: boolean; published: boolean;
}, policy: SubmittedRetentionPolicy) {
  if (!input.firstSubmittedAt || input.legalHold || input.activeDispute || input.published) return null;
  const days = input.state === 'REJECTED' ? policy.rejectedDays : input.state === 'RETRACTED' ? policy.retractedDays : undefined;
  if (!days) return null;
  return { version: policy.version, basis: 'LAST_STATUS_CHANGE', eligibleAt: new Date(input.changedAt.getTime() + days * 86_400_000) };
}
