import { and, desc, eq, isNotNull, lt } from 'drizzle-orm';
import type { AppTx } from '../phase07-access';
import { checkerPublications, reports } from '../schema';

export function publishedCases(tx: AppTx, caseId?: string, before?: string) {
  return tx.selectDistinctOn([reports.caseId], { id: reports.caseId, summary: checkerPublications.summary,
    reviewedAt: checkerPublications.reviewedAt }).from(reports)
    .innerJoin(checkerPublications, eq(checkerPublications.reportId, reports.id))
    .where(and(isNotNull(reports.caseId), eq(checkerPublications.state, 'APPROVED'),
      caseId ? eq(reports.caseId, caseId) : undefined, before ? lt(reports.caseId, before) : undefined))
    .orderBy(desc(reports.caseId), desc(checkerPublications.reviewedAt)).limit(caseId ? 1 : 31);
}

export function publicText(value: string) {
  return value.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email tersamar]')
    .replace(/(?:\+?\d[ .()-]*){8,}/g, token => '•••• ' + token.replace(/\D/g, '').slice(-4));
}
