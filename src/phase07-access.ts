import { and, eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/node-postgres';
import { caseMembers, investigationCases } from './cases/schema';
import { operationsAudit } from './operations/schema';
import { ReportError } from './reports/service';

type Database = ReturnType<typeof drizzle>;
export type AppTx = Parameters<Parameters<Database['transaction']>[0]>[0];

export async function caseAccess(tx: AppTx, caseId: string, userId: string, write: boolean, minimum: 'viewer' | 'editor' | 'owner' = 'viewer') {
  const [entry] = await tx.select().from(investigationCases).where(eq(investigationCases.id, caseId))
    .for(write ? 'update' : 'share');
  if (!entry) throw new ReportError(404, 'CASE_NOT_FOUND');
  const [member] = await tx.select().from(caseMembers)
    .where(and(eq(caseMembers.caseId, caseId), eq(caseMembers.userId, userId), eq(caseMembers.accepted, true)));
  if (!member) throw new ReportError(404, 'CASE_NOT_FOUND');
  if (minimum === 'owner' && member.role !== 'owner' || minimum === 'editor' && member.role === 'viewer') {
    throw new ReportError(403, 'CASE_READ_ONLY');
  }
  return { entry, member };
}

export async function phaseAudit(tx: AppTx, actorId: string, requestId: string, subject: string, action: string, reason: string,
  details: Record<string, unknown> = {}) {
  await tx.insert(operationsAudit).values({ actorId, requestId, subject, action, reason, details });
}
