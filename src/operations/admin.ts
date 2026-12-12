import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { initialQuota, type QuotaPolicy } from '../../contracts/operations-v1';
import { ReportError } from '../reports/service';
import { reportContributions, reportEvidence, reports } from '../reports/schema';
import { checkerPublications } from '../schema';
import { audit, notify, type StaffActor } from './reviews';
import { operationsAudit, privacyRequests, quotaPolicies, disputes } from './schema';
import { submittedRetention, type SubmittedRetentionPolicy } from './retention';

export function createOperationsAdmin(pool: Pool) {
  const db = drizzle(pool);
  async function quota() {
    const [latest] = await db.select().from(quotaPolicies).orderBy(desc(quotaPolicies.version)).limit(1);
    return latest ?? { version: 0, policy: initialQuota };
  }
  return {
    quota,
    async editQuota(staff: StaffActor, version: number, policy: QuotaPolicy, reason: string) {
      return db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('report-quota-policy', 0))`);
        const [latest] = await tx.select().from(quotaPolicies).orderBy(desc(quotaPolicies.version)).limit(1);
        if ((latest?.version ?? 0) !== version) throw new ReportError(409, 'VERSION_CONFLICT');
        await tx.insert(quotaPolicies).values({ version: version + 1, policy });
        await audit(tx, staff, 'QUOTA_POLICY_CHANGED', staff.id, reason, { version: version + 1, previous: latest?.policy ?? initialQuota, policy });
        return { version: version + 1, policy };
      });
    },
    async contribution(staff: StaffActor, id: string, settings: { suspendedUntil: Date | null; overrideUntil: Date | null; overrideLimit: number | null }, reason: string) {
      return db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'report-owner:' + id}, 0))`);
        await tx.insert(reportContributions).values({ ownerId: id, ...settings }).onConflictDoUpdate({
          target: reportContributions.ownerId, set: settings,
        });
        await audit(tx, staff, 'CONTRIBUTION_CHANGED', id, reason, settings);
        return { updated: true };
      });
    },
    async history(cursor?: string) {
      const rows = await db.select().from(operationsAudit).where(cursor ? lt(operationsAudit.id, cursor) : undefined)
        .orderBy(desc(operationsAudit.id)).limit(31);
      return { items: rows.slice(0, 30), nextCursor: rows.length > 30 ? rows[29].id : null };
    },
    async metrics() {
      const [backlog] = await db.select({ count: sql<number>`count(*)::int` }).from(reports).where(eq(reports.state, 'PENDING_REVIEW'));
      const scans = await db.select({ state: reportEvidence.state, count: sql<number>`count(*)::int` })
        .from(reportEvidence).groupBy(reportEvidence.state);
      return { backlog: backlog.count, scans };
    },
    async hold(staff: StaffActor, id: string, enabled: boolean, reason: string) {
      return db.transaction(async tx => {
        const [report] = await tx.select({ id: reports.id, ownerId: reports.ownerId }).from(reports)
          .where(eq(reports.publicId, id)).for('update');
        if (!report || report.ownerId === staff.id) throw new ReportError(404, 'REPORT_NOT_FOUND');
        await tx.update(reports).set({ legalHold: enabled ? new Date() : null }).where(eq(reports.id, report.id));
        await audit(tx, staff, enabled ? 'LEGAL_HOLD_ENABLED' : 'LEGAL_HOLD_RELEASED', id, reason);
        return { enabled };
      });
    },
    async retention(id: string, policy: SubmittedRetentionPolicy) {
      const [row] = await db.select({ state: reports.state, changedAt: reports.updatedAt, firstSubmittedAt: reports.firstSubmittedAt,
        legalHold: reports.legalHold,
        activeDispute: sql<boolean>`exists (select 1 from ${disputes} where report_id=${reports.id} and state<>'RESOLVED')`,
        published: sql<boolean>`exists (select 1 from ${checkerPublications} where report_id=${reports.id} and state in ('APPROVED','RESTRICTED'))`,
      }).from(reports).where(eq(reports.publicId, id));
      if (!row) throw new ReportError(404, 'REPORT_NOT_FOUND');
      return { state: row.state, schedule: submittedRetention(row, policy) };
    },
    async privacy(state: string, cursor?: string) {
      const rows = await db.select({ id: privacyRequests.publicId, kind: privacyRequests.kind,
        explanation: privacyRequests.explanation, state: privacyRequests.state, version: privacyRequests.version,
        response: privacyRequests.response, createdAt: privacyRequests.createdAt, cursor: privacyRequests.id })
        .from(privacyRequests).where(and(eq(privacyRequests.state, state), cursor ? lt(privacyRequests.id, cursor) : undefined))
        .orderBy(desc(privacyRequests.id)).limit(31);
    return { items: rows.slice(0, 30).map(({ cursor: rowId, ...item }) => { void rowId; return item; }), nextCursor: rows.length > 30 ? rows[29].cursor : null };
    },
    async privacyDecision(staff: StaffActor, id: string, version: number, response: string, reason: string) {
      return db.transaction(async tx => {
        const [row] = await tx.select().from(privacyRequests).where(eq(privacyRequests.publicId, id)).for('update');
        if (!row || row.ownerId === staff.id) throw new ReportError(404, 'REQUEST_NOT_FOUND');
        if (row.version !== version || row.state !== 'OPEN') throw new ReportError(409, 'VERSION_CONFLICT');
        await tx.update(privacyRequests).set({ state: 'RESOLVED', response, version: version + 1 }).where(eq(privacyRequests.id, row.id));
        await audit(tx, staff, 'PRIVACY_DECIDED', id, reason, { version: version + 1 });
        await notify(tx, row.ownerId, 'PRIVACY_UPDATED', id, 'privacy:' + id + ':' + (version + 1));
        return { id, state: 'RESOLVED' };
      });
    },
  };
}
