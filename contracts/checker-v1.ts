export const checkerPaths = {
  providers: '/api/v1/reference/providers',
  bank: '/api/v1/checks/bank',
  wallet: '/api/v1/checks/wallet',
  qris: '/api/v1/checks/qris',
} as const;

export type PaymentType = 'BANK' | 'WALLET' | 'QRIS';
export type Provider = { code: string; label: string };
export type Providers = { banks: Provider[]; wallets: Provider[] };

export type CheckerResult =
  | { status: 'REPORTED' | 'CORROBORATED' | 'OFFICIAL_CONFIRMATION';
      matchType: 'EXACT_SCOPED_IDENTIFIER';
      display: { type: PaymentType; maskedIdentifier: string };
      approvedReportCount: number;
      corroboration: 'NOT_ESTABLISHED' | 'ESTABLISHED';
      hasActiveDispute: boolean;
      reviewedAt: string;
      summary: string;
      publications?: string[];
      disclaimerCode: 'ALLEGATION_NOT_VERDICT' }
  | { status: 'INVALID_INPUT' | 'UNSUPPORTED_QR' | 'INSUFFICIENT_IDENTIFIER' | 'AMBIGUOUS_MATCH' | 'NO_REPORTS_FOUND' | 'SERVICE_UNAVAILABLE' | 'RATE_LIMITED' };
